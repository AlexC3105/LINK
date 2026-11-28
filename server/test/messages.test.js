'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { startHarness } = require('./helpers/harness');

let h;
test.before(async () => {
  h = await startHarness();
});
test.after(async () => {
  await h.close();
});

const history = (user, id, query = '') =>
  h.api('GET', `/api/conversations/${id}/messages${query}`, { token: user.accessToken });

const PRESERVED = [
  'hello a<b & c',
  '<script>alert("x")</script>',
  '<b>bold</b> &amp; &lt;not decoded&gt;',
  `quotes " ' \` and backslash \\`,
  'line one\nline two\r\nline three\n',
  '  leading and trailing spaces  ',
  'tab\tseparated',
  'Unicode: café, naïve, Ελληνικά, 日本語, עברית, العربية',
  'Emoji: 😀 👩🏽‍💻 🇲🇩 ❤️',
  "SQL-like: '); DROP TABLE messages; --",
  '{"json": true, "n": 1}',
  'zero​width and combining é',
];

test('message text is stored, returned and delivered exactly as submitted', async () => {
  const { a, b, conversationId } = await h.connectedPair();
  const sock = await h.connect(b.accessToken);
  assert.equal((await h.emitAck(sock, 'conversation:join', { conversationId })).ok, true);
  for (const text of PRESERVED) {
    const live = h.nextEvent(sock, 'message:new', { filter: (m) => m.text === text });
    const r = await h.sendMessage(a, conversationId, text);
    assert.equal(r.status, 201, text);
    assert.equal(r.body.message.text, text);
    const stored = (await h.pool.query('SELECT text FROM messages WHERE id = $1', [r.body.message.id])).rows[0].text;
    assert.equal(stored, text);
    assert.equal((await live).text, text);
  }
  const page = await history(b, conversationId, '?limit=200');
  assert.deepEqual(page.body.messages.map((m) => m.text), PRESERVED);
  assert.equal(page.headers.get('content-type').startsWith('application/json'), true);
});

test('length and empty-message policy', async () => {
  const { a, conversationId } = await h.connectedPair();
  const maxEmoji = '😀'.repeat(2000);
  assert.equal((await h.sendMessage(a, conversationId, maxEmoji)).status, 201);
  assert.equal((await h.sendMessage(a, conversationId, 'x'.repeat(2000))).status, 201);
  for (const text of ['x'.repeat(2001), '😀'.repeat(2001), '', '   ', '\n\t\r\n', 'nul\u0000byte']) {
    const r = await h.sendMessage(a, conversationId, text);
    assert.equal(r.status, 400, JSON.stringify(text.slice(0, 10)));
    assert.equal(r.body.error, 'invalid_request');
  }
  assert.equal((await h.sendMessage(a, conversationId, 42)).status, 400);
  const oversized = await h.api('POST', `/api/conversations/${conversationId}/messages`, {
    body: { client_message_id: crypto.randomUUID(), text: 'x'.repeat(20_000) },
    token: a.accessToken,
  });
  assert.equal(oversized.status, 413);
});

test('non-members cannot read or send, and get the same 404 as for unknown conversations', async () => {
  const { a, conversationId } = await h.connectedPair();
  const c = await h.register('c');
  await h.sendMessage(a, conversationId, 'private');
  const read = await history(c, conversationId);
  const send = await h.sendMessage(c, conversationId, 'intrude');
  const unknown = await history(c, crypto.randomUUID());
  assert.equal(read.status, 404);
  assert.equal(send.status, 404);
  assert.deepEqual(read.body, unknown.body);
  const n = (await h.pool.query('SELECT count(*)::int AS n FROM messages WHERE conversation_id = $1', [conversationId])).rows[0].n;
  assert.equal(n, 1);
});

test('a retried submission returns the original message and creates no second row', async () => {
  const { a, b, conversationId } = await h.connectedPair();
  const sock = await h.connect(b.accessToken);
  await h.emitAck(sock, 'conversation:join', { conversationId });
  const events = [];
  sock.on('message:new', (m) => events.push(m));
  const id = crypto.randomUUID();
  const first = await h.sendMessage(a, conversationId, 'retry me', id);
  const retry = await h.sendMessage(a, conversationId, 'retry me', id);
  assert.equal(first.status, 201);
  assert.equal(retry.status, 200);
  assert.equal(retry.body.duplicate, true);
  assert.equal(retry.body.message.id, first.body.message.id);
  assert.equal(retry.body.message.seq, first.body.message.seq);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(events.length, 1, 'one message:new event per stored message');
  const rows = (await h.pool.query('SELECT count(*)::int AS n FROM messages WHERE client_message_id = $1', [id])).rows[0].n;
  assert.equal(rows, 1);
});

