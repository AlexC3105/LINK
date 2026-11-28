import type { Tokens, User } from './types.ts';

/** 'network', 'unavailable', 'rate_limited' and 'server' are temporary: the session is kept. */
export type RefreshOutcome = 'ok' | 'expired' | 'stale' | 'network' | 'unavailable' | 'rate_limited' | 'server';
export type LogoutResult = 'confirmed' | 'rejected' | 'unreachable';

export type SessionTransport = {
  refresh(refreshToken: string): Promise<
    | { ok: true; tokens: Tokens }
    | { ok: false; kind: 'unauthorized' | 'network' | 'unavailable' | 'rate_limited' | 'server' | 'stale'; retryAfterMs?: number | null }
  >;
  logout(accessToken: string, refreshToken: string): Promise<LogoutResult>;
};

export type SessionState =
  | { status: 'signed_out'; serverConfirmed: boolean | null; logout?: LogoutResult }
  | { status: 'active'; user: User }
  | { status: 'expired'; reason: 'refresh_failed' | 'session_ended' };

/**
 * Holds the signed-in session in memory only. Nothing is written to browser storage, so a reload signs out.
 *
 * - refresh() is single-flight: concurrent callers share one request, so one refresh token is never sent twice.
 * - Every sign-in, sign-out and expiry increments the generation. Work started under an older generation
 *   (a slow refresh, a delayed API response) cannot restore or alter the newer state.
 */
export class SessionManager {
  private transport: SessionTransport;
  private tokens: Tokens | null = null;
  private user: User | null = null;
  private inflight: Promise<RefreshOutcome> | null = null;
  private listeners = new Set<() => void>();
  generation = 0;
  state: SessionState = { status: 'signed_out', serverConfirmed: null };
  refreshCount = 0;
  /** Server-suggested wait after the last temporary refresh failure, if any. */
  retryAfterMs: number | null = null;

  constructor(transport: SessionTransport) {
    this.transport = transport;
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(): void {
    for (const fn of this.listeners) fn();
  }

  signIn(user: User, tokens: Tokens): void {
    this.generation += 1;
    this.inflight = null;
    this.user = user;
    this.tokens = tokens;
    this.state = { status: 'active', user };
    this.emit();
  }

  get accessToken(): string | null {
    return this.tokens ? this.tokens.accessToken : null;
  }

  get currentUser(): User | null {
    return this.state.status === 'active' ? this.user : null;
  }

  refresh(): Promise<RefreshOutcome> {
    if (this.inflight) return this.inflight;
    if (!this.tokens) return Promise.resolve('expired');
    const generation = this.generation;
    const refreshToken = this.tokens.refreshToken;
    this.refreshCount += 1;
    const run = (async (): Promise<RefreshOutcome> => {
      const result = await this.transport.refresh(refreshToken);
      if (generation !== this.generation) return 'stale';
      if (result.ok) {
        this.tokens = result.tokens;
        this.retryAfterMs = null;
        this.emit();
        return 'ok';
      }
      if (result.kind === 'unauthorized') {
        // Includes a refresh token that was already rotated because an earlier response was lost:
        // the server revokes that session and the user signs in again.
        this.expire('refresh_failed');
        return 'expired';
      }
      if (result.kind === 'stale') return 'stale';
      this.retryAfterMs = result.retryAfterMs ?? null;
      return result.kind;
    })();
    const shared = run.finally(() => {
      if (this.inflight === shared) this.inflight = null;
    });
    this.inflight = shared;
    return shared;
  }

  expire(reason: 'refresh_failed' | 'session_ended'): void {
    if (this.state.status !== 'active') return;
    this.generation += 1;
    this.inflight = null;
    this.tokens = null;
    this.user = null;
    this.state = { status: 'expired', reason };
    this.emit();
  }

  /**
   * Clears the session locally at once, then asks the server to revoke it. serverConfirmed is true only if the
   * server answered successfully. A cleared local session is not reported as revoked otherwise.
   */
  async logout(): Promise<{ serverConfirmed: boolean; result: LogoutResult | null }> {
    const tokens = this.tokens;
    this.generation += 1;
    this.inflight = null;
    this.tokens = null;
    this.user = null;
    this.state = { status: 'signed_out', serverConfirmed: null };
    this.emit();
    let result: LogoutResult | null = null;
    if (tokens) {
      try {
        result = await this.transport.logout(tokens.accessToken, tokens.refreshToken);
      } catch {
        result = 'unreachable';
      }
    }
    const serverConfirmed = result === 'confirmed';
    if (this.state.status === 'signed_out') {
      this.state = { status: 'signed_out', serverConfirmed: tokens ? serverConfirmed : null, ...(result ? { logout: result } : {}) };
      this.emit();
    }
    return { serverConfirmed, result };
  }

  /** Returns to the sign-in screen after an expiry without contacting the server. */
  acknowledge(): void {
    if (this.state.status === 'expired') {
      this.state = { status: 'signed_out', serverConfirmed: null };
      this.emit();
    }
  }
}
