'use strict';

const crypto = require('node:crypto');
const { newRefreshToken, hashToken } = require('./tokens');
const { withTransaction } = require('../db');

/**
 * Session and refresh-token store.
 *
 * A session is one sign-in. Each refresh token belongs to a session and can be used once. Rotation is a single
 * conditional UPDATE, so of two concurrent attempts with the same token at most one succeeds. Presenting a
 * token that was already rotated is treated as replay and revokes the whole session.
 *
 * Lock order: every transaction that changes sessions or refresh tokens locks the sessions row(s) first, in id
 * order, and only then touches refresh_tokens. Refresh, logout and logout-all therefore queue behind each other
 * instead of deadlocking, and whichever commits last sees the other's result.
 */
function createSessionStore({ pool, config }) {
  async function issueRefreshToken(client, sessionId, expiresAt) {
    const raw = newRefreshToken();
    const id = crypto.randomUUID();
    await client.query(
      `INSERT INTO refresh_tokens (id, user_id, session_id, token_hash, expires_at)
       SELECT $1, s.user_id, s.id, $3, $4 FROM sessions s WHERE s.id = $2`,
      [id, sessionId, hashToken(raw), expiresAt]
    );
    return { id, raw };
  }

  /** Creates a session and its first refresh token inside the caller's transaction. */
  async function createSession(client, userId) {
    const id = crypto.randomUUID();
    const r = await client.query(
      `INSERT INTO sessions (id, user_id, expires_at)
       VALUES ($1, $2, NOW() + make_interval(days => $3))
       RETURNING id, expires_at`,
      [id, userId, config.sessionTtlDays]
    );
    const session = r.rows[0];
    const refresh = await issueRefreshToken(client, session.id, session.expires_at);
    return { sessionId: session.id, sessionExpiresAt: session.expires_at, refreshToken: refresh.raw };
  }

  async function isActive(sessionId, userId) {
    const r = await pool.query(
      `SELECT 1 FROM sessions WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL AND expires_at > NOW()`,
      [sessionId, userId]
    );
    return r.rowCount === 1;
  }

  /** Returns the subset of session ids that are still active. */
  async function filterActive(sessionIds) {
    if (!sessionIds.length) return new Set();
    const r = await pool.query(
      `SELECT id FROM sessions WHERE id = ANY($1::uuid[]) AND revoked_at IS NULL AND expires_at > NOW()`,
      [sessionIds]
    );
    return new Set(r.rows.map((row) => row.id));
  }

  /**
   * Rotates a refresh token.
   * Returns { ok: true, userId, sessionId, refreshToken } or { ok: false, reason, sessionId? }.
   */
  async function rotate(rawToken) {
    const tokenHash = hashToken(rawToken);
    const rotated = await withTransaction(pool, async (client) => {
      const locked = await client.query(
        `SELECT s.id FROM sessions s JOIN refresh_tokens rt ON rt.session_id = s.id
          WHERE rt.token_hash = $1 FOR UPDATE OF s`,
        [tokenHash]
      );
      if (locked.rowCount !== 1) return null;
      const r = await client.query(
        `UPDATE refresh_tokens rt SET rotated_at = NOW()
           FROM sessions s
          WHERE rt.token_hash = $1
            AND rt.rotated_at IS NULL AND rt.revoked_at IS NULL AND rt.expires_at > NOW()
            AND s.id = rt.session_id AND s.revoked_at IS NULL AND s.expires_at > NOW()
        RETURNING rt.id, rt.session_id, s.user_id, s.expires_at`,
        [tokenHash]
      );
      if (r.rowCount !== 1) return null;
      const row = r.rows[0];
      const next = await issueRefreshToken(client, row.session_id, row.expires_at);
      await client.query('UPDATE refresh_tokens SET replaced_by = $2 WHERE id = $1', [row.id, next.id]);
      await client.query('UPDATE sessions SET last_used_at = NOW() WHERE id = $1', [row.session_id]);
      return { ok: true, userId: row.user_id, sessionId: row.session_id, refreshToken: next.raw };
    });
    if (rotated) return rotated;

    const r = await pool.query(
      'SELECT session_id, rotated_at FROM refresh_tokens WHERE token_hash = $1',
      [tokenHash]
    );
    const row = r.rows[0];
    if (row && row.rotated_at && row.session_id) {
      await revoke(row.session_id, 'refresh_replay');
      return { ok: false, reason: 'replay', sessionId: row.session_id };
    }
    return { ok: false, reason: 'invalid' };
  }

  async function sessionForRefreshToken(rawToken) {
    const r = await pool.query('SELECT session_id FROM refresh_tokens WHERE token_hash = $1', [hashToken(rawToken)]);
    return r.rows[0] ? r.rows[0].session_id : null;
  }

  /** Revokes one session and all of its refresh tokens. Returns true if it was active. */
  async function revoke(sessionId, reason) {
    return withTransaction(pool, async (client) => {
      await client.query('SELECT id FROM sessions WHERE id = $1 FOR UPDATE', [sessionId]);
      const r = await client.query(
        `UPDATE sessions SET revoked_at = NOW(), revoke_reason = $2 WHERE id = $1 AND revoked_at IS NULL`,
        [sessionId, reason]
      );
      await client.query(
        'UPDATE refresh_tokens SET revoked_at = NOW() WHERE session_id = $1 AND revoked_at IS NULL',
        [sessionId]
      );
      return r.rowCount === 1;
    });
  }

  /** Revokes every active session of a user. Returns the revoked session ids. */
  async function revokeAllForUser(userId) {
    return withTransaction(pool, async (client) => {
      await client.query('SELECT id FROM sessions WHERE user_id = $1 ORDER BY id FOR UPDATE', [userId]);
      const r = await client.query(
        `UPDATE sessions SET revoked_at = NOW(), revoke_reason = 'logout_all'
          WHERE user_id = $1 AND revoked_at IS NULL RETURNING id`,
        [userId]
      );
      await client.query(
        'UPDATE refresh_tokens SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL',
        [userId]
      );
      return r.rows.map((row) => row.id);
    });
  }

  return { createSession, isActive, filterActive, rotate, sessionForRefreshToken, revoke, revokeAllForUser };
}

module.exports = { createSessionStore };
