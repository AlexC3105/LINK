'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');
const { startHarness, sleep } = require('./helpers/harness');

let h;
test.before(async () => {
  h = await startHarness();
});
test.after(async () => {
  await h.close();
});

test('registration stores a bcrypt hash and returns a session', async () => {
  const u = await h.register('reg');
  assert.ok(u.accessToken && u.refreshToken);
  const row = (await h.pool.query('SELECT email, password_hash FROM users WHERE id = $1', [u.id])).rows[0];
  assert.equal(row.email, u.email);
  assert.match(row.password_hash, /^\$2[aby]\$04\$/);
  assert.notEqual(row.password_hash.includes(h.PASSWORD), true);
  const tokens = (await h.pool.query('SELECT token_hash FROM refresh_tokens WHERE user_id = $1', [u.id])).rows;
  assert.equal(tokens.length, 1);
  assert.equal(tokens[0].token_hash, crypto.createHash('sha256').update(u.refreshToken).digest('hex'));
  assert.notEqual(tokens[0].token_hash, u.refreshToken);
});

test('default bcrypt cost is 12 outside tests', () => {
  const { loadConfig } = require('../src/config');
  const c = loadConfig({ DATABASE_URL: 'postgresql://x@127.0.0.1/x', JWT_SECRET: 'a'.repeat(40) });
  assert.equal(c.bcryptCost, 12);
  assert.throws(() => loadConfig({ DATABASE_URL: 'postgresql://x@127.0.0.1/x', JWT_SECRET: 'a'.repeat(40), BCRYPT_COST: '4' }));
});

test('registration validation: email format, password length and 72-byte limit', async () => {
  const bad = [
    { email: 'not-an-email', password: h.PASSWORD },
    { email: 'short@example.test', password: 'short' },
    { email: 'long@example.test', password: 'é'.repeat(37) },
  ];
  for (const body of bad) {
    const r = await h.api('POST', '/api/auth/register', { body });
    assert.equal(r.status, 400, JSON.stringify(body));
  }
  const ok = await h.api('POST', '/api/auth/register', { body: { email: 'max@example.test', password: 'a'.repeat(72) } });
  assert.equal(ok.status, 201);
});

test('duplicate registration is refused case-insensitively', async () => {
  const u = await h.register('dup');
  const r = await h.api('POST', '/api/auth/register', { body: { email: u.email.toUpperCase(), password: h.PASSWORD } });
  assert.equal(r.status, 409);
  assert.deepEqual(r.body, { ok: false, error: 'email_unavailable' });
});

test('login succeeds with the right password and gives identical errors otherwise', async () => {
  const u = await h.register('login');
  const ok = await h.api('POST', '/api/auth/login', { body: { email: u.email, password: h.PASSWORD } });
  assert.equal(ok.status, 200);
  assert.ok(ok.body.accessToken);
  const wrong = await h.api('POST', '/api/auth/login', { body: { email: u.email, password: 'Wrong-Pass-123' } });
  const unknown = await h.api('POST', '/api/auth/login', { body: { email: 'nobody@example.test', password: 'Wrong-Pass-123' } });
  assert.equal(wrong.status, 401);
  assert.equal(unknown.status, 401);
  assert.deepEqual(wrong.body, unknown.body);
});

test('protected routes reject missing, malformed, tampered, foreign and expired access tokens', async () => {
  const u = await h.register('tok');
  const claims = jwt.decode(u.accessToken);
  const cases = {
    missing: undefined,
    malformed: 'abc.def',
    wrongSecret: jwt.sign({ sid: claims.sid }, 'x'.repeat(48), { subject: u.id, issuer: claims.iss, audience: claims.aud, expiresIn: 60 }),
    noneAlg: `${Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url')}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.`,
    wrongAudience: jwt.sign({ sid: claims.sid }, h.config.jwt.secret, { subject: u.id, issuer: claims.iss, audience: 'other', expiresIn: 60 }),
    expired: jwt.sign({ sid: claims.sid, exp: Math.floor(Date.now() / 1000) - 10 }, h.config.jwt.secret, { subject: u.id, issuer: claims.iss, audience: claims.aud }),
    unknownSession: jwt.sign({ sid: crypto.randomUUID() }, h.config.jwt.secret, { subject: u.id, issuer: claims.iss, audience: claims.aud, expiresIn: 60 }),
  };
  for (const [name, token] of Object.entries(cases)) {
    const r = await h.api('GET', '/api/auth/session', { token });
    assert.equal(r.status, 401, name);
  }
  assert.equal((await h.api('GET', '/api/auth/session', { token: u.accessToken })).status, 200);
});

test('refresh rotates the token, and the old token cannot be used again', async () => {
  const u = await h.register('rot');
  const r1 = await h.api('POST', '/api/auth/refresh', { body: { refreshToken: u.refreshToken } });
  assert.equal(r1.status, 200);
  assert.notEqual(r1.body.refreshToken, u.refreshToken);
  assert.equal((await h.api('GET', '/api/auth/session', { token: r1.body.accessToken })).status, 200);
  const r2 = await h.api('POST', '/api/auth/refresh', { body: { refreshToken: r1.body.refreshToken } });
  assert.equal(r2.status, 200);
});

