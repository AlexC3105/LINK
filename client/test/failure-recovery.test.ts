// Regression tests for synchronization, time limits, failure states and session boundaries.
// Each test pins down a failure mode found by probing the client with a scripted backend.
import test from 'node:test';
import assert from 'node:assert/strict';
import { CONV, ME, signedIn, tick, deferred } from './helpers/fake-backend.ts';

const status = (c: any) => {
  const t = c.thread(CONV)!;
  return t.messages().map((m: any) => t.statusOf(m));
};

test('a live message during the first history load is kept and gaps are filled', async () => {
  const { c, b, socket } = await signedIn();
  b.peerMessage('one');
  b.peerMessage('two');
  const gate = deferred<void>();
  let snapshot: any = null;
  b.state.hook = (path) => {
    if (path.startsWith('/api/conversations/c1/messages?limit=50')) {
      snapshot = b.state.messages.slice();
      return gate.promise.then(() => b.json(200, { messages: snapshot, has_more: false }));
    }
    return undefined;
  };
  const opening = c.open(CONV);
  await tick(2);
  socket().fire('message:new', b.peerMessage('three'));
  gate.resolve();
  await opening;
  await tick(20);
  b.state.hook = null;
  assert.deepEqual(c.thread(CONV)!.messages().map((m) => m.seq), [1, 2, 3]);

  // Several live events, one with a gap, during the load: everything ends up present and ordered.
  const second = await signedIn();
  second.b.peerMessage('a');
  const gate2 = deferred<void>();
  second.b.state.hook = (path) => {
    if (path.startsWith('/api/conversations/c1/messages?limit=50')) {
      const snap = second.b.state.messages.slice();
      return gate2.promise.then(() => second.b.json(200, { messages: snap, has_more: false }));
    }
    return undefined;
  };
  const o2 = second.c.open(CONV);
  await tick(2);
  second.b.peerMessage('b');
  const m3 = second.b.peerMessage('c');
  const m4 = second.b.peerMessage('d');
  second.socket().fire('message:new', m4);
  second.socket().fire('message:new', m3);
  gate2.resolve();
  await o2;
  second.b.state.hook = null;
  await tick(30);
  assert.deepEqual(second.c.thread(CONV)!.messages().map((m) => m.seq), [1, 2, 3, 4]);
});

test('account switch during the first history load leaves nothing behind', async () => {
  const { c, b } = await signedIn();
  b.peerMessage('private to me');
  const gate = deferred<void>();
  b.state.hook = (path) => (path.startsWith('/api/conversations/c1/messages') ? gate.promise.then(() => b.json(200, { messages: b.state.messages, has_more: false })) : undefined);
  const opening = c.open(CONV);
  await tick(2);
  await c.signIn('peer@example.test', 'pw');
  gate.resolve();
  await opening.catch(() => {});
  b.state.hook = null;
  await tick(10);
  assert.equal(c.thread(CONV), null);
  assert.equal(c.session.currentUser?.email, 'peer@example.test');
});

test('a duplicate live event counts as one unread message', async () => {
  const { c, b, socket } = await signedIn();
  const m = b.peerMessage('once');
  socket().fire('message:new', m);
  socket().fire('message:new', m);
  assert.equal(c.getSnapshot().unread[CONV], 1);
});

test('hitting the catch-up page limit is shown, not hidden', async () => {
  const { c, b } = await signedIn();
  await c.open(CONV);
  let served = 0;
  b.state.pageLimitOverride = (q) => {
    if (q.get('after_seq') === null) return { messages: [], has_more: false };
    served += 1;
    const after = Number(q.get('after_seq'));
    const messages = [{ id: `x${after + 1}`, conversation_id: CONV, client_message_id: `k${after + 1}`, seq: after + 1, sender_id: 'peer', text: 'm', created_at: '' }];
    return { messages, has_more: true };
  };
  await c.catchUpAll();
  assert.equal(served, 50, 'bounded per attempt');
  assert.equal(c.thread(CONV)!.incomplete, true);
  b.state.pageLimitOverride = null;
});

