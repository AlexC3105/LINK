import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Platform, Pressable, StyleSheet, Text, TextInput, View, useWindowDimensions } from 'react-native';
import { io } from 'socket.io-client';
import { ChatController } from '../core/controller.ts';
import type { Snapshot } from '../core/controller.ts';
import { ApiError } from '../core/api.ts';
import { API_BASE_URL, newId } from '../config.ts';
import { colors, font, radius, space } from './theme.ts';
import { Sidebar, ThreadView, focusSoon } from './Chat.tsx';
import { PrivacyNote } from './PrivacyNote.tsx';

function createController(): ChatController {
  return new ChatController({
    baseUrl: API_BASE_URL,
    fetch: (url, init) => fetch(url, init),
    newId,
    createSocket: (getToken) =>
      io(API_BASE_URL, {
        autoConnect: false,
        transports: ['websocket'],
        reconnectionDelay: 500,
        reconnectionDelayMax: 5000,
        // Called on every connection attempt, so reconnects always use the current access token.
        auth: (cb) => cb({ token: getToken() }),
      }),
  });
}

const GLOBAL_CSS = `
html, body, #root { height: 100%; background: ${colors.background}; }
*:focus-visible { outline: 3px solid ${colors.accent} !important; outline-offset: 2px; }
@media (prefers-reduced-motion: reduce) { *, *::before, *::after { animation: none !important; transition: none !important; scroll-behavior: auto !important; } }
`;

function useWebSetup(controller: ChatController) {
  useEffect(() => {
    if (Platform.OS !== 'web' || typeof document === 'undefined') return undefined;
    const style = document.createElement('style');
    style.textContent = GLOBAL_CSS;
    document.head.appendChild(style);
    document.title = 'LINK messaging (local demo)';
    const on = () => controller.setOnline(true);
    const off = () => controller.setOnline(false);
    window.addEventListener('online', on);
    window.addEventListener('offline', off);
    if (!navigator.onLine) controller.setOnline(false);
    return () => {
      window.removeEventListener('online', on);
      window.removeEventListener('offline', off);
      style.remove();
    };
  }, [controller]);
}

export default function App() {
  const controller = useMemo(createController, []);
  const snap = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  useWebSetup(controller);

  return (
    <View style={styles.root}>
      <LiveRegion text={snap.announcement} />
      {snap.session.status === 'active' ? (
        <Main controller={controller} snap={snap} />
      ) : snap.session.status === 'expired' ? (
        <Expired controller={controller} snap={snap} />
      ) : (
        <AuthScreen controller={controller} notice={snap.notice} />
      )}
    </View>
  );
}

function LiveRegion({ text }: { text: string }) {
  return (
    <Text aria-live="polite" style={styles.visuallyHidden} testID="live-region">
      {text}
    </Text>
  );
}

function AuthScreen({ controller, notice }: { controller: ChatController; notice: string | null }) {
  const [mode, setMode] = useState<'signin' | 'register'>('signin');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit() {
    setBusy(true);
    setError(null);
    try {
      if (mode === 'signin') await controller.signIn(email.trim(), password);
      else await controller.register(email.trim(), password);
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.kind === 'network') setError('The server could not be reached.');
        else if (err.kind === 'unavailable') setError('The database is not responding. Try again shortly.');
        else if (err.kind === 'rate_limited') setError('Too many attempts. Try again later.');
        else if (mode === 'signin') setError('Email or password is incorrect.');
        else if (err.kind === 'conflict') setError('That email is already registered.');
        else setError('Enter a valid email and a password of at least 8 characters.');
      } else setError('Something went wrong.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <View style={styles.authWrap}>
      <View style={styles.authCard} role="main">
        <Text style={styles.brand} role="heading" aria-level={1}>
          LINK
        </Text>
        <Text style={styles.tagline}>Direct messaging with consent before contact.</Text>
        <View style={styles.tabs}>
          {(['signin', 'register'] as const).map((m) => (
            <Pressable
              key={m}
              role="button"
              aria-pressed={mode === m}
              onPress={() => {
                setMode(m);
                setError(null);
              }}
              style={[styles.tab, mode === m && styles.tabActive]}
              testID={`tab-${m}`}
            >
              <Text style={[styles.tabText, mode === m && styles.tabTextActive]}>{m === 'signin' ? 'Sign in' : 'Create account'}</Text>
            </Pressable>
          ))}
        </View>
        {notice ? (
          <Text style={styles.notice} role="status" testID="auth-notice">
            {notice}
          </Text>
        ) : null}
        <Text nativeID="email-label" style={styles.label}>
          Email
        </Text>
        <TextInput
          aria-labelledby="email-label"
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? 'auth-error' : undefined}
          value={email}
          onChangeText={setEmail}
          autoCapitalize="none"
          autoComplete="email"
          inputMode="email"
          style={styles.input}
          testID="auth-email"
        />
        <Text nativeID="password-label" style={styles.label}>
          Password
        </Text>
        <TextInput
          aria-labelledby="password-label"
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? 'auth-error' : undefined}
          value={password}
          onChangeText={setPassword}
          secureTextEntry
          autoComplete={mode === 'signin' ? 'current-password' : 'new-password'}
          onSubmitEditing={submit}
          style={styles.input}
          testID="auth-password"
        />
        {mode === 'register' ? <Text style={styles.hint}>At least 8 characters.</Text> : null}
        {error ? (
          <Text nativeID="auth-error" style={styles.error} role="alert" testID="auth-error">
            {error}
          </Text>
        ) : null}
        <Pressable
          role="button"
          onPress={submit}
          disabled={busy}
          aria-busy={busy}
          style={[styles.primaryButton, busy && styles.disabled]}
          testID="auth-submit"
        >
          <Text style={styles.primaryButtonText}>{mode === 'signin' ? 'Sign in' : 'Create account'}</Text>
        </Pressable>
        <PrivacyNote />
      </View>
    </View>
  );
}

