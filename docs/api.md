# API

All endpoints are under `http://127.0.0.1:3001`. Request and response bodies are JSON. Authenticated endpoints
need `Authorization: Bearer <accessToken>`. Errors have the form `{"ok": false, "error": "<code>"}`. Requests whose `Host` is not a loopback name get 403
`host_not_allowed`. A 503 `service_unavailable` means nothing was saved. A 503 `outcome_unknown` means the
database commit had no answer, so the write may have happened.

## Auth

| Method and path | Body | Result |
| --- | --- | --- |
| `POST /api/auth/register` | `email`, `password` (8 characters to 72 bytes) | 201 with `user`, `accessToken`, `accessTokenExpiresIn`, `refreshToken`. 409 `email_unavailable`. |
| `POST /api/auth/login` | `email`, `password` | 200 as above. 401 `invalid_credentials`. |
| `POST /api/auth/refresh` | `refreshToken` | 200 with new tokens. 401 `invalid_refresh_token`. |
| `POST /api/auth/logout` | optional `refreshToken` | Ends the session named by the access token (expired accepted) or the refresh token. |
| `POST /api/auth/logout-all` | none | Ends every session of the user. |
| `GET /api/auth/session` | none | Current user and session id. |

## Conversation requests

| Method and path | Body | Result |
| --- | --- | --- |
| `POST /api/conversation-requests` | `email` | 201 new or 200 existing, with `request`. Same shape whether or not the address has an account. |
| `GET /api/conversation-requests?direction=incoming` | none | Pending requests addressed to you. |
| `GET /api/conversation-requests?direction=outgoing` | none | Your requests. Declined ones are shown as pending. |
| `POST /api/conversation-requests/:id/accept` | none | Recipient only. 200 with `conversation_id`. 404 for anyone else. |
| `POST /api/conversation-requests/:id/decline` | none | Recipient only. 404 for anyone else. |

## Conversations and messages

| Method and path | Body or query | Result |
| --- | --- | --- |
| `GET /api/conversations` | none | Your conversations with the other member's id and email. |
| `GET /api/conversations/:id/messages` | `after_seq` or `before_seq`, `limit` (1 to 200, default 50) | `messages` oldest first, `has_more`. Your own messages include the recipient's `delivered_at` and `read_at`. 404 for non-members. |
| `POST /api/conversations/:id/messages` | `client_message_id` (UUID), `text` | 201 created, 200 with `duplicate: true` for a retry, 409 `client_message_id_conflict` for the same id with different text. |
| `GET /api/presence/:userId` | none | Online state. Visible to yourself and conversation peers only. |

## Socket.IO

Connect with `auth: { token: accessToken }`. Client events take an acknowledgement callback.

| Client event | Payload | Effect |
| --- | --- | --- |
| `conversation:join` | `conversationId` | Receive events for a conversation you belong to. |
| `conversation:leave` | `conversationId` | Stop receiving them. |
| `typing:start`, `typing:stop` | `conversationId` | Forwarded to the other member. |
| `conversation:read` | `conversationId`, `upToSeq` | Marks the other member's messages up to `upToSeq` as read. Refused if `upToSeq` is beyond the last message. |

| Server event | Payload |
| --- | --- |
| `message:new` | The stored message |
| `message:delivered` | `conversation_id`, `message_ids`, `user_id` |
| `message:read` | `conversation_id`, `user_id`, `up_to_seq` |
| `typing:start`, `typing:stop` | `conversation_id`, `user_id` |
| `presence:update` | `user_id`, `online`, `last_seen_at` |
| `request:received` | `id` |
| `conversation:created` | `conversation_id` |
| `session:ended` | `reason`: `token_expired` or `session_revoked`, sent before the server disconnects the socket |
