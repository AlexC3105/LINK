import { ApiError, createApi, createAuthTransport, createNetwork, outcomeUnknown } from './api.ts';
import type { Api } from './api.ts';
import { SessionManager } from './session.ts';
import type { SessionState } from './session.ts';
import { Thread } from './thread.ts';
import type { Conversation, IncomingRequest, OutgoingRequest, Presence, ServerMessage } from './types.ts';

export type Connection = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'offline';
export type Service = 'ok' | 'unreachable' | 'database_unavailable' | 'rate_limited';

export type SocketLike = {
  connected: boolean;
  on(event: string, fn: (...args: any[]) => void): void;
  emit(event: string, payload: unknown, ack?: (reply: any) => void): void;
  connect(): void;
  disconnect(): void;
};

export type ControllerDeps = {
  baseUrl: string;
  fetch: (url: string, init?: any) => Promise<any>;
  createSocket: (getToken: () => string | null) => SocketLike;
  newId: () => string;
  now?: () => string;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  healthPollMs?: number;
  /** Upper bound for health-check and reconnect backoff. */
  maxBackoffMs?: number;
  requestTimeoutMs?: number;
};

export type Snapshot = {
  session: SessionState;
  connection: Connection;
  service: Service;
  conversations: Conversation[];
  incoming: IncomingRequest[];
  outgoing: OutgoingRequest[];
  activeId: string | null;
  typing: Record<string, boolean>;
  presence: Record<string, Presence>;
  unread: Record<string, number>;
  announcement: string;
  notice: string | null;
  version: number;
};

const ERROR_TEXT: Record<string, string> = {
  network: 'The server could not be reached.',
  timeout: 'The server did not answer in time.',
  incomplete: 'The connection broke while the server was answering.',
  outcome_unknown: 'The server lost contact with its database while saving.',
  unavailable: 'The database is not responding.',
  not_found: 'This conversation is not available.',
  conflict: 'This message id was already used for different text.',
  invalid: 'The message was not accepted.',
  rate_limited: 'Too many attempts. Try again shortly.',
  server: 'The server reported an error.',
  unauthorized: 'Your session has ended.',
};

const UNCONFIRMED_SUFFIX = ' It may already be saved. Retrying is safe and will not create a duplicate.';

export function describeError(err: unknown): string {
  if (err instanceof ApiError) return ERROR_TEXT[err.kind] || ERROR_TEXT.server;
  return ERROR_TEXT.server;
}

/**
 * Client-side application state and workflows. The UI renders snapshots and calls methods. All network
 * effects go through the injected fetch and socket factory, so the logic is testable without a browser.
 */
export class ChatController {
  readonly session: SessionManager;
  readonly auth: ReturnType<typeof createAuthTransport>;
  readonly api: Api;
  private deps: ControllerDeps;
  private socket: SocketLike | null = null;
  private threads = new Map<string, Thread>();
  private listeners = new Set<() => void>();
  private typingTimers = new Map<string, unknown>();
  private lastTypingSent = 0;
  private lastReadSent = new Map<string, number>();
  private healthTimer: unknown = null;
  private healthAttempt = 0;
  private seen = new Map<string, Set<string>>();
  private online = true;
  private snap: Snapshot;

  constructor(deps: ControllerDeps) {
    this.deps = deps;
    const network = createNetwork(deps.fetch, deps.requestTimeoutMs);
    this.auth = createAuthTransport(deps.baseUrl, network);
    this.session = new SessionManager(this.auth);
    this.api = createApi(deps.baseUrl, this.session, network);
    this.snap = this.emptySnapshot(null);
    let generation = this.session.generation;
    this.session.subscribe(() => {
      // A new session (or none) cancels everything the previous one still had in flight.
      if (this.session.generation !== generation) {
        generation = this.session.generation;
        network.abortAll();
      }
      this.onSessionChange();
    });
  }