function Expired({ controller, snap }: { controller: ChatController; snap: Snapshot }) {
  const heading = useRef<any>(null);
  // The previous screen is gone, so focus moves to the explanation.
  useEffect(() => focusSoon(heading), []);
  return (
    <View style={styles.authWrap}>
      <View style={styles.authCard} role="main" testID="session-expired">
        <Text ref={heading} style={styles.brand} role="heading" aria-level={1} testID="expired-heading">
          Session ended
        </Text>
        <Text style={styles.notice} role="alert">
          {snap.notice || 'Your session has ended. Sign in again to continue.'}
        </Text>
        <Pressable role="button" onPress={() => controller.acknowledgeExpiry()} style={styles.primaryButton} testID="expired-continue">
          <Text style={styles.primaryButtonText}>Sign in again</Text>
        </Pressable>
      </View>
    </View>
  );
}

const CONNECTION_TEXT: Record<Snapshot['connection'], string> = {
  idle: 'Not connected',
  connecting: 'Connecting',
  connected: 'Connected',
  reconnecting: 'Reconnecting',
  offline: 'Offline',
};

function ConnectionPill({ snap }: { snap: Snapshot }) {
  const color = snap.connection === 'connected' ? colors.success : snap.connection === 'offline' ? colors.danger : colors.warning;
  return (
    <View style={styles.pill} role="status" aria-label={`Connection: ${CONNECTION_TEXT[snap.connection]}`} testID="connection-status">
      <View style={[styles.dot, { backgroundColor: color }]} />
      <Text style={styles.pillText}>{CONNECTION_TEXT[snap.connection]}</Text>
    </View>
  );
}

function ServiceBanner({ snap }: { snap: Snapshot }) {
  if (snap.service === 'ok') return null;
  const text =
    snap.service === 'unreachable'
      ? 'The server cannot be reached. Retrying automatically. Messages that fail are kept so you can retry them.'
      : snap.service === 'rate_limited'
        ? 'The server is limiting requests. Retrying automatically after a pause.'
        : 'The server is running but its database is not responding. Retrying automatically. Messages that fail are kept so you can retry them.';
  return (
    <View style={styles.banner} role="alert" testID="service-banner">
      <Text style={styles.bannerText}>{text}</Text>
    </View>
  );
}

function Main({ controller, snap }: { controller: ChatController; snap: Snapshot }) {
  const { width } = useWindowDimensions();
  const narrow = width < 768;
  const me = controller.session.currentUser;
  const showThread = !narrow || snap.activeId !== null;
  const showSidebar = !narrow || snap.activeId === null;
  const [focusThread, setFocusThread] = useState(false);
  const [returnTo, setReturnTo] = useState<string | null>(null);
  const clearThreadFocus = useCallback(() => setFocusThread(false), []);
  const clearReturn = useCallback(() => setReturnTo(null), []);
  // Opening a conversation on a narrow screen replaces the list, so focus follows it.
  const lastActive = useRef<string | null>(null);
  useEffect(() => {
    if (narrow && snap.activeId && snap.activeId !== lastActive.current) setFocusThread(true);
    lastActive.current = snap.activeId;
  }, [narrow, snap.activeId]);

  return (
    <View style={styles.app}>
      <View style={styles.header} role="banner">
        <Text style={styles.brandSmall} role="heading" aria-level={1}>
          LINK
        </Text>
        <ConnectionPill snap={snap} />
        <View style={styles.headerSpacer} />
        {!narrow && me ? (
          <Text style={styles.headerUser} numberOfLines={1} testID="current-user">
            {me.email}
          </Text>
        ) : null}
        <Pressable role="button" onPress={() => controller.logout()} style={styles.secondaryButton} testID="logout">
          <Text style={styles.secondaryButtonText}>Log out</Text>
        </Pressable>
      </View>
      <ServiceBanner snap={snap} />
      <View style={styles.body}>
        {showSidebar ? (
          <View
            style={[styles.sidebar, narrow && styles.sidebarNarrow]}
            role={narrow ? 'main' : 'navigation'}
            aria-label="Conversations and requests"
          >
            <Sidebar
              controller={controller}
              snap={snap}
              focusConversationId={returnTo}
              onFocusHandled={clearReturn}
              onAccepted={() => setFocusThread(true)}
            />
          </View>
        ) : null}
        {showThread ? (
          <View style={styles.threadPane} role="main">
            {snap.activeId ? (
              <ThreadView
                controller={controller}
                snap={snap}
                conversationId={snap.activeId}
                narrow={narrow}
                focusHeading={focusThread}
                onFocusHandled={clearThreadFocus}
                onBack={() => {
                  setReturnTo(snap.activeId);
                  void controller.open(null);
                }}
              />
            ) : (
              <View style={styles.empty}>
                <Text style={styles.emptyTitle}>No conversation selected</Text>
                <Text style={styles.emptyText}>
                  Send a request by email. Messaging starts after the other person accepts.
                </Text>
                <PrivacyNote />
              </View>
            )}
          </View>
        ) : null}
      </View>
    </View>
  );
}

