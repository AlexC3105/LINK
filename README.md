# LINK

## Proprietary Software | Source Visible

**All rights reserved.**

This repository is provided solely for professional evaluation, technical review and portfolio demonstration.

Source visibility does not constitute an open-source license or grant general permission to reuse the software.

Copying, modification, redistribution, creation of derivative works, commercial use and deployment require prior written authorization from the copyright holder, except where permitted by applicable law, existing license rights or GitHub's Terms of Service.

Third-party components remain subject to their respective licenses.

See [LICENSE](LICENSE) for applicable terms.

[![CI](https://github.com/AlexC3105/LINK/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/AlexC3105/LINK/actions/workflows/ci.yml?query=branch%3Amain)

## Overview

LINK (Layered Interactive Network Kit) is a local real-time direct-messaging prototype. It has a Node.js, Express,
Socket.IO and PostgreSQL backend and an Expo Web client. Any number of demonstration accounts can use one server,
which is meant to run inside one controlled local environment. Two accounts can exchange messages only after the
recipient accepts a conversation request. Messages arrive live, with delivery and read receipts, typing indicators and presence.

> **Status:** a local portfolio demonstration. It is not a production messaging service, not an end-to-end
> encrypted messenger, and not independently certified. It needs no external accounts, paid services or
> proprietary infrastructure.

## Problem addressed

Chat applications look simple until the network misbehaves. Responses get lost after the server has saved a
message, two tabs refresh a session while a third logs out, a database connection drops in the middle of a write,
and live events arrive out of order or not at all. LINK is a compact, testable answer to those problems for direct
messaging:

- a message is stored once, however often the client retries it
- every client can recover exactly what it missed
- logout and revocation win over concurrent refreshes
- the interface claims only what the server has confirmed

## Screenshot

![Two-account conversation with delivery and read states](docs/screenshots/conversation-desktop.png)

| Incoming request | Recipient view | Lost response: Not confirmed, safe retry |
| --- | --- | --- |
| ![Incoming request](docs/screenshots/request-incoming-desktop.png) | ![Recipient view](docs/screenshots/conversation-recipient-desktop.png) | ![Not confirmed with Retry](docs/screenshots/message-unconfirmed-desktop.png) |
| **Database outage: Not sent** | **Session ended** | **Sign in** |
| ![Database unavailable](docs/screenshots/database-unavailable-desktop.png) | ![Session ended](docs/screenshots/session-ended-desktop.png) | ![Sign in](docs/screenshots/sign-in-desktop.png) |
| **Responsive browser view, 390 px: conversations** | **Responsive browser view, 390 px: thread** | |
| ![Narrow browser conversation list](docs/screenshots/conversations-mobile-browser.png) | ![Narrow browser thread](docs/screenshots/thread-mobile-browser.png) | |

All screenshots come from the automated browser workflow with synthetic `example.test` accounts and messages. The
narrow views are a desktop browser at phone width, not native iOS or Android apps. Some messages contain HTML and
script text on purpose, to show that they are displayed as plain text.

## Implemented capabilities

- Registration and sign-in with bcrypt password hashing
- Server-side sessions with short-lived access tokens and single-use refresh tokens
- Logout and logout from every session
- Conversation requests that the recipient accepts or declines
- Direct text messages with live delivery over Socket.IO
- Delivery and read receipts, typing indicators and presence
- Ordered history, paging and catch-up after a disconnect
- Safe retries without duplicates
- Honest connection, outage and message states in the client
- Keyboard focus management and automated accessibility checks

There are no group conversations, attachments, calls, message editing, account recovery or end-to-end encryption.

## Architecture and technology stack

```
Browser (Expo Web client)
  REST over HTTP ─────────────► Express routes ──► services ──► PostgreSQL
  Socket.IO connection ───────► gateway ─────────┘      ▲
                                  ▲                     │
                                  └── publish after commit
```

| Layer | Technology |
| --- | --- |
| Backend | Node.js 22, Express 4, Socket.IO 4, node-postgres, Knex migrations, Joi, helmet, express-rate-limit |
| Database | PostgreSQL 15 (the tested version) |
| Client | Expo SDK 58 for web, React 19, React Native Web, strict TypeScript |
| Tests | Node's built-in test runner, disposable PostgreSQL clusters, headless Chrome over the DevTools protocol, axe-core |
| CI | GitHub Actions with actions pinned to commit SHAs and a digest-pinned PostgreSQL image |

One Node.js process serves the REST API and the Socket.IO gateway on one loopback port. PostgreSQL is the only
store. Presence and socket state live in process memory, so the design supports one server instance. See
[architecture](docs/architecture.md), [client](docs/client.md) and [API](docs/api.md).

## Authentication and session lifecycle

1. Registration or sign-in creates a session row with a 30-day expiry, a 15-minute access token that names the
   session, and a 256-bit refresh token. Only a SHA-256 hash of the refresh token is stored.
2. Every REST request, socket handshake and conversation event on a socket checks that the session is still active.
3. A refresh consumes the token in one conditional update and issues a new one for the same session. Presenting a
   consumed token again is treated as theft and revokes the session.
4. Logout revokes the session and logout-all revokes every session of the account. Both lock the session row
   before its tokens, so a refresh racing a logout queues behind it instead of deadlocking, and a successful logout
   always wins.
5. Revocation disconnects the session's sockets at once. Expiry disconnects each socket when its token expires.

The client keeps tokens in memory only, so reloading the page signs you out. Concurrent requests share one refresh.
Every sign-in, sign-out and expiry starts a new session generation, cancels requests still in flight and discards
late answers from the previous generation.

## Conversation consent

A conversation exists only after the recipient accepts a request. Only the recipient can accept or decline.
Requests to unregistered addresses look the same as requests to registered ones, and declines are not disclosed.
Reciprocal and repeated acceptances are serialized per pair of accounts and resolve to one conversation. Non-members
get the same 404 as for an unknown conversation on every REST and socket path.

## Message integrity and idempotency

- **Stable ids.** The client gives each message one random id when it is typed and reuses it on every retry. The
  database allows one row per conversation, sender and id, so a retry returns the stored message instead of
  creating a second one. Reusing an id with different text is a conflict.
- **Exact content.** Text is stored and shown byte for byte, as plain text. HTML and script text is displayed,
  never interpreted.
- **Order.** Each conversation has a gap-free sequence number assigned under a row lock, so sequence order follows
  commit order.
- **Persistence before delivery.** A live event is sent only after the message is committed. A stored message
  is not the same as a delivered one. Live delivery reaches only sockets connected at that moment, and other
  clients catch up from history.
- **Unknown outcomes.** If a database connection breaks during a write, that request fails with 503 and the server
  keeps running. If the commit's answer is lost, the server answers 503 `outcome_unknown`, sends no live event and
  never replays the transaction. A retry with the same id finds the stored message if the commit happened.
- **Honest states.** Sending, Sent, Delivered and Read appear only on server evidence. **Not confirmed** means the
  client cannot know whether the message was saved, and offers a safe retry. **Not sent** means the server answered
  that it did not save it. Read means the recipient's client reported the message while the conversation was open.
  It is an acknowledgement, not proof that a person read it.

## Synchronization and recovery

- The client tracks the highest sequence number up to which it has everything. After a reconnect, or when a live
  message skips ahead, it fetches everything after that number, up to 50 pages of 200 per attempt. If more remain,
  the thread says so and the next attempt continues from there.
- Live messages that arrive while the first history page loads are kept and merged. Live events can arrive out of
  sequence order, and the client sorts by sequence number.
- Every request, including refresh and logout, gives up after 15 seconds.
- Temporary failures retry with exponential backoff and a banner. Each wait is capped at one minute and honours
  `Retry-After` up to that cap. Recovery has no overall time limit and stops when the session ends.
- A lost refresh response cannot be distinguished from theft, so the next refresh ends the session safely and the
  user signs in again.

## Local installation and PostgreSQL setup

Requirements:
- Node.js 22.12 or later (CI and the recorded results use 22.23.5)
- PostgreSQL 15 tools on your `PATH` (`initdb`, `pg_ctl`, `psql`, `createdb`), or `PG_BIN` pointing at them
- Google Chrome or Chromium, only for the browser workflow

Get the code:

```bash
git clone https://github.com/AlexC3105/LINK.git
cd LINK
```

Backend:

```bash
cd server
npm ci --ignore-scripts
npm run db:local -- start   # private PostgreSQL cluster on 127.0.0.1:54329 with a generated password
npm run setup:env           # writes .env.local with a generated secret (never printed)
npm run db:migrate          # shows the target database and applies the migrations
npm start                   # http://127.0.0.1:3001
```

Client, in a second terminal:

```bash
cd client
npm ci --ignore-scripts
npm start                   # Expo web on http://localhost:8081, loopback only
```

The database commands only accept databases whose name starts with `link_`, show the target without the password,
and stop if the shell and `.env.local` name different databases. Rollback requires `--yes`. The server refuses to
listen on a non-loopback address and only answers requests addressed to a loopback host name. More options are in
[local setup](docs/local-setup.md).

## Browser demonstration

Open the client in two browser profiles, or one normal and one private window. Create an account in each, send a
conversation request from one to the other and accept it. Then exchange messages and watch Sent, Delivered and Read
follow the server's receipts. Stop the backend for a moment to see the reconnecting state and the Not confirmed
retry, then start it again to see recovery. Logging out in one window ends that session only.

## Automated validation

```bash
cd server && npm run check && npm run test:local    # syntax check, then 86 backend tests on a disposable cluster
cd client && npm run typecheck && npm test          # strict TypeScript, 52 client tests
cd client && npm run e2e                            # browser workflow, 24 checks
```

- **Backend:** the real application against a migrated, per-file database, over HTTP and Socket.IO. It covers
  authentication, consent, messages, realtime authorization, database failure injection, races and local
  boundaries.
- **Client:** the session, network, thread and controller modules against a scripted backend. It covers every
  failure path, stale answers, time limits and recovery.
- **Browser:** a two-user workflow in headless Chrome against the real backend and a disposable database, with a
  proxy that drops responses, blocks sockets and delays refreshes. It ends with keyboard, layout and axe-core
  accessibility checks.

Details are in [testing](docs/testing.md). Hosted CI in `.github/workflows/ci.yml` runs the syntax check, migrations,
backend and client tests, the production build, the browser workflow and dependency audits on GitHub-hosted Ubuntu
runners for every push to `main` and every pull request.

## Measurable engineering results

Measured on one development machine (Apple M2 Max) with PostgreSQL 15 on loopback and synthetic accounts. These are
controlled correctness tests, not throughput or scalability benchmarks.

| Result | Source |
| --- | --- |
| 400 concurrent message submissions in two batches of 200 from two accounts, stored with gap-free sequence numbers 1 to 400 and delivered live to both accounts | Review probe |
| 450 missed messages recovered in order without duplicates | Review probe |
| 60 refresh-against-logout trials: every logout succeeded, and no token issued during the race survived. Before the fix, 43 of 60 trials left a logged-out session alive. | Bundled suite and review probe |
| 40 refresh-against-logout-all trials: every logout-all succeeded. Before the fix, 29 of 40 failed. | Bundled suite and review probe |
| 20 simultaneous reciprocal acceptances, each resolving to one conversation | Bundled suite and review probe |
| A database connection cut during a transaction failed only that request, and the server kept running. Before the fix, the process exited. | Bundled suite and review probe |
| A lost commit answer reported as `outcome_unknown`, with no false success and no duplicate on retry | Bundled suite and review probe |
| 138 automated tests (86 backend, 52 client) and 24 browser workflow checks passing from a fresh clone | Bundled suites |

The review probe scripts are kept outside this repository. The bundled suites repeat the race and failure checks
at the same trial counts. The before-and-after method and the first review counts are in
[testing](docs/testing.md#measurements).

## Security and privacy boundaries

- **Plain-text storage.** Messages are stored as plain text. The server operator and anyone with database access
  can read them.
- **No end-to-end encryption.** It is not implemented.
- **No TLS.** The server and client speak plain HTTP and WebSocket on loopback.
- **Unverified email.** Email addresses are account identifiers only. Nobody proves they own an address.
- **Local only.** Loopback binding is enforced, and requests addressed to other host names are refused, which
  blocks DNS rebinding.
- **Controls in place.** Parameterized SQL, input validation, generic errors, redacted logs, separate rate limits
  for failed logins and for session renewal, CORS and WebSocket origin checks, and no default secrets.
- **Testing scope.** Tested by its author and by an AI-assisted review in a separate session. There has been no
  external professional security assessment.

See [security](docs/security.md) for the full list of controls and the dependency advisory register.

## Known limitations

- Single server instance. Rate limits, presence and socket revocation live in one process.
- Registration reveals whether an address is taken. There is no block list, and request flooding is bounded per
  account but not across accounts.
- Reloading the page, or losing a refresh response, requires signing in again.
- Live events can arrive out of sequence order. The client reconciles them deterministically by sequence number.
- Text sizes are fixed in CSS pixels, so the browser's minimum font size setting has no effect. Page zoom works.
- Native iOS and Android builds have not been validated. Screen-reader testing has not been done.
- One moderate advisory remains in the Expo build tooling (GHSA-g3hv-75wg-m249). It is not loaded by the web build,
  has no compatible fix yet, and is accepted for this web-only local scope.
- No password reset, email verification or account deletion.

## Licensing and AI-assistance attribution

This portfolio edition is proprietary software, source visible, all rights reserved. © 2026 Alexandr Climenco (AlexC3105). See [LICENSE](LICENSE). Versions up to and including commit `a879079` were published under the MIT License and remain available under those terms. The current terms apply to later versions.

It is built on open-source packages under their own licences, listed in the lockfiles, including Express,
Socket.IO, node-postgres, Knex, Expo, React and React Native Web. The browser tests use
[axe-core](https://github.com/dequelabs/axe-core), which is licensed under the Mozilla Public License 2.0. It runs
only during testing and is not part of the built client.

LINK was developed with substantial AI assistance (Anthropic Claude). Much of the code, tests and documentation was
generated with AI under the author's direction, then reviewed, tested and accepted by the author. No claim of
exclusive human authorship is made for AI-generated portions.
