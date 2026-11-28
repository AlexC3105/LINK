// Infrastructure for the browser workflow: disposable PostgreSQL, backend process, static server with an
// API proxy, and headless Chrome driven over the DevTools protocol. No dependencies beyond Node and the
// server's own packages.
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

export const root = path.resolve(import.meta.dirname, '../..');
export const serverDir = path.join(root, 'server');
export const clientDir = path.join(root, 'client');
const serverRequire = createRequire(path.join(serverDir, 'package.json'));
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

function pgBin() {
  if (process.env.PG_BIN) return process.env.PG_BIN;
  const which = spawnSync('sh', ['-c', 'command -v initdb'], { encoding: 'utf8' }).stdout.trim();
  if (which) return path.dirname(which);
  const debian = fs.existsSync('/usr/lib/postgresql') ? fs.readdirSync('/usr/lib/postgresql').sort((x, y) => Number(y) - Number(x)).map((v) => `/usr/lib/postgresql/${v}/bin`) : [];
  for (const d of ['/opt/homebrew/opt/postgresql@15/bin', ...debian]) {
    if (fs.existsSync(path.join(d, 'initdb'))) return d;
  }
  throw new Error('PostgreSQL tools not found. Set PG_BIN.');
}

/** Disposable PostgreSQL cluster in a fresh temporary directory with a generated password. */
export async function startPostgres(workDir) {
  const bin = pgBin();
  const dir = fs.mkdtempSync(path.join(workDir, 'pg-'));
  const password = crypto.randomBytes(24).toString('hex');
  fs.writeFileSync(path.join(dir, 'pw'), password + '\n', { mode: 0o600 });
  const port = await freePort();
  const run = (cmd, args) => {
    const r = spawnSync(path.join(bin, cmd), args, { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`${cmd} failed: ${r.stderr}`);
  };
  run('initdb', ['-D', path.join(dir, 'data'), '-U', 'e2e', '--auth-host=scram-sha-256', '--auth-local=scram-sha-256', `--pwfile=${path.join(dir, 'pw')}`, '-E', 'UTF8']);
  const pg = {
    port,
    url: `postgresql://e2e:${password}@127.0.0.1:${port}/link_e2e`,
    start() {
      run('pg_ctl', ['-D', path.join(dir, 'data'), '-l', path.join(dir, 'pg.log'), '-w', '-o', `-p ${port} -c listen_addresses=127.0.0.1 -c unix_socket_directories=`, 'start']);
    },
    stop() {
      run('pg_ctl', ['-D', path.join(dir, 'data'), '-w', '-m', 'fast', 'stop']);
    },
  };
  pg.start();
  const { Client } = serverRequire('pg');
  const admin = new Client({ connectionString: `postgresql://e2e:${password}@127.0.0.1:${port}/postgres` });
  await admin.connect();
  await admin.query('CREATE DATABASE link_e2e');
  await admin.end();
  const r = spawnSync(process.execPath, ['node_modules/knex/bin/cli.js', 'migrate:latest'], { cwd: serverDir, env: { ...process.env, DATABASE_URL: pg.url }, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`migrations failed: ${r.stderr}`);
  pg.query = async (sql, params) => {
    const c = new Client({ connectionString: pg.url });
    await c.connect();
    try {
      return (await c.query(sql, params)).rows;
    } finally {
      await c.end();
    }
  };
  return pg;
}

/** Runs the real backend entry point. Restartable with the same port, secret and database. */
export async function startBackend({ databaseUrl, corsOrigin, accessTtlSeconds }) {
  const port = await freePort();
  const env = {
    ...process.env,
    NODE_ENV: 'production',
    HOST: '127.0.0.1',
    PORT: String(port),
    DATABASE_URL: databaseUrl,
    JWT_SECRET: crypto.randomBytes(48).toString('base64url'),
    CORS_ORIGIN: corsOrigin,
    ACCESS_TOKEN_TTL_SECONDS: String(accessTtlSeconds),
    BCRYPT_COST: '10',
    AUTH_RATE_LIMIT: '1000',
    LOG_LEVEL: 'silent',
  };
  const backend = { port, url: `http://127.0.0.1:${port}`, proc: null };
  backend.start = async () => {
    backend.proc = spawn(process.execPath, ['src/index.js'], { cwd: serverDir, env, stdio: 'ignore' });
    for (let i = 0; i < 100; i++) {
      try {
        if ((await fetch(`${backend.url}/health/live`)).ok) return;
      } catch {}
      await sleep(100);
    }
    throw new Error('backend did not start');
  };
  backend.stop = async () => {
    if (!backend.proc) return;
    const p = backend.proc;
    backend.proc = null;
    const exited = new Promise((r) => p.once('exit', r));
    p.kill('SIGTERM');
    await exited;
  };
  await backend.start();
  return backend;
}

/** Builds the web client with the API on the page's own origin. */
export function buildClient(outDir) {
  const dist = path.join(outDir, 'dist');
  const r = spawnSync('npx', ['expo', 'export', '--platform', 'web', '--output-dir', dist], {
    cwd: clientDir,
    env: { ...process.env, EXPO_PUBLIC_API_URL: 'same-origin', EXPO_OFFLINE: '1', EXPO_NO_TELEMETRY: '1', CI: '1' },
    encoding: 'utf8',
  });
  if (r.status !== 0) throw new Error(`expo export failed: ${r.stdout}\n${r.stderr}`);
  return dist;
}

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json', '.css': 'text/css', '.ico': 'image/x-icon' };

/**
 * Serves the built client and proxies /api, /health and /socket.io to the backend, so the page and API share
 * one origin. Records API statuses, and can drop the response to the next message POST after the backend
 * has handled it, to simulate a response lost in transit.
 */
export async function startProxy({ dist, backend }) {
  const port = await freePort();
  const log = [];
  const upgraded = new Set();
  const control = {
    dropNextMessagePost: false,
    blockSockets: false,
    delayRefreshMs: 0,
    cutSockets() {
      for (const s of upgraded) s.destroy();
      upgraded.clear();
    },
  };
  const isApi = (u) => u.startsWith('/api/') || u.startsWith('/health/') || u.startsWith('/socket.io/');
  const server = http.createServer((req, res) => {
    if (isApi(req.url)) {
      const drop = control.dropNextMessagePost && req.method === 'POST' && /^\/api\/conversations\/[^/]+\/messages$/.test(req.url);
      if (drop) control.dropNextMessagePost = false;
      const up = http.request({ host: '127.0.0.1', port: backend.port, path: req.url, method: req.method, headers: req.headers }, (ur) => {
        log.push({ t: Date.now(), method: req.method, path: req.url.split('?')[0], status: ur.statusCode });
        if (drop) {
          // Start a response, then cut the connection. A browser does not resend a request whose response
          // has begun, so the page sees a network failure after the server already stored the message.
          ur.resume();
          ur.on('end', () => {
            req.socket.write('HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 500\r\n\r\n{"ok":');
            req.socket.destroy();
          });
          return;
        }
        res.writeHead(ur.statusCode, ur.headers);
        ur.pipe(res);
      });
      up.on('error', () => {
        log.push({ t: Date.now(), method: req.method, path: req.url.split('?')[0], status: 'unreachable' });
        res.writeHead(502, { 'content-type': 'text/plain' });
        res.end('backend unreachable');
      });
      const delay = req.url === '/api/auth/refresh' ? control.delayRefreshMs : 0;
      if (delay) setTimeout(() => req.pipe(up), delay);
      else req.pipe(up);
      return;
    }
    const clean = decodeURIComponent(req.url.split('?')[0]);
    let file = path.join(dist, clean);
    if (!file.startsWith(dist) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(dist, 'index.html');
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  });
  server.on('upgrade', (req, socket, head) => {
    if (control.blockSockets) {
      socket.destroy();
      return;
    }
    upgraded.add(socket);
    socket.on('close', () => upgraded.delete(socket));
    const up = net.connect(backend.port, '127.0.0.1', () => {
      const lines = [`${req.method} ${req.url} HTTP/1.1`, ...Object.entries(req.headers).map(([k, v]) => `${k}: ${v}`), '', ''];
      up.write(lines.join('\r\n'));
      if (head && head.length) up.write(head);
      socket.pipe(up).pipe(socket);
    });
    const end = () => {
      socket.destroy();
      up.destroy();
    };
    up.on('error', end).on('close', end);
    socket.on('error', end).on('close', end);
  });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  return { port, origin: `http://127.0.0.1:${port}`, log, control, close: () => new Promise((r) => server.close(r)) };
}

function chromePath() {
  const candidates = [process.env.CHROME_PATH, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
  const found = candidates.find((p) => p && fs.existsSync(p));
  if (!found) throw new Error('No Chrome found. Set CHROME_PATH.');
  return found;
}

/** Launches headless Chrome and returns a DevTools client multiplexing page sessions over one socket. */
export async function launchChrome(workDir) {
  const port = await freePort();
  const profile = fs.mkdtempSync(path.join(workDir, 'chrome-'));
  const proc = spawn(chromePath(), ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-sync', '--disable-background-networking', '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows', 'about:blank'], { stdio: 'ignore' });
  let wsUrl;
  for (let i = 0; i < 300 && !wsUrl; i++) {
    try {
      wsUrl = (await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()).webSocketDebuggerUrl;
    } catch {}
    if (!wsUrl) await sleep(100);
  }
  if (!wsUrl) throw new Error('Chrome did not expose DevTools');
  const ws = new WebSocket(wsUrl);
  await new Promise((r) => ws.addEventListener('open', r));
  let id = 0;
  const pending = new Map();
  const listeners = [];
  ws.addEventListener('message', (m) => {
    const msg = JSON.parse(m.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(`${msg.error.message}`));
      else resolve(msg.result);
    } else for (const fn of listeners) fn(msg);
  });
  const send = (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
      const i = ++id;
      pending.set(i, { resolve, reject });
      ws.send(JSON.stringify({ id: i, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  return {
    send,
    onEvent: (fn) => listeners.push(fn),
    async close() {
      try {
        await send('Browser.close');
      } catch {}
      ws.close();
      proc.kill();
    },
  };
}

export { os };
