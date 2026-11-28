'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { startHarness } = require('./helpers/harness');
const { redact } = require('../src/logger');

let h;
test.before(async () => {
  h = await startHarness();
});
test.after(async () => {
  await h.close();
});

test('health endpoints disclose no details', async () => {
  const live = await h.api('GET', '/health/live');
  const ready = await h.api('GET', '/health/ready');
  assert.deepEqual(live.body, { status: 'ok' });
  assert.deepEqual(ready.body, { status: 'ready' });
});

test('the service describes itself accurately', async () => {
  const root = await h.api('GET', '/');
  assert.equal(root.body.endToEndEncryption, false);
  assert.match(root.body.messageStorage, /plain text/);
  assert.doesNotMatch(root.text, /aiIntegration|encrypted|untraceable|anonymous/i);
});

test('removed and unknown routes return 404', async () => {
  for (const path of ['/api/users/test-db', '/api/v2/users/test-db', '/health', '/api/docs', '/api/nothing']) {
    assert.equal((await h.api('GET', path)).status, 404, path);
  }
});

test('malformed and oversized bodies get generic errors', async () => {
  const bad = await h.api('POST', '/api/auth/login', { body: '{"email": ', headers: { 'content-type': 'application/json' } });
  assert.equal(bad.status, 400);
  assert.deepEqual(bad.body, { ok: false, error: 'invalid_json' });
  const big = await h.api('POST', '/api/auth/login', { body: { email: 'a@example.test', password: 'x'.repeat(40_000) } });
  assert.equal(big.status, 413);
  assert.doesNotMatch(bad.text + big.text, /at JSON|SyntaxError|node_modules|stack/);
});

test('security headers are set and the framework is not advertised', async () => {
  const r = await h.api('GET', '/health/live');
  assert.equal(r.headers.get('x-powered-by'), null);
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  assert.ok(r.headers.get('content-security-policy'));
});

test('CORS allows configured origins only', async () => {
  const allowed = await h.api('GET', '/health/live', { headers: { origin: 'http://localhost:8081' } });
  assert.equal(allowed.headers.get('access-control-allow-origin'), 'http://localhost:8081');
  const denied = await h.api('GET', '/health/live', { headers: { origin: 'https://evil.example' } });
  assert.equal(denied.headers.get('access-control-allow-origin'), null);
});

test('SQL-shaped input is treated as data', async () => {
  const payload = "x' OR '1'='1";
  const login = await h.api('POST', '/api/auth/login', { body: { email: `a${payload}@example.test`, password: payload } });
  assert.ok([400, 401].includes(login.status));
  const { a, conversationId } = await h.connectedPair();
  const text = "'; DELETE FROM users; --";
  assert.equal((await h.sendMessage(a, conversationId, text)).status, 201);
  assert.ok((await h.pool.query('SELECT count(*)::int AS n FROM users')).rows[0].n >= 2);
});

test('the logger redacts credentials and message content', () => {
  const out = redact({ password: 'p', refreshToken: 't', authorization: 'Bearer x', text: 'hello', email: 'e@example.test', code: '23505' });
  assert.deepEqual(out, { password: '[redacted]', refreshToken: '[redacted]', authorization: '[redacted]', text: '[redacted]', email: '[redacted]', code: '23505' });
});

test('the server binds to loopback by default', () => {
  const { loadConfig } = require('../src/config');
  assert.equal(loadConfig({ DATABASE_URL: 'postgresql://x@127.0.0.1/x', JWT_SECRET: 'k'.repeat(40) }).host, '127.0.0.1');
});
