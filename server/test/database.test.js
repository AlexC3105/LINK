'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const net = require('node:net');
const { createTestDatabase } = require('./helpers/database');
const { startHarness } = require('./helpers/harness');
const { loadConfig } = require('../src/config');

test('migrations apply, roll back completely and apply again', async () => {
  const db = await createTestDatabase({ migrate: false });
  try {
    const [, applied] = await db.knex.migrate.latest();
    assert.equal(applied.length, 10);
    const tables = async () =>
      (await db.knex.raw("SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename NOT LIKE 'knex%' ORDER BY 1")).rows.map((r) => r.tablename);
    assert.deepEqual(await tables(), ['conversation_members', 'conversation_requests', 'conversations', 'message_status', 'messages', 'refresh_tokens', 'sessions', 'users']);
    await db.knex.migrate.rollback(undefined, true);
    assert.deepEqual(await tables(), []);
    const [, again] = await db.knex.migrate.latest();
    assert.equal(again.length, 10);
    const [, none] = await db.knex.migrate.latest();
    assert.equal(none.length, 0);
  } finally {
    await db.drop();
  }
});

test('foreign keys and check constraints reject inconsistent rows', async () => {
  const db = await createTestDatabase();
  const q = (sql, params) => db.knex.raw(sql, params);
  try {
    const user = crypto.randomUUID();
    await q("INSERT INTO users (id, email, password_hash) VALUES (?, 'fk@example.test', 'x')", [user]);
    const convo = crypto.randomUUID();
    await q("INSERT INTO conversations (id, type, created_by, direct_key) VALUES (?, 'direct', ?, 'k1')", [convo, user]);
    const insertMessage = (overrides = {}) => {
      const m = { id: crypto.randomUUID(), conversation_id: convo, user_id: user, client_message_id: crypto.randomUUID(), seq: 1, text: 'ok', ...overrides };
      return q('INSERT INTO messages (id, conversation_id, user_id, client_message_id, seq, text) VALUES (?, ?, ?, ?, ?, ?)',
        [m.id, m.conversation_id, m.user_id, m.client_message_id, m.seq, m.text]);
    };
    await assert.rejects(insertMessage({ user_id: crypto.randomUUID() }), /foreign key/);
    await assert.rejects(insertMessage({ conversation_id: crypto.randomUUID() }), /foreign key/);
    await assert.rejects(insertMessage({ text: '' }), /messages_text_check/);
    await assert.rejects(insertMessage({ text: '   ' }), /messages_text_check/);
    await assert.rejects(insertMessage({ text: 'x'.repeat(2001) }), /messages_text_check/);
    await assert.rejects(insertMessage({ seq: 0 }), /messages_seq_positive/);
    const cid = crypto.randomUUID();
    await insertMessage({ client_message_id: cid });
    await assert.rejects(insertMessage({ client_message_id: cid, seq: 2 }), /messages_client_id_unique/);
    await assert.rejects(insertMessage({ seq: 1 }), /messages_seq_unique/);
    await assert.rejects(q("INSERT INTO conversations (id, type, created_by, direct_key) VALUES (?, 'group', ?, 'k2')", [crypto.randomUUID(), user]), /conversations_type_check/);
    await assert.rejects(q("INSERT INTO conversation_requests (id, requester_id, recipient_email) VALUES (?, ?, 'Upper@Example.test')", [crypto.randomUUID(), user]), /email_normalized/);
    await assert.rejects(q("INSERT INTO conversation_requests (id, requester_id, recipient_email, status) VALUES (?, ?, 'a@example.test', 'accepted')", [crypto.randomUUID(), user]), /responded_check/);
    await assert.rejects(q('INSERT INTO refresh_tokens (id, user_id, token_hash, expires_at) VALUES (?, ?, ?, NOW())', [crypto.randomUUID(), user, 'h']), /session_required/);
    // Account deletion is not a feature. A user who created a conversation cannot be deleted, so no
    // conversation is left without its creator.
    await assert.rejects(q('DELETE FROM users WHERE id = ?', [user]), /conversations_created_by_foreign/);
  } finally {
    await db.drop();
  }
});

test('a failed message transaction stores nothing, consumes no sequence number and emits no event', async () => {
  const h = await startHarness();
  try {
    const { a, b, conversationId } = await h.connectedPair();
    await h.sendMessage(a, conversationId, 'first');
    await h.pool.query(`
      CREATE FUNCTION fail_on_marker() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.text = 'FAIL-INSERT' THEN RAISE EXCEPTION 'injected failure'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER fail_on_marker BEFORE INSERT ON messages FOR EACH ROW EXECUTE FUNCTION fail_on_marker();`);
    const sb = await h.connect(b.accessToken);
    await h.emitAck(sb, 'conversation:join', { conversationId });
    const event = h.nextEvent(sb, 'message:new', { timeoutMs: 800 });
    const r = await h.sendMessage(a, conversationId, 'FAIL-INSERT');
    assert.equal(r.status, 500);
    assert.deepEqual(r.body, { ok: false, error: 'internal_error' });
    assert.equal(await event, null);
    const state = (await h.pool.query('SELECT last_seq FROM conversations WHERE id = $1', [conversationId])).rows[0];
    assert.equal(Number(state.last_seq), 1);
    const next = await h.sendMessage(a, conversationId, 'second');
    assert.equal(next.body.message.seq, 2);
  } finally {
    await h.close();
  }
});

