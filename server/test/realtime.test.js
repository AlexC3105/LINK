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

async function joined(user, conversationId, harness = h) {
  const s = await harness.connect(user.accessToken);
  const ack = await harness.emitAck(s, 'conversation:join', { conversationId });
  assert.equal(ack.ok, true);
  return s;
}

test('handshake rejects missing, invalid, foreign-signed and revoked-session tokens', async () => {
  const u = await h.register('hs');
  await assert.rejects(h.connect(undefined), /unauthorized/);
  await assert.rejects(h.connect('not-a-token'), /unauthorized/);
  const claims = jwt.decode(u.accessToken);
  const forged = jwt.sign({ sid: claims.sid }, 'z'.repeat(48), { subject: u.id, issuer: claims.iss, audience: claims.aud, expiresIn: 60 });
  await assert.rejects(h.connect(forged), /unauthorized/);
  await h.api('POST', '/api/auth/logout', { token: u.accessToken, body: {} });
  await assert.rejects(h.connect(u.accessToken), /unauthorized/);
});

test('browser origins outside the allowlist are refused', async () => {
  const u = await h.register('origin');
  await assert.rejects(h.connect(u.accessToken, { origin: 'https://evil.example' }));
  const ok = await h.connect(u.accessToken, { origin: 'http://localhost:8081' });
  assert.equal(ok.connected, true);
});

test('authorized members receive messages in real time, non-members cannot join or receive', async () => {
  const { a, b, conversationId } = await h.connectedPair();
  const c = await h.register('c');
  const sb = await joined(b, conversationId);
  const sc = await h.connect(c.accessToken);
  const deniedJoin = await h.emitAck(sc, 'conversation:join', { conversationId });
  assert.deepEqual(deniedJoin, { ok: false, error: 'not_found' });
  const cGot = h.nextEvent(sc, 'message:new', { timeoutMs: 800 });
  const bGot = h.nextEvent(sb, 'message:new');
  const sent = await h.sendMessage(a, conversationId, 'for b only');
  const msg = await bGot;
  assert.equal(msg.id, sent.body.message.id);
  assert.equal(msg.sender_id, a.id);
  assert.equal(await cGot, null);
  for (const ev of ['typing:start', 'conversation:read']) {
    const r = await h.emitAck(sc, ev, { conversationId, upToSeq: 1 });
    assert.equal(r.ok, false, ev);
  }
});

test('a socket is disconnected when its access token expires and receives nothing afterwards', async () => {
  const s = await startHarness({ config: { jwt: { accessTtlSeconds: 2 } } });
  try {
    const { a, b, conversationId } = await s.connectedPair();
    const sb = await joined(b, conversationId, s);
    const ended = s.nextEvent(sb, 'session:ended', { timeoutMs: 4000 });
    const gone = s.disconnected(sb, 4000);
    assert.deepEqual(await ended, { reason: 'token_expired' });
    assert.equal(await gone, true);
    const fresh = await s.api('POST', '/api/auth/login', { body: { email: a.email, password: s.PASSWORD } });
    const late = s.nextEvent(sb, 'message:new', { timeoutMs: 800 });
    assert.equal((await s.sendMessage({ accessToken: fresh.body.accessToken }, conversationId, 'after expiry')).status, 201);
    assert.equal(await late, null);
  } finally {
    await s.close();
  }
});

test('server-side delivery skips a socket whose token expired before the expiry timer fired', async () => {
  const { a, b, conversationId } = await h.connectedPair();
  const sb = await joined(b, conversationId);
  // Simulate a stalled timer: mark the server-side socket as expired without waiting.
  const [serverSocket] = await h.server.io.in(`user:${b.id}`).fetchSockets();
  serverSocket.data.auth.expiresAtMs = Date.now() - 1;
  const ended = h.nextEvent(sb, 'session:ended');
  const got = h.nextEvent(sb, 'message:new', { timeoutMs: 800 });
  await h.sendMessage(a, conversationId, 'should not arrive');
  assert.equal(await got, null);
  assert.deepEqual(await ended, { reason: 'token_expired' });
});

