import type { ServerMessage } from './types.ts';

/**
 * pending: sent, no answer yet. unconfirmed: the outcome is unknown (the server may have stored it).
 * rejected: the server definitely did not store it. sent: the server confirmed it.
 */
export type LocalState = 'pending' | 'unconfirmed' | 'rejected' | 'sent';

export type ThreadMessage = {
  key: string; // sender id + client message id: stable across optimistic and stored copies
  clientMessageId: string;
  id: string | null;
  seq: number | null;
  senderId: string;
  text: string;
  createdAt: string;
  state: LocalState;
  error: string | null;
  retryable: boolean;
  localOrder: number;
};

export type OwnStatus = 'sending' | 'unconfirmed' | 'rejected' | 'sent' | 'delivered' | 'read';

const keyOf = (senderId: string, clientMessageId: string) => `${senderId}:${clientMessageId}`;

/**
 * Messages of one conversation as the client knows them.
 *
 * - Stored messages are ordered by their server sequence number. Unconfirmed ones follow in the order typed.
 * - Each message is held once, keyed by sender and client message id, whether it arrived from the send
 *   response, a live event or a history page.
 * - contiguousSeq is the highest sequence number up to which nothing is missing, counted from the start of
 *   the loaded history. A live message beyond it means a gap, which the controller fills with a catch-up.
 *   Only history pages move the starting point, so a live message never hides earlier missing ones.
 * - Receipts come only from the server: live receipt events, or receipt times returned with history.
 */
export class Thread {
  readonly conversationId: string;
  private byKey = new Map<string, ThreadMessage>();
  private seqs = new Set<number>();
  private order = 0;
  oldestSeq: number | null = null;
  baseSeq: number | null = null; // history is known to be complete from baseSeq + 1, set by history pages only
  contiguousSeq = 0;
  hasMoreBefore = false;
  loaded = false;
  /** True when catch-up stopped at its page limit while the server still had newer messages. */
  incomplete = false;
  delivered = new Set<string>();
  peerReadUpTo = 0;
  version = 0;

  constructor(conversationId: string) {
    this.conversationId = conversationId;
  }

  private touch(): void {
    this.version += 1;
  }

  addPending(senderId: string, clientMessageId: string, text: string, now: string): ThreadMessage {
    const msg: ThreadMessage = {
      key: keyOf(senderId, clientMessageId),
      clientMessageId,
      id: null,
      seq: null,
      senderId,
      text,
      createdAt: now,
      state: 'pending',
      error: null,
      retryable: false,
      localOrder: ++this.order,
    };
    this.byKey.set(msg.key, msg);
    this.touch();
    return msg;
  }

  /** Records a send that ended without confirmation. Unknown outcomes stay retryable. */
  markFailed(key: string, error: string, { unknown, retryable }: { unknown: boolean; retryable: boolean }): void {
    const m = this.byKey.get(key);
    if (m && m.state !== 'sent') {
      m.state = unknown ? 'unconfirmed' : 'rejected';
      m.error = error;
      m.retryable = unknown || retryable;
      this.touch();
    }
  }

  markRetrying(key: string): ThreadMessage | null {
    const m = this.byKey.get(key);
    if (!m || !(m.state === 'unconfirmed' || m.state === 'rejected') || !m.retryable) return null;
    m.state = 'pending';
    m.error = null;
    this.touch();
    return m;
  }

  /** Merges stored messages. Returns true if a live message revealed a gap. */
  ingest(messages: ServerMessage[], { live = false }: { live?: boolean } = {}): boolean {
    let gap = false;
    for (const s of messages) {
      if (s.conversation_id !== this.conversationId) continue;
      const key = keyOf(s.sender_id, s.client_message_id);
      const existing = this.byKey.get(key);
      if (existing) {
        existing.id = s.id;
        existing.seq = s.seq;
        existing.text = s.text;
        existing.createdAt = s.created_at;
        existing.state = 'sent';
        existing.error = null;
        existing.retryable = false;
      } else {
        this.byKey.set(key, {
          key,
          clientMessageId: s.client_message_id,
          id: s.id,
          seq: s.seq,
          senderId: s.sender_id,
          text: s.text,
          createdAt: s.created_at,
          state: 'sent',
          error: null,
          retryable: false,
          localOrder: ++this.order,
        });
      }
      this.seqs.add(s.seq);
      if (this.oldestSeq === null || s.seq < this.oldestSeq) this.oldestSeq = s.seq;
      if (s.delivered_at) this.delivered.add(s.id);
      if (s.read_at && s.seq > this.peerReadUpTo) this.peerReadUpTo = s.seq;
    }
    this.recomputeContiguous();
    if (live && this.loaded && this.highestSeq > this.contiguousSeq) gap = true;
    this.touch();
    return gap;
  }

  /** Applies a page of history. `older` pages extend backwards, others extend forwards. */
  applyPage(messages: ServerMessage[], hasMore: boolean, direction: 'latest' | 'older' | 'after'): void {
    if (direction === 'latest' || direction === 'older') {
      this.hasMoreBefore = hasMore;
      const lowest = messages.reduce((min, m) => Math.min(min, m.seq), Number.POSITIVE_INFINITY);
      const base = !hasMore || !messages.length ? 0 : lowest - 1;
      this.baseSeq = this.baseSeq === null ? base : Math.min(this.baseSeq, base);
    }
    this.ingest(messages);
    this.loaded = true;
    this.touch();
  }

  private recomputeContiguous(): void {
    if (this.baseSeq === null) return;
    let n = Math.max(this.contiguousSeq, this.baseSeq);
    while (this.seqs.has(n + 1)) n += 1;
    this.contiguousSeq = n;
  }

  markDelivered(ids: string[]): void {
    for (const id of ids) this.delivered.add(id);
    this.touch();
  }

  /** A read position never extends past messages this client knows exist. */
  markPeerRead(upToSeq: number): void {
    const bounded = Math.min(upToSeq, this.highestSeq);
    if (bounded > this.peerReadUpTo) {
      this.peerReadUpTo = bounded;
      this.touch();
    }
  }

  get highestSeq(): number {
    let max = 0;
    for (const s of this.seqs) if (s > max) max = s;
    return max;
  }

  /** Stored messages by seq, then unconfirmed messages in typing order. */
  messages(): ThreadMessage[] {
    const all = [...this.byKey.values()];
    const stored = all.filter((m) => m.seq !== null).sort((a, b) => (a.seq as number) - (b.seq as number));
    const local = all.filter((m) => m.seq === null).sort((a, b) => a.localOrder - b.localOrder);
    return [...stored, ...local];
  }

  statusOf(m: ThreadMessage): OwnStatus {
    if (m.state === 'pending') return 'sending';
    if (m.state === 'unconfirmed') return 'unconfirmed';
    if (m.state === 'rejected') return 'rejected';
    if (m.seq !== null && m.seq <= this.peerReadUpTo) return 'read';
    if (m.id !== null && this.delivered.has(m.id)) return 'delivered';
    return 'sent';
  }
}
