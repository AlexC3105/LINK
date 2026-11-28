'use strict';

/**
 * Starts the real application against an isolated, migrated PostgreSQL database for one test file.
 * Synthetic accounts only (example.test). Secrets are generated per run and never printed.
 */

const crypto = require('node:crypto');
const { io: ioClient } = require('socket.io-client');
const { createTestDatabase } = require('./database');
const { loadConfig } = require('../../src/config');
const { createLogger } = require('../../src/logger');
const { createPool } = require('../../src/db');
const { createApp } = require('../../src/app');

const PASSWORD = 'Synthetic-Pass-123';

async function startHarness({ config: overrides = {}, databaseUrl } = {}) {
  const db = await createTestDatabase();
  const env = { NODE_ENV: 'test', DATABASE_URL: databaseUrl || db.url, JWT_SECRET: crypto.randomBytes(48).toString('base64url') };
  const config = loadConfig(env, {
    port: 0,
    bcryptCost: 4,
    limits: { authMax: 10_000, sessionMax: 100_000, apiMax: 100_000, requestMax: 10_000 },
    ...overrides,
  });
  const logger = createLogger({ silent: true });
  const pool = createPool(config.databaseUrl, logger);
  const server = createApp({ config, pool, logger });
  await new Promise((resolve) => server.httpServer.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.httpServer.address().port}`;
  const sockets = new Set();
  let counter = 0;

  async function api(method, path, { body, token, headers = {} } = {}) {
    const res = await fetch(base + path, {
      method,
      headers: {
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch (_) {
      json = null;
    }
    return { status: res.status, body: json, text, headers: res.headers };
  }

  async function register(name) {
    counter += 1;
    const email = `${name || 'user'}-${counter}-${crypto.randomBytes(3).toString('hex')}@example.test`;
    const r = await api('POST', '/api/auth/register', { body: { email, password: PASSWORD } });
    if (r.status !== 201) throw new Error(`register failed: ${r.status} ${r.text}`);
    return { ...r.body.user, email, password: PASSWORD, accessToken: r.body.accessToken, refreshToken: r.body.refreshToken };
  }

  /** Creates two accounts with an accepted direct conversation. */
  async function connectedPair() {
    const a = await register('alice');
    const b = await register('bob');
    const req = await api('POST', '/api/conversation-requests', { body: { email: b.email }, token: a.accessToken });
    const acc = await api('POST', `/api/conversation-requests/${req.body.request.id}/accept`, { token: b.accessToken });
    if (acc.status !== 200) throw new Error(`accept failed: ${acc.status} ${acc.text}`);
    return { a, b, conversationId: acc.body.conversation_id };
  }

  function sendMessage(user, conversationId, text, clientMessageId = crypto.randomUUID()) {
    return api('POST', `/api/conversations/${conversationId}/messages`, {
      body: { client_message_id: clientMessageId, text },
      token: user.accessToken,
    });
  }

  /** Opens a socket. Resolves when connected, rejects with the connect error. */
  function connect(token, { origin } = {}) {
    return new Promise((resolve, reject) => {
      const s = ioClient(base, {
        auth: token === undefined ? {} : { token },
        transports: ['websocket'],
        reconnection: false,
        forceNew: true,
        extraHeaders: origin ? { origin } : undefined,
      });
      sockets.add(s);
      s.once('connect', () => resolve(s));
      s.once('connect_error', (err) => reject(err));
    });
  }

  function emitAck(socket, event, payload) {
    return new Promise((resolve) => socket.emit(event, payload, resolve));
  }

  /** Resolves with the next matching event, or null after timeoutMs. */
  function nextEvent(socket, event, { timeoutMs = 2000, filter = () => true } = {}) {
    return new Promise((resolve) => {
      const handler = (payload) => {
        if (!filter(payload)) return;
        clearTimeout(timer);
        socket.off(event, handler);
        resolve(payload);
      };
      const timer = setTimeout(() => {
        socket.off(event, handler);
        resolve(null);
      }, timeoutMs);
      socket.on(event, handler);
    });
  }

  function disconnected(socket, timeoutMs = 3000) {
    return new Promise((resolve) => {
      if (!socket.connected) return resolve(true);
      const timer = setTimeout(() => resolve(false), timeoutMs);
      socket.once('disconnect', () => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  async function close() {
    for (const s of sockets) s.close();
    await server.close();
    await pool.end();
    await db.drop();
  }

  return {
    base, config, pool, db, server, api, register, connectedPair, sendMessage,
    connect, emitAck, nextEvent, disconnected, close, PASSWORD,
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

module.exports = { startHarness, sleep };