test('logout disconnects the session sockets immediately', async () => {
  const { a, b, conversationId } = await h.connectedPair();
  const sb = await joined(b, conversationId);
  const ended = h.nextEvent(sb, 'session:ended');
  const gone = h.disconnected(sb);
  assert.equal((await h.api('POST', '/api/auth/logout', { token: b.accessToken, body: {} })).status, 200);
  assert.deepEqual(await ended, { reason: 'session_revoked' });
  assert.equal(await gone, true);
  const late = h.nextEvent(sb, 'message:new', { timeoutMs: 500 });
  await h.sendMessage(a, conversationId, 'after logout');
  assert.equal(await late, null);
});

test('a session revoked directly in the database stops server-initiated delivery', async () => {
  const { a, b, conversationId } = await h.connectedPair();
  const sb = await joined(b, conversationId);
  const sid = jwt.decode(b.accessToken).sid;
  await h.pool.query("UPDATE sessions SET revoked_at = NOW(), revoke_reason = 'logout' WHERE id = $1", [sid]);
  const ended = h.nextEvent(sb, 'session:ended');
  const got = h.nextEvent(sb, 'message:new', { timeoutMs: 800 });
  await h.sendMessage(a, conversationId, 'not for a revoked session');
  assert.equal(await got, null);
  assert.deepEqual(await ended, { reason: 'session_revoked' });
});

test('refresh-token replay disconnects the sockets of the revoked session', async () => {
  const { b, conversationId } = await h.connectedPair();
  const r1 = await h.api('POST', '/api/auth/refresh', { body: { refreshToken: b.refreshToken } });
  const sb = await joined({ accessToken: r1.body.accessToken }, conversationId);
  const gone = h.disconnected(sb);
  await h.api('POST', '/api/auth/refresh', { body: { refreshToken: b.refreshToken } });
  assert.equal(await gone, true);
});

test('logout-all disconnects every socket of the user; other users are unaffected', async () => {
  const { a, b, conversationId } = await h.connectedPair();
  const second = await h.api('POST', '/api/auth/login', { body: { email: b.email, password: h.PASSWORD } });
  const s1 = await joined(b, conversationId);
  const s2 = await joined({ accessToken: second.body.accessToken }, conversationId);
  const sa = await joined(a, conversationId);
  const g1 = h.disconnected(s1);
  const g2 = h.disconnected(s2);
  await h.api('POST', '/api/auth/logout-all', { token: b.accessToken });
  assert.deepEqual([await g1, await g2], [true, true]);
  assert.equal(sa.connected, true);
});

test('client events from a socket whose session was revoked are refused', async () => {
  const { b, conversationId } = await h.connectedPair();
  const sb = await joined(b, conversationId);
  const sid = jwt.decode(b.accessToken).sid;
  await h.pool.query("UPDATE sessions SET revoked_at = NOW(), revoke_reason = 'logout' WHERE id = $1", [sid]);
  const ended = h.nextEvent(sb, 'session:ended');
  sb.emit('typing:start', { conversationId }, () => {});
  assert.deepEqual(await ended, { reason: 'session_revoked' });
});

test('several sockets of one user all receive messages, and the sender sees its own message', async () => {
  const { a, b, conversationId } = await h.connectedPair();
  const s1 = await joined(b, conversationId);
  const s2 = await joined(b, conversationId);
  const sa = await joined(a, conversationId);
  const waits = [s1, s2, sa].map((s) => h.nextEvent(s, 'message:new'));
  const sent = await h.sendMessage(a, conversationId, 'fan out');
  const got = await Promise.all(waits);
  assert.ok(got.every((m) => m && m.id === sent.body.message.id));
});

test('reconnect and catch-up returns exactly the messages missed while offline', async () => {
  const { a, b, conversationId } = await h.connectedPair();
  const s1 = await joined(b, conversationId);
  const first = h.nextEvent(s1, 'message:new');
  await h.sendMessage(a, conversationId, 'before');
  const seen = await first;
  s1.close();
  for (const t of ['missed 1', 'missed 2', 'missed 3']) await h.sendMessage(a, conversationId, t);
  const s2 = await joined(b, conversationId);
  const catchUp = await h.api('GET', `/api/conversations/${conversationId}/messages?after_seq=${seen.seq}`, { token: b.accessToken });
  assert.deepEqual(catchUp.body.messages.map((m) => m.text), ['missed 1', 'missed 2', 'missed 3']);
  const live = h.nextEvent(s2, 'message:new');
  await h.sendMessage(a, conversationId, 'after reconnect');
  assert.equal((await live).text, 'after reconnect');
});

