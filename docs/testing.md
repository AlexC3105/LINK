# Testing

```bash
cd server && npm run test:local                      # 86 backend tests
cd client && npm run typecheck && npm test           # strict TypeScript and 52 client tests
cd client && npm run e2e                             # browser workflow, 24 checks
```

## Backend

`test:local` creates a PostgreSQL cluster in a fresh temporary directory with a generated password, runs the
suite, and stops the cluster. Every test file creates its own database, runs all migrations, and drops it at the
end. The tests start the real application on a random loopback port and talk to it over HTTP and Socket.IO. All
accounts are synthetic (`example.test`).

| File | Covers |
| --- | --- |
| `auth.test.js` | Registration, bcrypt storage, validation, login errors, invalid and expired tokens, rotation, concurrent refresh, replay, logout, logout-all, rate limits |
| `requests.test.js` | Consent lifecycle, who may accept or decline, duplicates, unknown addresses, declines, bounds |
| `messages.test.js` | Exact text preservation, length policy, cross-account access, idempotent retries, concurrent duplicates, conflicts, ordering, paging, catch-up |
| `realtime.test.js` | Handshake, origins, room authorization, token expiry, logout, revocation, replay, multiple sockets, reconnect, receipts, typing, presence, socket rate limits |
| `database.test.js` | Migrations up, down and up again, constraints, transaction rollback, isolation, outage and recovery, configuration validation |
| `http.test.js` | Health checks, labels, removed routes, error bodies, headers, CORS, SQL-shaped input, log redaction |
| `resilience.test.js` | Connections cut during message, refresh and acceptance transactions (real server process), a lost COMMIT answer, 60 refresh-against-logout and 40 refresh-against-logout-all races, 20 reciprocal acceptance races |
| `boundaries.test.js` | Read-position bounds, separate login and session rate limits, Host validation (DNS rebinding) on HTTP and Socket.IO, loopback-only binding, guarded database commands, Unicode validity, password length at login, client error statuses, rate-limited room leave |

Failure paths are tested by injecting faults: database triggers that raise inside a transaction, and a TCP proxy
that cuts the database connection and restores it.

## Client

`client/test/` runs with Node's test runner directly on the TypeScript sources (`session`, `api`, `thread`,
`controller`, and `failure-recovery`). Fakes stand in for the network and the socket. The tests cover single-flight refresh, failed and
unreachable refresh, logout and account switch during a refresh, stale responses, error classification,
optimistic reconciliation, ordering, gap detection, paging, receipts, retries with a stable id, reconnect
catch-up, token expiry and revocation on the socket, server restarts, outages and offline handling. They also
cover live messages during the first history load, request time limits, the Not confirmed and Not sent states
for every failure path, stale failures after logout or an account switch, bounded refresh recovery with
`Retry-After`, and the safe end of a session after a lost refresh response.

## Browser workflow

`client/e2e/workflow.mjs` builds the web client and starts:
- a disposable PostgreSQL cluster in a temporary directory with a generated password.
- the real backend with a 12-second access-token lifetime.
- a local server that serves the build and passes `/api` and `/socket.io` through to the backend.
- headless Chrome.

Each person uses a separate browser context. The server in the middle can drop one response after the backend
has handled it, block WebSocket connections and slow down token refreshes, so failure paths are exercised
deliberately.

