'use strict';

const { verifyAccessToken, bearerFrom, UUID_RE } = require('../auth/tokens');
const { createPresence } = require('./presence');

const conversationRoom = (id) => `conversation:${id}`;
const userRoom = (id) => `user:${id}`;
const sessionRoom = (id) => `session:${id}`;

/**
 * Socket.IO gateway.
 *
 * Authorization is enforced for the whole life of a connection, not only at the handshake:
 * - Handshake: valid access token and an active session.
 * - Expiry: each socket is disconnected when its access token expires. The client reconnects with a new token.
 * - Revocation: logout, logout-all and refresh-token replay disconnect the session's sockets immediately.
 * - Every client event re-checks expiry, session state and conversation membership.
 * - Every server-initiated event is sent only to sockets whose token is unexpired, whose session is active in
 *   the database and whose user is a current member. Other sockets are removed from the room or disconnected.
 *
 * State is in this process only, so the gateway supports a single server instance.
 */
function createGateway({ io, config, sessions, conversations, messages, logger }) {
  const presence = createPresence();
  function tokenFromHandshake(socket) {
    const auth = socket.handshake.auth && socket.handshake.auth.token;
    if (typeof auth === 'string' && auth) return auth.replace(/^Bearer\s+/i, '');
    return bearerFrom(socket.handshake.headers.authorization);
  }

  io.use(async (socket, next) => {
    try {
      const token = tokenFromHandshake(socket);
      if (!token) return next(new Error('unauthorized'));
      const claims = verifyAccessToken(config, token);
      if (!(await sessions.isActive(claims.sessionId, claims.userId))) return next(new Error('unauthorized'));
      socket.data.auth = claims;
      return next();
    } catch (_err) {
      return next(new Error('unauthorized'));
    }
  });

  function endSocket(socket, reason) {
    try {
      socket.emit('session:ended', { reason });
    } finally {
      socket.disconnect(true);
    }
  }

  function tokenExpired(socket) {
    return socket.data.auth.expiresAtMs <= Date.now();
  }

  /** Re-checks a socket before acting on one of its events. */
  async function stillAuthorized(socket) {
    if (tokenExpired(socket)) {
      endSocket(socket, 'token_expired');
      return false;
    }
    const { sessionId, userId } = socket.data.auth;
    if (!(await sessions.isActive(sessionId, userId))) {
      endSocket(socket, 'session_revoked');
      return false;
    }
    return true;
  }

  /**
   * Sends an event to the sockets in a room that are still authorized. When conversationId is given, the user
   * must also be a current member. Returns the user ids that received it.
   */
  async function emitAuthorized(room, event, payload, { conversationId = null, exceptSocketId = null } = {}) {
    const sockets = await io.in(room).fetchSockets();
    if (!sockets.length) return [];
    const active = await sessions.filterActive([...new Set(sockets.map((s) => s.data.auth.sessionId))]);
    const members = conversationId ? new Set(await conversations.memberIds(conversationId)) : null;
    const delivered = new Set();
    for (const s of sockets) {
      if (s.id === exceptSocketId) continue;
      const { sessionId, userId, expiresAtMs } = s.data.auth;
      if (expiresAtMs <= Date.now()) {
        endSocket(s, 'token_expired');
        continue;
      }
      if (!active.has(sessionId)) {
        endSocket(s, 'session_revoked');
        continue;
      }
      if (members && !members.has(userId)) {
        s.leave(room);
        continue;
      }
      s.emit(event, payload);
      delivered.add(userId);
    }
    return [...delivered];
  }

  async function emitPresence(userId, state) {
    const list = await conversations.listForUser(userId);
    for (const c of list) {
      await emitAuthorized(conversationRoom(c.id), 'presence:update', { user_id: userId, ...state }, {
        conversationId: c.id,
      });
    }
  }

  function rateLimited(socket) {
    const now = Date.now();
    const w = socket.data.window;
    if (now - w.start > config.limits.socketWindowMs) {
      w.start = now;
      w.count = 0;
    }
    w.count += 1;
    return w.count > config.limits.socketMax;
  }

  /** Wraps a conversation-scoped client event with validation, rate limiting and authorization. */
  function on(socket, event, handler) {
    socket.on(event, async (payload, ack) => {
      const reply = typeof ack === 'function' ? ack : () => {};
      try {
        if (rateLimited(socket)) return reply({ ok: false, error: 'rate_limited' });
        const conversationId = payload && payload.conversationId;
        if (typeof conversationId !== 'string' || !UUID_RE.test(conversationId)) {
          return reply({ ok: false, error: 'invalid_request' });
        }
        if (!(await stillAuthorized(socket))) return undefined;
        if (!(await conversations.isMember(conversationId, socket.data.auth.userId))) {
          socket.leave(conversationRoom(conversationId));
          return reply({ ok: false, error: 'not_found' });
        }
        return reply(await handler(conversationId, payload));
      } catch (err) {
        logger.error('socket_event_error', { event, code: err && err.code });
        return reply({ ok: false, error: 'internal_error' });
      }
    });
  }

  io.on('connection', (socket) => {
    const { userId, sessionId, expiresAtMs } = socket.data.auth;
    socket.data.window = { start: Date.now(), count: 0 };
    socket.join(userRoom(userId));
    socket.join(sessionRoom(sessionId));
    const timer = setTimeout(() => endSocket(socket, 'token_expired'), Math.max(0, expiresAtMs - Date.now()));
    timer.unref();
    // A logout that committed between the handshake check and joining the session room would have missed
    // this socket. Check again now that it is reachable by disconnectSession.
    sessions
      .isActive(sessionId, userId)
      .then((active) => {
        if (!active) endSocket(socket, 'session_revoked');
      })
      .catch(() => endSocket(socket, 'session_revoked'));

    if (presence.connect(userId)) {
      emitPresence(userId, { online: true, last_seen_at: null }).catch((err) =>
        logger.error('presence_emit_error', { code: err && err.code })
      );
    }

    on(socket, 'conversation:join', async (conversationId) => {
      socket.join(conversationRoom(conversationId));
      return { ok: true };
    });

    // Leaving only removes this socket from a room, so it needs no membership check. It is rate limited.
    socket.on('conversation:leave', (payload, ack) => {
      const reply = typeof ack === 'function' ? ack : () => {};
      if (rateLimited(socket)) return reply({ ok: false, error: 'rate_limited' });
      const id = payload && payload.conversationId;
      if (typeof id === 'string' && UUID_RE.test(id)) socket.leave(conversationRoom(id));
      return reply({ ok: true });
    });

    const typing = (event) => async (conversationId) => {
      await emitAuthorized(conversationRoom(conversationId), event, { conversation_id: conversationId, user_id: userId }, {
        conversationId,
        exceptSocketId: socket.id,
      });
      return { ok: true };
    };
    on(socket, 'typing:start', typing('typing:start'));
    on(socket, 'typing:stop', typing('typing:stop'));

    on(socket, 'conversation:read', async (conversationId, payload) => {
      const upTo = payload.upToSeq;
      if (!Number.isSafeInteger(upTo) || upTo < 1) return { ok: false, error: 'invalid_request' };
      // Read positions are bounded by messages that exist. A client cannot mark future messages as read.
      if (upTo > (await conversations.lastSeq(conversationId))) return { ok: false, error: 'invalid_request' };
      const marked = await messages.markReadUpTo(conversationId, userId, upTo);
      if (marked > 0) {
        await emitAuthorized(conversationRoom(conversationId), 'message:read', {
          conversation_id: conversationId,
          user_id: userId,
          up_to_seq: upTo,
        }, { conversationId });
      }
      return { ok: true, marked };
    });

    socket.on('disconnect', () => {
      clearTimeout(timer);
      const lastSeen = presence.disconnect(userId);
      if (lastSeen) {
        emitPresence(userId, { online: false, last_seen_at: lastSeen }).catch((err) =>
          logger.error('presence_emit_error', { code: err && err.code })
        );
      }
    });
  });

  /** Called after a message transaction commits. Delivers it and records delivery for recipients online. */
  async function publishMessage(message) {
    const room = conversationRoom(message.conversation_id);
    const receivers = await emitAuthorized(room, 'message:new', message, { conversationId: message.conversation_id });
    const recipients = receivers.filter((id) => id !== message.sender_id);
    for (const recipientId of recipients) {
      const marked = await messages.markDelivered(message.conversation_id, recipientId, [message.id]);
      if (marked.length) {
        await emitAuthorized(room, 'message:delivered', {
          conversation_id: message.conversation_id,
          message_ids: marked,
          user_id: recipientId,
        }, { conversationId: message.conversation_id });
      }
    }
  }

  async function publishDelivered(conversationId, userId, messageIds) {
    if (!messageIds.length) return;
    await emitAuthorized(conversationRoom(conversationId), 'message:delivered', {
      conversation_id: conversationId,
      message_ids: messageIds,
      user_id: userId,
    }, { conversationId });
  }

  function notifyUser(userId, event, payload) {
    return emitAuthorized(userRoom(userId), event, payload);
  }

  function disconnectSession(sessionId, reason) {
    io.in(sessionRoom(sessionId)).emit('session:ended', { reason });
    io.in(sessionRoom(sessionId)).disconnectSockets(true);
  }

  return {
    publishMessage,
    publishDelivered,
    notifyUser,
    disconnectSession,
    presenceOf: (userId) => presence.get(userId),
  };
}

module.exports = { createGateway, conversationRoom };
