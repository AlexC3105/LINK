'use strict';

// Local boundaries and integrity checks: receipts, rate limits, Host validation, binding, database commands.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { startHarness } = require('./helpers/harness');
const { createTestDatabase, adminUrl } = require('./helpers/database');
const { loadConfig } = require('../src/config');

let h;
test.before(async () => {
  h = await startHarness();
});
test.after(async () => {
  await h.close();
});

function rawRequest(base, { method = 'GET', path: p = '/health/live', host, headers = {}, body } = {}) {
  const u = new URL(base);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: u.hostname, port: u.port, method, path: p, headers: { ...(host !== undefined ? { host } : {}), ...headers } }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

test('read receipts cannot point past the last message', async () => {
  const { a, b, conversationId } = await h.connectedPair();
  const sent = (await h.sendMessage(a, conversationId, 'one')).body.message;
  const sb = await h.connect(b.accessToken);
  const sa = await h.connect(a.accessToken);
  for (const s of [sa, sb]) await h.emitAck(s, 'conversation:join', { conversationId });
  const forged = h.nextEvent(sa, 'message:read', { timeoutMs: 600 });
  for (const upToSeq of [Number.MAX_SAFE_INTEGER, sent.seq + 1]) {
    assert.deepEqual(await h.emitAck(sb, 'conversation:read', { conversationId, upToSeq }), { ok: false, error: 'invalid_request' });
  }
  assert.equal(await forged, null, 'nothing broadcast for a rejected position');
  const later = (await h.sendMessage(a, conversationId, 'two')).body.message;
  const st = await h.pool.query('SELECT read_at FROM message_status WHERE message_id = $1', [later.id]);
  assert.ok(!st.rows[0] || st.rows[0].read_at === null, 'a future message is not read');
  // Positive control: a real position is accepted and broadcast.
  const ok = h.nextEvent(sa, 'message:read');
  assert.equal((await h.emitAck(sb, 'conversation:read', { conversationId, upToSeq: later.seq })).ok, true);
  assert.equal((await ok).up_to_seq, later.seq);
});

test('failed logins do not use up refresh or logout', async () => {
  const limited = await startHarness({ config: { limits: { authMax: 5, sessionMax: 100 } } });
  try {
    const u = await limited.register('limits');
    const statuses = [];
    for (let i = 0; i < 8; i++) statuses.push((await limited.api('POST', '/api/auth/login', { body: { email: u.email, password: 'Wrong-Pass-123' } })).status);
    assert.deepEqual(statuses.slice(-2), [429, 429], 'failed logins are limited');
    const r = await limited.api('POST', '/api/auth/refresh', { body: { refreshToken: u.refreshToken } });
    assert.equal(r.status, 200, 'refresh still possible');
    assert.equal((await limited.api('POST', '/api/auth/logout', { token: r.body.accessToken, body: {} })).status, 200, 'logout still possible');
    const blocked = await limited.api('POST', '/api/auth/login', { body: { email: u.email, password: 'Wrong-Pass-123' } });
    assert.ok(blocked.headers.get('ratelimit') || blocked.headers.get('ratelimit-policy'), 'rate limit headers present');
  } finally {
    await limited.close();
  }
  const sess = await startHarness({ config: { limits: { sessionMax: 3 } } });
  try {
    const u = await sess.register('sess');
    const codes = [];
    for (let i = 0; i < 5; i++) codes.push((await sess.api('POST', '/api/auth/refresh', { body: { refreshToken: 'x'.repeat(40) } })).status);
    assert.deepEqual(codes, [401, 401, 401, 429, 429], 'refresh abuse is still limited');
    assert.ok(u.accessToken);
  } finally {
    await sess.close();
  }
});

