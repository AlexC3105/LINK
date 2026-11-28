# Client

The client is an Expo Web application in `client/`, with its own manifest and lockfile. It uses React Native
components rendered by React Native Web, Socket.IO for live events, and no navigation, state or HTTP library.

## Structure

| Path | Role |
| --- | --- |
| `client/src/core/session.ts` | In-memory session, single-flight refresh, generation counter |
| `client/src/core/api.ts` | REST client: retries once after a shared refresh, discards stale responses, classifies errors |
| `client/src/core/thread.ts` | Messages of one conversation: reconciliation, ordering, gap detection, receipts |
| `client/src/core/controller.ts` | Application state and workflows: lists, requests, sending, realtime, recovery |
| `client/src/ui/` | Screens: sign in and registration, sidebar, thread, composer, banners |
| `client/e2e/` | Browser workflow harness |

The `core` modules have no React or browser imports, so they are tested directly with Node's test runner.

## Session handling

- **Memory only.** Tokens live in memory. Nothing is written to localStorage, sessionStorage or cookies, so
  reloading the page signs you out. This trades convenience for a smaller exposure to script injection and to
  other people using the same browser.
- **One refresh at a time.** When several requests get a 401, they wait for one shared refresh and then retry once
  with the new token. The same refresh token is never sent twice. The server treats a second use as theft and
  ends the session.
- **Time limits.** Every request, including refresh and logout, gives up after 15 seconds, so a stalled
  connection cannot block the client. A send that times out shows Not confirmed.
- **Recovery.** Temporary failures (no connection, database unavailable, rate limiting) retry with exponential
  backoff and show a banner meanwhile. Each wait doubles up to a cap of one minute. A `Retry-After` value
  lengthens the wait, but never beyond that cap. Recovery has no overall time limit. It continues until the
  service answers or the session ends, and it stops when the session ends. A rejected refresh ends the session.
- **Generations.** Every sign-in, sign-out and expiry increments a counter and cancels requests still in flight.
  A refresh, API response or failure that started under an older generation is discarded, so a slow response
  cannot bring back a session that was logged out, show a banner in the next account, or start background
  checks after sign-out.
- **Logout.** The session is cleared locally at once, then the server is asked to revoke it. The screen says
  whether the server confirmed. If it could not be reached, the client says the session stays valid on the server
  until it expires.
- **Expiry and revocation.** If the server ends the session, the client clears all conversation data and shows
  the session-ended screen.

## Messages

- **Stable ids.** Each message gets one random client id when it is typed. Retries reuse it, so the server stores
  it once.
- **States.** Each label states only what the server has confirmed:
  - **Sending:** the request is in flight.
  - **Sent:** the server confirmed it, by the send response or by the live event, whichever arrives first.
  - **Delivered** and **Read:** only from the server, through live receipt events or the receipt times returned
    with history. Delivered means the recipient's client received or fetched the message. Read means the
    recipient's client reported it while the conversation was open on screen. Neither proves that a person
    read it.
  - **Not confirmed:** no answer, a broken connection, a timeout, a gateway error, a server error, or the server
    reporting that its commit had no answer. The message may already be saved. Retry is offered and is safe.
  - **Not sent:** the server answered that it did not save it (database unavailable, rate limited, invalid,
    conversation unavailable, id conflict). Retry is offered when trying again can help.

  Failed messages are never discarded.
- **One copy.** Messages are keyed by sender and client id, so a message is shown once even when the response, a
  live event and a history page all contain it.
- **Order.** Stored messages are sorted by their server sequence number. Unconfirmed ones follow in typing order.
- **Missed messages.** The client tracks the highest sequence number up to which it has everything. After a
  reconnect, or when a live message skips ahead, it asks for everything after that number, page by page, up to
  50 pages of 200 per attempt (10,000 messages). If more remain, the thread says that newer messages could not
  be loaded yet, and the next attempt continues when the conversation is reopened, a later message arrives or
  the connection is restored. Live messages that arrive while the first
  history page is loading are kept and merged.
- **Plain text.** Message bodies are rendered as text nodes. HTML and script text is shown, never interpreted.

## Connection states

| State | Meaning |
| --- | --- |
| Connecting, Connected | Socket handshake in progress or complete |
| Reconnecting | Connection lost or server restarting. The client retries, and refreshes the token if the handshake is refused. |
| Offline | The browser reports no network |
| Server unreachable | API requests fail to connect or time out. A health check retries with backoff until the server answers. |
| Database unavailable | The server answers 503. The health check clears the banner when the database returns. |
| Rate limited | The server asked the client to slow down. Retries wait as long as `Retry-After` asks, up to the one-minute cap. The server keeps enforcing its own limit. |
| Session ended | The server revoked the session or the refresh failed |

## Accessibility

- **Labels.** Every form field, including the message composer, has a visible label linked to it. Sign-in
  errors are linked to the fields they concern.
- **Focus.** Focus is visible as a 3 px outline. When the screen changes, focus moves with it: to the new
  conversation after accepting a request, to the next request after declining, to the thread heading when a
  thread opens on a narrow screen, back to the conversation after Back, and to the explanation when a session
  ends.
- **Keyboard.** Enter sends and Shift+Enter adds a line.
- **Announcements.** A polite live region announces new messages, connection changes and failed sends.
- **Contrast.** Text colours meet WCAG AA contrast on their backgrounds.
- **Reduced motion.** It is respected, and the interface has no animation.
- **Layout.** Two panes from 768 px wide, one pane with a Back button below that.

- **Text size.** Text sizes are fixed in CSS pixels, so the browser's minimum font size setting has no effect.
  Page zoom works, and layouts hold at a width equivalent to 200 % zoom.

The automated checks in [testing.md](testing.md) cover keyboard use with real Tab presses, focus movement,
layouts from 320 to 1440 px and axe-core rules. No screen-reader testing has been done, and no WCAG conformance
is claimed. Mobile layouts are responsive browser views. Native iOS and Android builds have not been validated.
