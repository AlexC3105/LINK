import type { SessionManager, SessionTransport } from './session.ts';
import type { Tokens, User } from './types.ts';

export type ApiErrorKind =
  | 'network' // could not connect, or the connection broke: the outcome of a write is unknown
  | 'timeout' // no answer within the time limit: the outcome of a write is unknown
  | 'incomplete' // a success status with an unreadable body: the outcome is unknown
  | 'outcome_unknown' // the server says its database commit had no answer: the write may have happened
  | 'unavailable' // the server answered 503: its database is not responding and nothing was saved
  | 'unauthorized'
  | 'not_found'
  | 'conflict'
  | 'invalid'
  | 'rate_limited'
  | 'server'
  | 'stale'; // the session changed while the request was in flight

export class ApiError extends Error {
  kind: ApiErrorKind;
  status: number;
  code: string | undefined;
  retryAfterMs: number | null;
  constructor(kind: ApiErrorKind, status: number, code?: string, retryAfterMs: number | null = null) {
    super(code || kind);
    this.kind = kind;
    this.status = status;
    this.code = code;
    this.retryAfterMs = retryAfterMs;
  }
}

/** True when a write may or may not have reached the database. */
export function outcomeUnknown(err: unknown): boolean {
  return err instanceof ApiError && ['network', 'timeout', 'incomplete', 'outcome_unknown', 'server'].includes(err.kind);
}

type FetchLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal }
) => Promise<{ status: number; json(): Promise<unknown>; headers?: { get(name: string): string | null } }>;

export const DEFAULT_TIMEOUT_MS = 15000;

function kindFor(status: number, code?: string): ApiErrorKind {
  if (status === 401) return 'unauthorized';
  if (status === 404) return 'not_found';
  if (status === 409) return 'conflict';
  if (status === 400 || status === 413 || status === 415) return 'invalid';
  if (status === 429) return 'rate_limited';
  if (status === 503) return code === 'outcome_unknown' ? 'outcome_unknown' : 'unavailable';
  // A gateway in front of the API answers 502 or 504 when the API itself cannot be reached.
  if (status === 502 || status === 504) return 'network';
  return 'server';
}

function retryAfterMs(headers: { get(name: string): string | null } | undefined): number | null {
  const v = headers && headers.get('retry-after');
  if (!v) return null;
  const secs = Number(v);
  if (Number.isFinite(secs) && secs >= 0) return Math.min(secs * 1000, 15 * 60 * 1000);
  const at = Date.parse(v);
  return Number.isFinite(at) ? Math.max(0, Math.min(at - Date.now(), 15 * 60 * 1000)) : null;
}

type Body = Record<string, unknown> & { error?: string };
type Reply = { status: number; json: Body; retryAfterMs: number | null };

/**
 * Network access shared by the auth transport and the API client.
 * - Every call has a time limit, even if the fetch implementation ignores the abort signal.
 * - abortAll() ends every call in flight, used when the session changes. Those calls reject as stale.
 */
export function createNetwork(fetchImpl: FetchLike, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const inflight = new Set<(reason: ApiErrorKind) => void>();

  async function call(url: string, method: string, body: unknown, token: string | null): Promise<Reply> {
    const headers: Record<string, string> = {};
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (token) headers.authorization = `Bearer ${token}`;
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    let stop!: (reason: ApiErrorKind) => void;
    const stopped = new Promise<never>((_, reject) => {
      stop = (reason) => {
        if (controller) controller.abort();
        reject(new ApiError(reason, 0));
      };
    });
    stopped.catch(() => {});
    inflight.add(stop);
    const timer = setTimeout(() => stop('timeout'), timeoutMs);
    const attempt = (async (): Promise<Reply> => {
      let res;
      try {
        res = await fetchImpl(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: controller ? controller.signal : undefined });
      } catch {
        throw new ApiError('network', 0);
      }
      let json: Body = {};
      try {
        json = ((await res.json()) as Body) || {};
      } catch {
        // A success status with an unreadable body means the connection broke mid-response.
        if (res.status < 400) throw new ApiError('incomplete', res.status);
        json = {};
      }
      return { status: res.status, json, retryAfterMs: retryAfterMs(res.headers) };
    })();
    try {
      return await Promise.race([attempt, stopped]);
    } finally {
      clearTimeout(timer);
      inflight.delete(stop);
    }
  }

  function abortAll(): void {
    for (const stop of [...inflight]) stop('stale');
  }

  return { call, abortAll };
}

