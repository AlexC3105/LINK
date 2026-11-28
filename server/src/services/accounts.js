'use strict';

const crypto = require('node:crypto');
const { withTransaction } = require('../db');
const { hashPassword, verifyPassword } = require('../auth/passwords');

function createAccountService({ pool, config, sessions }) {
  /**
   * Registers an account and opens its first session. Requests previously sent to this email address are
   * linked to the new account. Returns null if the email is already registered.
   */
  async function register(email, password) {
    const passwordHash = await hashPassword(password, config.bcryptCost);
    try {
      return await withTransaction(pool, async (client) => {
        const id = crypto.randomUUID();
        const u = await client.query(
          'INSERT INTO users (id, email, password_hash) VALUES ($1, $2, $3) RETURNING id, email',
          [id, email, passwordHash]
        );
        await client.query(
          'UPDATE conversation_requests SET recipient_id = $1 WHERE recipient_email = $2 AND recipient_id IS NULL',
          [id, email]
        );
        const session = await sessions.createSession(client, id);
        return { user: u.rows[0], ...session };
      });
    } catch (err) {
      if (err.code === '23505') return null;
      throw err;
    }
  }

  /** Returns the session for valid credentials, or null. Unknown accounts still run one bcrypt comparison. */
  async function login(email, password) {
    const r = await pool.query('SELECT id, email, password_hash FROM users WHERE lower(email) = $1', [email]);
    const row = r.rows[0];
    // bcrypt reads only 72 bytes. Registration refuses longer passwords, so a longer one can never be right.
    const tooLong = Buffer.byteLength(password, 'utf8') > 72;
    const ok = await verifyPassword(password, row && !tooLong ? row.password_hash : null, config.bcryptCost);
    if (!row || !ok) return null;
    const session = await withTransaction(pool, (client) => sessions.createSession(client, row.id));
    return { user: { id: row.id, email: row.email }, ...session };
  }

  async function findById(id) {
    const r = await pool.query('SELECT id, email FROM users WHERE id = $1', [id]);
    return r.rows[0] || null;
  }

  return { register, login, findById };
}

module.exports = { createAccountService };
