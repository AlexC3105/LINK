# Architecture

```
Browser client (Expo Web)
  REST over HTTP ─────────────► Express routes ──► services ──► PostgreSQL
  Socket.IO connection ───────► gateway ─────────┘      ▲
                                  ▲                     │
                                  └── publish after commit
```

One Node.js process serves the REST API and the Socket.IO gateway on the same port. PostgreSQL is the only
store. Presence and socket state live in process memory, so the design supports one server instance.

## Code layout

| Path | Role |
| --- | --- |
| `server/src/index.js` | Entry point: configuration, pool, listen, graceful shutdown |
| `server/src/app.js` | Builds Express, Socket.IO and the services around a pool |
| `server/src/config.js` | Reads and validates configuration |
| `server/src/auth/` | Tokens, password hashing, sessions and refresh-token rotation |
| `server/src/services/` | Accounts, conversation requests, conversations and messages |
| `server/src/realtime/` | Socket.IO gateway and presence |
| `server/src/http/` | Routes, authentication middleware and error handling |
| `server/migrations/` | Knex migrations, the schema's source of truth |

## Data model

| Table | Purpose |
| --- | --- |
| `users` | Email (unique, case-insensitive) and bcrypt hash |
| `sessions` | One row per sign-in, with expiry and revocation |
| `refresh_tokens` | SHA-256 hashes of single-use refresh tokens, each tied to a session |
| `conversation_requests` | One row per (requester, recipient email): pending, accepted or declined |
| `conversations` | Direct conversations, unique per pair of accounts, with a message sequence counter |
| `conversation_members` | The two members of each conversation |
| `messages` | Text, sender, client id and per-conversation sequence number |
| `message_status` | Delivery and read time per recipient |

Constraints enforce the rules the code relies on: one conversation per pair, one row per client message id,
unique sequence numbers, message length and non-empty text, normalized request addresses, and a session for every
live refresh token.

## Sending a message

1. `POST /api/conversations/:id/messages` with a client-generated `client_message_id` and the text.
2. In one transaction: check membership, return the existing row if this client id was already used, lock the
   conversation row and take the next sequence number, insert the message.
3. After the commit, the gateway sends `message:new` to authorized sockets in the conversation room and records
   delivery for recipients who received it.

Because the sequence is assigned while the conversation row is locked, a message with a higher sequence number
cannot commit before one with a lower number. A client that has seen sequence `n` can ask for everything after `n`
and miss nothing.

## Delivery guarantees

- **Stored once.** One row per (conversation, sender, client id). A retry returns the original message.
- **Ordered.** Sequence numbers per conversation are gap-free and follow commit order.
- **Live delivery is best effort.** Events go only to sockets connected at that moment. A client that was offline
  or missed an event catches up with `after_seq`. This is at-least-once delivery when the client resends and
  catches up, not exactly-once network delivery.
- **Events follow commits.** No event is sent for a message that was not stored, or whose commit outcome is
  unknown.
- **Read is an acknowledgement, not proof.** A read receipt means the recipient's client reported the message
  while the conversation was open. It does not prove that a person read it.
- **Live order is not guaranteed.** Two messages sent at almost the same moment can reach a socket in either
  order. Clients order by sequence number.

## Failure handling

- A transaction keeps an error listener on its database connection, so a connection that breaks during a write
  fails that request with 503 instead of stopping the process. Broken connections are discarded.
- If the connection breaks after COMMIT was sent, the outcome is unknown. The server answers 503
  `outcome_unknown`, publishes nothing, and never retries it. A client retry with the same message id finds the
  stored message if the commit happened.
- Transactions that PostgreSQL rolled back after a deadlock or serialization failure are retried at most twice.

## Lock order

Session changes lock the `sessions` row first, in id order, then `refresh_tokens`. Acceptances take a
transaction advisory lock for the pair of accounts before touching requests or conversations. Message sends lock
the conversation row to assign the next sequence number.

## Session lifecycle

1. Register or log in: a session row is created with a 30-day expiry, plus a refresh token and a 15-minute access
   token carrying the session id.
2. Every REST request verifies the token and checks that the session is still active.
3. Refresh: the refresh token is consumed in one conditional update and a new one is issued for the same session.
4. Replay: presenting a consumed refresh token revokes the session.
5. Logout revokes the session. Logout-all revokes every session of the user.
6. Revocation disconnects the session's sockets. Expiry disconnects each socket when its access token expires.

Revocation is immediate on this one server, because every request and every socket event checks the session row.
Socket tracking lives in process memory, so several server instances would need a shared adapter before the same
guarantee could hold across them.
