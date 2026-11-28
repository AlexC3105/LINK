'use strict';

const express = require('express');
const { validate } = require('../../validation');
const { asyncHandler } = require('../middleware');

function presenceRouter({ schemas, conversations, gateway, requireAuth }) {
  const router = express.Router();
  router.use(requireAuth);

  // Presence is visible to the user and to people who share a conversation with them.
  router.get('/:userId', validate(schemas.userIdParam, 'params'), asyncHandler(async (req, res) => {
    const target = req.valid.params.userId;
    const allowed = target === req.auth.userId || (await conversations.shareConversation(req.auth.userId, target));
    if (!allowed) return res.status(404).json({ ok: false, error: 'not_found' });
    return res.json({ ok: true, presence: { user_id: target, ...gateway.presenceOf(target) } });
  }));

  return router;
}

module.exports = { presenceRouter };
