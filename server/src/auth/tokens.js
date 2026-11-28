'use strict';

const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Signs a short-lived access token bound to a session (claim `sid`). */
function signAccessToken(config, { userId, sessionId }) {
  return jwt.sign({ sid: sessionId }, config.jwt.secret, {
    algorithm: config.jwt.algorithm,
    subject: userId,
    issuer: config.jwt.issuer,
    audience: config.jwt.audience,
    expiresIn: config.jwt.accessTtlSeconds,
    jwtid: crypto.randomUUID(),
  });
}

/**
 * Verifies signature, algorithm, issuer, audience and expiry. Returns { userId, sessionId, expiresAtMs }.
 * Throws on any failure. Session state is checked separately against the database.
 */
function verifyAccessToken(config, token, { ignoreExpiration = false } = {}) {
  const payload = jwt.verify(token, config.jwt.secret, {
    algorithms: [config.jwt.algorithm],
    issuer: config.jwt.issuer,
    audience: config.jwt.audience,
    ignoreExpiration,
  });
  if (!UUID_RE.test(String(payload.sub)) || !UUID_RE.test(String(payload.sid)) || typeof payload.exp !== 'number') {
    throw new Error('malformed token claims');
  }
  return { userId: payload.sub, sessionId: payload.sid, expiresAtMs: payload.exp * 1000 };
}

/** Refresh tokens are 256-bit random values. Only their SHA-256 hash is stored. */
function newRefreshToken() {
  return crypto.randomBytes(32).toString('base64url');
}

function hashToken(raw) {
  return crypto.createHash('sha256').update(String(raw)).digest('hex');
}

function bearerFrom(header) {
  if (typeof header !== 'string') return null;
  const m = /^Bearer ([A-Za-z0-9._~+/=-]+)$/.exec(header.trim());
  return m ? m[1] : null;
}

module.exports = { signAccessToken, verifyAccessToken, newRefreshToken, hashToken, bearerFrom, UUID_RE };