test('delivery and read receipts', async () => {
  const { a, b, conversationId } = await h.connectedPair();
  const sa = await joined(a, conversationId);
  const sb = await joined(b, conversationId);
  const delivered = h.nextEvent(sa, 'message:delivered');
  const sent = (await h.sendMessage(a, conversationId, 'receipt me')).body.message;
  const d = await delivered;
  assert.deepEqual(d.message_ids, [sent.id]);
  assert.equal(d.user_id, b.id);
  const read = h.nextEvent(sa, 'message:read');
  const ack = await h.emitAck(sb, 'conversation:read', { conversationId, upToSeq: sent.seq });
  assert.equal(ack.ok, true);
  const rd = await read;
  assert.equal(rd.user_id, b.id);
  assert.equal(rd.up_to_seq, sent.seq);
  const st = (await h.pool.query('SELECT read_at FROM message_status WHERE message_id = $1 AND user_id = $2', [sent.id, b.id])).rows[0];
  assert.ok(st.read_at);
  // Reading your own messages records nothing.
  const own = await h.emitAck(sa, 'conversation:read', { conversationId, upToSeq: sent.seq });
  assert.equal(own.marked, 0);
});

test('typing indicators reach the other member only', async () => {
  const { a, b, conversationId } = await h.connectedPair();
  const sa = await joined(a, conversationId);
  const sb = await joined(b, conversationId);
  const toB = h.nextEvent(sb, 'typing:start');
  const echo = h.nextEvent(sa, 'typing:start', { timeoutMs: 500 });
  assert.equal((await h.emitAck(sa, 'typing:start', { conversationId })).ok, true);
  assert.deepEqual(await toB, { conversation_id: conversationId, user_id: a.id });
  assert.equal(await echo, null);
});

test('presence is visible to conversation peers only', async () => {
  const { a, b, conversationId } = await h.connectedPair();
  const c = await h.register('c');
  const sa = await joined(a, conversationId);
  const online = h.nextEvent(sa, 'presence:update', { filter: (p) => p.user_id === b.id });
  const sb = await joined(b, conversationId);
  assert.equal((await online).online, true);
  const peer = await h.api('GET', `/api/presence/${b.id}`, { token: a.accessToken });
  assert.equal(peer.body.presence.online, true);
  assert.equal((await h.api('GET', `/api/presence/${b.id}`, { token: c.accessToken })).status, 404);
  const offline = h.nextEvent(sa, 'presence:update', { filter: (p) => p.user_id === b.id && !p.online });
  sb.close();
  assert.ok((await offline).last_seen_at);
});

test('socket events are rate limited per connection', async () => {
  const s = await startHarness({ config: { limits: { socketMax: 5 } } });
  try {
    const { a, conversationId } = await s.connectedPair();
    const sock = await s.connect(a.accessToken);
    const replies = [];
    for (let i = 0; i < 8; i++) replies.push((await s.emitAck(sock, 'typing:start', { conversationId })).error || 'ok');
    assert.deepEqual(replies, ['ok', 'ok', 'ok', 'ok', 'ok', 'rate_limited', 'rate_limited', 'rate_limited']);
  } finally {
    await s.close();
  }
});

test('invalid event payloads are refused without side effects', async () => {
  const u = await h.register('payload');
  const sock = await h.connect(u.accessToken);
  for (const payload of [null, {}, { conversationId: 'x' }, { conversationId: 42 }]) {
    assert.deepEqual(await h.emitAck(sock, 'conversation:join', payload), { ok: false, error: 'invalid_request' });
  }
  assert.deepEqual(await h.emitAck(sock, 'conversation:join', { conversationId: crypto.randomUUID() }), { ok: false, error: 'not_found' });
  await sleep(10);
});
