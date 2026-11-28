import test from 'node:test';
import assert from 'node:assert/strict';
import { ApiError, createApi, createNetwork } from '../src/core/api.ts';
import { SessionManager } from '../src/core/session.ts';

const user = { id: 'u1', email: 'a@example.test' };

function setup(handler: (url: string, init: any) => Promise<{ status: number; body?: unknown }>) {
  const refreshCalls: string[] = [];
  let refreshResult: any = { ok: true, tokens: { accessToken: 'new', refreshToken: 'r2', accessTokenExpiresIn: 900 } };
  const session = new SessionManager({
    async refresh(rt) {
      refreshCalls.push(rt);
      await new Promise((r) => setTimeout(r, 10));
      return refreshResult;
    },
    async logout() {
      return 'confirmed' as const;
    },
  });
  session.signIn(user, { accessToken: 'old', refreshToken: 'r1', accessTokenExpiresIn: 900 });
  const fetchImpl = async (url: string, init: any) => {
    const r = await handler(url, init);
    return { status: r.status, json: async () => r.body ?? {} };
  };
  const api = createApi('http://x', session, createNetwork(fetchImpl));
  return { api, session, refreshCalls, setRefresh: (v: any) => (refreshResult = v) };
}

test('concurrent requests that hit 401 share one refresh and retry with the new token', async () => {
  const seen: string[] = [];
  const { api, refreshCalls } = setup(async (_url, init) => {
    seen.push(init.headers.authorization);
    return init.headers.authorization === 'Bearer new' ? { status: 200, body: { ok: true } } : { status: 401 };
  });
  const results = await Promise.all(Array.from({ length: 6 }, () => api.request('GET', '/api/conversations')));
  assert.ok(results.every((r) => r.status === 200));
  assert.deepEqual(refreshCalls, ['r1']);
  assert.equal(seen.filter((h) => h === 'Bearer old').length, 6);
  assert.equal(seen.filter((h) => h === 'Bearer new').length, 6);
});

test('a failed refresh ends the session and rejects the request', async () => {
  const { api, session, setRefresh } = setup(async () => ({ status: 401 }));
  setRefresh({ ok: false, kind: 'unauthorized' });
  await assert.rejects(api.request('GET', '/x'), (e: ApiError) => e.kind === 'unauthorized');
  assert.equal(session.state.status, 'expired');
});

test('a response that arrives after logout is discarded', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const { api, session } = setup(async () => {
    await gate;
    return { status: 200, body: { conversations: ['leak'] } };
  });
  const pending = api.request('GET', '/api/conversations');
  await session.logout();
  release();
  await assert.rejects(pending, (e: ApiError) => e.kind === 'stale');
});

test('errors are classified for the interface', async () => {
  const cases: Array<[number | 'throw', string]> = [['throw', 'network'], [503, 'unavailable'], [502, 'network'], [504, 'network'], [404, 'not_found'], [409, 'conflict'], [400, 'invalid'], [429, 'rate_limited'], [500, 'server']];
  for (const [status, kind] of cases) {
    const { api } = setup(async () => {
      if (status === 'throw') throw new TypeError('Failed to fetch');
      return { status, body: { ok: false } };
    });
    await assert.rejects(api.request('GET', '/x'), (e: ApiError) => e.kind === kind, String(status));
  }
});

test('a success status with a broken body is reported as incomplete, not as success', async () => {
  const session = new SessionManager({ async refresh() { return { ok: false, kind: 'network' }; }, async logout() { return 'confirmed' as const; } });
  session.signIn(user, { accessToken: 'a', refreshToken: 'r', accessTokenExpiresIn: 900 });
  const api = createApi('http://x', session, createNetwork(async () => ({ status: 200, json: async () => { throw new SyntaxError('Unexpected end of JSON input'); } })));
  await assert.rejects(api.request('POST', '/api/conversations/c/messages', {}), (e: ApiError) => e.kind === 'incomplete');
});
