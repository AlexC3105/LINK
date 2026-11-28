import test from 'node:test';
import assert from 'node:assert/strict';
import { Thread } from '../src/core/thread.ts';
import type { ServerMessage } from '../src/core/types.ts';

const C = 'c1';
const msg = (seq: number, sender = 'peer', cid = `cid-${sender}-${seq}`, text = `m${seq}`): ServerMessage => ({
  id: `id-${sender}-${seq}`,
  conversation_id: C,
  client_message_id: cid,
  seq,
  sender_id: sender,
  text,
  created_at: new Date(1_700_000_000_000 + seq * 1000).toISOString(),
});

test('an optimistic message is reconciled with the stored copy without duplication', () => {
  const t = new Thread(C);
  t.applyPage([msg(1)], false, 'latest');
  const p = t.addPending('me', 'k1', 'hello', 'now');
  assert.equal(t.statusOf(p), 'sending');
  // The live event can arrive before the send response.
  t.ingest([msg(2, 'me', 'k1', 'hello')], { live: true });
  t.ingest([msg(2, 'me', 'k1', 'hello')], { live: true });
  const list = t.messages();
  assert.equal(list.length, 2);
  assert.equal(list[1].state, 'sent');
  assert.equal(list[1].id, 'id-me-2');
});

test('order is by sequence, with unconfirmed messages last in typing order', () => {
  const t = new Thread(C);
  t.applyPage([msg(3), msg(1), msg(2)], false, 'latest');
  t.addPending('me', 'a', 'first typed', 'now');
  t.addPending('me', 'b', 'second typed', 'now');
  assert.deepEqual(t.messages().map((m) => m.text), ['m1', 'm2', 'm3', 'first typed', 'second typed']);
});

test('a live message beyond the gap-free point is reported as a gap and filled by catch-up', () => {
  const t = new Thread(C);
  t.applyPage([msg(1), msg(2)], false, 'latest');
  assert.equal(t.contiguousSeq, 2);
  assert.equal(t.ingest([msg(3)], { live: true }), false);
  assert.equal(t.ingest([msg(6)], { live: true }), true);
  assert.equal(t.contiguousSeq, 3);
  t.applyPage([msg(4), msg(5), msg(6)], false, 'after');
  assert.equal(t.contiguousSeq, 6);
});

test('older pages extend history backwards', () => {
  const t = new Thread(C);
  t.applyPage([msg(51), msg(52)], true, 'latest');
  assert.equal(t.hasMoreBefore, true);
  assert.equal(t.oldestSeq, 51);
  t.applyPage([msg(49), msg(50)], false, 'older');
  assert.equal(t.hasMoreBefore, false);
  assert.deepEqual(t.messages().map((m) => m.seq), [49, 50, 51, 52]);
  assert.equal(t.contiguousSeq, 52);
});

test('receipts come only from server events', () => {
  const t = new Thread(C);
  t.applyPage([msg(1, 'me'), msg(2, 'me')], false, 'latest');
  const [a, b] = t.messages();
  assert.deepEqual([t.statusOf(a), t.statusOf(b)], ['sent', 'sent']);
  t.markDelivered(['id-me-1']);
  assert.deepEqual([t.statusOf(a), t.statusOf(b)], ['delivered', 'sent']);
  t.markPeerRead(2);
  assert.deepEqual([t.statusOf(a), t.statusOf(b)], ['read', 'read']);
});

test('a failed message is kept and retried with the same client id', () => {
  const t = new Thread(C);
  const p = t.addPending('me', 'stable-id', 'retry me', 'now');
  t.markFailed(p.key, 'The server could not be reached.', { unknown: true, retryable: true });
  assert.equal(t.statusOf(t.messages()[0]), 'unconfirmed');
  const again = t.markRetrying(p.key);
  assert.equal(again?.clientMessageId, 'stable-id');
  assert.equal(t.markRetrying(p.key), null, 'cannot retry while pending');
  t.ingest([msg(1, 'me', 'stable-id', 'retry me')], { live: true });
  assert.equal(t.messages().length, 1);
});

test('message text is kept exactly', () => {
  const t = new Thread(C);
  const texts = ['hello a<b & c', '<script>alert(1)</script>', 'line\nbreak', '😀 👩🏽‍💻', '  spaced  '];
  t.applyPage(texts.map((x, i) => msg(i + 1, 'peer', `k${i}`, x)), false, 'latest');
  assert.deepEqual(t.messages().map((m) => m.text), texts);
});

test('messages for another conversation are ignored', () => {
  const t = new Thread(C);
  t.ingest([{ ...msg(1), conversation_id: 'other' }]);
  assert.equal(t.messages().length, 0);
});

test('a live message into an empty conversation does not hide earlier missing messages', () => {
  const t = new Thread(C);
  t.applyPage([], false, 'latest');
  assert.equal(t.ingest([msg(3)], { live: true }), true);
  assert.equal(t.contiguousSeq, 0);
  t.applyPage([msg(1), msg(2), msg(3)], false, 'after');
  assert.equal(t.contiguousSeq, 3);
});

test('receipt times returned with history are applied', () => {
  const t = new Thread(C);
  t.applyPage([{ ...msg(1, 'me'), delivered_at: 'x', read_at: 'y' }, { ...msg(2, 'me'), delivered_at: 'x', read_at: null }, msg(3, 'me')], false, 'latest');
  assert.deepEqual(t.messages().map((m) => t.statusOf(m)), ['read', 'delivered', 'sent']);
});
