// Two-user browser workflow against the real backend, a disposable database and the production web build.
// Usage: node e2e/workflow.mjs  (E2E_OUT=<dir> keeps results, E2E_DIST=<dir> reuses a build, E2E_SCREENSHOTS=<dir>)
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { buildClient, clientDir, launchChrome, os, serverDir, sleep, startBackend, startPostgres, startProxy } from './infra.mjs';

const TTL = 12;
const out = process.env.E2E_OUT || fs.mkdtempSync(path.join(os.tmpdir(), 'link-e2e-'));
fs.mkdirSync(out, { recursive: true });
const shots = process.env.E2E_SCREENSHOTS || path.join(out, 'screenshots');
fs.mkdirSync(shots, { recursive: true });
const run = crypto.randomBytes(3).toString('hex');
const email = (n) => `${n}-${run}@example.test`;
const PASSWORD = 'Synthetic-Pass-123';
const results = [];
const errors = [];
const { io: socketClient } = createRequire(path.join(serverDir, 'package.json'))('socket.io-client');

// ---------------------------------------------------------------------------------------------- pages

async function openPage(chrome, url, name, { width = 1440, height = 900 } = {}) {
  const { browserContextId } = await chrome.send('Target.createBrowserContext', { disposeOnDetach: true });
  const { targetId } = await chrome.send('Target.createTarget', { url: 'about:blank', browserContextId });
  const { sessionId } = await chrome.send('Target.attachToTarget', { targetId, flatten: true });
  const s = (method, params) => chrome.send(method, params, sessionId);
  chrome.onEvent((msg) => {
    if (msg.sessionId !== sessionId) return;
    if (msg.method === 'Runtime.exceptionThrown') errors.push({ page: name, error: msg.params.exceptionDetails.text + ' ' + (msg.params.exceptionDetails.exception?.description || '') });
  });
  await s('Page.enable');
  await s('Runtime.enable');
  await s('Network.enable');
  const page = {
    name,
    s,
    async viewport(w, h) {
      await s('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: w < 768 });
    },
    async eval(expression) {
      const r = await s('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(`eval failed on ${name}: ${r.exceptionDetails.text} ${r.exceptionDetails.exception?.description || ''}`);
      return r.result.value;
    },
    async waitFor(expression, what, ms = 15000) {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        try {
          if (await page.eval(expression)) return;
        } catch {}
        await sleep(100);
      }
      throw new Error(`${name}: timed out waiting for ${what}`);
    },
    has: (id) => page.eval(`!!document.querySelector('[data-testid="${id}"]')`),
    text: (id) => page.eval(`(document.querySelector('[data-testid="${id}"]') || {}).textContent || ''`),
    texts: (id) => page.eval(`[...document.querySelectorAll('[data-testid="${id}"]')].map((e) => e.textContent)`),
    count: (selector) => page.eval(`document.querySelectorAll(${JSON.stringify(selector)}).length`),
    async click(id, index = 0) {
      const box = await page.eval(`(() => { const el = document.querySelectorAll('[data-testid="${id}"]')[${index}]; if (!el) return null; el.scrollIntoView({ block: 'center' }); const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
      if (!box) throw new Error(`${name}: no element ${id}`);
      for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
        await s('Input.dispatchMouseEvent', { type, x: box.x, y: box.y, button: 'left', clickCount: 1 });
      }
    },
    async type(id, text) {
      await page.eval(`document.querySelector('[data-testid="${id}"]').focus()`);
      await s('Input.insertText', { text });
    },
    async key(key, modifiers = 0) {
      const def = { Enter: { code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' }, Tab: { code: 'Tab', windowsVirtualKeyCode: 9 } }[key];
      await s('Input.dispatchKeyEvent', { type: 'keyDown', key, modifiers, ...def });
      await s('Input.dispatchKeyEvent', { type: 'keyUp', key, modifiers, code: def.code, windowsVirtualKeyCode: def.windowsVirtualKeyCode });
    },
    /** Presses Tab until the element with this test id has focus. Returns the number of presses. */
    async tabTo(id, max = 60) {
      for (let i = 1; i <= max; i++) {
        await page.key('Tab');
        if ((await page.eval(`document.activeElement?.getAttribute('data-testid')`)) === id) return i;
      }
      throw new Error(`${name}: Tab never reached ${id}`);
    },
    focused: () => page.eval(`document.activeElement?.getAttribute('data-testid') || document.activeElement?.tagName`),
    async offline(on) {
      await s('Network.emulateNetworkConditions', { offline: on, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    },
    async screenshot(file) {
      await sleep(200);
      const { data } = await s('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(shots, file), Buffer.from(data, 'base64'));
    },
  };
  await page.viewport(width, height);
  await s('Page.navigate', { url });
  await page.waitFor(`!!document.querySelector('[data-testid="auth-email"]')`, 'sign-in screen');
  return page;
}

async function register(page, address) {
  await page.click('tab-register');
  await page.type('auth-email', address);
  await page.type('auth-password', PASSWORD);
  await page.click('auth-submit');
  await page.waitFor(`document.querySelector('[data-testid="connection-status"]')?.textContent === 'Connected'`, 'connected after registration');
}

async function signIn(page, address) {
  await page.click('tab-signin');
  await page.type('auth-email', address);
  await page.type('auth-password', PASSWORD);
  await page.click('auth-submit');
  await page.waitFor(`document.querySelector('[data-testid="connection-status"]')?.textContent === 'Connected'`, 'connected after sign-in');
}

async function send(page, text) {
  await page.type('composer-input', text);
  await page.click('composer-send');
}

const pollUntil = async (fn, what, ms = 15000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${what}`);
};

let currentPages = {};
async function step(n, name, fn) {
  const t0 = Date.now();
  try {
    const detail = await fn();
    results.push({ n, name, ok: true, detail: detail || '', ms: Date.now() - t0 });
    console.log(`PASS ${n} ${name}${detail ? ` (${detail})` : ''}`);
  } catch (err) {
    const state = {};
    for (const [k, pg] of Object.entries(currentPages)) {
      try {
        state[k] = await pg.eval(`({ connection: document.querySelector('[data-testid="connection-status"]')?.textContent, banner: document.querySelector('[data-testid="service-banner"]')?.textContent, failed: document.querySelectorAll('[data-testid="message-own-unconfirmed"], [data-testid="message-own-rejected"]').length })`);
        await pg.screenshot(`failure-${n}-${k}.png`);
      } catch (e) {
        state[k] = String(e.message);
      }
    }
    results.push({ n, name, ok: false, detail: err.message, ms: Date.now() - t0, state });
    console.log(`FAIL ${n} ${name}: ${err.message}`);
    throw err;
  }
}

// --------------------------------------------------------------------------------------------- workflow

const PRESERVED = [
  'hello a<b & c',
  '<img src=x onerror="window.__xss=1">',
  '<script>window.__xss=2</script>',
  'quotes " \' ` and backslash \\',
  'line one\nline two\nline three',
  'Unicode: café, Ελληνικά, 日本語, العربية',
  'Emoji: 😀 👩🏽‍💻 🇲🇩',
];

async function main() {
  const pg = await startPostgres(out);
  const dist = process.env.E2E_DIST || buildClient(out);
  // The proxy origin must be known to the backend's CORS list, so reserve it first.
  let proxy;
  const placeholderBackend = { port: 0 };
  proxy = await startProxy({ dist, backend: placeholderBackend });
  const backend = await startBackend({ databaseUrl: pg.url, corsOrigin: proxy.origin, accessTtlSeconds: TTL });
  placeholderBackend.port = backend.port;
  const chrome = await launchChrome(out);
  const url = proxy.origin + '/';
  const pages = {};
  currentPages = pages;
  const accountIds = {};
  let conversationId;

  try {
    await step(0, 'Sign-in screen shows the privacy boundary', async () => {
      pages.A = await openPage(chrome, url, 'A');
      const note = await pages.A.text('privacy-note');
      for (const phrase of ['plain text', 'server operator can read', 'no end-to-end encryption', 'no TLS', 'not verified']) {
        if (!note.includes(phrase)) throw new Error(`privacy note lacks "${phrase}"`);
      }
      const body = await pages.A.eval('document.body.innerText');
      if (/sponsor|donat|encrypted messenger|untraceable|anonymous messaging|\bAI\b/i.test(body)) throw new Error('unsupported or fundraising text present');
      await pages.A.screenshot('sign-in-desktop.png');
      return 'privacy note complete, no unsupported claims';
    });

    await step(1, 'Register two synthetic accounts', async () => {
      await register(pages.A, email('alice'));
      pages.B = await openPage(chrome, url, 'B');
      await register(pages.B, email('bob'));
      const rows = await pg.query('SELECT id, email FROM users ORDER BY email');
      for (const r of rows) accountIds[r.email] = r.id;
      if (rows.length !== 2) throw new Error(`expected 2 users, found ${rows.length}`);
      return 'alice and bob registered and connected';
    });

    await step(2, 'Sign in through isolated browser contexts', async () => {
      pages.C = await openPage(chrome, url, 'C');
      await register(pages.C, email('carol'));
      await pages.C.click('logout');
      await pages.C.waitFor(`document.querySelector('[data-testid="auth-notice"]')?.textContent.includes('server ended this session')`, 'confirmed logout notice');
      await signIn(pages.C, email('carol'));
      const who = await Promise.all(['A', 'B', 'C'].map((k) => pages[k].text('current-user')));
      if (who.join() !== [email('alice'), email('bob'), email('carol')].join()) throw new Error(`contexts mixed: ${who}`);
      return 'three contexts hold three separate in-memory sessions';
    });

    await step(3, 'Send a conversation request', async () => {
      await pages.A.type('request-email', email('bob'));
      await pages.A.click('request-send');
      await pages.A.waitFor(`document.querySelector('[data-testid="request-status"]')?.textContent.startsWith('Request sent')`, 'request status');
      const known = await pages.A.text('request-status');
      await pages.A.type('request-email', email('nobody'));
      await pages.A.click('request-send');
      await pages.A.waitFor(`document.querySelector('[data-testid="request-status"]')?.textContent.includes('${email('nobody')}')`, 'second status');
      const unknown = await pages.A.text('request-status');
      if (known.replace(email('bob'), 'X') !== unknown.replace(email('nobody'), 'X')) throw new Error('unknown address answered differently');
      await pages.B.waitFor(`!!document.querySelector('[data-testid="incoming-${email('alice')}"]')`, 'incoming request on B (live)');
      await pages.B.screenshot('request-incoming-desktop.png');
      return 'request delivered live, unregistered address answered identically';
    });

    await step(4, 'Messaging is unavailable before acceptance', async () => {
      if (await pages.A.has(`conversation-${email('bob')}`)) throw new Error('conversation listed before acceptance');
      if (await pages.A.has('composer-input')) throw new Error('composer shown before acceptance');
      if (!(await pages.A.has(`outgoing-${email('bob')}`))) throw new Error('outgoing request not shown');
      const n = (await pg.query('SELECT count(*)::int AS n FROM conversations'))[0].n;
      if (n !== 0) throw new Error('conversation exists in the database');
      return 'no conversation, no composer, request shown as waiting';
    });

    await step(5, 'Recipient accepts the request', async () => {
      await pages.B.click('request-accept');
      await pages.B.waitFor(`!!document.querySelector('[data-testid="composer-input"]')`, 'thread on B');
      await pages.B.waitFor(`document.activeElement?.getAttribute('data-testid') === 'thread-title'`, 'focus moved to the new conversation after accept');
      await pages.A.waitFor(`!!document.querySelector('[data-testid="conversation-${email('bob')}"]')`, 'conversation on A (live)');
      conversationId = (await pg.query('SELECT id FROM conversations'))[0].id;
      await pages.A.click(`conversation-${email('bob')}`);
      await pages.A.waitFor(`!!document.querySelector('[data-testid="composer-input"]')`, 'thread on A');
      return 'conversation created by acceptance and opened on both sides';
    });

    await step(6, 'Exchange messages in real time with exact content', async () => {
      await pages.A.type('composer-input', 'typing check');
      await pages.B.waitFor(`document.querySelector('[data-testid="thread-presence"]')?.textContent.startsWith('Typing')`, 'typing indicator on B');
      await pages.A.eval(`(() => { const el = document.querySelector('[data-testid="composer-input"]'); const set = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set; set.call(el, ''); el.dispatchEvent(new Event('input', { bubbles: true })); })()`);
      for (const text of PRESERVED) {
        await send(pages.A, text);
        await pages.B.waitFor(`[...document.querySelectorAll('[data-testid="message-text"]')].some((e) => e.textContent === ${JSON.stringify(text)})`, `live delivery of ${JSON.stringify(text.slice(0, 20))}`);
      }
      await send(pages.B, 'Reply from bob ✓');
      await pages.A.waitFor(`[...document.querySelectorAll('[data-testid="message-text"]')].some((e) => e.textContent === 'Reply from bob ✓')`, 'reply on A');
      const xss = await Promise.all(['A', 'B'].map((k) => pages[k].eval('window.__xss === undefined && document.querySelectorAll("[data-testid=message-list] img, [data-testid=message-list] script").length === 0')));
      if (!xss.every(Boolean)) throw new Error('HTML in a message was interpreted');
      return `${PRESERVED.length + 1} messages delivered live, HTML-like text inert`;
    });

    await step(7, 'Content and order match on both sides and in the database', async () => {
      const expected = [...PRESERVED, 'Reply from bob ✓'];
      for (const k of ['A', 'B']) {
        const shown = await pages[k].texts('message-text');
        if (JSON.stringify(shown) !== JSON.stringify(expected)) throw new Error(`${k} shows ${JSON.stringify(shown)}`);
      }
      const rows = await pg.query('SELECT text, seq FROM messages WHERE conversation_id = $1 ORDER BY seq', [conversationId]);
      if (JSON.stringify(rows.map((r) => r.text)) !== JSON.stringify(expected)) throw new Error('database differs');
      if (rows.some((r, i) => Number(r.seq) !== i + 1)) throw new Error('sequence has gaps');
      return 'identical text and order on A, B and in PostgreSQL (seq 1 to 8)';
    });

    await step(8, 'Delivery and read receipts follow server events', async () => {
      await pages.A.waitFor(`document.querySelectorAll('[data-testid="message-own-read"]').length === ${PRESERVED.length}`, 'all of A\'s messages read');
      const status = await pg.query('SELECT count(*)::int AS n FROM message_status WHERE read_at IS NOT NULL AND user_id = $1', [accountIds[email('bob')]]);
      if (status[0].n !== PRESERVED.length) throw new Error(`database has ${status[0].n} read receipts`);
      await pages.A.screenshot('conversation-desktop.png');
      await pages.B.screenshot('conversation-recipient-desktop.png');
      return `A shows Read for ${PRESERVED.length} messages, backed by ${status[0].n} read_at rows`;
    });

    await step(9, 'Disconnect one client', async () => {
      await pages.B.offline(true);
      await pages.B.waitFor(`document.querySelector('[data-testid="connection-status"]')?.textContent === 'Offline'`, 'B offline state');
      await pages.A.waitFor(`document.querySelector('[data-testid="thread-presence"]')?.textContent.startsWith('Last seen')`, 'A sees B last seen');
      return 'B shows Offline, A shows last seen';
    });

    const missed = ['While you were away 1', 'While you were away 2', 'While you were away 3'];
    await step(10, 'Send messages while the other client is disconnected', async () => {
      for (const t of missed) await send(pages.A, t);
      await pages.A.waitFor(`document.querySelectorAll('[data-testid="message-own-sent"]').length === 3`, 'three Sent (not delivered) statuses');
      const delivered = await pg.query(`SELECT count(*)::int AS n FROM message_status ms JOIN messages m ON m.id = ms.message_id WHERE m.text LIKE 'While you were away%'`);
      if (delivered[0].n !== 0) throw new Error('marked delivered while offline');
      const shown = await pages.B.texts('message-text');
      if (missed.some((t) => shown.includes(t))) throw new Error('offline client displayed messages');
      return 'stored with seq, shown as Sent only, no delivery recorded';
    });

    await step(11, 'Reconnect and recover the missed messages', async () => {
      await pages.B.offline(false);
      await pages.B.waitFor(`document.querySelector('[data-testid="connection-status"]')?.textContent === 'Connected'`, 'B reconnected');
      await pages.B.waitFor(`${JSON.stringify(missed)}.every((t) => [...document.querySelectorAll('[data-testid="message-text"]')].some((e) => e.textContent === t))`, 'missed messages on B');
      const shown = await pages.B.texts('message-text');
      const tail = shown.slice(-3);
      if (JSON.stringify(tail) !== JSON.stringify(missed)) throw new Error(`order after catch-up: ${JSON.stringify(tail)}`);
      if (new Set(shown).size !== shown.length) throw new Error('duplicates after catch-up');
      await pages.A.waitFor(`document.querySelectorAll('[data-testid="message-own-read"]').length === ${PRESERVED.length + 3}`, 'A sees them read');
      const catchUp = proxy.log.some((e) => e.path === `/api/conversations/${conversationId}/messages` && e.method === 'GET' && e.status === 200);
      if (!catchUp) throw new Error('no catch-up request observed');
      return 'three missed messages recovered in order, no duplicates, then read';
    });

    await step(12, 'Lost response: reconciled by the live event, or retried with the same id', async () => {
      const count = async (t) => (await pg.query('SELECT count(*)::int AS n FROM messages WHERE text = $1', [t]))[0].n;
      const bubbles = async (page, t) => (await page.texts('message-text')).filter((x) => x === t).length;
      // a) Socket connected: the stored message reaches the sender over the socket, so no failure is shown.
      const t1 = 'Confirmed by the live event';
      proxy.control.dropNextMessagePost = true;
      await send(pages.A, t1);
      await pages.B.waitFor(`[...document.querySelectorAll('[data-testid="message-text"]')].some((e) => e.textContent === ${JSON.stringify(t1)})`, 'B received a)');
      await sleep(500);
      if ((await pages.A.has('message-own-unconfirmed')) || (await pages.A.has('message-own-rejected'))) throw new Error('a) shown as failed although the server confirmed it');
      if ((await count(t1)) !== 1 || (await bubbles(pages.A, t1)) !== 1) throw new Error('a) duplicated');
      // b) Socket down too: the page has no evidence, so it shows Not sent. Retry reuses the client id.
      const t2 = 'Message A, response lost';
      proxy.control.blockSockets = true;
      proxy.control.cutSockets();
      await pages.A.waitFor(`document.querySelector('[data-testid="connection-status"]')?.textContent === 'Reconnecting'`, 'A reconnecting');
      proxy.control.dropNextMessagePost = true;
      await send(pages.A, t2);
      await pages.A.waitFor(`!!document.querySelector('[data-testid="message-own-unconfirmed"]')`, 'b) unconfirmed state on A');
      if ((await count(t2)) !== 1) throw new Error('b) server did not store the first attempt');
      const why = await pages.A.eval(`document.querySelector('[data-testid="message-own-unconfirmed"]').textContent`);
      if (!why.includes('Not confirmed') || !why.includes('may already be saved')) throw new Error(`b) explanation: ${why}`);
      if (!(await pages.A.text('thread-presence')).includes('unavailable while disconnected')) throw new Error('b) stale presence shown while disconnected');
      await pages.A.screenshot('message-unconfirmed-desktop.png');
      await pages.A.click('message-retry');
      await pages.A.waitFor(`!document.querySelector('[data-testid="message-own-unconfirmed"]') && !document.querySelector('[data-testid="message-own-sending"]')`, 'b) retry confirmed');
      const retryStatus = proxy.log.filter((e) => e.method === 'POST' && e.path.endsWith('/messages')).at(-1).status;
      proxy.control.blockSockets = false;
      await pages.A.waitFor(`document.querySelector('[data-testid="connection-status"]')?.textContent === 'Connected'`, 'A reconnected', 30000);
      await pages.B.waitFor(`[...document.querySelectorAll('[data-testid="message-text"]')].some((e) => e.textContent === ${JSON.stringify(t2)})`, 'B recovered b) after reconnect', 30000);
      const rows = await count(t2);
      const onA = await bubbles(pages.A, t2);
      const onB = await bubbles(pages.B, t2);
      if (rows !== 1 || onA !== 1 || onB !== 1 || retryStatus !== 200) throw new Error(`b) rows ${rows}, A ${onA}, B ${onB}, retry status ${retryStatus}`);
      return `a) confirmed over the socket, no false failure; b) Not confirmed (it was stored), retry answered 200 as a duplicate, one row and one bubble each`;
    });

    await step('12b', 'Database outage is shown honestly and recovers', async () => {
      pg.stop();
      await send(pages.A, 'Message B, database outage');
      await pages.A.waitFor(`document.querySelector('[data-testid="service-banner"]')?.textContent.includes('database is not responding')`, 'database banner');
      await pages.A.waitFor(`!!document.querySelector('[data-testid="message-own-rejected"]')`, 'message kept as Not sent (the server answered 503 before saving)');
      const why12b = await pages.A.eval(`document.querySelector('[data-testid="message-own-rejected"]').textContent`);
      if (!why12b.includes('not saved')) throw new Error(`12b explanation: ${why12b}`);
      await pages.A.screenshot('database-unavailable-desktop.png');
      pg.start();
      await pages.A.waitFor(`!document.querySelector('[data-testid="service-banner"]')`, 'banner cleared after recovery', 30000);
      await pages.A.click('message-retry');
      await pages.A.waitFor(`!document.querySelector('[data-testid="message-own-rejected"]')`, 'retry after recovery');
      return 'banner shown, message kept as Not sent (server said not saved), banner cleared by health check, retry succeeded';
    });

    await step('12c', 'Backend outage shows reconnecting and recovers', async () => {
      await backend.stop();
      await pages.A.waitFor(`document.querySelector('[data-testid="connection-status"]')?.textContent === 'Reconnecting'`, 'reconnecting state');
      await send(pages.A, 'Message C, server restart');
      await pages.A.waitFor(`document.querySelector('[data-testid="service-banner"]')?.textContent.includes('cannot be reached')`, 'unreachable banner');
      await backend.start();
      await pages.A.waitFor(`document.querySelector('[data-testid="connection-status"]')?.textContent === 'Connected'`, 'reconnected after restart', 30000);
      await pages.A.waitFor(`!document.querySelector('[data-testid="service-banner"]')`, 'banner cleared', 30000);
      await pages.A.click('message-retry');
      await pages.A.waitFor(`!document.querySelector('[data-testid="message-own-unconfirmed"]') && !document.querySelector('[data-testid="message-own-rejected"]')`, 'retry after restart');
      return 'Reconnecting, message shown as Not confirmed (no answer), then Connected after restart and retried';
    });

    await step(13, 'Expired access token: concurrent requests share one refresh', async () => {
      // Socket blocked so only the API path can refresh. The proxy slows the refresh so the other requests
      // hit 401 while it is still in flight.
      proxy.control.blockSockets = true;
      proxy.control.cutSockets();
      await pages.A.waitFor(`document.querySelector('[data-testid="connection-status"]')?.textContent === 'Reconnecting'`, 'A socket down');
      await sleep((TTL + 2) * 1000);
      proxy.control.delayRefreshMs = 1500;
      const before = (await pg.query(`SELECT count(*)::int AS n FROM refresh_tokens rt JOIN users u ON u.id = rt.user_id WHERE u.email = $1 AND rt.rotated_at IS NOT NULL`, [email('alice')]))[0].n;
      const mark = Date.now();
      await send(pages.A, 'First after expiry');
      await send(pages.A, 'Second after expiry');
      await pages.A.type('request-email', email('dave'));
      await pages.A.click('request-send');
      await pages.A.waitFor(`document.querySelector('[data-testid="request-status"]')?.textContent.includes('${email('dave')}')`, 'request after expiry');
      await pages.A.waitFor(`['First after expiry', 'Second after expiry'].every((t) => [...document.querySelectorAll('[data-testid="message-text"]')].some((e) => e.textContent === t)) && !document.querySelector('[data-testid="message-own-sending"]') && !document.querySelector('[data-testid="message-own-unconfirmed"]') && !document.querySelector('[data-testid="message-own-rejected"]')`, 'both messages confirmed');
      proxy.control.delayRefreshMs = 0;
      // Other open accounts (carol) also hold expired tokens and refresh once sockets return, so the
      // proxy window ends here. alice's own count is then checked in the database after her reconnect.
      const windowEnd = Date.now();
      proxy.control.blockSockets = false;
      await pages.A.waitFor(`document.querySelector('[data-testid="connection-status"]')?.textContent === 'Connected'`, 'socket reconnected with the new token', 30000);
      await sleep(500);
      const window = proxy.log.filter((e) => e.t >= mark && e.t <= windowEnd);
      const refreshes = window.filter((e) => e.path === '/api/auth/refresh');
      const rejected = window.filter((e) => e.status === 401 && e.path !== '/api/auth/refresh');
      const after = (await pg.query(`SELECT count(*)::int AS n FROM refresh_tokens rt JOIN users u ON u.id = rt.user_id WHERE u.email = $1 AND rt.rotated_at IS NOT NULL`, [email('alice')]))[0].n;
      const replay = (await pg.query(`SELECT count(*)::int AS n FROM sessions WHERE revoke_reason = 'refresh_replay'`))[0].n;
      if (rejected.length < 2) throw new Error(`only ${rejected.length} request(s) hit 401, so concurrency was not exercised`);
      if (refreshes.length !== 1 || refreshes[0].status !== 200) throw new Error(`refresh requests: ${JSON.stringify(refreshes)}`);
      if (after - before !== 1 || replay !== 0) throw new Error(`rotated ${after - before}, replay revocations ${replay}`);
      const allRefresh = proxy.log.filter((e) => e.path === '/api/auth/refresh');
      // A 503 during the deliberate database outage is expected. A 401 would mean a token was sent twice.
      if (allRefresh.some((e) => e.status === 401)) throw new Error('a refresh was rejected during the run');
      const outage = allRefresh.filter((e) => e.status === 503).length;
      return `${rejected.length} concurrent requests rejected with 401 shared 1 refresh, alice's token rotated once in total including the socket reconnect, no replay revocation; ${allRefresh.length} refreshes in the whole run, none rejected with 401 (${outage} answered 503 during the database outage)`;
    });

    await step(14, 'Revoked session stops receiving messages', async () => {
      const login = await (await fetch(`${backend.url}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: email('bob'), password: PASSWORD }) })).json();
      const r = await fetch(`${backend.url}/api/auth/logout-all`, { method: 'POST', headers: { authorization: `Bearer ${login.accessToken}` } });
      if (r.status !== 200) throw new Error(`logout-all ${r.status}`);
      await pages.B.waitFor(`!!document.querySelector('[data-testid="session-expired"]')`, 'session ended screen on B');
      await pages.B.waitFor(`document.activeElement?.getAttribute('data-testid') === 'expired-heading'`, 'focus on the session-ended explanation');
      await pages.B.screenshot('session-ended-desktop.png');
      await send(pages.A, 'Not for a revoked session');
      await pages.A.waitFor(`[...document.querySelectorAll('[data-testid="message-text"]')].some((e) => e.textContent === 'Not for a revoked session')`, 'A sent');
      await sleep(800);
      const leaked = await pages.B.eval(`document.body.innerText.includes('Not for a revoked session') || document.body.innerText.includes('While you were away')`);
      if (leaked) throw new Error('revoked page still shows or received messages');
      const active = await pg.query(`SELECT count(*)::int AS n FROM sessions s JOIN users u ON u.id = s.user_id WHERE u.email = $1 AND s.revoked_at IS NULL`, [email('bob')]);
      if (active[0].n !== 0) throw new Error('bob still has active sessions');
      return 'B shows Session ended, message data cleared, nothing received after revocation';
    });

    await step('14b', 'Third account cannot read, send, accept or join', async () => {
      const login = await (await fetch(`${backend.url}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: email('carol'), password: PASSWORD }) })).json();
      const auth = { authorization: `Bearer ${login.accessToken}`, 'content-type': 'application/json' };
      const read = await fetch(`${backend.url}/api/conversations/${conversationId}/messages`, { headers: auth });
      const post = await fetch(`${backend.url}/api/conversations/${conversationId}/messages`, { method: 'POST', headers: auth, body: JSON.stringify({ client_message_id: crypto.randomUUID(), text: 'intrude' }) });
      const reqId = (await pg.query('SELECT id FROM conversation_requests WHERE recipient_email = $1', [email('bob')]))[0].id;
      const accept = await fetch(`${backend.url}/api/conversation-requests/${reqId}/accept`, { method: 'POST', headers: auth });
      const sock = socketClient(backend.url, { auth: { token: login.accessToken }, transports: ['websocket'], reconnection: false, forceNew: true });
      await new Promise((r, j) => { sock.once('connect', r); sock.once('connect_error', j); });
      const join = await new Promise((r) => sock.emit('conversation:join', { conversationId }, r));
      sock.close();
      const shownToC = await pages.C.eval(`document.body.innerText.includes(${JSON.stringify(email('alice'))}) || document.body.innerText.includes('hello a<b')`);
      const codes = [read.status, post.status, accept.status];
      if (codes.join() !== '404,404,404' || join.ok !== false || shownToC) throw new Error(`codes ${codes}, join ${JSON.stringify(join)}, shown ${shownToC}`);
      return `read 404, send 404, accept 404, socket join refused, nothing shown in carol's browser`;
    });

    await step(15, 'Log out', async () => {
      await pages.A.click('logout');
      await pages.A.waitFor(`document.querySelector('[data-testid="auth-notice"]')?.textContent.includes('server ended this session')`, 'confirmed logout');
      const s = await pg.query(`SELECT revoke_reason FROM sessions s JOIN users u ON u.id = s.user_id WHERE u.email = $1 AND s.revoked_at IS NOT NULL ORDER BY s.created_at DESC LIMIT 1`, [email('alice')]);
      if (!s[0] || s[0].revoke_reason !== 'logout') throw new Error('session not revoked on the server');
      const leftover = await pages.A.eval(`document.body.innerText.includes('hello a<b')`);
      if (leftover) throw new Error('messages still visible after logout');
      return 'server confirmed, session revoke_reason=logout, no message text left in the page';
    });

    await step('15b', 'Account switch in the same browser shows nothing from the previous account', async () => {
      await signIn(pages.A, email('carol'));
      const body = await pages.A.eval('document.body.innerText');
      if (body.includes(email('bob')) || body.includes('hello a<b')) throw new Error('previous account data visible');
      return 'carol sees an empty account in alice\'s former tab';
    });

    await step(16, 'Keyboard-only workflow', async () => {
      const K = await openPage(chrome, url, 'K');
      const focusId = () => K.eval(`document.activeElement?.getAttribute('data-testid') || document.activeElement?.tagName`);
      await K.click('tab-signin');
      await K.eval(`document.activeElement.blur(); document.body.focus()`);
      const order = [];
      for (let i = 0; i < 6; i++) {
        await K.key('Tab');
        order.push(await focusId());
      }
      const want = ['auth-email', 'auth-password', 'auth-submit'];
      if (want.some((id) => !order.includes(id)) || order.indexOf('auth-email') > order.indexOf('auth-password') || order.indexOf('auth-password') > order.indexOf('auth-submit')) {
        throw new Error(`focus order ${order}`);
      }
      const outline = await K.eval(`(() => { const el = document.querySelector('[data-testid="auth-submit"]'); el.focus(); const cs = getComputedStyle(el); return cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) >= 2; })()`);
      if (!outline) throw new Error('no visible focus outline');
      await K.eval(`document.querySelector('[data-testid="auth-email"]').focus()`);
      await K.s('Input.insertText', { text: email('alice') });
      await K.key('Tab');
      await K.s('Input.insertText', { text: PASSWORD });
      await K.key('Enter');
      await K.waitFor(`document.querySelector('[data-testid="connection-status"]')?.textContent === 'Connected'`, 'signed in by keyboard');
      const tabsToConversation = await K.tabTo(`conversation-${email('bob')}`);
      await K.key('Enter');
      await K.waitFor(`!!document.querySelector('[data-testid="composer-input"]')`, 'conversation opened by keyboard');
      // A new session has seen no receipt events, so Read here comes from the receipt times in history.
      await K.waitFor(`document.querySelectorAll('[data-testid="message-own-read"]').length >= ${PRESERVED.length}`, 'receipts restored from history');
      const tabsToHistory = await K.tabTo('message-list');
      const tabsToComposer = await K.tabTo('composer-input');
      await K.s('Input.insertText', { text: 'Sent with the keyboard' });
      await K.key('Enter', 8);
      await K.s('Input.insertText', { text: 'second line' });
      await K.key('Enter');
      await K.waitFor(`[...document.querySelectorAll('[data-testid="message-text"]')].some((e) => e.textContent === 'Sent with the keyboard\\nsecond line')`, 'multiline message sent with Shift+Enter then Enter');
      pages.K = K;
      return `focus order ${order.filter((x) => x.startsWith('auth')).join(' > ')}, visible outline, Enter submits; real Tab presses reach the conversation (${tabsToConversation}), the history (${tabsToHistory} more) and the composer (${tabsToComposer} more); Shift+Enter adds a line; receipts restored from history`;
    });

    await step(17, 'Responsive layouts at 320, 390, 768, 1024 and 1440 px', async () => {
      const K = pages.K;
      const report = [];
      for (const w of [320, 390, 768, 1024, 1440]) {
        await K.viewport(w, w < 768 ? 844 : 900);
        await sleep(300);
        const m = await K.eval(`(() => ({ overflow: document.documentElement.scrollWidth > window.innerWidth + 1, composer: !!document.querySelector('[data-testid="composer-input"]'), sidebar: !!document.querySelector('[data-testid="request-email"]'), back: !!document.querySelector('[data-testid="thread-back"]') }))()`);
        if (m.overflow) throw new Error(`horizontal overflow at ${w}px`);
        if (w < 768 && (!m.composer || m.sidebar || !m.back)) throw new Error(`narrow layout wrong at ${w}px: ${JSON.stringify(m)}`);
        if (w >= 768 && (!m.composer || !m.sidebar)) throw new Error(`two-pane layout wrong at ${w}px`);
        if (w === 390) {
          await K.screenshot('thread-mobile-browser.png');
          await K.click('thread-back');
          await K.waitFor(`!!document.querySelector('[data-testid="request-email"]')`, 'list after back');
          await K.waitFor(`document.activeElement?.getAttribute('data-testid') === 'conversation-${email('bob')}'`, 'focus returns to the conversation after Back');
          await K.screenshot('conversations-mobile-browser.png');
          await K.click(`conversation-${email('bob')}`);
          await K.waitFor(`!!document.querySelector('[data-testid="composer-input"]')`, 'thread again');
          await K.waitFor(`document.activeElement?.getAttribute('data-testid') === 'thread-title'`, 'focus moves to the thread heading on a narrow screen');
        }
        report.push(`${w}:${w < 768 ? 'single pane' : 'two panes'}`);
      }
      // 200 % text enlargement on a 1440 px screen gives a 720 px CSS viewport.
      await K.viewport(720, 900);
      await sleep(300);
      const zoomOverflow = await K.eval('document.documentElement.scrollWidth > window.innerWidth + 1');
      if (zoomOverflow) throw new Error('overflow at 200% zoom equivalent');
      await K.viewport(1440, 900);
      return `${report.join(', ')}, no horizontal overflow, 720 px (200% zoom equivalent) usable`;
    });

    await step(18, 'Automated accessibility checks (axe-core) and reduced motion', async () => {
      const axe = fs.readFileSync(path.join(clientDir, 'node_modules/axe-core/axe.min.js'), 'utf8');
      const summary = [];
      const check = async (page, label) => {
        await page.eval(axe);
        const res = await page.eval(`axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa', 'best-practice'] } }).then((r) => r.violations.map((v) => ({ id: v.id, impact: v.impact, nodes: v.nodes.length })))`);
        const serious = res.filter((v) => v.impact === 'critical' || v.impact === 'serious');
        fs.writeFileSync(path.join(out, `axe-${label}.json`), JSON.stringify(res, null, 2));
        if (serious.length) throw new Error(`${label}: ${JSON.stringify(serious)}`);
        summary.push(`${label}: ${res.length} minor or moderate`);
      };
      await check(pages.K, 'thread-desktop');
      const S = await openPage(chrome, url, 'S');
      await check(S, 'sign-in');
      await pages.K.viewport(390, 844);
      await check(pages.K, 'thread-mobile');
      await pages.K.click('thread-back');
      await pages.K.waitFor(`!!document.querySelector('[data-testid="request-email"]')`, 'narrow sidebar');
      await check(pages.K, 'sidebar-mobile');
      await pages.K.s('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
      const reduced = await pages.K.eval(`matchMedia('(prefers-reduced-motion: reduce)').matches && [...document.styleSheets].some((s) => { try { return [...s.cssRules].some((r) => r.cssText.includes('prefers-reduced-motion')); } catch { return false; } })`);
      if (!reduced) throw new Error('reduced-motion rule missing');
      const live = await pages.K.eval(`document.querySelector('[data-testid="live-region"]')?.getAttribute('aria-live')`);
      if (live !== 'polite') throw new Error('no polite live region');
      return `${summary.join('; ')}; no critical or serious; reduced-motion rule active; live region present`;
    });

    await step(19, 'No uncaught page errors', async () => {
      if (errors.length) throw new Error(JSON.stringify(errors.slice(0, 5)));
      return 'none across all browser contexts';
    });
  } finally {
    fs.writeFileSync(path.join(out, 'results.json'), JSON.stringify({ run, results, errors, proxyLog: proxy.log }, null, 2));
    await chrome.close();
    await backend.stop();
    await proxy.close();
    try {
      pg.stop();
    } catch {}
  }
}

main().then(
  () => {
    const failed = results.filter((r) => !r.ok).length;
    console.log(`\n${results.length - failed}/${results.length} steps passed. Results: ${out}`);
    process.exit(failed ? 1 : 0);
  },
  (err) => {
    console.log(`\nStopped: ${err.message}. ${results.filter((r) => r.ok).length}/${results.length} steps passed. Results: ${out}`);
    process.exit(1);
  }
);
