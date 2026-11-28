'use strict';

const crypto = require('node:crypto');
const { withTransaction } = require('../db');

function directKey(a, b) {
  return [a, b].sort().join(':');
}

/** Requester's view: a declined request is shown as pending, so a decline is not disclosed. */
function requesterView(row) {
  return {
    id: row.id,
    recipient_email: row.recipient_email,
    status: row.status === 'accepted' ? 'accepted' : 'pending',
    conversation_id: row.status === 'accepted' ? row.conversation_id : null,
    created_at: row.created_at,
  };
}

function createConversationService({ pool, config }) {
  async function isMember(conversationId, userId, client = pool) {
    const r = await client.query(
      `SELECT 1 FROM conversation_members WHERE conversation_id = $1 AND user_id = $2 AND left_at IS NULL`,
      [conversationId, userId]
    );
    return r.rowCount === 1;
  }

  async function lastSeq(conversationId) {
    const r = await pool.query('SELECT last_seq FROM conversations WHERE id = $1', [conversationId]);
    return r.rows[0] ? Number(r.rows[0].last_seq) : 0;
  }

  async function memberIds(conversationId) {
    const r = await pool.query(
      'SELECT user_id FROM conversation_members WHERE conversation_id = $1 AND left_at IS NULL',
      [conversationId]
    );
    return r.rows.map((row) => row.user_id);
  }

  async function shareConversation(a, b) {
    const r = await pool.query(
      `SELECT 1 FROM conversation_members m1
         JOIN conversation_members m2 ON m2.conversation_id = m1.conversation_id
        WHERE m1.user_id = $1 AND m1.left_at IS NULL AND m2.user_id = $2 AND m2.left_at IS NULL LIMIT 1`,
      [a, b]
    );
    return r.rowCount === 1;
  }

  async function listForUser(userId) {
    const r = await pool.query(
      `SELECT c.id, c.created_at, c.updated_at, c.last_seq, peer.id AS peer_id, peer.email AS peer_email
         FROM conversations c
         JOIN conversation_members me ON me.conversation_id = c.id AND me.user_id = $1 AND me.left_at IS NULL
         JOIN conversation_members pm ON pm.conversation_id = c.id AND pm.user_id <> $1 AND pm.left_at IS NULL
         JOIN users peer ON peer.id = pm.user_id
        ORDER BY c.updated_at DESC, c.id
        LIMIT 200`,
      [userId]
    );
    return r.rows.map((row) => ({
      id: row.id,
      peer: { id: row.peer_id, email: row.peer_email },
      last_seq: Number(row.last_seq),
      created_at: row.created_at,
      updated_at: row.updated_at,
    }));
  }

  /**
   * Creates (or returns) the requester's request to an email address. The response has the same shape whether
   * or not an account exists for that address. Returns { request, created, recipientId }.
   */
  async function createRequest(requester, recipientEmail) {
    return withTransaction(pool, async (client) => {
      // Serializes this requester's requests, so the pending cap cannot be exceeded by concurrent calls.
      await client.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [requester.id]);
      const pending = await client.query(
        "SELECT count(*)::int AS n FROM conversation_requests WHERE requester_id = $1 AND status = 'pending'",
        [requester.id]
      );
      const recipient = await client.query('SELECT id FROM users WHERE lower(email) = $1', [recipientEmail]);
      const recipientId = recipient.rows[0] ? recipient.rows[0].id : null;
      const inserted = await client.query(
        `INSERT INTO conversation_requests (id, requester_id, recipient_email, recipient_id)
         SELECT $1, $2, $3, $4 WHERE $5::int < $6::int
         ON CONFLICT (requester_id, recipient_email) DO NOTHING
         RETURNING *`,
        [crypto.randomUUID(), requester.id, recipientEmail, recipientId, pending.rows[0].n, config.limits.maxPendingOutgoing]
      );
      let row = inserted.rows[0];
      const created = Boolean(row);
      if (!row) {
        const existing = await client.query(
          'SELECT * FROM conversation_requests WHERE requester_id = $1 AND recipient_email = $2',
          [requester.id, recipientEmail]
        );
        row = existing.rows[0];
        if (!row) return { limited: true };
      }
      // Already connected through an earlier request in the other direction: mark this one accepted too.
      if (row.status === 'pending' && recipientId) {
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [directKey(requester.id, recipientId)]);
        const convo = await client.query('SELECT id FROM conversations WHERE direct_key = $1', [
          directKey(requester.id, recipientId),
        ]);
        if (convo.rows[0]) {
          const u = await client.query(
            `UPDATE conversation_requests SET status = 'accepted', conversation_id = $2, responded_at = NOW()
              WHERE id = $1 RETURNING *`,
            [row.id, convo.rows[0].id]
          );
          row = u.rows[0];
        }
      }
      return { request: requesterView(row), created, notifyRecipientId: created && row.status === 'pending' ? recipientId : null };
    });
  }

  async function listIncoming(userId) {
    const r = await pool.query(
      `SELECT r.id, r.created_at, u.email AS requester_email
         FROM conversation_requests r JOIN users u ON u.id = r.requester_id
        WHERE r.recipient_id = $1 AND r.status = 'pending'
        ORDER BY r.created_at, r.id LIMIT 200`,
      [userId]
    );
    return r.rows.map((row) => ({ id: row.id, requester_email: row.requester_email, created_at: row.created_at }));
  }

  async function listOutgoing(userId) {
    const r = await pool.query(
      'SELECT * FROM conversation_requests WHERE requester_id = $1 ORDER BY created_at, id LIMIT 200',
      [userId]
    );
    return r.rows.map(requesterView);
  }

  /**
   * Recipient accepts a pending request. Creates the direct conversation and both memberships in one
   * transaction, and marks every pending request between the two accounts accepted.
   * Returns null when the caller is not the recipient (same result as an unknown id).
   */
  async function acceptRequest(requestId, userId) {
    return withTransaction(pool, async (client) => {
      const pair = await client.query('SELECT requester_id FROM conversation_requests WHERE id = $1 AND recipient_id = $2', [
        requestId,
        userId,
      ]);
      if (!pair.rows[0]) return null;
      // One lock per pair of accounts: reciprocal or repeated acceptances run one after the other and the
      // later one finds the conversation already created.
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [directKey(pair.rows[0].requester_id, userId)]);
      const r = await client.query(
        'SELECT * FROM conversation_requests WHERE id = $1 AND recipient_id = $2 FOR UPDATE',
        [requestId, userId]
      );
      const req = r.rows[0];
      if (!req) return null;
      if (req.status === 'accepted') return { conversationId: req.conversation_id, peerId: req.requester_id, created: false };
      if (req.status !== 'pending') return { notPending: true };

      const key = directKey(req.requester_id, userId);
      let convo = await client.query(
        `INSERT INTO conversations (id, type, created_by, direct_key) VALUES ($1, 'direct', $2, $3)
         ON CONFLICT (direct_key) DO NOTHING RETURNING id`,
        [crypto.randomUUID(), req.requester_id, key]
      );
      if (!convo.rows[0]) convo = await client.query('SELECT id FROM conversations WHERE direct_key = $1', [key]);
      const conversationId = convo.rows[0].id;
      for (const [member, addedBy] of [[req.requester_id, req.requester_id], [userId, userId]]) {
        await client.query(
          `INSERT INTO conversation_members (id, conversation_id, user_id, role, added_by)
           VALUES ($1, $2, $3, 'member', $4)
           ON CONFLICT (conversation_id, user_id) WHERE left_at IS NULL DO NOTHING`,
          [crypto.randomUUID(), conversationId, member, addedBy]
        );
      }
      await client.query(
        `UPDATE conversation_requests SET status = 'accepted', conversation_id = $3, responded_at = NOW()
          WHERE status = 'pending'
            AND ((requester_id = $1 AND recipient_id = $2) OR (requester_id = $2 AND recipient_id = $1))`,
        [req.requester_id, userId, conversationId]
      );
      return { conversationId, peerId: req.requester_id, created: true };
    });
  }

  /** Recipient declines a pending request. Returns null when the caller is not the recipient. */
  async function declineRequest(requestId, userId) {
    const r = await pool.query(
      `UPDATE conversation_requests SET status = 'declined', responded_at = NOW()
        WHERE id = $1 AND recipient_id = $2 AND status = 'pending' RETURNING id`,
      [requestId, userId]
    );
    if (r.rowCount) return { declined: true };
    const existing = await pool.query('SELECT status FROM conversation_requests WHERE id = $1 AND recipient_id = $2', [
      requestId,
      userId,
    ]);
    if (!existing.rows[0]) return null;
    return existing.rows[0].status === 'declined' ? { declined: true } : { notPending: true };
  }

  return {
    isMember,
    lastSeq,
    memberIds,
    shareConversation,
    listForUser,
    createRequest,
    listIncoming,
    listOutgoing,
    acceptRequest,
    declineRequest,
  };
}

module.exports = { createConversationService, directKey };
