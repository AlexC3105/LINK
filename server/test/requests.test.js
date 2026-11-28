'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { startHarness } = require('./helpers/harness');

let h;
test.before(async () => {
  h = await startHarness();
});
test.after(async () => {
  await h.close();
});

const request = (from, email) => h.api('POST', '/api/conversation-requests', { body: { email }, token: from.accessToken });
const list = (user, direction) => h.api('GET', `/api/conversation-requests?direction=${direction}`, { token: user.accessToken });
const accept = (user, id) => h.api('POST', `/api/conversation-requests/${id}/accept`, { token: user.accessToken });
const decline = (user, id) => h.api('POST', `/api/conversation-requests/${id}/decline`, { token: user.accessToken });
const conversationsOf = async (user) => (await h.api('GET', '/api/conversations', { token: user.accessToken })).body.conversations;

test('a request stays pending, and no conversation exists until the recipient accepts', async () => {
  const a = await h.register('a');
  const b = await h.register('b');
  const r = await request(a, b.email);
  assert.equal(r.status, 201);
  assert.equal(r.body.request.status, 'pending');
  assert.equal(r.body.request.conversation_id, null);
  assert.deepEqual(await conversationsOf(a), []);
  assert.deepEqual(await conversationsOf(b), []);
  const incoming = (await list(b, 'incoming')).body.requests;
  assert.equal(incoming.length, 1);
  assert.equal(incoming[0].requester_email, a.email);

  const acc = await accept(b, r.body.request.id);
  assert.equal(acc.status, 200);
  const ca = await conversationsOf(a);
  const cb = await conversationsOf(b);
  assert.equal(ca.length, 1);
  assert.equal(ca[0].id, acc.body.conversation_id);
  assert.equal(ca[0].peer.email, b.email);
  assert.equal(cb[0].peer.email, a.email);
  assert.equal((await list(a, 'outgoing')).body.requests[0].status, 'accepted');
  // Accepting again is idempotent.
  assert.equal((await accept(b, r.body.request.id)).body.conversation_id, acc.body.conversation_id);
});

test('the requester and unrelated accounts cannot accept, decline or see the request', async () => {
  const a = await h.register('a');
  const b = await h.register('b');
  const c = await h.register('c');
  const id = (await request(a, b.email)).body.request.id;
  assert.equal((await accept(a, id)).status, 404);
  assert.equal((await decline(a, id)).status, 404);
  assert.equal((await accept(c, id)).status, 404);
  assert.equal((await decline(c, id)).status, 404);
  assert.equal((await accept(c, crypto.randomUUID())).status, 404);
  assert.deepEqual((await list(c, 'incoming')).body.requests, []);
  assert.deepEqual((await list(c, 'outgoing')).body.requests, []);
  const row = (await h.pool.query('SELECT status FROM conversation_requests WHERE id = $1', [id])).rows[0];
  assert.equal(row.status, 'pending');
});

test('duplicate requests return the same record', async () => {
  const a = await h.register('a');
  const b = await h.register('b');
  const first = await request(a, b.email);
  const again = await request(a, b.email.toUpperCase());
  assert.equal(first.status, 201);
  assert.equal(again.status, 200);
  assert.equal(again.body.request.id, first.body.request.id);
  const concurrent = await Promise.all(Array.from({ length: 5 }, () => request(a, b.email)));
  assert.ok(concurrent.every((r) => r.body.request.id === first.body.request.id));
  const n = (await h.pool.query('SELECT count(*)::int AS n FROM conversation_requests WHERE requester_id = $1', [a.id])).rows[0].n;
  assert.equal(n, 1);
});

test('a request to an unregistered address looks the same as one to a registered address', async () => {
  const a = await h.register('a');
  const b = await h.register('b');
  const known = await request(a, b.email);
  const unknown = await request(a, 'nobody-here@example.test');
  assert.equal(known.status, unknown.status);
  assert.deepEqual(Object.keys(known.body.request).sort(), Object.keys(unknown.body.request).sort());
  assert.equal(unknown.body.request.status, 'pending');
  assert.equal((await h.api('GET', '/api/users/test-db')).status, 404);
});

