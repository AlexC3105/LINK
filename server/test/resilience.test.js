'use strict';

// Connection failures inside transactions and lock-order races: a broken connection must not stop the
// process, refresh must not deadlock against logout, and reciprocal acceptances must resolve to one conversation.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const net = require('node:net');
const { spawn } = require('node:child_process');
const path = require('node:path');
const { Client } = require('pg');
const { createTestDatabase } = require('./helpers/database');
const { startHarness, sleep } = require('./helpers/harness');

const SERVER = path.resolve(__dirname, '..');
const PASSWORD = 'Synthetic-Pass-123';

/** Runs the real entry point as a child process, so a crash shows up as an exit instead of killing the test. */
async function spawnServer(databaseUrl) {
  const child = spawn(process.execPath, ['src/index.js'], {
    cwd: SERVER,
    env: { PATH: process.env.PATH, NODE_ENV: 'test', DATABASE_URL: databaseUrl, JWT_SECRET: crypto.randomBytes(48).toString('base64url'), PORT: '0', HOST: '127.0.0.1', BCRYPT_COST: '4' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  let exit = null;
  const exited = new Promise((r) => child.on('exit', (code, signal) => r((exit = { code, signal }))));
  while (!/listening/.test(out)) {
    if (exit) throw new Error(`server exited early: ${out}`);
    await sleep(25);
  }
  const base = JSON.parse(out.split('\n').find((l) => l.includes('listening'))).url;
  const api = async (method, p, body, token) => {
    const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body && JSON.stringify(body) });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  return {
    base,
    api,
    output: () => out,
    exited: () => exit,
    async stop() {
      if (!exit) {
        child.kill('SIGTERM');
        await exited;
      }
    },
  };
}

async function pair(srv) {
  const reg = async (n) => (await srv.api('POST', '/api/auth/register', { email: `${n}-${crypto.randomBytes(3).toString('hex')}@example.test`, password: PASSWORD })).body;
  const x = await reg('x');
  const y = await reg('y');
  const rq = await srv.api('POST', '/api/conversation-requests', { email: y.user.email }, x.accessToken);
  return { x, y, requestId: rq.body.request.id };
}

/** Holds a row lock so the app's transaction waits inside it, then terminates the app's connections. */
async function breakConnectionDuring(db, lockSql, lockParams, action) {
  const holder = new Client({ connectionString: db.url });
  await holder.connect();
  await holder.query('BEGIN');
  await holder.query(lockSql, lockParams);
  const pending = action();
  await sleep(300);
  const killer = new Client({ connectionString: db.url });
  await killer.connect();
  const k = await killer.query(
    'SELECT count(pg_terminate_backend(pid))::int AS n FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND pid <> $1',
    [holder.processID]
  );
  await killer.end();
  await holder.query('ROLLBACK');
  await holder.end();
  return { result: await pending, terminated: k.rows[0].n };
}

async function assertAlive(srv) {
  await sleep(1000);
  assert.equal(srv.exited(), null, `server exited: ${srv.output().split('\n').slice(-6).join('\n')}`);
  assert.equal((await fetch(srv.base + '/health/live')).status, 200);
  let ready = 0;
  for (let i = 0; i < 40 && ready !== 200; i++) {
    ready = (await fetch(srv.base + '/health/ready')).status;
    if (ready !== 200) await sleep(100);
  }
  assert.equal(ready, 200, 'database pool recovered');
}

test('a broken connection during message persistence fails that request only, and nothing is stored', async () => {
  const db = await createTestDatabase();
  const srv = await spawnServer(db.url);
  try {
    const { x, y, requestId } = await pair(srv);
    const cid = (await srv.api('POST', `/api/conversation-requests/${requestId}/accept`, null, y.accessToken)).body.conversation_id;
    const clientId = crypto.randomUUID();
    const { result, terminated } = await breakConnectionDuring(db, 'SELECT 1 FROM conversations WHERE id = $1 FOR UPDATE', [cid], () =>
      srv.api('POST', `/api/conversations/${cid}/messages`, { client_message_id: clientId, text: 'during outage' }, x.accessToken)
    );
    assert.ok(terminated >= 1);
    assert.equal(result.status, 503);
    assert.deepEqual(result.body, { ok: false, error: 'service_unavailable' });
    await assertAlive(srv);
    const rows = (await db.knex.raw('SELECT count(*)::int AS n FROM messages')).rows[0].n;
    assert.equal(rows, 0, 'rolled back');
    const retry = await srv.api('POST', `/api/conversations/${cid}/messages`, { client_message_id: clientId, text: 'during outage' }, x.accessToken);
    assert.equal(retry.status, 201);
  } finally {
    await srv.stop();
    await db.drop();
  }
});

test('a broken connection during refresh rotation fails safely, and the old token still works afterwards', async () => {
  const db = await createTestDatabase();
  const srv = await spawnServer(db.url);
  try {
    const { x } = await pair(srv);
    const sid = JSON.parse(Buffer.from(x.accessToken.split('.')[1], 'base64url')).sid;
    const { result } = await breakConnectionDuring(db, 'SELECT 1 FROM sessions WHERE id = $1 FOR UPDATE', [sid], () =>
      srv.api('POST', '/api/auth/refresh', { refreshToken: x.refreshToken })
    );
    assert.equal(result.status, 503);
    await assertAlive(srv);
    const again = await srv.api('POST', '/api/auth/refresh', { refreshToken: x.refreshToken });
    assert.equal(again.status, 200, 'rotation was rolled back, so the token was never consumed');
  } finally {
    await srv.stop();
    await db.drop();
  }
});

test('a broken connection during acceptance leaves the request pending and the server running', async () => {
  const db = await createTestDatabase();
  const srv = await spawnServer(db.url);
  try {
    const { y, requestId } = await pair(srv);
    const { result } = await breakConnectionDuring(db, 'SELECT 1 FROM conversation_requests WHERE id = $1 FOR UPDATE', [requestId], () =>
      srv.api('POST', `/api/conversation-requests/${requestId}/accept`, null, y.accessToken)
    );
    assert.equal(result.status, 503);
    await assertAlive(srv);
    assert.equal((await db.knex.raw('SELECT count(*)::int AS n FROM conversations')).rows[0].n, 0);
    assert.equal((await srv.api('POST', `/api/conversation-requests/${requestId}/accept`, null, y.accessToken)).status, 200);
  } finally {
    await srv.stop();
    await db.drop();
  }
});

test('control: terminating idle connections leaves the server running', async () => {
  const db = await createTestDatabase();
  const srv = await spawnServer(db.url);
  try {
    await pair(srv);
    const killer = new Client({ connectionString: db.url });
    await killer.connect();
    await killer.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()');
    await killer.end();
    await assertAlive(srv);
  } finally {
    await srv.stop();
    await db.drop();
  }
});

/** Proxy that forwards a COMMIT to PostgreSQL and then cuts the app's connection before the answer. */
function commitCuttingProxy(target) {
  const state = { armed: false, cuts: 0 };
  const sockets = new Set();
  const server = net.createServer((client) => {
    const upstream = net.connect(target.port, target.host);
    sockets.add(client).add(upstream);
    let cut = false;
    client.on('data', (chunk) => {
      upstream.write(chunk);
      if (state.armed && chunk.includes(Buffer.from('COMMIT\0'))) {
        // Stop relaying answers at once, so the app never learns whether the COMMIT succeeded.
        state.armed = false;
        state.cuts += 1;
        cut = true;
        client.destroy();
      }
    });
    upstream.on('data', (chunk) => {
      if (!cut && !client.destroyed) client.write(chunk);
    });
    client.on('error', () => {}).on('close', () => upstream.end());
    upstream.on('error', () => client.destroy()).on('close', () => client.destroy());
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () =>
      resolve({
        port: server.address().port,
        state,
        close: () => {
          for (const s of sockets) s.destroy();
          return new Promise((r) => server.close(r));
        },
      })
    )
  );
}

test('a lost COMMIT answer is reported as outcome unknown, emits nothing, and the retry finds the stored message', async () => {
  const db = await createTestDatabase();
  const t = new URL(db.url);
  const proxy = await commitCuttingProxy({ host: t.hostname, port: Number(t.port) });
  const viaProxy = new URL(db.url);
  viaProxy.port = String(proxy.port);
  const h = await startHarness({ databaseUrl: viaProxy.toString() });
  try {
    const { a, b, conversationId } = await h.connectedPair();
    const sb = await h.connect(b.accessToken);
    await h.emitAck(sb, 'conversation:join', { conversationId });
    const event = h.nextEvent(sb, 'message:new', { timeoutMs: 1000 });
    const clientId = crypto.randomUUID();
    proxy.state.armed = true;
    const r = await h.sendMessage(a, conversationId, 'commit answer lost', clientId);
    assert.equal(proxy.state.cuts, 1);
    assert.equal(r.status, 503);
    assert.deepEqual(r.body, { ok: false, error: 'outcome_unknown' });
    assert.equal(await event, null, 'no event without a confirmed commit');
    const retry = await h.sendMessage(a, conversationId, 'commit answer lost', clientId);
    assert.equal(retry.status, 200, 'the commit had happened, so the retry is a duplicate');
    assert.equal(retry.body.duplicate, true);
    const rows = (await db.knex.raw('SELECT count(*)::int AS n FROM messages')).rows[0].n;
    assert.equal(rows, 1);
  } finally {
    await h.close();
    await proxy.close();
    await db.drop();
  }
});

test('refresh racing logout: no deadlock, no 5xx, and a successful logout always wins (60 trials)', async () => {
  const h = await startHarness();
  try {
    const u = await h.register('race');
    const outcomes = {};
    for (let i = 0; i < 60; i++) {
      const s = (await h.api('POST', '/api/auth/login', { body: { email: u.email, password: h.PASSWORD } })).body;
      const [rf, lg] = await Promise.all([
        h.api('POST', '/api/auth/refresh', { body: { refreshToken: s.refreshToken } }),
        h.api('POST', '/api/auth/logout', { token: s.accessToken, body: {} }),
      ]);
      assert.ok(rf.status < 500 && lg.status < 500, `trial ${i}: refresh ${rf.status}, logout ${lg.status}`);
      assert.equal(lg.status, 200);
      if (rf.status === 200) {
        assert.equal((await h.api('POST', '/api/auth/refresh', { body: { refreshToken: rf.body.refreshToken } })).status, 401);
        assert.equal((await h.api('GET', '/api/auth/session', { token: rf.body.accessToken })).status, 401);
      }
      const key = `refresh=${rf.status} logout=${lg.status}`;
      outcomes[key] = (outcomes[key] || 0) + 1;
    }
    console.log('# refresh||logout outcomes', JSON.stringify(outcomes));
  } finally {
    await h.close();
  }
});

test('refresh racing logout-all: no deadlock, no 5xx, and nothing issued during the race survives (40 trials)', async () => {
  const h = await startHarness();
  try {
    const u = await h.register('raceall');
    const outcomes = {};
    for (let i = 0; i < 40; i++) {
      const s = (await h.api('POST', '/api/auth/login', { body: { email: u.email, password: h.PASSWORD } })).body;
      const [rf, lg] = await Promise.all([
        h.api('POST', '/api/auth/refresh', { body: { refreshToken: s.refreshToken } }),
        h.api('POST', '/api/auth/logout-all', { token: s.accessToken }),
      ]);
      assert.ok(rf.status < 500 && lg.status < 500, `trial ${i}: refresh ${rf.status}, logout-all ${lg.status}`);
      if (lg.status === 200 && rf.status === 200) {
        assert.equal((await h.api('POST', '/api/auth/refresh', { body: { refreshToken: rf.body.refreshToken } })).status, 401);
      }
      const active = await h.pool.query('SELECT count(*)::int AS n FROM sessions WHERE user_id = $1 AND revoked_at IS NULL', [u.id]);
      if (lg.status === 200) assert.equal(active.rows[0].n, 0, `trial ${i}: a session survived logout-all`);
      const key = `refresh=${rf.status} logoutAll=${lg.status}`;
      outcomes[key] = (outcomes[key] || 0) + 1;
    }
    console.log('# refresh||logout-all outcomes', JSON.stringify(outcomes));
  } finally {
    await h.close();
  }
});

test('reciprocal acceptances at the same moment both succeed with one conversation (20 trials)', async () => {
  const h = await startHarness();
  try {
    for (let i = 0; i < 20; i++) {
      const a = await h.register('ra');
      const b = await h.register('rb');
      const ab = (await h.api('POST', '/api/conversation-requests', { body: { email: b.email }, token: a.accessToken })).body.request.id;
      const ba = (await h.api('POST', '/api/conversation-requests', { body: { email: a.email }, token: b.accessToken })).body.request.id;
      const [r1, r2] = await Promise.all([
        h.api('POST', `/api/conversation-requests/${ab}/accept`, { token: b.accessToken }),
        h.api('POST', `/api/conversation-requests/${ba}/accept`, { token: a.accessToken }),
      ]);
      assert.deepEqual([r1.status, r2.status], [200, 200], `trial ${i}`);
      assert.equal(r1.body.conversation_id, r2.body.conversation_id);
      const n = (await h.pool.query('SELECT count(*)::int AS n FROM conversation_members WHERE conversation_id = $1', [r1.body.conversation_id])).rows[0].n;
      assert.equal(n, 2);
    }
    // Repeated concurrent acceptance of one request.
    const a = await h.register('dup');
    const b = await h.register('dup');
    const id = (await h.api('POST', '/api/conversation-requests', { body: { email: b.email }, token: a.accessToken })).body.request.id;
    const all = await Promise.all(Array.from({ length: 10 }, () => h.api('POST', `/api/conversation-requests/${id}/accept`, { token: b.accessToken })));
    assert.ok(all.every((r) => r.status === 200));
    assert.equal(new Set(all.map((r) => r.body.conversation_id)).size, 1);
  } finally {
    await h.close();
  }
});