test('successful logins do not count against the failed-login limit', async () => {
  const limited = await startHarness({ config: { limits: { authMax: 3 } } });
  try {
    const u = await limited.register('ok');
    const codes = [];
    for (let i = 0; i < 6; i++) codes.push((await limited.api('POST', '/api/auth/login', { body: { email: u.email, password: limited.PASSWORD } })).status);
    assert.deepEqual(codes, [200, 200, 200, 200, 200, 200]);
  } finally {
    await limited.close();
  }
});

test('requests addressed to a non-loopback host name are refused (DNS rebinding)', async () => {
  for (const host of ['rebind.attacker.test', 'rebind.attacker.test:3001', 'evil.example', '192.168.1.10:3001', 'localhost.attacker.test']) {
    const r = await rawRequest(h.base, { host, path: '/health/live' });
    assert.equal(r.status, 403, `host "${host}"`);
    assert.match(r.body, /host_not_allowed/);
  }
  const reg = await rawRequest(h.base, {
    method: 'POST',
    path: '/api/auth/register',
    host: 'rebind.attacker.test:3001',
    headers: { 'content-type': 'application/json', origin: 'http://rebind.attacker.test:3001' },
    body: JSON.stringify({ email: 'rebind@example.test', password: 'Synthetic-Pass-123' }),
  });
  assert.equal(reg.status, 403);
  assert.equal((await h.pool.query("SELECT count(*)::int AS n FROM users WHERE email = 'rebind@example.test'")).rows[0].n, 0);
  // Positive controls.
  const port = new URL(h.base).port;
  for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]) {
    assert.equal((await rawRequest(h.base, { host })).status, 200, `host ${host}`);
  }
});

test('the Socket.IO handshake refuses a non-loopback host name', async () => {
  const port = new URL(h.base).port;
  const bad = await rawRequest(h.base, { path: '/socket.io/?EIO=4&transport=polling', host: 'rebind.attacker.test' });
  const good = await rawRequest(h.base, { path: '/socket.io/?EIO=4&transport=polling', host: `127.0.0.1:${port}` });
  assert.notEqual(bad.status, 200);
  assert.equal(good.status, 200);
});

test('the server refuses to bind to a non-loopback address', () => {
  const base = { DATABASE_URL: 'postgresql://x@127.0.0.1/x', JWT_SECRET: 'k'.repeat(40) };
  for (const HOST of ['0.0.0.0', '192.168.1.10', '::', 'example.test']) {
    assert.throws(() => loadConfig({ ...base, HOST }), /loopback/, HOST);
  }
  for (const HOST of ['127.0.0.1', '127.0.0.2', 'localhost', '::1']) assert.equal(loadConfig({ ...base, HOST }).host, HOST);
});