test('a failure that arrives after logout changes nothing and starts no polling', async () => {
  const { c, b } = await signedIn();
  await c.open(CONV);
  const gate = deferred<void>();
  b.state.hook = (path, init) => (init.method === 'POST' && path.includes('/messages') ? gate.promise.then(() => { throw new TypeError('Failed to fetch'); }) : undefined);
  const sending = c.send('in flight');
  await tick(2);
  b.state.hook = null;
  await c.logout();
  b.state.hook = (path) => (path === '/health/ready' ? Promise.reject(new TypeError('down')) : undefined);
  gate.resolve();
  await sending;
  const before = b.state.log.filter((l) => l.includes('/health/ready')).length;
  await tick(60);
  assert.equal(c.getSnapshot().session.status, 'signed_out');
  assert.equal(c.getSnapshot().service, 'ok');
  assert.equal(b.state.log.filter((l) => l.includes('/health/ready')).length - before, 0);
  b.state.hook = null;
});

test('a stale failure from account A does not mark account B unreachable', async () => {
  const { c, b } = await signedIn();
  const gate = deferred<void>();
  b.state.hook = (path) => (path === '/api/conversations' ? gate.promise.then(() => { throw new TypeError('Failed to fetch'); }) : undefined);
  const loading = c.loadLists();
  await tick(2);
  b.state.hook = null;
  await c.signIn('peer@example.test', 'pw');
  await tick(5);
  gate.resolve();
  await loading.catch(() => {});
  await tick(10);
  assert.equal(c.getSnapshot().service, 'ok');
});

test('a refresh that never answers times out, and the next request starts a new refresh', async () => {
  const { c, b } = await signedIn({ requestTimeoutMs: 100 });
  b.state.access = 'rotated-elsewhere'; // the current access token is now rejected
  b.state.hook = (path) => (path === '/api/auth/refresh' ? new Promise(() => {}) : undefined);
  const first = await c.sendRequest('x@example.test');
  assert.equal(first.ok, false);
  b.state.hook = null;
  const refreshesBefore = b.state.refreshes;
  await c.sendRequest('y@example.test');
  assert.ok(b.state.refreshes > refreshesBefore, 'a new refresh was attempted');
});

test('a send that never answers becomes retryable as unconfirmed', async () => {
  const { c, b } = await signedIn({ requestTimeoutMs: 100 });
  await c.open(CONV);
  b.state.hook = (path, init) => (init.method === 'POST' && path.includes('/messages') ? new Promise(() => {}) : undefined);
  await c.send('stuck');
  b.state.hook = null;
  assert.deepEqual(status(c), ['unconfirmed']);
  const m = c.thread(CONV)!.messages()[0];
  assert.equal(m.retryable, true);
  await c.retry(CONV, m.key);
  assert.deepEqual(status(c), ['sent']);
  assert.equal(new Set(b.state.posts.map((p: any) => p.client_message_id)).size, 1, 'same id reused');
});

test('a logout that never answers ends with an honest notice', async () => {
  const { c, b } = await signedIn({ requestTimeoutMs: 100 });
  b.state.hook = (path) => (path === '/api/auth/logout' ? new Promise(() => {}) : undefined);
  await c.logout();
  assert.match(c.getSnapshot().notice!, /device only.*could not be reached/);
});

test('a logout the server rejects is not described as unreachable', async () => {
  const { c, b } = await signedIn();
  b.state.hook = (path) => (path === '/api/auth/logout' ? Promise.resolve(b.json(500, { ok: false })) : undefined);
  await c.logout();
  assert.match(c.getSnapshot().notice!, /did not confirm the logout/);
});

