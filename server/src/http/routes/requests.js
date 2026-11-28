'use strict';

const express = require('express');
const rateLimit = require('express-rate-limit');
const { validate } = require('../../validation');
const { asyncHandler } = require('../middleware');

function requestsRouter({ config, schemas, conversations, accounts, gateway, requireAuth, logger }) {
  const router = express.Router();
  router.use(requireAuth);

  // Bounds how many requests one account can send per hour. The pending total is capped in the service.
  const createLimiter = rateLimit({
    windowMs: config.limits.requestWindowMs,
    limit: config.limits.requestMax,
    keyGenerator: (req) => req.auth.userId,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { ok: false, error: 'rate_limited' },
  });

  router.post('/', createLimiter, validate(schemas.createRequest), asyncHandler(async (req, res) => {
    const me = await accounts.findById(req.auth.userId);
    const email = req.valid.body.email;
    if (email === me.email.toLowerCase()) {
      return res.status(400).json({ ok: false, error: 'invalid_request', details: [{ field: 'email', message: 'cannot request yourself' }] });
    }
    const result = await conversations.createRequest(me, email);
    if (result.limited) return res.status(429).json({ ok: false, error: 'too_many_pending_requests' });
    if (result.notifyRecipientId) {
      gateway.notifyUser(result.notifyRecipientId, 'request:received', { id: result.request.id }).catch((err) => logger.warn('realtime_publish_failed', { code: err && err.code }));
    }
    return res.status(result.created ? 201 : 200).json({ ok: true, request: result.request });
  }));

  router.get('/', validate(schemas.listRequests, 'query'), asyncHandler(async (req, res) => {
    const userId = req.auth.userId;
    const requests = req.valid.query.direction === 'incoming'
      ? await conversations.listIncoming(userId)
      : await conversations.listOutgoing(userId);
    return res.json({ ok: true, requests });
  }));

  router.post('/:id/accept', validate(schemas.idParam, 'params'), asyncHandler(async (req, res) => {
    const result = await conversations.acceptRequest(req.valid.params.id, req.auth.userId);
    if (!result) return res.status(404).json({ ok: false, error: 'not_found' });
    if (result.notPending) return res.status(409).json({ ok: false, error: 'request_not_pending' });
    if (result.created) {
      const payload = { conversation_id: result.conversationId };
      gateway.notifyUser(result.peerId, 'conversation:created', payload).catch((err) => logger.warn('realtime_publish_failed', { code: err && err.code }));
      gateway.notifyUser(req.auth.userId, 'conversation:created', payload).catch((err) => logger.warn('realtime_publish_failed', { code: err && err.code }));
    }
    return res.json({ ok: true, conversation_id: result.conversationId });
  }));

  router.post('/:id/decline', validate(schemas.idParam, 'params'), asyncHandler(async (req, res) => {
    const result = await conversations.declineRequest(req.valid.params.id, req.auth.userId);
    if (!result) return res.status(404).json({ ok: false, error: 'not_found' });
    if (result.notPending) return res.status(409).json({ ok: false, error: 'request_not_pending' });
    return res.json({ ok: true });
  }));

  return router;
}

module.exports = { requestsRouter };
