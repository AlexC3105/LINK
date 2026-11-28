'use strict';

const http = require('node:http');
const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const { Server } = require('socket.io');

const { schemas: buildSchemas } = require('./validation');
const { isLoopbackHost } = require('./config');
const { createSessionStore } = require('./auth/sessions');
const { createAccountService } = require('./services/accounts');
const { createConversationService } = require('./services/conversations');
const { createMessageService } = require('./services/messages');
const { createGateway } = require('./realtime/gateway');
const { requireAuth: buildRequireAuth, errorHandler } = require('./http/middleware');
const { authRouter } = require('./http/routes/auth');
const { requestsRouter } = require('./http/routes/requests');
const { conversationsRouter } = require('./http/routes/conversations');
const { presenceRouter } = require('./http/routes/presence');

/**
 * Builds the HTTP server, REST API and Socket.IO gateway around an existing pool.
 * Nothing listens until the caller calls httpServer.listen().
 */
function createApp({ config, pool, logger }) {
  const app = express();
  const httpServer = http.createServer(app);
  const origins = new Set(config.corsOrigins);
  // Only loopback host names are served. A page on another name that resolves to 127.0.0.1 (DNS
  // rebinding) is refused before any route runs, on HTTP and on the Socket.IO handshake.
  const hostAllowed = (hostHeader) => {
    if (typeof hostHeader !== 'string' || !hostHeader) return false;
    const name = hostHeader.trim().toLowerCase().replace(/:\d+$/, '').replace(/^\[(.*)\]$/, '$1');
    return isLoopbackHost(name);
  };
  const io = new Server(httpServer, {
    cors: { origin: config.corsOrigins, methods: ['GET', 'POST'] },
    maxHttpBufferSize: config.limits.socketBufferBytes,
    // Browsers send Origin on WebSocket upgrades, which the CORS option does not check. Clients without an
    // Origin header (native apps, tests) are allowed and still need a valid token.
    allowRequest: (req, callback) => {
      const origin = req.headers.origin;
      callback(null, hostAllowed(req.headers.host) && (!origin || origins.has(origin)));
    },
  });

  const schemas = buildSchemas(config);
  const sessions = createSessionStore({ pool, config });
  const accounts = createAccountService({ pool, config, sessions });
  const conversations = createConversationService({ pool, config });
  const messages = createMessageService({ pool });
  const gateway = createGateway({ io, config, sessions, conversations, messages, logger });
  const requireAuth = buildRequireAuth({ config, sessions });
  const deps = { config, schemas, sessions, accounts, conversations, messages, gateway, requireAuth, logger };

  app.disable('x-powered-by');
  app.set('trust proxy', false);
  app.use((req, res, next) => (hostAllowed(req.headers.host) ? next() : res.status(403).json({ ok: false, error: 'host_not_allowed' })));
  app.use(helmet());
  app.use(cors({ origin: config.corsOrigins, methods: ['GET', 'POST'], allowedHeaders: ['Content-Type', 'Authorization'] }));
  app.use(express.json({ limit: config.limits.jsonBody, strict: true }));

  // Liveness: the process answers. Readiness: the database answers. Neither discloses details.
  app.get('/health/live', (_req, res) => res.json({ status: 'ok' }));
  app.get('/health/ready', async (_req, res) => {
    try {
      await pool.query('SELECT 1');
      return res.json({ status: 'ready' });
    } catch (_err) {
      return res.status(503).json({ status: 'unavailable' });
    }
  });

  app.get('/', (_req, res) =>
    res.json({
      service: 'link-realtime-messaging',
      endToEndEncryption: false,
      messageStorage: 'plain text, readable by the server and its database',
    })
  );

  app.use(
    '/api',
    rateLimit({
      windowMs: config.limits.apiWindowMs,
      limit: config.limits.apiMax,
      standardHeaders: 'draft-7',
      legacyHeaders: false,
      message: { ok: false, error: 'rate_limited' },
    })
  );
  app.use('/api/auth', authRouter(deps));
  app.use('/api/conversation-requests', requestsRouter(deps));
  app.use('/api/conversations', conversationsRouter(deps));
  app.use('/api/presence', presenceRouter(deps));

  app.use((_req, res) => res.status(404).json({ ok: false, error: 'not_found' }));
  app.use(errorHandler(logger));

  async function close() {
    io.disconnectSockets(true);
    await new Promise((resolve) => io.close(() => resolve()));
    if (httpServer.listening) await new Promise((resolve) => httpServer.close(() => resolve()));
  }

  return { app, httpServer, io, gateway, close };
}

module.exports = { createApp };
