'use strict';

const crypto = require('node:crypto');
const { withTransaction } = require('../db');

function serialize(row) {
  return {
    id: row.id,
    conversation_id: row.conversation_id,
    client_message_id: row.client_message_id,
    seq: Number(row.seq),
    sender_id: row.user_id,
    text: row.text,
    created_at: row.created_at,
  };
}

const COLUMNS = 'id, conversation_id, user_id, client_message_id, seq, text, created_at';
const LIST_COLUMNS = 'm.id, m.conversation_id, m.user_id, m.client_message_id, m.seq, m.text, m.created_at, ms.delivered_at, ms.read_at';
// The recipient's receipt for each message (direct conversations have one recipient).
const LIST_FROM = 'messages m LEFT JOIN message_status ms ON ms.message_id = m.id AND ms.user_id <> m.user_id';

/** Adds the recipient's delivery and read times to the sender's own messages. */
function withReceipt(row, viewerId) {
  const m = serialize(row);
  if (row.user_id === viewerId) {
    m.delivered_at = row.delivered_at || null;
    m.read_at = row.read_at || null;
  }
  return m;
}

/**
 * Message persistence.
 *
 * Guarantees:
 * - One row per (conversation, sender, client_message_id). A retry with the same id and text returns the
 *   original message. The same id with different text is a conflict.
 * - seq is assigned while the conversation row is locked, so seq order equals commit order and has no gaps.
 * - Text is stored exactly as received.
 */
function createMessageService({ pool }) {
  async function findByClientId(client, conversationId, userId, clientMessageId) {
    const r = await client.query(
      `SELECT ${COLUMNS} FROM messages WHERE conversation_id = $1 AND user_id = $2 AND client_message_id = $3`,
      [conversationId, userId, clientMessageId]
    );
    return r.rows[0] || null;
  }

  function outcomeForExisting(existing, text) {
    return existing.text === text
      ? { status: 'duplicate', message: serialize(existing) }
      : { status: 'conflict' };
  }

  /** Returns { status: 'created' | 'duplicate' | 'conflict' | 'not_found', message? }. */
  async function send({ conversationId, userId, clientMessageId, text }) {
    const result = await withTransaction(pool, async (client) => {
      const member = await client.query(
        'SELECT 1 FROM conversation_members WHERE conversation_id = $1 AND user_id = $2 AND left_at IS NULL',
        [conversationId, userId]
      );
      if (member.rowCount !== 1) return { status: 'not_found' };

      const existing = await findByClientId(client, conversationId, userId, clientMessageId);
      if (existing) return outcomeForExisting(existing, text);

      // Locks the conversation row until commit. Concurrent sends to this conversation wait here.
      const seq = await client.query(
        'UPDATE conversations SET last_seq = last_seq + 1, updated_at = NOW() WHERE id = $1 RETURNING last_seq',
        [conversationId]
      );
      const inserted = await client.query(
        `INSERT INTO messages (id, conversation_id, user_id, client_message_id, seq, text, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, clock_timestamp())
         ON CONFLICT (conversation_id, user_id, client_message_id) DO NOTHING
         RETURNING ${COLUMNS}`,
        [crypto.randomUUID(), conversationId, userId, clientMessageId, seq.rows[0].last_seq, text]
      );
      if (inserted.rowCount === 1) return { status: 'created', message: serialize(inserted.rows[0]) };
      // A concurrent submission with the same id committed first. Undo the seq increment.
      throw Object.assign(new Error('duplicate submission'), { retryAsDuplicate: true });
    }).catch((err) => {
      if (err.retryAsDuplicate) return null;
      throw err;
    });
    if (result) return result;
    const existing = await findByClientId(pool, conversationId, userId, clientMessageId);
    return outcomeForExisting(existing, text);
  }

  /**
   * Lists messages in seq order.
   * - afterSeq: messages with seq > afterSeq (catch-up), oldest first.
   * - beforeSeq: the page before beforeSeq (history), returned oldest first.
   * - neither: the latest page.
   */
  async function list(conversationId, { afterSeq, beforeSeq, limit }, viewerId = null) {
    let r;
    if (afterSeq !== undefined) {
      r = await pool.query(
        `SELECT ${LIST_COLUMNS} FROM ${LIST_FROM} WHERE m.conversation_id = $1 AND m.seq > $2 ORDER BY m.seq ASC LIMIT $3`,
        [conversationId, afterSeq, limit + 1]
      );
      const rows = r.rows.slice(0, limit);
      return { messages: rows.map((row) => withReceipt(row, viewerId)), has_more: r.rows.length > limit };
    }
    const bound = beforeSeq !== undefined ? beforeSeq : Number.MAX_SAFE_INTEGER;
    r = await pool.query(
      `SELECT ${LIST_COLUMNS} FROM ${LIST_FROM} WHERE m.conversation_id = $1 AND m.seq < $2 ORDER BY m.seq DESC LIMIT $3`,
      [conversationId, bound, limit + 1]
    );
    const rows = r.rows.slice(0, limit).reverse();
    return { messages: rows.map((row) => withReceipt(row, viewerId)), has_more: r.rows.length > limit };
  }

  /** Marks messages from other senders as delivered to userId. Returns the newly marked ids. */
  async function markDelivered(conversationId, userId, messageIds) {
    if (!messageIds.length) return [];
    const r = await pool.query(
      `INSERT INTO message_status (message_id, user_id, delivered_at)
       SELECT m.id, $2, NOW() FROM messages m
        WHERE m.id = ANY($3::uuid[]) AND m.conversation_id = $1 AND m.user_id <> $2
       ON CONFLICT (message_id, user_id) DO NOTHING
       RETURNING message_id`,
      [conversationId, userId, messageIds]
    );
    return r.rows.map((row) => row.message_id);
  }

  /** Marks messages from other senders up to upToSeq as read by userId. Returns the number newly marked. */
  async function markReadUpTo(conversationId, userId, upToSeq) {
    const r = await pool.query(
      `INSERT INTO message_status (message_id, user_id, delivered_at, read_at)
       SELECT m.id, $2, NOW(), NOW() FROM messages m
        WHERE m.conversation_id = $1 AND m.seq <= $3 AND m.user_id <> $2
       ON CONFLICT (message_id, user_id) DO UPDATE
         SET read_at = COALESCE(message_status.read_at, EXCLUDED.read_at),
             delivered_at = COALESCE(message_status.delivered_at, EXCLUDED.delivered_at)
         WHERE message_status.read_at IS NULL
       RETURNING message_id`,
      [conversationId, userId, upToSeq]
    );
    return r.rowCount;
  }

  async function statusFor(messageId) {
    const r = await pool.query(
      'SELECT user_id, delivered_at, read_at FROM message_status WHERE message_id = $1',
      [messageId]
    );
    return r.rows;
  }

  return { send, list, markDelivered, markReadUpTo, statusFor };
}

module.exports = { createMessageService };