export type Network = ReturnType<typeof createNetwork>;

/** Unauthenticated endpoints used to create, rotate and end sessions. */
export function createAuthTransport(baseUrl: string, network: Network): SessionTransport & {
  register(email: string, password: string): Promise<{ user: User; tokens: Tokens }>;
  login(email: string, password: string): Promise<{ user: User; tokens: Tokens }>;
} {
  const tokensFrom = (j: Body): Tokens => ({
    accessToken: String(j.accessToken),
    refreshToken: String(j.refreshToken),
    accessTokenExpiresIn: Number(j.accessTokenExpiresIn),
  });
  async function credentials(path: string, email: string, password: string) {
    const r = await network.call(baseUrl + path, 'POST', { email, password }, null);
    if (r.status !== 200 && r.status !== 201) throw new ApiError(kindFor(r.status, r.json.error), r.status, r.json.error, r.retryAfterMs);
    return { user: r.json.user as User, tokens: tokensFrom(r.json) };
  }
  return {
    register: (email, password) => credentials('/api/auth/register', email, password),
    login: (email, password) => credentials('/api/auth/login', email, password),
    async refresh(refreshToken) {
      try {
        const r = await network.call(baseUrl + '/api/auth/refresh', 'POST', { refreshToken }, null);
        if (r.status === 200) return { ok: true, tokens: tokensFrom(r.json) };
        if (r.status === 401) return { ok: false, kind: 'unauthorized' };
        const kind = kindFor(r.status, r.json.error);
        return {
          ok: false,
          kind: kind === 'rate_limited' ? 'rate_limited' : kind === 'unavailable' ? 'unavailable' : kind === 'network' ? 'network' : 'server',
          retryAfterMs: r.retryAfterMs,
        };
      } catch (err) {
        return { ok: false, kind: err instanceof ApiError && err.kind === 'stale' ? 'stale' : 'network', retryAfterMs: null };
      }
    },
    async logout(accessToken, refreshToken) {
      try {
        const r = await network.call(baseUrl + '/api/auth/logout', 'POST', { refreshToken }, accessToken);
        return r.status === 200 ? 'confirmed' : 'rejected';
      } catch {
        return 'unreachable';
      }
    },
  };
}

/**
 * Authenticated API client. On a 401 it waits for the shared session refresh and retries once.
 * A response or failure that arrives after the session changed (logout, expiry, another account) is
 * reported as stale, never as a result for the new session.
 */
export function createApi(baseUrl: string, session: SessionManager, network: Network) {
  async function request<T = Body>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> {
    const generation = session.generation;
    const stale = () => session.generation !== generation;
    try {
      let r = await network.call(baseUrl + path, method, body, session.accessToken);
      if (r.status === 401) {
        if (stale()) throw new ApiError('stale', 0);
        const outcome = await session.refresh();
        // A rejected refresh ends this session. Report that, rather than "stale".
        if (outcome === 'expired') throw new ApiError('unauthorized', 401);
        if (stale() || outcome === 'stale') throw new ApiError('stale', 0);
        if (outcome !== 'ok') {
          const kind: ApiErrorKind = outcome === 'rate_limited' ? 'rate_limited' : outcome === 'unavailable' ? 'unavailable' : outcome === 'server' ? 'server' : 'network';
          throw new ApiError(kind, 0, 'refresh_failed', session.retryAfterMs);
        }
        r = await network.call(baseUrl + path, method, body, session.accessToken);
        if (r.status === 401) {
          session.expire('session_ended');
          throw new ApiError('unauthorized', 401);
        }
      }
      if (stale()) throw new ApiError('stale', 0);
      if (r.status >= 400) throw new ApiError(kindFor(r.status, r.json.error), r.status, r.json.error, r.retryAfterMs);
      return { status: r.status, body: r.json as T };
    } catch (err) {
      if (stale() && !(err instanceof ApiError && (err.kind === 'stale' || err.kind === 'unauthorized'))) throw new ApiError('stale', 0);
      throw err;
    }
  }
  return { request };
}

export type Api = ReturnType<typeof createApi>;
