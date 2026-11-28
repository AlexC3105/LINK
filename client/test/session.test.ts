import test from 'node:test';
import assert from 'node:assert/strict';
import { SessionManager } from '../src/core/session.ts';
import type { SessionTransport } from '../src/core/session.ts';

const user = { id: 'u1', email: 'a@example.test' };
const tokens = (n: number) => ({ accessToken: `a${n}`, refreshToken: `r${n}`, accessTokenExpiresIn: 900 });

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

function transport(overrides: Partial<SessionTransport> = {}) {
  const calls: string[] = [];
  const t: SessionTransport = {
    async refresh(rt) {
      calls.push(rt);
      return { ok: true, tokens: tokens(2) };
    },
    async logout() {
      return 'confirmed' as const;
    },
    ...overrides,
  };
  return { t, calls };
}

test('concurrent refresh calls share one request', async () => {
  const gate = deferred<void>();
  const calls: string[] = [];
  const s = new SessionManager({
    async refresh(rt) {
      calls.push(rt);
      await gate.promise;
      return { ok: true, tokens: tokens(2) };
    },
    async logout() {
      return 'confirmed' as const;
    },
  });
  s.signIn(user, tokens(1));
  const all = Promise.all([s.refresh(), s.refresh(), s.refresh(), s.refresh(), s.refresh()]);
  gate.resolve();
  assert.deepEqual(await all, ['ok', 'ok', 'ok', 'ok', 'ok']);
  assert.deepEqual(calls, ['r1']);
  assert.equal(s.accessToken, 'a2');
  // A later refresh uses the rotated token.
  await s.refresh();
  assert.deepEqual(calls, ['r1', 'r2']);
});

test('a rejected refresh expires the session', async () => {
  const { t } = transport({ refresh: async () => ({ ok: false, kind: 'unauthorized' }) });
  const s = new SessionManager(t);
  s.signIn(user, tokens(1));
  assert.equal(await s.refresh(), 'expired');
  assert.deepEqual(s.state, { status: 'expired', reason: 'refresh_failed' });
  assert.equal(s.accessToken, null);
});

test('an unreachable server keeps the session and reports unavailable', async () => {
  const { t } = transport({ refresh: async () => ({ ok: false, kind: 'network' }) });
  const s = new SessionManager(t);
  s.signIn(user, tokens(1));
  assert.equal(await s.refresh(), 'network', 'temporary failure, reported with its cause');
  assert.equal(s.state.status, 'active');
  assert.equal(s.accessToken, 'a1');
});

test('logout during a refresh: the late refresh result cannot restore the session', async () => {
  const gate = deferred<void>();
  const s = new SessionManager({
    async refresh() {
      await gate.promise;
      return { ok: true, tokens: tokens(2) };
    },
    async logout() {
      return 'confirmed' as const;
    },
  });
  s.signIn(user, tokens(1));
  const pending = s.refresh();
  const out = await s.logout();
  gate.resolve();
  assert.equal(await pending, 'stale');
  assert.equal(out.serverConfirmed, true);
  assert.equal(s.accessToken, null);
  assert.deepEqual(s.state, { status: 'signed_out', serverConfirmed: true, logout: 'confirmed' });
});

test('account switch during a refresh keeps the new account', async () => {
  const gate = deferred<void>();
  const s = new SessionManager({
    async refresh() {
      await gate.promise;
      return { ok: true, tokens: tokens(9) };
    },
    async logout() {
      return 'confirmed' as const;
    },
  });
  s.signIn(user, tokens(1));
  const pending = s.refresh();
  s.signIn({ id: 'u2', email: 'b@example.test' }, tokens(5));
  gate.resolve();
  assert.equal(await pending, 'stale');
  assert.equal(s.accessToken, 'a5');
  assert.equal(s.currentUser?.id, 'u2');
});

test('logout reports whether the server confirmed it', async () => {
  const failing = new SessionManager(transport({ logout: async () => { throw new Error('offline'); } }).t);
  failing.signIn(user, tokens(1));
  assert.deepEqual(await failing.logout(), { serverConfirmed: false, result: 'unreachable' });
  assert.deepEqual(failing.state, { status: 'signed_out', serverConfirmed: false, logout: 'unreachable' });
  const refused = new SessionManager(transport({ logout: async () => 'rejected' as const }).t);
  refused.signIn(user, tokens(1));
  assert.deepEqual(await refused.logout(), { serverConfirmed: false, result: 'rejected' });
});

test('tokens are held in memory only', async () => {
  const s = new SessionManager(transport().t);
  s.signIn(user, tokens(1));
  assert.equal(typeof (globalThis as any).localStorage, 'undefined');
  assert.equal(JSON.stringify(s.state).includes('a1'), false);
});
