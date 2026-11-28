'use strict';

/**
 * Runtime configuration. Secrets have no fallback values, and invalid settings stop the process at startup.
 */

const PLACEHOLDER_SECRETS = new Set(['change-me', 'changeme', 'secret', 'replace-with-a-long-random-secret']);
const MIN_SECRET_LENGTH = 32;
const DEFAULT_ORIGINS = ['http://localhost:8081', 'http://127.0.0.1:8081', 'http://localhost:19006'];

function int(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isInteger(n)) throw new Error(`Expected an integer, got "${value}"`);
  return n;
}

function parseOrigins(raw) {
  if (!raw || !String(raw).trim()) return DEFAULT_ORIGINS;
  return String(raw)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function isPlainObject(v) {
  return v && typeof v === 'object' && !Array.isArray(v);
}

function merge(base, extra) {
  const out = { ...base };
  for (const [k, v] of Object.entries(extra || {})) {
    out[k] = isPlainObject(v) && isPlainObject(base[k]) ? merge(base[k], v) : v;
  }
  return out;
}

function loadConfig(env = process.env, overrides = {}) {
  const base = {
    env: env.NODE_ENV || 'development',
    host: env.HOST || '127.0.0.1',
    port: int(env.PORT, 3001),
    databaseUrl: env.DATABASE_URL,
    corsOrigins: parseOrigins(env.CORS_ORIGIN),
    jwt: {
      secret: env.JWT_SECRET,
      algorithm: 'HS256',
      issuer: 'link-realtime-messaging',
      audience: 'link-api',
      accessTtlSeconds: int(env.ACCESS_TOKEN_TTL_SECONDS, 900),
    },
    sessionTtlDays: int(env.SESSION_TTL_DAYS, 30),
    bcryptCost: int(env.BCRYPT_COST, 12),
    limits: {
      jsonBody: '16kb',
      authWindowMs: 10 * 60 * 1000,
      authMax: int(env.AUTH_RATE_LIMIT, 20),
      sessionMax: int(env.SESSION_RATE_LIMIT, 300),
      apiWindowMs: 15 * 60 * 1000,
      apiMax: int(env.API_RATE_LIMIT, 1000),
      requestWindowMs: 60 * 60 * 1000,
      requestMax: 20,
      maxPendingOutgoing: 50,
      socketWindowMs: 10 * 1000,
      socketMax: 40,
      socketBufferBytes: 16 * 1024,
    },
    messageMaxChars: 2000,
  };
  const config = merge(base, overrides);
  validateConfig(config);
  return Object.freeze(config);
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

function isLoopbackHost(host) {
  return LOOPBACK_HOSTS.has(host) || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

function validateConfig(c) {
  if (!isLoopbackHost(c.host)) {
    throw new Error(
      `Refusing to start: HOST must be a loopback address (127.0.0.1, ::1 or localhost), got "${c.host}". ` +
        'This local edition is not meant to be reachable from other machines.'
    );
  }
  if (!c.databaseUrl) throw new Error('Refusing to start: DATABASE_URL is required.');
  const s = c.jwt.secret;
  if (!s || typeof s !== 'string' || !s.trim()) {
    throw new Error('Refusing to start: JWT_SECRET is required (run `npm run setup:env`).');
  }
  if (PLACEHOLDER_SECRETS.has(s.trim())) throw new Error('Refusing to start: JWT_SECRET is a placeholder value.');
  if (s.length < MIN_SECRET_LENGTH) {
    throw new Error(`Refusing to start: JWT_SECRET must be at least ${MIN_SECRET_LENGTH} characters.`);
  }
  if (c.jwt.algorithm !== 'HS256') throw new Error('Refusing to start: only HS256 is supported.');
  if (c.corsOrigins.includes('*')) throw new Error('Refusing to start: a wildcard CORS origin is not allowed.');
  if (!(c.port >= 0 && c.port <= 65535)) throw new Error('Refusing to start: PORT must be between 0 and 65535.');
  if (!(c.jwt.accessTtlSeconds >= 1 && c.jwt.accessTtlSeconds <= 3600)) {
    throw new Error('Refusing to start: ACCESS_TOKEN_TTL_SECONDS must be between 1 and 3600.');
  }
  if (!(c.sessionTtlDays >= 1 && c.sessionTtlDays <= 90)) {
    throw new Error('Refusing to start: SESSION_TTL_DAYS must be between 1 and 90.');
  }
  const minCost = c.env === 'test' ? 4 : 10;
  if (!(c.bcryptCost >= minCost && c.bcryptCost <= 15)) {
    throw new Error(`Refusing to start: BCRYPT_COST must be between ${minCost} and 15.`);
  }
}

module.exports = { loadConfig, isLoopbackHost, MIN_SECRET_LENGTH };