test('each failure path is labelled by what the client actually knows', async () => {
  const cases: Array<[string, (b: any) => Promise<any>, string, boolean]> = [
    ['connection failed', () => Promise.reject(new TypeError('Failed to fetch')), 'unconfirmed', true],
    ['body cut off after 201', (b) => Promise.resolve({ status: 201, json: async () => { throw new SyntaxError('end'); }, headers: { get: () => null } }), 'unconfirmed', true],
    ['gateway 504', (b) => Promise.resolve(b.json(504, {})), 'unconfirmed', true],
    ['server 500', (b) => Promise.resolve(b.json(500, { ok: false, error: 'internal_error' })), 'unconfirmed', true],
    ['commit outcome unknown', (b) => Promise.resolve(b.json(503, { ok: false, error: 'outcome_unknown' })), 'unconfirmed', true],
    ['database down before saving', (b) => Promise.resolve(b.json(503, { ok: false, error: 'service_unavailable' })), 'rejected', true],
    ['rate limited', (b) => Promise.resolve(b.json(429, { ok: false, error: 'rate_limited' }, { 'retry-after': '1' })), 'rejected', true],
    ['id conflict', (b) => Promise.resolve(b.json(409, { ok: false, error: 'client_message_id_conflict' })), 'rejected', false],
    ['conversation gone', (b) => Promise.resolve(b.json(404, { ok: false, error: 'not_found' })), 'rejected', false],
    ['invalid', (b) => Promise.resolve(b.json(400, { ok: false, error: 'invalid_request' })), 'rejected', false],
  ];
  for (const [name, reply, expected, retryable] of cases) {
    const { c, b } = await signedIn();
    await c.open(CONV);
    b.state.hook = (path: string, init: any) => (init.method === 'POST' && path.includes('/messages') ? reply(b) : undefined);
    await c.send(`case ${name}`);
    b.state.hook = null;
    const m = c.thread(CONV)!.messages()[0];
    assert.equal(c.thread(CONV)!.statusOf(m), expected, name);
    assert.equal(m.retryable, retryable, `${name} retryable`);
    if (expected === 'unconfirmed') assert.match(m.error!, /may already be saved/, name);
    if (expected === 'rejected' && retryable) assert.match(m.error!, /not saved/, name);
  }
});

test('a rate-limited refresh is reported as rate limiting, not as unreachable', async () => {
  const { c, b } = await signedIn({ healthPollMs: 1000 });
  b.state.access = 'rotated-elsewhere';
  b.state.hook = (path) => (path === '/api/auth/refresh' ? Promise.resolve(b.json(429, { ok: false, error: 'rate_limited' }, { 'retry-after': '30' })) : undefined);
  const r = await c.sendRequest('x@example.test');
  assert.equal(r.ok, false);
  assert.match((r as any).error, /Too many attempts/);
  assert.equal(c.getSnapshot().service, 'rate_limited');
  b.state.hook = null;
  await c.logout();
});

test('a persistent refresh failure backs off instead of looping', async () => {
  const { c, b } = await signedIn({ healthPollMs: 20, maxBackoffMs: 400 });
  b.state.access = 'rotated-elsewhere';
  b.state.hook = (path) => (path === '/api/auth/refresh' ? Promise.resolve(b.json(429, { ok: false, error: 'rate_limited' })) : undefined);
  await c.loadLists();
  const start = b.state.refreshes;
  await tick(1000);
  const perSecond = b.state.refreshes - start;
  assert.ok(perSecond <= 8, `refreshes in one second: ${perSecond}`);
  assert.equal(c.getSnapshot().session.status, 'active');
  b.state.hook = null;
  await c.logout();
  const afterLogout = b.state.refreshes;
  await tick(500);
  assert.equal(b.state.refreshes, afterLogout, 'recovery stops when the session ends');
});

test('a lost refresh response ends the session safely on the next refresh', async () => {
  const { c, b } = await signedIn();
  b.state.access = 'rotated-elsewhere';
  let lose = true;
  b.state.hook = (path, init) => {
    if (path === '/api/auth/refresh' && lose) {
      lose = false;
      b.state.hook = null;
      return b.fetch('http://api' + path, init).then(() => { throw new TypeError('response lost'); });
    }
    return undefined;
  };
  await c.sendRequest('x@example.test');
  assert.equal(c.getSnapshot().session.status, 'active', 'still active after the lost response');
  b.state.access = 'expired-again';
  await c.sendRequest('y@example.test');
  assert.deepEqual(c.getSnapshot().session, { status: 'expired', reason: 'refresh_failed' });
  void ME;
});
