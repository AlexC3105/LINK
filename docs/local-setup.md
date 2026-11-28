# Local setup

## Configuration

The server reads its configuration from the environment. `npm start` and the database scripts also load
`server/.env.local` when it exists. That file is git-ignored and created by `npm run setup:env`.

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `DATABASE_URL` | Yes | none | PostgreSQL connection URL |
| `JWT_SECRET` | Yes | none | Signs access tokens. At least 32 characters. Placeholder values are refused. |
| `HOST` | No | `127.0.0.1` | Listen address. Must be a loopback address (`127.0.0.1`, `::1` or `localhost`), otherwise the server refuses to start. |
| `PORT` | No | `3001` | Listen port |
| `CORS_ORIGIN` | No | local Expo web origins | Comma-separated allowed browser origins. `*` is refused. |
| `ACCESS_TOKEN_TTL_SECONDS` | No | `900` | Access token lifetime, 1 to 3600 |
| `SESSION_TTL_DAYS` | No | `30` | Session lifetime, 1 to 90 |
| `BCRYPT_COST` | No | `12` | Password hashing cost, 10 to 15 |
| `AUTH_RATE_LIMIT` | No | `20` | Failed logins, and registrations, per IP per 10 minutes |
| `SESSION_RATE_LIMIT` | No | `300` | Refresh and logout requests per IP per 10 minutes |
| `API_RATE_LIMIT` | No | `1000` | API requests per IP per 15 minutes |
| `LOG_LEVEL` | No | none | `silent` turns logging off |

There are no default credentials. The server refuses to start without `DATABASE_URL` and `JWT_SECRET`.

## Local database

`npm run db:local -- start` creates a PostgreSQL cluster in `server/.local/postgres` on first use. It listens on
`127.0.0.1:54329` only and uses a generated password stored in `server/.local/` with mode 600. `stop` and
`status` are also available. Set `PG_BIN` if the PostgreSQL tools are not on your `PATH`.

To use another PostgreSQL server instead, set `DATABASE_URL` before running `npm run setup:env`.

## Migrations

```bash
npm run db:migrate              # apply all migrations
npm run db:rollback -- --yes    # remove every table (asks for --yes)
```

Both commands print the target as host, port and database name, never the password. They read `DATABASE_URL`
from `server/.env.local`, or from the shell when there is no `.env.local`. If both exist and name different
databases, they stop. They only run against databases whose name starts with `link_`.

`npm start` loads `.env.local` too, but a `DATABASE_URL` exported in your shell takes precedence there. Unset it
if you have one from another project.

## Health checks

- `GET /health/live` returns `{"status":"ok"}` while the process runs.
- `GET /health/ready` returns `{"status":"ready"}` when the database answers, otherwise 503 with
  `{"status":"unavailable"}`.

The server starts even if the database is down. Readiness reports it, API requests return 503, and both recover
when the database returns.

## Tests

`npm run test:local` starts a disposable cluster in a fresh temporary directory with a generated password, runs
the tests, then stops the cluster. Each test file creates and drops its own database. To use an existing server,
set `TEST_DATABASE_URL` to an account that may create databases and run `npm test`.

## Client

```bash
cd client
npm ci --ignore-scripts
npm start            # Expo web on http://localhost:8081 (loopback only), talking to http://127.0.0.1:3001
npm run build        # production build in client/dist
```

`EXPO_PUBLIC_API_URL` sets the API address at build time. The default is `http://127.0.0.1:3001`.
`same-origin` uses the page's own origin, which is how the browser workflow serves it. The backend's `CORS_ORIGIN`
must include the page's origin. Its default covers Expo on `localhost:8081`, `127.0.0.1:8081` and
`localhost:19006`.