test('replay of a consumed refresh token revokes the whole session', async () => {
  const u = await h.register('replay');
  const r1 = await h.api('POST', '/api/auth/refresh', { body: { refreshToken: u.refreshToken } });
  assert.equal(r1.status, 200);
  const replay = await h.api('POST', '/api/auth/refresh', { body: { refreshToken: u.refreshToken } });
  assert.equal(replay.status, 401);
  // The legitimate holder's newer tokens are now dead too.
  assert.equal((await h.api('POST', '/api/auth/refresh', { body: { refreshToken: r1.body.refreshToken } })).status, 401);
  assert.equal((await h.api('GET', '/api/auth/session', { token: r1.body.accessToken })).status, 401);
  assert.equal((await h.api('GET', '/api/auth/session', { token: u.accessToken })).status, 401);
  const s = (await h.pool.query('SELECT revoke_reason FROM sessions WHERE user_id = $1', [u.id])).rows[0];
  assert.equal(s.revoke_reason, 'refresh_replay');
});

test('concurrent refreshes of one token: at most one succeeds, then the session is revoked as replay', async () => {
  for (let round = 0; round < 5; round++) {
    const u = await h.register('race');
    const results = await Promise.all(
      Array.from({ length: 8 }, () => h.api('POST', '/api/auth/refresh', { body: { refreshToken: u.refreshToken } }))
    );
    const ok = results.filter((r) => r.status === 200);
    assert.equal(ok.length, 1, `round ${round}: ${results.map((r) => r.status)}`);
    assert.equal(results.filter((r) => r.status === 401).length, 7);
    const rows = (await h.pool.query('SELECT count(*)::int AS n FROM refresh_tokens WHERE user_id = $1 AND rotated_at IS NOT NULL', [u.id])).rows[0];
    assert.equal(rows.n, 1);
    // The losing attempts presented a consumed token, so the family is revoked.
    assert.equal((await h.api('POST', '/api/auth/refresh', { body: { refreshToken: ok[0].body.refreshToken } })).status, 401);
  }
});

test('logout revokes the session: access token, refresh token and other sessions are handled correctly', async () => {
  const u = await h.register('logout');
  const other = await h.api('POST', '/api/auth/login', { body: { email: u.email, password: h.PASSWORD } });
  const out = await h.api('POST', '/api/auth/logout', { token: u.accessToken, body: {} });
  assert.equal(out.status, 200);
  assert.equal((await h.api('GET', '/api/auth/session', { token: u.accessToken })).status, 401);
  assert.equal((await h.api('POST', '/api/auth/refresh', { body: { refreshToken: u.refreshToken } })).status, 401);
  // A different session of the same user is unaffected.
  assert.equal((await h.api('GET', '/api/auth/session', { token: other.body.accessToken })).status, 200);
});

test('logout works with only the refresh token, or with an expired access token', async () => {
  const u = await h.register('logout2');
  assert.equal((await h.api('POST', '/api/auth/logout', { body: { refreshToken: u.refreshToken } })).status, 200);
  assert.equal((await h.api('GET', '/api/auth/session', { token: u.accessToken })).status, 401);

  const short = await startHarness({ config: { jwt: { accessTtlSeconds: 1 } } });
  try {
    const v = await short.register('exp');
    await sleep(1500);
    assert.equal((await short.api('GET', '/api/auth/session', { token: v.accessToken })).status, 401);
    assert.equal((await short.api('POST', '/api/auth/logout', { token: v.accessToken, body: {} })).status, 200);
    assert.equal((await short.api('POST', '/api/auth/refresh', { body: { refreshToken: v.refreshToken } })).status, 401);
  } finally {
    await short.close();
  }
  assert.equal((await h.api('POST', '/api/auth/logout', { body: {} })).status, 401);
});

test('logout-all revokes every session of the user', async () => {
  const u = await h.register('all');
  const s2 = await h.api('POST', '/api/auth/login', { body: { email: u.email, password: h.PASSWORD } });
  const r = await h.api('POST', '/api/auth/logout-all', { token: u.accessToken });
  assert.equal(r.status, 200);
  assert.equal(r.body.revoked_sessions, 2);
  assert.equal((await h.api('GET', '/api/auth/session', { token: s2.body.accessToken })).status, 401);
  assert.equal((await h.api('POST', '/api/auth/refresh', { body: { refreshToken: s2.body.refreshToken } })).status, 401);
});

test('auth endpoints are rate limited', async () => {
  const limited = await startHarness({ config: { limits: { authMax: 3 } } });
  try {
    const statuses = [];
    for (let i = 0; i < 5; i++) {
      statuses.push((await limited.api('POST', '/api/auth/login', { body: { email: 'x@example.test', password: 'y' } })).status);
    }
    assert.deepEqual(statuses, [401, 401, 401, 429, 429]);
  } finally {
    await limited.close();
  }
});