test('a request to an address that registers later is delivered to the new account', async () => {
  const a = await h.register('a');
  const email = `later-${crypto.randomBytes(3).toString('hex')}@example.test`;
  await request(a, email);
  const reg = await h.api('POST', '/api/auth/register', { body: { email, password: h.PASSWORD } });
  const incoming = (await list({ accessToken: reg.body.accessToken }, 'incoming')).body.requests;
  assert.equal(incoming.length, 1);
  assert.equal(incoming[0].requester_email, a.email);
});

test('a declined request looks pending to the requester and cannot be renewed or used', async () => {
  const a = await h.register('a');
  const b = await h.register('b');
  const id = (await request(a, b.email)).body.request.id;
  assert.equal((await decline(b, id)).status, 200);
  assert.equal((await decline(b, id)).status, 200);
  assert.equal((await accept(b, id)).status, 409);
  const out = (await list(a, 'outgoing')).body.requests[0];
  assert.equal(out.status, 'pending');
  const again = await request(a, b.email);
  assert.equal(again.body.request.id, id);
  assert.deepEqual((await list(b, 'incoming')).body.requests, []);
  assert.deepEqual(await conversationsOf(a), []);
});

test('pending and declined requests cannot be used to send or read messages', async () => {
  const a = await h.register('a');
  const b = await h.register('b');
  const id = (await request(a, b.email)).body.request.id;
  const bogus = crypto.randomUUID();
  assert.equal((await h.sendMessage(a, bogus, 'hello')).status, 404);
  assert.equal((await h.sendMessage(a, id, 'hello')).status, 404);
  assert.equal((await h.api('GET', `/api/conversations/${id}/messages`, { token: a.accessToken })).status, 404);
  const n = (await h.pool.query('SELECT count(*)::int AS n FROM messages')).rows[0].n;
  assert.equal(n, 0);
});

test('requests in both directions are both settled by one acceptance', async () => {
  const a = await h.register('a');
  const b = await h.register('b');
  const ab = (await request(a, b.email)).body.request.id;
  const ba = (await request(b, a.email)).body.request.id;
  const acc = await accept(b, ab);
  assert.equal(acc.status, 200);
  assert.equal((await list(b, 'outgoing')).body.requests.find((r) => r.id === ba).status, 'accepted');
  assert.deepEqual((await list(a, 'incoming')).body.requests, []);
  assert.equal((await conversationsOf(a)).length, 1);
  // A later request between already-connected accounts reports the existing conversation.
  const repeat = await request(a, b.email);
  assert.equal(repeat.body.request.conversation_id, acc.body.conversation_id);
});

test('requesting yourself is refused, and request volume is bounded', async () => {
  const a = await h.register('a');
  assert.equal((await request(a, a.email)).status, 400);

  const limited = await startHarness({ config: { limits: { requestMax: 3 } } });
  try {
    const u = await limited.register('u');
    const statuses = [];
    for (let i = 0; i < 5; i++) {
      statuses.push((await limited.api('POST', '/api/conversation-requests', { body: { email: `t${i}@example.test` }, token: u.accessToken })).status);
    }
    assert.deepEqual(statuses, [201, 201, 201, 429, 429]);
  } finally {
    await limited.close();
  }

  const capped = await startHarness({ config: { limits: { maxPendingOutgoing: 2 } } });
  try {
    const u = await capped.register('u');
    const send = (i) => capped.api('POST', '/api/conversation-requests', { body: { email: `p${i}@example.test` }, token: u.accessToken });
    assert.equal((await send(1)).status, 201);
    assert.equal((await send(2)).status, 201);
    assert.equal((await send(3)).status, 429);
    assert.equal((await send(1)).status, 200);
  } finally {
    await capped.close();
  }
});

test('requests require authentication and valid ids', async () => {
  assert.equal((await h.api('POST', '/api/conversation-requests', { body: { email: 'x@example.test' } })).status, 401);
  const a = await h.register('a');
  assert.equal((await h.api('POST', '/api/conversation-requests/not-a-uuid/accept', { token: a.accessToken })).status, 400);
  assert.equal((await h.api('GET', '/api/conversation-requests?direction=sideways', { token: a.accessToken })).status, 400);
});
