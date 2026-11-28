import test from 'node:test';
import assert from 'node:assert/strict';
import { ChatController } from '../src/core/controller.ts';
import type { SocketLike } from '../src/core/controller.ts';
import type { ServerMessage } from '../src/core/types.ts';

const ME = { id: 'me', email: 'me@example.test' };
const PEER = { id: 'peer', email: 'peer@example.test' };
const CONV = 'c1';
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

class FakeSocket implements SocketLike {
  connected = false;
  handlers = new Map<string, Array<(...a: any[]) => void>>();
  emitted: Array<{ event: string; payload: any }> = [];
  connects = 0;
  tokens: Array<string | null> = [];
  getToken: () => string | null;
  constructor(getToken: () => string | null) {
    this.getToken = getToken;
  }
  on(event: string, fn: (...a: any[]) => void) {
    this.handlers.set(event, [...(this.handlers.get(event) || []), fn]);
  }
  fire(event: string, ...args: any[]) {
    for (const fn of this.handlers.get(event) || []) fn(...args);
  }
  emit(event: string, payload: unknown, ack?: (r: any) => void) {
    this.emitted.push({ event, payload });
    if (ack) ack({ ok: true });
  }
  connect() {
    this.connects += 1;
    this.tokens.push(this.getToken());
    this.connected = true;
    queueMicrotask(() => this.fire('connect'));
  }
  disconnect() {
    this.connected = false;
  }
  drop(reason = 'transport close') {
    this.connected = false;
    this.fire('disconnect', reason);
  }
}

/** Minimal in-memory backend speaking the server's REST contract. */
function fakeBackend() {
  const state = {
    messages: [] as ServerMessage[],
    posts: [] as Array<{ client_message_id: string; text: string }>,
    access: 'a1',
    refreshes: 0,
    down: null as null | 'network' | 503,
    dropNextPostResponse: false,
    queries: [] as string[],
  };
  const json = (status: number, body: unknown) => ({ status, json: async () => body });
  const fetch = async (url: string, init: any = {}) => {
    const path = url.replace('http://api', '');
    const auth = init.headers && init.headers.authorization;
    if (state.down === 'network') throw new TypeError('Failed to fetch');
    if (path === '/health/ready') return json(state.down === 503 ? 503 : 200, {});
    if (state.down === 503) return json(503, { ok: false, error: 'service_unavailable' });
    if (path === '/api/auth/login') {
      const body = JSON.parse(init.body);
      const user = body.email === ME.email ? ME : PEER;
      return json(200, { ok: true, user, accessToken: state.access, refreshToken: 'r', accessTokenExpiresIn: 900 });
    }
    if (path === '/api/auth/refresh') {
      state.refreshes += 1;
      state.access = `a${state.refreshes + 1}`;
      return json(200, { ok: true, accessToken: state.access, refreshToken: `r${state.refreshes}`, accessTokenExpiresIn: 900 });
    }
    if (path === '/api/auth/logout') return json(200, { ok: true });
    if (auth !== `Bearer ${state.access}`) return json(401, { ok: false, error: 'unauthorized' });
    state.queries.push(`${init.method} ${path}`);
    if (path === '/api/conversations') return json(200, { conversations: [{ id: CONV, peer: PEER, last_seq: 0, created_at: '', updated_at: '' }] });
    if (path.startsWith('/api/conversation-requests')) return json(200, { requests: [] });
    if (path.startsWith('/api/presence/')) return json(200, { presence: { user_id: PEER.id, online: true, last_seen_at: null } });
    const m = /^\/api\/conversations\/c1\/messages(\?.*)?$/.exec(path);
    if (m && init.method === 'GET') {
      const q = new URLSearchParams(m[1] || '');
      const after = q.get('after_seq');
      const list = after !== null ? state.messages.filter((x) => x.seq > Number(after)) : state.messages.slice(-50);
      return json(200, { messages: list, has_more: false });
    }
    if (m && init.method === 'POST') {
      const body = JSON.parse(init.body);
      state.posts.push(body);
      let stored = state.messages.find((x) => x.client_message_id === body.client_message_id && x.sender_id === ME.id);
      let status = 200;
      if (!stored) {
        stored = { id: `id${state.messages.length + 1}`, conversation_id: CONV, client_message_id: body.client_message_id, seq: state.messages.length + 1, sender_id: ME.id, text: body.text, created_at: new Date().toISOString() };
        state.messages.push(stored);
        status = 201;
      }
      if (state.dropNextPostResponse) {
        state.dropNextPostResponse = false;
        throw new TypeError('connection reset after the server stored the message');
      }
      return json(status, { ok: true, message: stored, duplicate: status === 200 });
    }
    return json(404, { ok: false, error: 'not_found' });
  };
  const peerMessage = (text: string): ServerMessage => {
    const m = { id: `id${state.messages.length + 1}`, conversation_id: CONV, client_message_id: `p${state.messages.length + 1}`, seq: state.messages.length + 1, sender_id: PEER.id, text, created_at: new Date().toISOString() };
    state.messages.push(m);
    return m;
  };
  return { state, fetch, peerMessage };
}

