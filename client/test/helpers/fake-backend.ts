// Fake backend with refresh rotation, replay revocation and hookable routes.
import { ChatController } from '../../src/core/controller.ts';
import type { SocketLike } from '../../src/core/controller.ts';
import type { ServerMessage } from '../../src/core/types.ts';

export const ME = { id: 'me', email: 'me@example.test' };
export const PEER = { id: 'peer', email: 'peer@example.test' };
export const CONV = 'c1';
export const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

export class FakeSocket implements SocketLike {
  connected = false;
  handlers = new Map<string, Array<(...a: any[]) => void>>();
  emitted: Array<{ event: string; payload: any }> = [];
  connects = 0;
  tokens: Array<string | null> = [];
  getToken: () => string | null;
  autoConnectEvent = true;
  constructor(getToken: () => string | null) { this.getToken = getToken; }
  on(event: string, fn: (...a: any[]) => void) { this.handlers.set(event, [...(this.handlers.get(event) || []), fn]); }
  fire(event: string, ...args: any[]) { for (const fn of this.handlers.get(event) || []) fn(...args); }
  emit(event: string, payload: unknown, ack?: (r: any) => void) { this.emitted.push({ event, payload }); if (ack) ack({ ok: true }); }
  connect() {
    this.connects += 1; this.tokens.push(this.getToken());
    if (!this.autoConnectEvent) return;
    this.connected = true; queueMicrotask(() => this.fire('connect'));
  }
  disconnect() { this.connected = false; }
  drop(reason = 'transport close') { this.connected = false; this.fire('disconnect', reason); }
}

export type Hook = (path: string, init: any) => Promise<any> | undefined;

export function backend() {
  const state = {
    messages: [] as ServerMessage[],
    posts: [] as any[],
    access: 'a1',
    refresh: 'r0',
    consumed: new Set<string>(),
    revoked: false,
    refreshes: 0,
    log: [] as string[],
    hook: null as Hook | null,
    pageLimitOverride: null as null | ((q: URLSearchParams) => { messages: ServerMessage[]; has_more: boolean }),
  };
  const json = (status: number, body: unknown, headers: Record<string, string> = {}) => ({ status, json: async () => body, headers: { get: (n: string) => headers[n.toLowerCase()] ?? null } });
  const fetch = async (url: string, init: any = {}) => {
    const path = url.replace('http://api', '');
    state.log.push(`${init.method || 'GET'} ${path}`);
    if (state.hook) { const h = state.hook(path, init); if (h) return h; }
    const auth = init.headers && init.headers.authorization;
    if (path === '/health/ready') return json(200, {});
    if (path === '/api/auth/login') {
      const body = JSON.parse(init.body);
      const user = body.email === ME.email ? ME : PEER;
      state.revoked = false; state.access = 'a1'; state.refresh = 'r0';
      return json(200, { ok: true, user, accessToken: state.access, refreshToken: state.refresh, accessTokenExpiresIn: 900 });
    }
    if (path === '/api/auth/refresh') {
      const { refreshToken } = JSON.parse(init.body);
      state.refreshes += 1;
      if (state.revoked) return json(401, { ok: false, error: 'invalid_refresh_token' });
      if (state.consumed.has(refreshToken)) { state.revoked = true; state.access = 'REVOKED'; return json(401, { ok: false, error: 'invalid_refresh_token' }); }
      if (refreshToken !== state.refresh) return json(401, { ok: false, error: 'invalid_refresh_token' });
      state.consumed.add(refreshToken);
      state.refresh = `r${state.refreshes}`; state.access = `a${state.refreshes + 1}`;
      return json(200, { ok: true, accessToken: state.access, refreshToken: state.refresh, accessTokenExpiresIn: 900 });
    }
    if (path === '/api/auth/logout') return json(200, { ok: true });
    if (state.revoked || auth !== `Bearer ${state.access}`) return json(401, { ok: false, error: 'unauthorized' });
    if (path === '/api/conversations') return json(200, { conversations: [{ id: CONV, peer: PEER, last_seq: 0, created_at: '', updated_at: '' }] });
    if (path.startsWith('/api/conversation-requests')) return json(200, { requests: [] });
    if (path.startsWith('/api/presence/')) return json(200, { presence: { user_id: PEER.id, online: true, last_seen_at: null } });
    const m = /^\/api\/conversations\/c1\/messages(\?.*)?$/.exec(path);
    if (m && init.method === 'GET') {
      const q = new URLSearchParams(m[1] || '');
      if (state.pageLimitOverride) return json(200, state.pageLimitOverride(q));
      const limit = Number(q.get('limit') || 50);
      const after = q.get('after_seq'); const before = q.get('before_seq');
      let list: ServerMessage[]; let has_more: boolean;
      if (after !== null) { const all = state.messages.filter((x) => x.seq > Number(after)); list = all.slice(0, limit); has_more = all.length > limit; }
      else { const all = before !== null ? state.messages.filter((x) => x.seq < Number(before)) : state.messages; list = all.slice(-limit); has_more = all.length > limit; }
      return json(200, { messages: list, has_more });
    }
    if (m && init.method === 'POST') {
      const body = JSON.parse(init.body);
      state.posts.push(body);
      let stored = state.messages.find((x) => x.client_message_id === body.client_message_id && x.sender_id === ME.id);
      let status = 200;
      if (!stored) {
        stored = { id: `id${state.messages.length + 1}`, conversation_id: CONV, client_message_id: body.client_message_id, seq: state.messages.length + 1, sender_id: ME.id, text: body.text, created_at: new Date().toISOString() };
        state.messages.push(stored); status = 201;
      }
      return json(status, { ok: true, message: stored, duplicate: status === 200 });
    }
    return json(404, { ok: false, error: 'not_found' });
  };
  const peerMessage = (text: string, extra: Partial<ServerMessage> = {}): ServerMessage => {
    const n = state.messages.length + 1;
    const m = { id: `id${n}`, conversation_id: CONV, client_message_id: `p${n}`, seq: n, sender_id: PEER.id, text, created_at: new Date().toISOString(), ...extra };
    state.messages.push(m);
    return m;
  };
  return { state, fetch, peerMessage, json };
}

export async function signedIn(opts: { healthPollMs?: number; requestTimeoutMs?: number; maxBackoffMs?: number } = {}) {
  const b = backend();
  const sockets: FakeSocket[] = [];
  let n = 0;
  const timers: any[] = [];
  const c = new ChatController({
    baseUrl: 'http://api',
    fetch: b.fetch,
    createSocket: (getToken) => { const s = new FakeSocket(getToken); sockets.push(s); return s; },
    newId: () => `client-${++n}`,
    healthPollMs: opts.healthPollMs ?? 5,
    requestTimeoutMs: opts.requestTimeoutMs ?? 2000,
    maxBackoffMs: opts.maxBackoffMs ?? 60000,
    setTimer: (fn, ms) => { const h = setTimeout(fn, ms); timers.push(h); return h; },
    clearTimer: (h) => clearTimeout(h as any),
  });
  await c.signIn(ME.email, 'pw');
  await tick(5);
  return { c, b, sockets, socket: () => sockets[sockets.length - 1], timers };
}

export function deferred<T>() {
  let resolve!: (v: T) => void; let reject!: (e: any) => void;
  const promise = new Promise<T>((r, j) => { resolve = r; reject = j; });
  return { promise, resolve, reject };
}

export const withTimeout = <T>(p: Promise<T>, ms: number) =>
  Promise.race([p.then((v) => ({ done: true as const, v })), tick(ms).then(() => ({ done: false as const }))]);
