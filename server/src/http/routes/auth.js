'use strict';

const express = require('express');
const rateLimit = require('express-rate-limit');
const { validate } = require('../../validation');
const { asyncHandler } = require('../middleware');
const { signAccessToken, verifyAccessToken, bearerFrom } = require('../../auth/tokens');

function authRouter({ config, schemas, accounts, sessions, gateway, requireAuth }) {
  const router = express.Router();
  const common = { windowMs: config.limits.authWindowMs, standardHeaders: 'draft-7', legacyHeaders: false, message: { ok: false, error: 'rate_limited' } };
  // Separate budgets: failed sign-in attempts cannot use up the ability to refresh or end a session.
  const loginLimiter = rateLimit({ ...common, limit: config.limits.authMax, skipSuccessfulRequests: true });
  const registerLimiter = rateLimit({ ...common, limit: config.limits.authMax });
  const sessionLimiter = rateLimit({ ...common, limit: config.limits.sessionMax });

  function tokens(userId, sessionId, refreshToken) {
    return {
      accessToken: signAccessToken(config, { userId, sessionId }),
      accessTokenExpiresIn: config.jwt.accessTtlSeconds,
      refreshToken,
    };
  }

  router.post('/register', registerLimiter, validate(schemas.register), asyncHandler(async (req, res) => {
    const { email, password } = req.valid.body;
    const result = await accounts.register(email, password);
    // Registration has to say when an address is taken. This is rate limited. See docs/security.md.
    if (!result) return res.status(409).json({ ok: false, error: 'email_unavailable' });
    return res.status(201).json({
      ok: true,
      user: result.user,
      ...tokens(result.user.id, result.sessionId, result.refreshToken),
    });
  }));

  router.post('/login', loginLimiter, validate(schemas.login), asyncHandler(async (req, res) => {
    const { email, password } = req.valid.body;
    const result = await accounts.login(email, password);
    if (!result) return res.status(401).json({ ok: false, error: 'invalid_credentials' });
    return res.json({ ok: true, user: result.user, ...tokens(result.user.id, result.sessionId, result.refreshToken) });
  }));

  router.post('/refresh', sessionLimiter, validate(schemas.refresh), asyncHandler(async (req, res) => {
    const result = await sessions.rotate(req.valid.body.refreshToken);
    if (!result.ok) {
      if (result.reason === 'replay') gateway.disconnectSession(result.sessionId, 'session_revoked');
      return res.status(401).json({ ok: false, error: 'invalid_refresh_token' });
    }
    return res.json({ ok: true, ...tokens(result.userId, result.sessionId, result.refreshToken) });
  }));

  /**
   * Ends the current session. Accepts the access token (even if expired, the signature is still verified)
   * or the refresh token. Revokes the session's refresh tokens and disconnects its sockets.
   */
  router.post('/logout', sessionLimiter, validate(schemas.logout), asyncHandler(async (req, res) => {
    let sessionId = null;
    const bearer = bearerFrom(req.headers.authorization);
    if (bearer) {
      try {
        sessionId = verifyAccessToken(config, bearer, { ignoreExpiration: true }).sessionId;
      } catch (_err) {
        sessionId = null;
      }
    }
    if (!sessionId && req.valid.body.refreshToken) {
      sessionId = await sessions.sessionForRefreshToken(req.valid.body.refreshToken);
    }
    if (!sessionId) return res.status(401).json({ ok: false, error: 'unauthorized' });
    await sessions.revoke(sessionId, 'logout');
    gateway.disconnectSession(sessionId, 'session_revoked');
    return res.json({ ok: true });
  }));

  router.post('/logout-all', requireAuth, asyncHandler(async (req, res) => {
    const revoked = await sessions.revokeAllForUser(req.auth.userId);
    for (const id of revoked) gateway.disconnectSession(id, 'session_revoked');
    return res.json({ ok: true, revoked_sessions: revoked.length });
  }));

  router.get('/session', requireAuth, asyncHandler(async (req, res) => {
    const user = await accounts.findById(req.auth.userId);
    return res.json({ ok: true, user, session: { id: req.auth.sessionId } });
  }));

  return router;
}

module.exports = { authRouter };
