'use strict';

const express = require('express');
const { validate } = require('../../validation');
const { asyncHandler } = require('../middleware');

function conversationsRouter({ schemas, conversations, messages, gateway, requireAuth, logger }) {
  const router = express.Router();
  router.use(requireAuth);

  router.get('/', asyncHandler(async (req, res) => {
    return res.json({ ok: true, conversations: await conversations.listForUser(req.auth.userId) });
  }));

  // Non-members and unknown conversations get the same 404.
  async function memberOr404(req, res) {
    if (await conversations.isMember(req.valid.params.id, req.auth.userId)) return true;
    res.status(404).json({ ok: false, error: 'not_found' });
    return false;
  }

  router.get('/:id/messages', validate(schemas.idParam, 'params'), validate(schemas.listMessages, 'query'),
    asyncHandler(async (req, res) => {
      if (!(await memberOr404(req, res))) return undefined;
      const id = req.valid.params.id;
      const { after_seq: afterSeq, before_seq: beforeSeq, limit } = req.valid.query;
      const page = await messages.list(id, { afterSeq, beforeSeq, limit }, req.auth.userId);
      const fromOthers = page.messages.filter((m) => m.sender_id !== req.auth.userId).map((m) => m.id);
      const marked = await messages.markDelivered(id, req.auth.userId, fromOthers);
      gateway.publishDelivered(id, req.auth.userId, marked).catch((err) => logger.warn('realtime_publish_failed', { code: err && err.code }));
      return res.json({ ok: true, ...page });
    }));

  router.post('/:id/messages', validate(schemas.idParam, 'params'), validate(schemas.sendMessage),
    asyncHandler(async (req, res) => {
      const result = await messages.send({
        conversationId: req.valid.params.id,
        userId: req.auth.userId,
        clientMessageId: req.valid.body.client_message_id,
        text: req.valid.body.text,
      });
      if (result.status === 'not_found') return res.status(404).json({ ok: false, error: 'not_found' });
      if (result.status === 'conflict') return res.status(409).json({ ok: false, error: 'client_message_id_conflict' });
      if (result.status === 'created') {
        // The transaction has committed. Delivery failures do not undo the stored message.
        gateway.publishMessage(result.message).catch((err) => logger.warn('realtime_publish_failed', { code: err && err.code }));
      }
      return res.status(result.status === 'created' ? 201 : 200).json({
        ok: true,
        duplicate: result.status === 'duplicate',
        message: result.message,
      });
    }));

  return router;
}

module.exports = { conversationsRouter };