export const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.background, minHeight: '100%' as any },
  visuallyHidden: { position: 'absolute', width: 1, height: 1, overflow: 'hidden', opacity: 0 },
  authWrap: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: space.lg },
  authCard: {
    width: '100%',
    maxWidth: 420,
    backgroundColor: colors.surface,
    borderRadius: radius.lg,
    padding: space.xl,
    borderWidth: 1,
    borderColor: colors.border,
    gap: space.sm,
  },
  brand: { color: colors.text, fontSize: 32, fontWeight: '700', letterSpacing: 4 },
  brandSmall: { color: colors.text, fontSize: font.brand, fontWeight: '700', letterSpacing: 3 },
  tagline: { color: colors.textMuted, fontSize: font.body, marginBottom: space.sm },
  tabs: { flexDirection: 'row', gap: space.sm, marginBottom: space.sm },
  tab: { paddingVertical: space.sm, paddingHorizontal: space.md, borderRadius: radius.sm, borderWidth: 1, borderColor: colors.border },
  tabActive: { backgroundColor: colors.surfaceRaised, borderColor: colors.accent },
  tabText: { color: colors.textMuted, fontSize: font.body },
  tabTextActive: { color: colors.text, fontWeight: '600' },
  label: { color: colors.text, fontSize: font.small, fontWeight: '600', marginTop: space.sm },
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
  hint: { color: colors.textMuted, fontSize: font.small },
  error: { color: colors.danger, fontSize: font.small },
  notice: { color: colors.text, backgroundColor: colors.surfaceRaised, padding: space.md, borderRadius: radius.sm, fontSize: font.small },
  primaryButton: {
    backgroundColor: colors.primary,
    borderRadius: radius.sm,
    paddingVertical: space.md,
    alignItems: 'center',
    marginTop: space.md,
    minHeight: 44,
    justifyContent: 'center',
  },
  primaryButtonText: { color: colors.onPrimary, fontSize: font.body, fontWeight: '600' },
  secondaryButton: {
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.sm,
    paddingVertical: space.sm,
    paddingHorizontal: space.md,
    minHeight: 40,
    justifyContent: 'center',
  },
  secondaryButtonText: { color: colors.text, fontSize: font.small, fontWeight: '600' },
  disabled: { opacity: 0.6 },
  app: { flex: 1, height: '100%' as any },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.md,
    paddingHorizontal: space.lg,
    paddingVertical: space.sm,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
    backgroundColor: colors.surface,
    flexWrap: 'wrap',
  },
  headerSpacer: { flex: 1 },
  headerUser: { color: colors.textMuted, fontSize: font.small, maxWidth: 260 },
  pill: { flexDirection: 'row', alignItems: 'center', gap: space.xs, paddingHorizontal: space.sm, paddingVertical: 2, borderRadius: 999, backgroundColor: colors.surfaceRaised },
  dot: { width: 10, height: 10, borderRadius: 5 },
  pillText: { color: colors.text, fontSize: font.small },
  banner: { backgroundColor: colors.warningSurface, paddingHorizontal: space.lg, paddingVertical: space.sm, borderBottomWidth: 1, borderBottomColor: colors.warning },
  bannerText: { color: colors.text, fontSize: font.small },
  body: { flex: 1, flexDirection: 'row', minHeight: 0 },
  sidebar: { width: 340, borderRightWidth: 1, borderRightColor: colors.border, backgroundColor: colors.surface },
  sidebarNarrow: { width: '100%', borderRightWidth: 0 },
  threadPane: { flex: 1, minWidth: 0 },
  empty: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: space.xl, gap: space.sm, maxWidth: 520, alignSelf: 'center' },
  emptyTitle: { color: colors.text, fontSize: font.title, fontWeight: '600' },
  emptyText: { color: colors.textMuted, fontSize: font.body, textAlign: 'center' },
});