async function signedIn() {
  const backend = fakeBackend();
  const sockets: FakeSocket[] = [];
  let n = 0;
  const c = new ChatController({
    baseUrl: 'http://api',
    fetch: backend.fetch,
    createSocket: (getToken) => {
      const s = new FakeSocket(getToken);
      sockets.push(s);
      return s;
    },
    newId: () => `client-${++n}`,
    healthPollMs: 5,
  });
  await c.signIn(ME.email, 'pw');
  await tick(5);
  return { c, backend, sockets, socket: () => sockets[sockets.length - 1] };
}

test('sign in loads lists, connects and joins conversations', async () => {
  const { c, socket } = await signedIn();
  const snap = c.getSnapshot();
  assert.equal(snap.session.status, 'active');
  assert.equal(snap.connection, 'connected');
  assert.equal(snap.conversations.length, 1);
  assert.equal(snap.presence[PEER.id].online, true);
  assert.ok(socket().emitted.some((e) => e.event === 'conversation:join' && e.payload.conversationId === CONV));
});

test('a message shows sending, then sent after the server confirms it', async () => {
  const { c } = await signedIn();
  await c.open(CONV);
  const sending = c.send('hello a<b & c');
  const t = c.thread(CONV)!;
  assert.equal(t.statusOf(t.messages()[0]), 'sending');
  await sending;
  const [m] = t.messages();
  assert.equal(t.statusOf(m), 'sent');
  assert.equal(m.text, 'hello a<b & c');
  assert.equal(m.seq, 1);
});

test('a lost response leaves the message not confirmed, and retry reuses the id without duplicating it', async () => {
  const { c, backend } = await signedIn();
  await c.open(CONV);
  backend.state.dropNextPostResponse = true;
  await c.send('only once');
  const t = c.thread(CONV)!;
  assert.equal(t.statusOf(t.messages()[0]), 'unconfirmed', 'the server may have stored it');
  assert.equal(c.getSnapshot().service, 'unreachable');
  await c.retry(CONV, t.messages()[0].key);
  assert.deepEqual(backend.state.posts.map((p) => p.client_message_id), ['client-1', 'client-1']);
  assert.equal(backend.state.messages.length, 1);
  assert.equal(t.messages().length, 1);
  assert.equal(t.statusOf(t.messages()[0]), 'sent');
});

test('a live event arriving before the send response does not duplicate the message', async () => {
  const { c, backend, socket } = await signedIn();
  await c.open(CONV);
  const sending = c.send('race');
  await tick();
  const stored = backend.state.messages[0];
  socket().fire('message:new', stored);
  await sending;
  assert.equal(c.thread(CONV)!.messages().length, 1);
});

test('after a reconnect the client fetches the messages it missed', async () => {
  const { c, backend, socket } = await signedIn();
  await c.open(CONV);
  socket().fire('message:new', backend.peerMessage('seen live'));
  socket().drop();
  assert.equal(c.getSnapshot().connection, 'reconnecting');
  backend.peerMessage('missed 1');
  backend.peerMessage('missed 2');
  socket().connect();
  await tick(5);
  assert.deepEqual(c.thread(CONV)!.messages().map((m) => m.text), ['seen live', 'missed 1', 'missed 2']);
  assert.ok(backend.state.queries.includes('GET /api/conversations/c1/messages?after_seq=1&limit=200'));
  assert.equal(c.getSnapshot().connection, 'connected');
});

test('a gap in live messages triggers catch-up', async () => {
  const { c, backend, socket } = await signedIn();
  await c.open(CONV);
  backend.peerMessage('one');
  backend.peerMessage('two');
  const three = backend.peerMessage('three');
  socket().fire('message:new', three);
  await tick(5);
  assert.deepEqual(c.thread(CONV)!.messages().map((m) => m.seq), [1, 2, 3]);
});

