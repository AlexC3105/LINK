# Security and privacy

LINK is a local, multi-account direct-messaging prototype. Any number of demonstration accounts can register on
one server, but the server is meant to run inside one controlled local environment, on the owner's machine. It
has been tested by its author and by an AI-assisted review in a separate session. It has not had an external
professional security audit.

## Privacy boundary

- **Plain text at rest.** Message text is stored as plain text. The server process and anyone with database access
  can read every message.
- **No end-to-end encryption.** It is not implemented, and nothing in this project should be described as
  encrypted messaging.
- **Transport.** The server speaks plain HTTP and WebSocket on `127.0.0.1`. Transport encryption would require a
  TLS proxy in front of it, which this project does not include.
- **Visible data.** Each member of a conversation sees the other's email address. Presence is visible only to
  conversation peers.
- **Unverified email.** An email address is only an account identifier. Registration does not prove ownership, so
  a request reaches whoever registered that address. There is no identity verification or contact discovery.

## Controls

| Area | Control |
| --- | --- |
| Passwords | bcrypt, cost 12 by default. 8 characters to 72 bytes, because bcrypt ignores later bytes. |
| Access tokens | HS256 only, with issuer, audience, subject, session id and a 15-minute expiry. The secret must be at least 32 characters, and placeholder values are refused. |
| Sessions | Every request checks that the session is active in the database, so revocation takes effect immediately on this server. Refresh, logout and logout-all lock the session row before its refresh tokens, so they queue instead of deadlocking, and a logout that succeeds always wins over a refresh racing it. |
| Refresh tokens | 256-bit random, stored only as SHA-256 hashes. Single use. Rotation is one conditional update, so concurrent attempts cannot both succeed. Reuse of a consumed token revokes the session. |
| Sockets | Token and session checked at the handshake, and again once the socket can be reached for revocation. Every conversation event (join, typing, read) re-checks the token, the session and membership. Leaving a room needs no check, because it only removes the socket from that room. All client events are rate limited. Disconnected when the token expires or the session is revoked. Server events go only to sockets with an unexpired token, an active session and current membership. |
| Consent | No conversation exists until the recipient accepts. Only the recipient can accept or decline. Reciprocal and repeated acceptances are serialized per pair of accounts and resolve to one conversation. |
| Receipts | Delivery is recorded only by the server. A read position must not exceed the conversation's last message. A read receipt means the recipient's client reported the message as shown, not that a person read it. |
| Transactions | A broken database connection fails only the request that used it, and the connection is discarded. If a commit's answer is lost, the server answers 503 `outcome_unknown` and publishes nothing, and a retry with the same message id finds the stored message. |
| Enumeration | Requests to unknown addresses look the same as requests to registered ones. Declines are not disclosed. Login failures are identical, and unknown accounts still run a bcrypt comparison. Non-members get the same 404 as unknown ids. |
| Input | Joi validation on bodies, queries and ids. JSON bodies up to 16 KB, socket messages up to 16 KB. All SQL is parameterized. |
| Output | Message text is plain text and is never interpreted as HTML by the server. Clients must render it as text. |
| Errors | Generic codes only. No stack traces, SQL or driver messages. A database outage gives 503. |
| Logging | JSON lines. Fields named like passwords, tokens, emails or message text are redacted. |
| Origins and hosts | Only loopback host names (`127.0.0.1`, `localhost`, `::1`) are served, on HTTP and on the Socket.IO handshake, which blocks DNS rebinding. CORS allowlist without wildcards. Browser WebSocket upgrades from other origins are refused. CORS controls what a browser page may read and is not authentication. |
| Rate limits | Failed logins 20 per IP per 10 minutes, registrations 20. Refresh and logout have their own budget of 300 per IP per 10 minutes, so failed logins cannot block them. API 1000 per IP per 15 minutes. Requests 20 per account per hour, at most 50 pending. Socket events 40 per 10 seconds per connection. |
| Network | The backend refuses to start on a non-loopback address. The Expo development server is started with `--localhost`. No outbound connections. |
| Database commands | `db:migrate` and `db:rollback` show the target without the password, refuse a database whose name does not start with `link_`, refuse when the shell and `.env.local` name different databases, and rollback requires `--yes`. |
| Browser session | The client keeps tokens in memory only, shares one refresh between concurrent requests, and discards responses that arrive after logout or an account switch. See [client.md](client.md). |
| Secrets | No defaults. `npm run setup:env` generates a local secret into a git-ignored file with mode 600 and does not print it. |

## Known limitations

- **Registration reveals taken addresses.** Registration must say when an address is already registered, because
  there is no email delivery. It is rate limited.
- **Request spam is bounded, not prevented.** An account can still send up to 20 requests an hour to arbitrary
  addresses, and recipients see the requester's email. There is no block list.
- **Single instance.** Rate limits, presence and socket revocation are held in one process. Several instances
  would need a shared store and a Socket.IO adapter.
- **Concurrent refresh is strict.** If a client sends two refreshes with the same token at once, the second is
  treated as replay and the session ends. Clients must refresh one at a time, which the bundled client does.
- **A lost refresh response requires signing in again.** If the server rotates a token but the response never
  arrives, the client still holds the old token. Its next refresh is treated as replay and the session ends
  safely. The same applies to a retry after a refresh that answered 503 although it had committed.
- **Live events can arrive out of order.** Sequence numbers are gap-free and fix the order, but two messages sent
  at almost the same moment can reach a socket in either order. The client sorts by sequence and fills gaps.
- **No account management.** There is no password change, password reset, email verification or account
  deletion.
- **No group conversations, attachments, calls or message editing.**
- **Requests to unregistered addresses are stored** and reach the account if that address registers later.
- **Timing.** Login timing is equalized with a dummy bcrypt comparison, but other endpoints are not timing-hardened.
- **Reload signs out.** The browser session is kept in memory only, by design.
- **Logout needs the server.** If the server cannot be reached, logout clears the browser only, and the client
  says so. The session stays valid until it expires.
- **Receipts are per conversation member.** Delivered means the recipient's client fetched or received the
  message. Read means the recipient's client reported it as read while the conversation was open.

## Dependency advisories

| Package | Advisory | Entries | Exposure | Disposition |
| --- | --- | --- | --- | --- |
| server | none | 0 | | |
| client: `minimatch` 10.2.6 via `expo` 58.1.0 and `@expo/fingerprint` 0.22.0 | GHSA-g3hv-75wg-m249 (moderate, denial of service through glob pattern amplification, fixed in minimatch 11.0.1) | 3 entries, 1 unique advisory | Used only when fingerprinting native iOS and Android projects, which this web-only edition never builds. A module-load trace of the web export found no load of this copy, and it is not in the web bundle. Its inputs would be project configuration files, which are absent. | Accepted by the owner for the web-only local scope. No compatible fix exists, because the latest `@expo/fingerprint` requires `minimatch ^10.2.6`, and npm's only proposal is a breaking downgrade to Expo 52. No override is applied. |
| Node.js toolchain: the `minimatch` copy bundled inside npm | Same advisory | Outside the project, not reported by `npm audit` | Used by npm and npx themselves while installing and running scripts. | Accepted as toolchain exposure. Update Node.js and npm when a release includes the fix. |

These dispositions apply to a local demonstration with synthetic accounts. They are reopened if native build
targets are added, if dependency versions change, if untrusted project configuration is accepted, or if the
deployment scope changes.
