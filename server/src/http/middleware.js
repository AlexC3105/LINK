'use strict';

const { verifyAccessToken, bearerFrom } = require('../auth/tokens');
const { isUnavailable } = require('../db');

/** Forwards rejected promises from async route handlers to the error handler. */
const asyncHandler = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

/** Requires a valid access token whose session is still active. Sets req.auth = { userId, sessionId }. */
function requireAuth({ config, sessions }) {
  return asyncHandler(async (req, res, next) => {
    const token = bearerFrom(req.headers.authorization);
    if (!token) return res.status(401).json({ ok: false, error: 'unauthorized' });
    let claims;
    try {
      claims = verifyAccessToken(config, token);
    } catch (_err) {
      return res.status(401).json({ ok: false, error: 'unauthorized' });
    }
    if (!(await sessions.isActive(claims.sessionId, claims.userId))) {
      return res.status(401).json({ ok: false, error: 'unauthorized' });
    }
    req.auth = claims;
    return next();
  });
}

/** Generic error responses. No stack traces, SQL or driver messages reach the client. */
function errorHandler(logger) {
  // eslint-disable-next-line no-unused-vars
  return (err, req, res, next) => {
    if (res.headersSent) return undefined;
    if (err && err.type === 'entity.parse.failed') return res.status(400).json({ ok: false, error: 'invalid_json' });
    if (err && err.type === 'entity.too.large') return res.status(413).json({ ok: false, error: 'payload_too_large' });
    if (err && err.commitUnknown) {
      // COMMIT was sent but the connection broke before PostgreSQL answered. The write may have happened.
      logger.warn('commit_outcome_unknown', { code: err.code });
      return res.status(503).json({ ok: false, error: 'outcome_unknown' });
    }
    // Client errors raised by Express and its parsers (malformed URIs, unsupported encodings) keep their status.
    if (err && Number.isInteger(err.status) && err.status >= 400 && err.status < 500) {
      return res.status(err.status).json({ ok: false, error: 'bad_request' });
    }
    if (isUnavailable(err)) {
      logger.warn('database_unavailable', { code: err.code });
      return res.status(503).json({ ok: false, error: 'service_unavailable' });
    }
    logger.error('request_failed', { method: req.method, path: req.route ? req.route.path : 'unmatched', code: err && err.code });
    return res.status(500).json({ ok: false, error: 'internal_error' });
  };
}

module.exports = { asyncHandler, requireAuth, errorHandler };