test('token expiry on the socket refreshes once and reconnects with the new token', async () => {
  const { c, backend, socket } = await signedIn();
  socket().fire('session:ended', { reason: 'token_expired' });
  socket().fire('session:ended', { reason: 'token_expired' });
  await tick(5);
  assert.equal(backend.state.refreshes, 1);
  assert.equal(socket().tokens.at(-1), 'a2');
  assert.equal(c.getSnapshot().session.status, 'active');
});

test('a revoked session clears all conversation data', async () => {
  const { c, socket } = await signedIn();
  await c.open(CONV);
  await c.send('private');
  socket().fire('session:ended', { reason: 'session_revoked' });
  const snap = c.getSnapshot();
  assert.deepEqual(snap.session, { status: 'expired', reason: 'session_ended' });
  assert.deepEqual(snap.conversations, []);
  assert.equal(c.thread(CONV), null);
  assert.match(snap.notice!, /session has ended/);
});

test('switching accounts leaves nothing from the previous account', async () => {
  const { c, sockets } = await signedIn();
  await c.open(CONV);
  await c.send('from me');
  await c.logout();
  assert.match(c.getSnapshot().notice!, /server ended this session/);
  assert.equal(sockets[0].connected, false);
  await c.signIn(PEER.email, 'pw');
  assert.equal(c.thread(CONV), null);
  assert.equal(c.getSnapshot().activeId, null);
  assert.equal(c.session.currentUser?.id, PEER.id);
});

test('logout that cannot reach the server says so', async () => {
  const { c, backend } = await signedIn();
  backend.state.down = 'network';
  await c.logout();
  assert.match(c.getSnapshot().notice!, /device only/);
  assert.equal(c.getSnapshot().session.status, 'signed_out');
});

test('database outage shows the banner, then recovers through the health check', async () => {
  const { c, backend } = await signedIn();
  await c.open(CONV);
  backend.state.down = 503;
  await c.send('during outage');
  assert.equal(c.getSnapshot().service, 'database_unavailable');
  assert.equal(c.thread(CONV)!.statusOf(c.thread(CONV)!.messages()[0]), 'rejected', 'a 503 before commit is a definite failure');
  backend.state.down = null;
  await tick(30);
  assert.equal(c.getSnapshot().service, 'ok');
});

test('going offline disconnects, and coming back reconnects', async () => {
  const { c, socket } = await signedIn();
  c.setOnline(false);
  assert.equal(c.getSnapshot().connection, 'offline');
  assert.equal(socket().connected, false);
  c.setOnline(true);
  await tick(5);
  assert.equal(c.getSnapshot().connection, 'connected');
});

test('read receipts are sent for the peer messages seen in the open conversation', async () => {
  const { c, backend, socket } = await signedIn();
  backend.peerMessage('hi');
  await c.open(CONV);
  const read = socket().emitted.filter((e) => e.event === 'conversation:read');
  assert.deepEqual(read.map((e) => e.payload), [{ conversationId: CONV, upToSeq: 1 }]);
});

test('if the server is unreachable during a token refresh, the client keeps trying and reconnects', async () => {
  const { c, backend, socket } = await signedIn();
  backend.state.down = 'network';
  socket().connected = false;
  socket().fire('connect_error', { message: 'unauthorized' });
  await tick(20);
  assert.equal(c.getSnapshot().connection, 'reconnecting');
  backend.state.down = null;
  await tick(1200);
  assert.equal(c.getSnapshot().connection, 'connected');
  assert.equal(c.getSnapshot().session.status, 'active');
});

test('after the server closes the connection (for example on restart), the client reconnects by itself', async () => {
  const { c, socket } = await signedIn();
  const before = socket().connects;
  socket().drop('io server disconnect');
  assert.equal(c.getSnapshot().connection, 'reconnecting');
  await tick(1100);
  assert.equal(socket().connects, before + 1);
  assert.equal(c.getSnapshot().connection, 'connected');
});

test('a revoked session is not reconnected after the server closes the connection', async () => {
  const { c, socket } = await signedIn();
  const before = socket().connects;
  socket().fire('session:ended', { reason: 'session_revoked' });
  socket().drop('io server disconnect');
  await tick(1100);
  assert.equal(socket().connects, before);
  assert.equal(c.getSnapshot().session.status, 'expired');
});