test('concurrent duplicate submissions create exactly one row and consume one sequence number', async () => {
  const { a, conversationId } = await h.connectedPair();
  const id = crypto.randomUUID();
  const results = await Promise.all(Array.from({ length: 12 }, () => h.sendMessage(a, conversationId, 'same', id)));
  assert.equal(results.filter((r) => r.status === 201).length, 1, results.map((r) => r.status).join(','));
  assert.equal(results.filter((r) => r.status === 200).length, 11);
  assert.equal(new Set(results.map((r) => r.body.message.id)).size, 1);
  const rows = (await h.pool.query('SELECT count(*)::int AS n FROM messages WHERE conversation_id = $1', [conversationId])).rows[0].n;
  assert.equal(rows, 1);
  const seq = (await h.pool.query('SELECT last_seq FROM conversations WHERE id = $1', [conversationId])).rows[0].last_seq;
  assert.equal(Number(seq), 1);
});

test('reusing a client id with different text is a conflict and changes nothing', async () => {
  const { a, conversationId } = await h.connectedPair();
  const id = crypto.randomUUID();
  await h.sendMessage(a, conversationId, 'original', id);
  const conflict = await h.sendMessage(a, conversationId, 'different', id);
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.error, 'client_message_id_conflict');
  const rows = (await h.pool.query('SELECT text FROM messages WHERE client_message_id = $1', [id])).rows;
  assert.deepEqual(rows.map((r) => r.text), ['original']);
});

test('client ids are scoped to sender and conversation', async () => {
  const { a, b, conversationId } = await h.connectedPair();
  const c = await h.register('c');
  const reqId = (await h.api('POST', '/api/conversation-requests', { body: { email: c.email }, token: a.accessToken })).body.request.id;
  const other = (await h.api('POST', `/api/conversation-requests/${reqId}/accept`, { token: c.accessToken })).body.conversation_id;
  const id = crypto.randomUUID();
  const r1 = await h.sendMessage(a, conversationId, 'same id', id);
  const r2 = await h.sendMessage(b, conversationId, 'same id', id);
  const r3 = await h.sendMessage(a, other, 'same id', id);
  assert.deepEqual([r1.status, r2.status, r3.status], [201, 201, 201]);
  assert.equal(new Set([r1, r2, r3].map((r) => r.body.message.id)).size, 3);
});

test('ordering is deterministic by sequence, including under concurrent sends', async () => {
  const { a, b, conversationId } = await h.connectedPair();
  await Promise.all(Array.from({ length: 30 }, (_, i) => h.sendMessage(i % 2 ? a : b, conversationId, `m${i}`)));
  const page = (await history(a, conversationId, '?limit=200')).body;
  const seqs = page.messages.map((m) => m.seq);
  assert.deepEqual(seqs, Array.from({ length: 30 }, (_, i) => i + 1));
  const ts = page.messages.map((m) => new Date(m.created_at).getTime());
  assert.ok(ts.every((t, i) => i === 0 || t >= ts[i - 1]), 'timestamps follow sequence order');
});

test('history pages and catch-up after a sequence number', async () => {
  const { a, conversationId } = await h.connectedPair();
  for (let i = 1; i <= 7; i++) await h.sendMessage(a, conversationId, `n${i}`);
  const latest = (await history(a, conversationId, '?limit=3')).body;
  assert.deepEqual(latest.messages.map((m) => m.seq), [5, 6, 7]);
  assert.equal(latest.has_more, true);
  const older = (await history(a, conversationId, '?before_seq=5&limit=3')).body;
  assert.deepEqual(older.messages.map((m) => m.seq), [2, 3, 4]);
  const after = (await history(a, conversationId, '?after_seq=4&limit=2')).body;
  assert.deepEqual(after.messages.map((m) => m.seq), [5, 6]);
  assert.equal(after.has_more, true);
  assert.equal((await history(a, conversationId, '?after_seq=1&before_seq=3')).status, 400);
});

test('reading history marks messages from others as delivered, not your own', async () => {
  const { a, b, conversationId } = await h.connectedPair();
  const mine = (await h.sendMessage(a, conversationId, 'from a')).body.message;
  await history(a, conversationId);
  assert.equal((await h.pool.query('SELECT count(*)::int AS n FROM message_status WHERE message_id = $1', [mine.id])).rows[0].n, 0);
  await history(b, conversationId);
  const st = (await h.pool.query('SELECT user_id, delivered_at FROM message_status WHERE message_id = $1', [mine.id])).rows;
  assert.equal(st.length, 1);
  assert.equal(st[0].user_id, b.id);
  assert.ok(st[0].delivered_at);
});

test('history gives the sender the recipient receipt times, and nobody else', async () => {
  const { a, b, conversationId } = await h.connectedPair();
  const sent = (await h.sendMessage(a, conversationId, 'receipt in history')).body.message;
  let own = (await history(a, conversationId)).body.messages[0];
  assert.equal(own.delivered_at, null);
  assert.equal(own.read_at, null);
  await history(b, conversationId);
  await h.pool.query('UPDATE message_status SET read_at = NOW() WHERE message_id = $1', [sent.id]);
  own = (await history(a, conversationId)).body.messages[0];
  assert.ok(own.delivered_at && own.read_at);
  const theirs = (await history(b, conversationId)).body.messages[0];
  assert.equal('delivered_at' in theirs, false);
  assert.equal('read_at' in theirs, false);
});