The 24 checks, grouped:
1. **Accounts:** register two synthetic accounts and sign in through isolated contexts.
2. **Requests:** send a request, including one to an address with no account, and check that the answer is the same.
3. **Before acceptance:** confirm there is no conversation and no composer, then accept.
4. **Messaging:** exchange messages live, with typing, exact text, inert HTML and the same order in both browsers and the database.
5. **Receipts:** read receipts are backed by database rows.
6. **Offline:** take one browser offline, send three messages (shown as Sent only), reconnect and recover them in order.
7. **Lost response:** the message is confirmed by the live event, or, with the socket also down, shown as Not confirmed and retried with the same id. One row and one bubble either way.
8. **Outages:** a database outage (the server answers that nothing was saved: Not sent) and a backend restart (no answer: Not confirmed), each with an honest banner and recovery.
9. **Token expiry:** three concurrent requests rejected with 401 share one refresh, and the token rotates once.
10. **Revocation:** a revoked session stops receiving messages.
11. **Third account:** it gets 404 for reading, sending and accepting, and its socket join is refused.
12. **Sessions:** logout is confirmed by the server, and an account switch in the same browser shows nothing from the previous account.
13. **Keyboard:** a keyboard-only workflow with real Tab presses to the conversation, the history and the composer, plus focus moving after accept, after opening and leaving a thread on a narrow screen, and when a session ends. Receipts are restored from history after a new sign-in.
14. **Layouts:** 320, 390, 768, 1024 and 1440 px, plus a 720 px view equivalent to 200 % zoom.
15. **Accessibility:** axe-core (WCAG 2.1 A and AA plus best practices) with no critical or serious findings on sign-in, the desktop thread, the narrow thread and the narrow conversation list, plus reduced motion and a live region.
16. **Errors:** no uncaught page errors.

Screenshots are written for the documentation.

## Measurements

An AI-assisted review in a separate session probed the application with its own scripts. Its findings were
corrected, and the probes were run again against the corrected code. Those probe scripts are not part of this
repository. The bundled suites repeat the race and failure checks at the same trial counts, and cover ordering and
catch-up at smaller sizes (30 concurrent sends, catch-up across pages).

**Conditions.** One development machine (Apple M2 Max), Node.js 22, PostgreSQL 15 on loopback, synthetic accounts,
the backend and the probes on the same machine. These are controlled correctness tests. They are not throughput,
capacity or scalability benchmarks.

| Check | Result after correction |
| --- | --- |
| 400 messages, 200 sent at a time by two accounts, two rounds | 400 rows with gap-free sequence numbers 1 to 400, every message delivered live to both accounts, about 1.7 s per round. Live arrival order differed from sequence order for 3 and 19 messages, which the client resolves by sequence. |
| Catch-up of 400 messages through the API | 2 pages of 200, complete and contiguous |
| Client catch-up of 450 missed messages | All recovered in order, no duplicates |
| Refresh against logout, 60 trials | Every logout succeeded, with no deadlock and no 5xx. When the refresh won, its new token was rejected afterwards. |
| Refresh against logout-all, 40 trials | Every logout-all succeeded, no session or token survived, no 5xx |
| Reciprocal acceptance, 20 trials | Both acceptances succeeded each time, with one conversation per pair |
| Connection cut during a write | 503 for that request only. The server process kept running and the pool recovered. |
| Commit answer lost | 503 `outcome_unknown`, no live event, and the retry with the same id returned the stored message without a second row |
| Third-account access | Refused on every REST and socket path, no events received |

**Before correction.** The same probes run against the code before the fixes:

| Check | First review run | Reproduction before the fixes |
| --- | --- | --- |
| Refresh against logout, 60 trials | 39 trials where logout failed with 500 and the new token stayed valid. The other 21 also deadlocked, with the refresh failing instead. | 43 such trials. The other 17 also deadlocked, with the refresh failing instead. |
| Refresh against logout-all, 40 trials | 27 trials where logout-all failed and the new token stayed valid, plus 12 where the refresh failed | 29 such trials, plus 10 where the refresh failed |
| Reciprocal acceptance, 20 trials | One side failed with 500 in all 20 | One side failed with 500 in all 20 |
| Connection cut during a write | The server process exited | The server process exited |

After the fixes, each of these produced zero failures.

## Continuous integration

`.github/workflows/ci.yml` has two jobs with read-only permissions and actions pinned to commit SHAs. Both install
from lockfiles without lifecycle scripts.

- **Server job:** checks syntax, runs migrations forward, back and forward again, runs the tests against a
  disposable PostgreSQL service, and audits production dependencies.
- **Client job:** type-checks, runs the client tests, builds the web client, runs the browser workflow with the
  runner's PostgreSQL and Chrome, and audits production dependencies.

Both jobs pass on GitHub-hosted Ubuntu runners. The browser workflow runs there with Chrome's sandbox enabled.