test('database commands show the target, refuse ambiguous or unrelated targets, and guard rollback', async () => {
  const db = await createTestDatabase({ migrate: false });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'link-db-cmd-'));
  const serverDir = path.resolve(__dirname, '..');
  try {
    const url = db.url;
    const secret = new URL(url).password;
    // Nothing that could carry a credential may be printed: no password (when the URL has one) and no connection
    // URL with user information. CI uses a passwordless trust-auth service, so both checks are needed.
    const leaks = (out) => (secret !== '' && out.includes(secret)) || /postgres(ql)?:\/\/[^\s]*@/.test(out);
    // A scratch server root, so the real server/.env.local (if any) is never read or changed.
    const scratch = path.join(dir, 'server');
    fs.mkdirSync(path.join(scratch, 'scripts'), { recursive: true });
    fs.copyFileSync(path.join(serverDir, 'scripts/db.js'), path.join(scratch, 'scripts/db.js'));
    fs.symlinkSync(path.join(serverDir, 'node_modules'), path.join(scratch, 'node_modules'));
    fs.symlinkSync(path.join(serverDir, 'migrations'), path.join(scratch, 'migrations'));
    const cmd = (args, env) => spawnSync(process.execPath, [path.join(scratch, 'scripts/db.js'), ...args], { cwd: scratch, env: { PATH: process.env.PATH, ...env }, encoding: 'utf8' });

    const m = cmd(['migrate'], { DATABASE_URL: url });
    assert.equal(m.status, 0, m.stderr);
    assert.match(m.stdout, new RegExp(`target 127\\.0\\.0\\.1:\\d+/${db.name}`));
    assert.equal(leaks(m.stdout + m.stderr), false, 'no password or credential URL printed');

    const noFlag = cmd(['rollback'], { DATABASE_URL: url });
    assert.notEqual(noFlag.status, 0);
    assert.match(noFlag.stderr, /--yes/);
    assert.equal((await db.knex.raw("SELECT count(*)::int AS n FROM pg_tables WHERE schemaname = 'public' AND tablename = 'users'")).rows[0].n, 1, 'nothing removed');

    const other = new URL(adminUrl());
    other.pathname = '/postgres';
    const unrelated = cmd(['migrate'], { DATABASE_URL: other.toString() });
    assert.notEqual(unrelated.status, 0);
    assert.match(unrelated.stderr, /only migrates databases whose name starts with "link_"/);

    fs.writeFileSync(path.join(scratch, '.env.local'), `DATABASE_URL=${url}\n`, { mode: 0o600 });
    const conflict = cmd(['rollback', '--yes'], { DATABASE_URL: other.toString().replace('/postgres', '/link_elsewhere') });
    assert.notEqual(conflict.status, 0);
    assert.match(conflict.stderr, /differs from \.env\.local/);
    assert.equal(leaks(conflict.stdout + conflict.stderr), false, 'no password or credential URL printed');

    const ok = cmd(['rollback', '--yes'], {});
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /rolled back 10 migrations/);
  } finally {
    await db.drop();
  }
});

test('unpaired surrogates are refused instead of being altered', async () => {
  const { a, conversationId } = await h.connectedPair();
  const r = await h.sendMessage(a, conversationId, 'broken \ud800 text');
  assert.equal(r.status, 400);
  assert.equal((await h.sendMessage(a, conversationId, 'paired 😀 text')).status, 201);
});

test('login refuses passwords longer than bcrypt reads', async () => {
  const email = `b72-${crypto.randomBytes(3).toString('hex')}@example.test`;
  const p72 = 'a'.repeat(72);
  assert.equal((await h.api('POST', '/api/auth/register', { body: { email, password: p72 } })).status, 201);
  assert.equal((await h.api('POST', '/api/auth/login', { body: { email, password: p72 + 'WRONG-SUFFIX' } })).status, 401);
  assert.equal((await h.api('POST', '/api/auth/login', { body: { email, password: p72 } })).status, 200);
});

test('client errors from the HTTP layer keep their status', async () => {
  const u = await h.register('uri');
  const bad = await rawRequest(h.base, { path: '/api/conversations/%E0%A4%A/messages', host: new URL(h.base).host, headers: { authorization: `Bearer ${u.accessToken}` } });
  assert.equal(bad.status, 400, `malformed URI status ${bad.status}`);
  const enc = await rawRequest(h.base, {
    method: 'POST',
    path: '/api/auth/login',
    host: new URL(h.base).host,
    headers: { 'content-type': 'application/json', 'content-encoding': 'x-foo' },
    body: '{}',
  });
  assert.equal(enc.status, 415);
  assert.doesNotMatch(bad.body + enc.body, /stack|at |node_modules/);
});

test('conversation:leave is rate limited like other socket events', async () => {
  const s = await startHarness({ config: { limits: { socketMax: 3 } } });
  try {
    const u = await s.register('leave');
    const sock = await s.connect(u.accessToken);
    const replies = [];
    for (let i = 0; i < 5; i++) replies.push((await s.emitAck(sock, 'conversation:leave', { conversationId: crypto.randomUUID() })).error || 'ok');
    assert.deepEqual(replies, ['ok', 'ok', 'ok', 'rate_limited', 'rate_limited']);
  } finally {
    await s.close();
  }
});