  private emptySnapshot(notice: string | null): Snapshot {
    return {
      session: this.session.state,
      connection: 'idle',
      service: 'ok',
      conversations: [],
      incoming: [],
      outgoing: [],
      activeId: null,
      typing: {},
      presence: {},
      unread: {},
      announcement: '',
      notice,
      version: 0,
    };
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  getSnapshot = (): Snapshot => this.snap;

  private set(patch: Partial<Snapshot>): void {
    this.snap = { ...this.snap, ...patch, version: this.snap.version + 1 };
    for (const fn of this.listeners) fn();
  }

  private bump(): void {
    this.set({});
  }

  thread(id: string): Thread | null {
    return this.threads.get(id) || null;
  }

  private now(): string {
    return this.deps.now ? this.deps.now() : new Date().toISOString();
  }

  private timer(fn: () => void, ms: number): unknown {
    return (this.deps.setTimer || setTimeout)(fn, ms);
  }

  private clear(handle: unknown): void {
    if (handle !== null && handle !== undefined) (this.deps.clearTimer || clearTimeout)(handle as any);
  }

  // Session -------------------------------------------------------------------------------------------

  private onSessionChange(): void {
    const s = this.session.state;
    if (s.status !== 'active') {
      this.stopRealtime();
      this.threads.clear();
      this.seen.clear();
      const notice = s.status === 'expired' ? 'Your session has ended. Sign in again to continue.' : this.snap.notice;
      this.snap = { ...this.emptySnapshot(notice), version: this.snap.version };
    }
    this.set({ session: s });
  }

  async register(email: string, password: string): Promise<void> {
    const r = await this.auth.register(email, password);
    this.begin(r.user, r.tokens);
  }

  async signIn(email: string, password: string): Promise<void> {
    const r = await this.auth.login(email, password);
    this.begin(r.user, r.tokens);
  }

  private begin(user: { id: string; email: string }, tokens: { accessToken: string; refreshToken: string; accessTokenExpiresIn: number }): void {
    this.stopRealtime();
    this.threads.clear();
    this.seen.clear();
    this.lastReadSent.clear();
    this.snap = this.emptySnapshot(null);
    this.session.signIn(user, tokens);
    this.startRealtime();
    void this.loadLists();
  }

  async logout(): Promise<void> {
    this.stopRealtime();
    const { result } = await this.session.logout();
    this.set({
      notice:
        result === 'confirmed'
          ? 'Signed out. The server ended this session.'
          : result === 'rejected'
            ? 'Signed out on this device only. The server did not confirm the logout, so the session stays valid until it expires.'
            : 'Signed out on this device only. The server could not be reached, so the session stays valid until it expires.',
    });
  }

  acknowledgeExpiry(): void {
    this.session.acknowledge();
  }

  // Service state -------------------------------------------------------------------------------------

  /** Runs an API call and keeps the service banner in step with what the server answered. */
  private async guarded<T>(fn: () => Promise<T>): Promise<T> {
    const generation = this.session.generation;
    try {
      const result = await fn();
      if (generation === this.session.generation) {
        this.healthAttempt = 0;
        if (this.snap.service !== 'ok') this.set({ service: 'ok' });
      }
      return result;
    } catch (err) {
      // A failure from an earlier session says nothing about this one.
      if (generation !== this.session.generation || this.session.state.status !== 'active') throw err;
      if (err instanceof ApiError) {
        const service: Service | null =
          err.kind === 'network' || err.kind === 'timeout'
            ? 'unreachable'
            : err.kind === 'unavailable'
              ? 'database_unavailable'
              : err.kind === 'rate_limited'
                ? 'rate_limited'
                : null;
        if (service) {
          this.set({ service });
          this.pollHealth(err.retryAfterMs);
        }
      }
      throw err;
    }
  }

  private currentService(): Service {
    return this.snap.service;
  }

  private backoff(attempt: number, retryAfterMs: number | null = null): number {
    const base = this.deps.healthPollMs || 3000;
    const cap = this.deps.maxBackoffMs || 60000;
    return Math.min(Math.max(base * 2 ** attempt, retryAfterMs || 0), cap);
  }

  /**
   * Checks readiness with exponential backoff (honouring Retry-After) until the service recovers or the
   * session ends. On recovery it reloads lists once. If that fails again, the backoff continues from where
   * it was instead of starting over, so a persistent failure cannot cause a tight loop.
   */
  private pollHealth(retryAfterMs: number | null = null): void {
    if (this.healthTimer) return;
    const generation = this.session.generation;
    const tick = async () => {
      this.healthTimer = null;
      if (generation !== this.session.generation || this.session.state.status !== 'active' || this.snap.service === 'ok') return;
      let ready = false;
      let reachable = false;
      try {
        const r = await this.deps.fetch(this.deps.baseUrl + '/health/ready', { method: 'GET' });
        reachable = true;
        ready = r.status === 200;
      } catch {
        reachable = false;
      }
      if (generation !== this.session.generation || this.session.state.status !== 'active') return;
      this.healthAttempt += 1;
      if (ready) {
        await this.loadLists();
        // A failed reload has already scheduled the next check through guarded().
        if (generation !== this.session.generation || this.healthTimer) return;
        if (this.currentService() === 'ok') {
          this.healthAttempt = 0;
          void this.catchUpAll();
          return;
        }
      } else {
        this.set({ service: reachable ? 'database_unavailable' : 'unreachable' });
      }
      this.healthTimer = this.timer(tick, this.backoff(this.healthAttempt, this.session.retryAfterMs));
    };
    this.healthTimer = this.timer(tick, this.backoff(this.healthAttempt, retryAfterMs));
  }

  // Lists ---------------------------------------------------------------------------------------------

  async loadLists(): Promise<void> {
    const generation = this.session.generation;
    try {
      const [c, inc, out] = await this.guarded(() =>
        Promise.all([
          this.api.request<{ conversations: Conversation[] }>('GET', '/api/conversations'),
          this.api.request<{ requests: IncomingRequest[] }>('GET', '/api/conversation-requests?direction=incoming'),
          this.api.request<{ requests: OutgoingRequest[] }>('GET', '/api/conversation-requests?direction=outgoing'),
        ])
      );
      if (generation !== this.session.generation) return;
      this.set({ conversations: c.body.conversations, incoming: inc.body.requests, outgoing: out.body.requests });
      for (const conv of c.body.conversations) {
        if (!this.snap.presence[conv.peer.id]) void this.loadPresence(conv.peer.id);
      }
      if (this.socket && this.socket.connected) this.joinAll();
    } catch (err) {
      if (!(err instanceof ApiError)) throw err;
    }
  }

  private async loadPresence(userId: string): Promise<void> {
    const generation = this.session.generation;
    try {
      const r = await this.api.request<{ presence: Presence & { user_id: string } }>('GET', `/api/presence/${userId}`);
      if (generation !== this.session.generation) return;
      this.set({ presence: { ...this.snap.presence, [userId]: { online: r.body.presence.online, last_seen_at: r.body.presence.last_seen_at } } });
    } catch {
      // Presence is optional. Live updates fill it in.
    }
  }

  async sendRequest(email: string): Promise<{ ok: true } | { ok: false; error: string }> {
    try {
      await this.guarded(() => this.api.request('POST', '/api/conversation-requests', { email }));
      await this.loadLists();
      return { ok: true };
    } catch (err) {
      if (err instanceof ApiError && err.kind === 'invalid') return { ok: false, error: 'Enter a valid email address other than your own.' };
      return { ok: false, error: describeError(err) };
    }
  }

  async respond(requestId: string, action: 'accept' | 'decline'): Promise<{ ok: boolean; error?: string; conversationId?: string }> {
    try {
      const r = await this.guarded(() => this.api.request<{ conversation_id?: string }>('POST', `/api/conversation-requests/${requestId}/${action}`));
      await this.loadLists();
      if (action === 'accept' && r.body.conversation_id) await this.open(r.body.conversation_id);
      return { ok: true, conversationId: r.body.conversation_id };
    } catch (err) {
      await this.loadLists();
      return { ok: false, error: describeError(err) };
    }
  }

  // Threads -------------------------------------------------------------------------------------------

  private threadFor(id: string): Thread {
    let t = this.threads.get(id);
    if (!t) {
      t = new Thread(id);
      this.threads.set(id, t);
    }
    return t;
  }

  async open(conversationId: string | null): Promise<void> {
    this.set({ activeId: conversationId, unread: conversationId ? { ...this.snap.unread, [conversationId]: 0 } : this.snap.unread });
    if (!conversationId) return;
    const t = this.threadFor(conversationId);
    if (!t.loaded) await this.loadLatest(t);
    else await this.catchUp(t);
    this.markRead(conversationId);
  }

  private async page(t: Thread, query: string): Promise<{ messages: ServerMessage[]; has_more: boolean } | null> {
    const generation = this.session.generation;
    try {
      const r = await this.guarded(() =>
        this.api.request<{ messages: ServerMessage[]; has_more: boolean }>('GET', `/api/conversations/${t.conversationId}/messages${query}`)
      );
      if (generation !== this.session.generation) return null;
      return r.body;
    } catch (err) {
      if (err instanceof ApiError) return null;
      throw err;
    }
  }

  private async loadLatest(t: Thread): Promise<void> {
    const p = await this.page(t, '?limit=50');
    if (!p) return;
    t.applyPage(p.messages, p.has_more, 'latest');
    this.bump();
    // Live messages that arrived while this page was loading are kept. If they are newer than the page
    // with a gap in between, fetch the gap.
    if (t.highestSeq > t.contiguousSeq) await this.catchUp(t);
  }

  async loadOlder(conversationId: string): Promise<void> {
    const t = this.threads.get(conversationId);
    if (!t || !t.hasMoreBefore || t.oldestSeq === null) return;
    const p = await this.page(t, `?before_seq=${t.oldestSeq}&limit=50`);
    if (!p) return;
    t.applyPage(p.messages, p.has_more, 'older');
    this.bump();
  }

  /** Fetches everything after the last gap-free sequence number, page by page. */
  private async catchUp(t: Thread): Promise<void> {
    if (!t.loaded) return this.loadLatest(t);
    let more = false;
    for (let i = 0; i < 50; i++) {
      const p = await this.page(t, `?after_seq=${t.contiguousSeq}&limit=200`);
      if (!p) return;
      t.applyPage(p.messages, p.has_more, 'after');
      more = p.has_more;
      if (!more) break;
    }
    // A bounded number of pages per attempt. If the server still has more, say so instead of hiding it.
    t.incomplete = more;
    this.bump();
    if (t.conversationId === this.snap.activeId) this.markRead(t.conversationId);
  }

  async catchUpAll(): Promise<void> {
    for (const t of this.threads.values()) await this.catchUp(t);
  }

  async send(text: string): Promise<void> {
    const conversationId = this.snap.activeId;
    const me = this.session.currentUser;
    if (!conversationId || !me || !/[^ \t\r\n]/.test(text)) return;
    const t = this.threadFor(conversationId);
    const m = t.addPending(me.id, this.deps.newId(), text, this.now());
    this.bump();
    this.stopTyping(conversationId);
    await this.deliver(t, m.key, m.clientMessageId, text);
  }

  async retry(conversationId: string, key: string): Promise<void> {
    const t = this.threads.get(conversationId);
    const m = t && t.markRetrying(key);
    if (!t || !m) return;
    this.bump();
    await this.deliver(t, m.key, m.clientMessageId, m.text);
  }

  /** Posts a message with its stable client id. Retries reuse the same id, so the server stores it once. */
  private async deliver(t: Thread, key: string, clientMessageId: string, text: string): Promise<void> {
    const generation = this.session.generation;
    try {
      const r = await this.guarded(() =>
        this.api.request<{ message: ServerMessage }>('POST', `/api/conversations/${t.conversationId}/messages`, {
          client_message_id: clientMessageId,
          text,
        })
      );
      if (generation !== this.session.generation) return;
      const gap = t.ingest([r.body.message], { live: true });
      this.bump();
      if (gap) await this.catchUp(t);
    } catch (err) {
      if (generation !== this.session.generation) return;
      if (outcomeUnknown(err)) {
        t.markFailed(key, describeError(err) + UNCONFIRMED_SUFFIX, { unknown: true, retryable: true });
        this.set({ announcement: 'Message not confirmed. It may already be saved. You can retry it safely.' });
      } else {
        const retryable = err instanceof ApiError && (err.kind === 'unavailable' || err.kind === 'rate_limited');
        t.markFailed(key, describeError(err) + (retryable ? ' The message was not saved.' : ''), { unknown: false, retryable });
        this.set({ announcement: retryable ? 'Message not sent. You can retry it.' : 'Message not sent.' });
      }
    }
  }

  markRead(conversationId: string): void {
    const t = this.threads.get(conversationId);
    if (!t || !this.socket || !this.socket.connected) return;
    const me = this.session.currentUser;
    const fromPeer = t.messages().filter((m) => m.seq !== null && m.senderId !== (me && me.id));
    if (!fromPeer.length) return;
    const upTo = t.contiguousSeq;
    if (upTo <= (this.lastReadSent.get(conversationId) || 0)) return;
    this.lastReadSent.set(conversationId, upTo);
    this.socket.emit('conversation:read', { conversationId, upToSeq: upTo }, () => {});
  }

  typing(): void {
    const id = this.snap.activeId;
    if (!id || !this.socket || !this.socket.connected) return;
    const now = Date.now();
    if (now - this.lastTypingSent > 3000) {
      this.lastTypingSent = now;
      this.socket.emit('typing:start', { conversationId: id }, () => {});
    }
  }

  private stopTyping(conversationId: string): void {
    if (this.lastTypingSent && this.socket && this.socket.connected) {
      this.socket.emit('typing:stop', { conversationId }, () => {});
    }
    this.lastTypingSent = 0;
  }

  // Realtime ------------------------------------------------------------------------------------------

  setOnline(online: boolean): void {
    this.online = online;
    if (!this.socket) return;
    if (!online) {
      this.socket.disconnect();
      this.set({ connection: 'offline', announcement: 'You are offline.' });
    } else if (this.session.state.status === 'active') {
      this.set({ connection: 'connecting' });
      this.socket.connect();
    }
  }

  private startRealtime(): void {
    const generation = this.session.generation;
    const socket = this.deps.createSocket(() => this.session.accessToken);
    this.socket = socket;
    const live = () => generation === this.session.generation && this.socket === socket;

    socket.on('connect', () => {
      if (!live()) return;
      this.set({ connection: 'connected', announcement: 'Connected.' });
      this.joinAll();
      void this.catchUpAll();
    });
    socket.on('disconnect', (reason: string) => {
      if (!live()) return;
      if (!this.online) this.set({ connection: 'offline' });
      else if (reason === 'io client disconnect') this.set({ connection: 'idle' });
      else {
        this.set({ connection: 'reconnecting', announcement: 'Connection lost. Reconnecting.' });
        // Socket.IO reconnects by itself after network failures, but not after the server closes the
        // connection (for example when it shuts down). Reconnect here unless the session has ended.
        if (reason === 'io server disconnect') {
          this.timer(() => {
            if (live() && this.online && !socket.connected) socket.connect();
          }, 1000);
        }
      }
    });
    socket.on('connect_error', async (err: { message?: string }) => {
      if (!live()) return;
      if (err && err.message === 'unauthorized') {
        // The token was rejected at the handshake. Refresh once, then reconnect with the new token.
        await this.refreshAndReconnect(socket, live);
        return;
      }
      this.set({ connection: this.online ? 'reconnecting' : 'offline' });
    });
    socket.on('session:ended', async (p: { reason?: string }) => {
      if (!live()) return;
      if (p && p.reason === 'token_expired') {
        this.set({ connection: 'reconnecting' });
        await this.refreshAndReconnect(socket, live);
        return;
      }
      this.session.expire('session_ended');
    });
    socket.on('message:new', (m: ServerMessage) => {
      if (!live()) return;
      const me = this.session.currentUser;
      const t = this.threads.get(m.conversation_id);
      const fromPeer = !me || m.sender_id !== me.id;
      // Kept even while the first history page is still loading. Gap detection applies once it has loaded.
      if (t) {
        const gap = t.ingest([m], { live: true });
        if (gap) void this.catchUp(t);
      }
      const seen = this.seen.get(m.conversation_id) || new Set<string>();
      const isNew = !seen.has(m.id);
      seen.add(m.id);
      this.seen.set(m.conversation_id, seen);
      const active = this.snap.activeId === m.conversation_id;
      const conv = this.snap.conversations.find((c) => c.id === m.conversation_id);
      if (!conv) void this.loadLists();
      if (!isNew) {
        this.bump();
        return;
      }
      this.set({
        unread: fromPeer && !active ? { ...this.snap.unread, [m.conversation_id]: (this.snap.unread[m.conversation_id] || 0) + 1 } : this.snap.unread,
        typing: { ...this.snap.typing, [m.conversation_id]: fromPeer ? false : !!this.snap.typing[m.conversation_id] },
        announcement: fromPeer ? `New message from ${conv ? conv.peer.email : 'a contact'}.` : this.snap.announcement,
      });
      if (active && fromPeer) this.markRead(m.conversation_id);
    });
    socket.on('message:delivered', (p: { conversation_id: string; message_ids: string[]; user_id: string }) => {
      if (!live()) return;
      const me = this.session.currentUser;
      if (me && p.user_id === me.id) return;
      const t = this.threads.get(p.conversation_id);
      if (t) {
        t.markDelivered(p.message_ids);
        this.bump();
      }
    });
    socket.on('message:read', (p: { conversation_id: string; user_id: string; up_to_seq: number }) => {
      if (!live()) return;
      const me = this.session.currentUser;
      if (me && p.user_id === me.id) return;
      const t = this.threads.get(p.conversation_id);
      if (t) {
        t.markPeerRead(p.up_to_seq);
        this.bump();
      }
    });
    const typingEvent = (on: boolean) => (p: { conversation_id: string; user_id: string }) => {
      if (!live()) return;
      const me = this.session.currentUser;
      if (me && p.user_id === me.id) return;
      this.clear(this.typingTimers.get(p.conversation_id));
      if (on) {
        this.typingTimers.set(p.conversation_id, this.timer(() => {
          if (live()) this.set({ typing: { ...this.snap.typing, [p.conversation_id]: false } });
        }, 6000));
      }
      this.set({ typing: { ...this.snap.typing, [p.conversation_id]: on } });
    };
    socket.on('typing:start', typingEvent(true));
    socket.on('typing:stop', typingEvent(false));
    socket.on('presence:update', (p: { user_id: string; online: boolean; last_seen_at: string | null }) => {
      if (!live()) return;
      this.set({ presence: { ...this.snap.presence, [p.user_id]: { online: p.online, last_seen_at: p.last_seen_at } } });
    });
    socket.on('request:received', () => {
      if (live()) void this.loadLists();
    });
    socket.on('conversation:created', () => {
      if (live()) void this.loadLists();
    });

    this.set({ connection: this.online ? 'connecting' : 'offline' });
    if (this.online) socket.connect();
  }

  /**
   * Socket.IO does not retry after the server refuses a handshake, so the client refreshes the token and
   * reconnects itself. If the server cannot be reached for the refresh, it tries again after a delay.
   */
  private async refreshAndReconnect(socket: SocketLike, live: () => boolean, attempt = 0): Promise<void> {
    const outcome = await this.session.refresh();
    if (!live()) return;
    if (outcome === 'ok') {
      socket.connect();
      return;
    }
    if (outcome === 'expired' || outcome === 'stale') return;
    // Temporary failure: show it and try again with backoff, honouring Retry-After. Stops when the session ends.
    const service: Service = outcome === 'rate_limited' ? 'rate_limited' : outcome === 'unavailable' ? 'database_unavailable' : 'unreachable';
    this.set({ connection: this.online ? 'reconnecting' : 'offline', service });
    const delay = Math.min(Math.max(1000 * 2 ** attempt, this.session.retryAfterMs || 0), this.deps.maxBackoffMs || 60000);
    this.timer(() => {
      if (live()) void this.refreshAndReconnect(socket, live, attempt + 1);
    }, delay);
  }

  private joinAll(): void {
    if (!this.socket) return;
    for (const c of this.snap.conversations) this.socket.emit('conversation:join', { conversationId: c.id }, () => {});
  }

  private stopRealtime(): void {
    const s = this.socket;
    this.socket = null;
    if (s) s.disconnect();
    for (const h of this.typingTimers.values()) this.clear(h);
    this.typingTimers.clear();
    this.clear(this.healthTimer);
    this.healthTimer = null;
    this.healthAttempt = 0;
  }
}
