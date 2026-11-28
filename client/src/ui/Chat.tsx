import { useEffect, useRef, useState } from 'react';
import type { ComponentRef } from 'react';
import { Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import type { ChatController, Snapshot } from '../core/controller.ts';
import type { OwnStatus, ThreadMessage } from '../core/thread.ts';
import type { Presence } from '../core/types.ts';
import { colors, font, radius, space } from './theme.ts';
import { PrivacyNote } from './PrivacyNote.tsx';

function presenceText(p: Presence | undefined): string {
  if (!p) return 'Status unknown';
  if (p.online) return 'Online';
  if (p.last_seen_at) return `Last seen ${new Date(p.last_seen_at).toLocaleString()}`;
  return 'Offline';
}

function SectionTitle({ children }: { children: string }) {
  return (
    <Text style={s.sectionTitle} role="heading" aria-level={2}>
      {children}
    </Text>
  );
}

/** Moves keyboard focus to a DOM node after the current render (web). */
export function focusSoon(ref: { current: any }): void {
  setTimeout(() => {
    const el = ref.current;
    if (!el || typeof el.focus !== 'function') return;
    // Headings are not tabbable, but they can take focus programmatically.
    if (typeof el.hasAttribute === 'function' && !el.hasAttribute('tabindex')) el.setAttribute('tabindex', '-1');
    el.focus();
  }, 0);
}

export function Sidebar({
  controller,
  snap,
  focusConversationId,
  onFocusHandled,
  onAccepted,
}: {
  controller: ChatController;
  snap: Snapshot;
  focusConversationId: string | null;
  onFocusHandled: () => void;
  onAccepted: () => void;
}) {
  const [email, setEmail] = useState('');
  const requestsHeading = useRef<any>(null);
  const acceptRefs = useRef(new Map<string, any>());
  const convoRefs = useRef(new Map<string, any>());

  // After Back on a narrow screen, return focus to the conversation that was open.
  useEffect(() => {
    if (!focusConversationId) return;
    focusSoon({ current: convoRefs.current.get(focusConversationId) });
    onFocusHandled();
  }, [focusConversationId, onFocusHandled]);
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  async function sendRequest() {
    if (!email.trim()) return;
    setBusy(true);
    const r = await controller.sendRequest(email.trim());
    setBusy(false);
    if (r.ok) {
      setStatus({ ok: true, text: `Request sent to ${email.trim()}. You can message them after they accept.` });
      setEmail('');
    } else setStatus({ ok: false, text: r.error });
  }

  async function respond(id: string, action: 'accept' | 'decline') {
    const index = snap.incoming.findIndex((r) => r.id === id);
    const r = await controller.respond(id, action);
    if (!r.ok) setStatus({ ok: false, text: r.error || 'The request could not be updated.' });
    else setStatus({ ok: true, text: action === 'accept' ? 'Request accepted.' : 'Request declined.' });
    if (r.ok && action === 'accept') {
      // The conversation opens. Focus moves to it.
      onAccepted();
      return;
    }
    // Focus the next request, or the section heading when none are left.
    const remaining = controller.getSnapshot().incoming;
    const next = remaining[Math.min(Math.max(index, 0), remaining.length - 1)];
    focusSoon({ current: next ? acceptRefs.current.get(next.id) : requestsHeading.current });
  }

  const pendingOut = snap.outgoing.filter((r) => r.status === 'pending');

  return (
    <ScrollView contentContainerStyle={s.sidebarContent}>
      <SectionTitle>New conversation</SectionTitle>
      <Text nativeID="request-email-label" style={s.label}>
        Their email address
      </Text>
      <View style={s.row}>
        <TextInput
          aria-labelledby="request-email-label"
          value={email}
          onChangeText={setEmail}
          onSubmitEditing={sendRequest}
          autoCapitalize="none"
          inputMode="email"
          style={[s.input, s.flex]}
          testID="request-email"
        />
        <Pressable role="button" onPress={sendRequest} disabled={busy} style={[s.smallButton, busy && s.disabled]} testID="request-send">
          <Text style={s.smallButtonText}>Send request</Text>
        </Pressable>
      </View>
      {status ? (
        <Text style={status.ok ? s.ok : s.err} role={status.ok ? 'status' : 'alert'} testID="request-status">
          {status.text}
        </Text>
      ) : null}

      <Text ref={requestsHeading} style={s.sectionTitle} role="heading" aria-level={2} testID="requests-heading">
        {`Requests for you (${snap.incoming.length})`}
      </Text>
      {snap.incoming.length === 0 ? <Text style={s.muted}>No pending requests.</Text> : null}
      {snap.incoming.map((r) => (
        <View key={r.id} style={s.card} testID={`incoming-${r.requester_email}`}>
          <Text style={s.cardTitle}>{r.requester_email}</Text>
          <Text style={s.muted}>wants to start a conversation</Text>
          <View style={s.row}>
            <Pressable
              ref={(el) => {
                if (el) acceptRefs.current.set(r.id, el);
                else acceptRefs.current.delete(r.id);
              }}
              role="button"
              aria-label={`Accept request from ${r.requester_email}`}
              onPress={() => respond(r.id, 'accept')}
              style={s.smallButton}
              testID="request-accept"
            >
              <Text style={s.smallButtonText}>Accept</Text>
            </Pressable>
            <Pressable role="button" aria-label={`Decline request from ${r.requester_email}`} onPress={() => respond(r.id, 'decline')} style={s.ghostButton} testID="request-decline">
              <Text style={s.ghostButtonText}>Decline</Text>
            </Pressable>
          </View>
        </View>
      ))}

      <SectionTitle>{`Your requests (${pendingOut.length} waiting)`}</SectionTitle>
      {pendingOut.length === 0 ? <Text style={s.muted}>None waiting.</Text> : null}
      {pendingOut.map((r) => (
        <View key={r.id} style={s.card} testID={`outgoing-${r.recipient_email}`}>
          <Text style={s.cardTitle}>{r.recipient_email}</Text>
          <Text style={s.muted}>Waiting for them to accept. Messaging is not available yet.</Text>
        </View>
      ))}

      <SectionTitle>Conversations</SectionTitle>
      {snap.conversations.length === 0 ? <Text style={s.muted}>No conversations yet.</Text> : null}
      {snap.conversations.map((c) => {
        const active = snap.activeId === c.id;
        const unread = snap.unread[c.id] || 0;
        const p = snap.presence[c.peer.id];
        return (
          <Pressable
            key={c.id}
            ref={(el) => {
              if (el) convoRefs.current.set(c.id, el);
              else convoRefs.current.delete(c.id);
            }}
            role="button"
            aria-current={active ? 'page' : undefined}
            aria-label={`Conversation with ${c.peer.email}. ${presenceText(p)}.${unread ? ` ${unread} new.` : ''}`}
            onPress={() => controller.open(c.id)}
            style={[s.convo, active && s.convoActive]}
            testID={`conversation-${c.peer.email}`}
          >
            <View style={[s.presenceDot, { backgroundColor: snap.connection === 'connected' && p && p.online ? colors.success : colors.border }]} />
            <View style={s.flex}>
              <Text style={s.cardTitle} numberOfLines={1}>
                {c.peer.email}
              </Text>
              <Text style={s.muted}>{snap.connection !== 'connected' ? 'Status unavailable' : snap.typing[c.id] ? 'Typing' : presenceText(p)}</Text>
            </View>
            {unread ? (
              <View style={s.badge}>
                <Text style={s.badgeText}>{unread}</Text>
              </View>
            ) : null}
          </Pressable>
        );
      })}
      <PrivacyNote />
    </ScrollView>
  );
}

// Each label states only what the server has confirmed.
const STATUS_TEXT: Record<OwnStatus, string> = {
  sending: 'Sending',
  unconfirmed: 'Not confirmed',
  rejected: 'Not sent',
  sent: 'Sent',
  delivered: 'Delivered',
  read: 'Read',
};

function Bubble({ m, own, status, onRetry }: { m: ThreadMessage; own: boolean; status: OwnStatus; onRetry: () => void }) {
  const time = m.seq !== null ? new Date(m.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
  return (
    <View style={[s.bubbleRow, own ? s.right : s.left]} testID={own ? `message-own-${status}` : 'message-peer'}>
      <View style={[s.bubble, own ? s.own : s.peer, status === 'rejected' && s.failed, status === 'unconfirmed' && s.unconfirmed]}>
        <Text style={s.bubbleText} selectable testID="message-text">
          {m.text}
        </Text>
        <Text style={s.meta}>
          {time}
          {own ? `${time ? ' · ' : ''}${STATUS_TEXT[status]}` : ''}
        </Text>
        {status === 'rejected' || status === 'unconfirmed' ? (
          <View style={s.row}>
            <Text style={status === 'rejected' ? s.err : s.warn}>{m.error}</Text>
            {m.retryable ? (
              <Pressable
                role="button"
                aria-label={`Retry sending: ${m.text.slice(0, 40)}`}
                onPress={onRetry}
                style={s.smallButton}
                testID="message-retry"
              >
                <Text style={s.smallButtonText}>Retry</Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}
      </View>
    </View>
  );
}

export function ThreadView({
  controller,
  snap,
  conversationId,
  narrow,
  focusHeading,
  onFocusHandled,
  onBack,
}: {
  controller: ChatController;
  snap: Snapshot;
  conversationId: string;
  narrow: boolean;
  focusHeading: boolean;
  onFocusHandled: () => void;
  onBack: () => void;
}) {
  const conv = snap.conversations.find((c) => c.id === conversationId);
  const heading = useRef<any>(null);
  // Opening a thread on a narrow screen, or after accepting a request, moves focus to its heading.
  useEffect(() => {
    if (!focusHeading) return;
    focusSoon(heading);
    onFocusHandled();
  }, [focusHeading, conversationId, onFocusHandled]);
  const thread = controller.thread(conversationId);
  const me = controller.session.currentUser;
  const [draft, setDraft] = useState('');
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null);
  const messages = thread ? thread.messages() : [];
  const count = messages.length;

  const version = thread ? thread.version : 0;
  useEffect(() => {
    scroll.current?.scrollToEnd({ animated: false });
  }, [count, version, conversationId]);

  function submit() {
    if (!/[^ \t\r\n]/.test(draft)) return;
    const text = draft;
    setDraft('');
    void controller.send(text);
  }

  const chars = [...draft].length;
  const tooLong = chars > 2000;

  return (
    <View style={s.thread}>
      <View style={s.threadHeader}>
        {narrow ? (
          <Pressable role="button" aria-label="Back to conversations" onPress={onBack} style={s.ghostButton} testID="thread-back">
            <Text style={s.ghostButtonText}>Back</Text>
          </Pressable>
        ) : null}
        <View style={s.flex}>
          <Text ref={heading} style={s.threadTitle} role="heading" aria-level={2} numberOfLines={1} testID="thread-title">
            {conv ? conv.peer.email : 'Conversation'}
          </Text>
          <Text style={s.muted} testID="thread-presence">
            {snap.connection !== 'connected'
              ? 'Status unavailable while disconnected'
              : snap.typing[conversationId]
                ? 'Typing…'
                : presenceText(conv ? snap.presence[conv.peer.id] : undefined)}
          </Text>
        </View>
      </View>
      <ScrollView ref={scroll} style={s.messages} contentContainerStyle={s.messagesContent} role="log" aria-label="Messages" focusable testID="message-list">
        {thread && thread.hasMoreBefore ? (
          <Pressable role="button" onPress={() => controller.loadOlder(conversationId)} style={[s.ghostButton, s.center]} testID="load-older">
            <Text style={s.ghostButtonText}>Load earlier messages</Text>
          </Pressable>
        ) : null}
        {thread && thread.loaded && count === 0 ? <Text style={[s.muted, s.center]}>No messages yet. Say hello.</Text> : null}
        {messages.map((m) => (
          <Bubble
            key={m.key}
            m={m}
            own={!!me && m.senderId === me.id}
            status={thread!.statusOf(m)}
            onRetry={() => controller.retry(conversationId, m.key)}
          />
        ))}
      </ScrollView>
      {thread && thread.incomplete ? (
        <Text style={[s.warn, s.counter]} role="status" testID="thread-incomplete">
          Some newer messages could not be loaded yet. They will load when you reopen this conversation or when the
          next message arrives.
        </Text>
      ) : null}
      <Text nativeID="composer-label" style={s.composerLabel}>
        {`Message to ${conv ? conv.peer.email : 'this conversation'}`}
      </Text>
      <View style={s.composer}>
        <TextInput
          aria-labelledby="composer-label"
          placeholder="Write a message"
          placeholderTextColor={colors.textMuted}
          value={draft}
          onChangeText={(t) => {
            setDraft(t);
            controller.typing();
          }}
          multiline
          style={[s.input, s.flex, s.composerInput]}
          testID="composer-input"
          onKeyPress={(e: any) => {
            // Enter sends. Shift+Enter adds a new line.
            if (Platform.OS === 'web' && e.nativeEvent.key === 'Enter' && !e.nativeEvent.shiftKey) {
              e.preventDefault();
              submit();
            }
          }}
        />
        <Pressable role="button" onPress={submit} disabled={tooLong} style={[s.sendButton, tooLong && s.disabled]} testID="composer-send">
          <Text style={s.smallButtonText}>Send</Text>
        </Pressable>
      </View>
      {chars > 1800 ? (
        <Text style={[tooLong ? s.err : s.muted, s.counter]} aria-live="polite">
          {`${chars} of 2000 characters`}
        </Text>
      ) : null}
    </View>
  );
}

const s = StyleSheet.create({
  flex: { flex: 1, minWidth: 0 },
  row: { flexDirection: 'row', alignItems: 'center', gap: space.sm, flexWrap: 'wrap' },
  center: { alignSelf: 'center' },
  sidebarContent: { padding: space.lg, gap: space.sm },
  sectionTitle: { color: colors.text, fontSize: font.body, fontWeight: '700', marginTop: space.lg },
  label: { color: colors.textMuted, fontSize: font.small },
  input: {
    backgroundColor: colors.background,
    color: colors.text,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.sm,
    paddingHorizontal: space.md,
    paddingVertical: space.sm,
    fontSize: font.body,
    minHeight: 44,
  },
  muted: { color: colors.textMuted, fontSize: font.small },
  ok: { color: colors.success, fontSize: font.small },
  err: { color: colors.danger, fontSize: font.small },
  card: { backgroundColor: colors.surfaceRaised, borderRadius: radius.md, padding: space.md, gap: space.xs },
  cardTitle: { color: colors.text, fontSize: font.body, fontWeight: '600' },
  smallButton: { backgroundColor: colors.primary, borderRadius: radius.sm, paddingVertical: space.sm, paddingHorizontal: space.md, minHeight: 44, justifyContent: 'center' },
  smallButtonText: { color: colors.onPrimary, fontSize: font.small, fontWeight: '600' },
  ghostButton: { borderWidth: 1, borderColor: colors.border, borderRadius: radius.sm, paddingVertical: space.sm, paddingHorizontal: space.md, minHeight: 44, justifyContent: 'center' },
  ghostButtonText: { color: colors.text, fontSize: font.small, fontWeight: '600' },
  disabled: { opacity: 0.6 },
  convo: { flexDirection: 'row', alignItems: 'center', gap: space.md, padding: space.md, borderRadius: radius.md, minHeight: 56 },
  convoActive: { backgroundColor: colors.surfaceRaised, borderLeftWidth: 3, borderLeftColor: colors.accent },
  presenceDot: { width: 10, height: 10, borderRadius: 5 },
  badge: { backgroundColor: colors.accent, borderRadius: 999, minWidth: 24, paddingHorizontal: 6, alignItems: 'center' },
  badgeText: { color: '#121214', fontSize: font.small, fontWeight: '700' },
  thread: { flex: 1, minHeight: 0 },
  threadHeader: { flexDirection: 'row', alignItems: 'center', gap: space.md, paddingHorizontal: space.lg, paddingVertical: space.md, borderBottomWidth: 1, borderBottomColor: colors.border },
  threadTitle: { color: colors.text, fontSize: font.title, fontWeight: '600' },
  messages: { flex: 1 },
  messagesContent: { padding: space.lg, gap: space.sm },
  bubbleRow: { flexDirection: 'row' },
  left: { justifyContent: 'flex-start' },
  right: { justifyContent: 'flex-end' },
  bubble: { maxWidth: '78%', borderRadius: radius.lg, paddingHorizontal: space.md, paddingVertical: space.sm, gap: 2 },
  own: { backgroundColor: colors.ownBubble },
  peer: { backgroundColor: colors.peerBubble },
  failed: { borderWidth: 1, borderColor: colors.danger, backgroundColor: colors.dangerSurface },
  unconfirmed: { borderWidth: 1, borderColor: colors.warning, backgroundColor: colors.warningSurface },
  warn: { color: colors.warning, fontSize: font.small },
  composerLabel: { color: colors.textMuted, fontSize: font.small, paddingHorizontal: space.md, paddingTop: space.sm, backgroundColor: colors.surface, borderTopWidth: 1, borderTopColor: colors.border },
  bubbleText: { color: colors.text, fontSize: font.body, lineHeight: 22 },
  meta: { color: '#D0D0DA', fontSize: 13, alignSelf: 'flex-end' },
  composer: { flexDirection: 'row', alignItems: 'flex-end', gap: space.sm, padding: space.md, paddingTop: space.xs, backgroundColor: colors.surface },
  composerInput: { maxHeight: 140 },
  sendButton: { backgroundColor: colors.primary, borderRadius: radius.sm, paddingHorizontal: space.lg, minHeight: 44, justifyContent: 'center' },
  counter: { paddingHorizontal: space.md, paddingBottom: space.sm },
});