test('a failed acceptance leaves the request pending and creates no conversation', async () => {
  const h = await startHarness();
  try {
    const a = await h.register('a');
    const b = await h.register('b');
    const id = (await h.api('POST', '/api/conversation-requests', { body: { email: b.email }, token: a.accessToken })).body.request.id;
    await h.pool.query(`
      CREATE FUNCTION fail_member() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'injected failure'; END $$;
      CREATE TRIGGER fail_member BEFORE INSERT ON conversation_members FOR EACH ROW EXECUTE FUNCTION fail_member();`);
    const r = await h.api('POST', `/api/conversation-requests/${id}/accept`, { token: b.accessToken });
    assert.equal(r.status, 500);
    assert.equal((await h.pool.query('SELECT count(*)::int AS n FROM conversations')).rows[0].n, 0);
    assert.equal((await h.pool.query('SELECT status FROM conversation_requests WHERE id = $1', [id])).rows[0].status, 'pending');
    await h.pool.query('DROP TRIGGER fail_member ON conversation_members');
    assert.equal((await h.api('POST', `/api/conversation-requests/${id}/accept`, { token: b.accessToken })).status, 200);
  } finally {
    await h.close();
  }
});

test('each test file uses its own database', async () => {
  const one = await createTestDatabase();
  const two = await createTestDatabase();
  try {
    assert.notEqual(one.name, two.name);
    await one.knex.raw("INSERT INTO users (id, email, password_hash) VALUES (?, 'iso@example.test', 'x')", [crypto.randomUUID()]);
    assert.equal((await two.knex.raw('SELECT count(*)::int AS n FROM users')).rows[0].n, 0);
  } finally {
    await one.drop();
    await two.drop();
  }
});

/** TCP proxy in front of PostgreSQL that the test can cut and restore. */
function startProxy(target) {
  const conns = new Set();
  let server;
  const listen = (port) =>
    new Promise((resolve) => {
      server = net.createServer((client) => {
        const upstream = net.connect(target.port, target.host);
        conns.add(client).add(upstream);
        client.pipe(upstream).pipe(client);
        const end = () => {
          client.destroy();
          upstream.destroy();
        };
        client.on('error', end).on('close', end);
        upstream.on('error', end).on('close', end);
      });
      server.listen(port, '127.0.0.1', () => resolve(server.address().port));
    });
  async function cut() {
    for (const c of conns) c.destroy();
    conns.clear();
    if (server.listening) await new Promise((r) => server.close(r));
  }
  return { listen, cut, close: cut };
}

test('database outage: readiness and API return 503 without details, then recover', async () => {
  const db = await createTestDatabase();
  const target = new URL(db.url);
  const proxy = startProxy({ host: target.hostname, port: Number(target.port) });
  const port = await proxy.listen(0);
  const viaProxy = new URL(db.url);
  viaProxy.port = String(port);
  const h = await startHarness({ databaseUrl: viaProxy.toString() });
  try {
    const u = await h.register('outage');
    await proxy.cut();
    const ready = await h.api('GET', '/health/ready');
    assert.equal(ready.status, 503);
    assert.deepEqual(ready.body, { status: 'unavailable' });
    assert.equal((await h.api('GET', '/health/live')).status, 200);
    const login = await h.api('POST', '/api/auth/login', { body: { email: u.email, password: h.PASSWORD } });
    assert.equal(login.status, 503);
    assert.deepEqual(login.body, { ok: false, error: 'service_unavailable' });
    assert.doesNotMatch(login.text, /ECONN|postgres|127\.0\.0\.1|stack/i);

    await proxy.listen(port);
    let recovered = false;
    for (let i = 0; i < 20 && !recovered; i++) {
      recovered = (await h.api('GET', '/health/ready')).status === 200;
      if (!recovered) await new Promise((r) => setTimeout(r, 250));
    }
    assert.equal(recovered, true);
    assert.equal((await h.api('POST', '/api/auth/login', { body: { email: u.email, password: h.PASSWORD } })).status, 200);
  } finally {
    await h.close();
    await proxy.close();
    await db.drop();
  }
});

test('configuration is validated at startup', () => {
  const ok = { DATABASE_URL: 'postgresql://x@127.0.0.1/x', JWT_SECRET: 'k'.repeat(40) };
  assert.equal(loadConfig(ok).host, '127.0.0.1');
  assert.throws(() => loadConfig({ ...ok, DATABASE_URL: '' }), /DATABASE_URL/);
  assert.throws(() => loadConfig({ ...ok, JWT_SECRET: '' }), /JWT_SECRET/);
  assert.throws(() => loadConfig({ ...ok, JWT_SECRET: 'short' }), /at least 32/);
  assert.throws(() => loadConfig({ ...ok, JWT_SECRET: 'change-me' }), /placeholder/);
  assert.throws(() => loadConfig({ ...ok, CORS_ORIGIN: '*' }), /wildcard/);
  assert.throws(() => loadConfig({ ...ok, ACCESS_TOKEN_TTL_SECONDS: '0' }), /ACCESS_TOKEN_TTL/);
});
