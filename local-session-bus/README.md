# Local Session Bus — S5 ops + S4 WS control + S7 approval notifications + file inbox (schema v3) implementation

A standalone, loopback-only message bus: one independent Node process, one independent
SQLite database (WAL, single writer), REST message submission/history, ID-only WebSocket
wakes plus authenticated WebSocket control requests, worker-event REST + SSE streaming, a dead-letter queue, a persistent human approval
queue, bearer principals, a minimal write-time credential guard, and a body-free audit
trail with payload hashes. S5 adds operations tooling: authenticated Prometheus metrics and
an online backup / verify / restore tool with an operations runbook. It also ships a
client-side file inbox/outbox adapter, `bin/bus-inbox.mjs`, which bridges local spool
directories (`in/`, `done/`, `failed/`, `out/`) to the same REST API. S7 adds live
approval notifications: committed approval transitions are broadcast as metadata-only
`approval` WebSocket frames, and `busctl approvals watch` prints new/changed approvals as
JSON lines.

It implements the S1 subset described in
[`docs/local-session-bus-s1-scope.md` §3.2](../docs/local-session-bus-s1-scope.md) plus the
S2 Bus additions and the S3 approval queue:

- schema v3 with a real migration ledger (`schema_migrations`) and in-place lossless upgrades from v1 or v2;
- `schema_version: 1` on message envelopes and worker events, optional `schema_version` on writes;
- `thread=` filtering and `head_seq` on message history;
- append-only worker events with global `event_seq`, TTL pruning, JSON polling and an SSE stream
  with `Last-Event-ID`, replay, `resync_required` and connection limits;
- a dead-letter queue for unknown message kinds with listing and human-only replay;
- `audit_log.payload_hash` (SHA-256 hex over canonical stored payload JSON).
- a persistent approval queue (`approvals`): agent-requested, human-decided or
  human/requester-cancelled, with optimistic `version` CAS, absolute `expires_at`, lazy
  expiry plus a background sweep, and `approval.*` audit actions.
- S5 operations: Bearer-authenticated `GET /metrics` (Prometheus text, bounded labels,
  body-free) and `bin/bus-backup.mjs` (`backup` / `verify` / `restore` for a running WAL
  database); the operator runbook is
  [`docs/local-session-bus-operations.md`](../docs/local-session-bus-operations.md).
- S4 WS control: authenticated client→server requests over `/v1/ws` — `send_message`
  (same write semantics as `POST /v1/messages`), `approval_response` (same as REST
  decide), and `cancel_approval` (same as REST cancel) — with `request_id` echo, error
  responses that keep the connection open, bounded in-flight requests and 64 KiB inbound
  message limit. Server→client `wake` broadcasts are unchanged.
- S7 approval notifications: every committed approval state transition
  (`requested`/`approved`/`rejected`/`cancelled`/`expired`) is broadcast once to every
  authenticated WS connection as a metadata-only
  `{type:"approval", event, approval_id, approval_no, status, conversation, thread, version, updated_at}`
  frame; `busctl approvals watch` provides a polling JSON-lines view for people/scripts.
- File inbox adapter (`bin/bus-inbox.mjs`, v0.5.0): a pure-Node client-side bridge for
  humans/scripts that prefer dropping JSON files into a directory over calling REST —
  inbound `in/*.json` → `POST /v1/messages` (idempotent, stable derived ids) → `done/` +
  receipt or `failed/` + safe error summary, with transient failures left in `in/` for
  retry; outbound agent `status`/`result` replies → `out/<seq>-<safe id>.json` following
  a persisted cursor. No Bus schema or endpoint change; see [File inbox adapter](#file-inbox-adapter-binbus-inboxmjs).

It is **not** the final protocol v1: there are no subscriptions, server-side inbox, retention/archive, log rotation, rate limits, or HMAC audit chain. A local browser console is served at `/console`, a CLI is available as `bin/busctl.mjs`, WS control is documented under `WS /v1/ws`, metrics are at `GET /metrics`, backup/verify/restore is `bin/bus-backup.mjs`, and the file inbox/outbox adapter is `bin/bus-inbox.mjs`. See
[S3 decisions and known limitations](#s3-decisions-and-known-limitations).

The subpackage is self-contained: its own `package.json`, its own `pnpm-lock.yaml`,
and its own `node_modules`. Nothing here is added to the root bundle or root lockfile.

## Requirements

- Node.js `^22.19.0 || >=24.0.0` (uses the built-in `node:sqlite`, tested on Node v26.12.1).
- One runtime dependency, pinned: `ws@8.18.3` (installed inside this subpackage only).
- No external broker, no network access at runtime, no GitHub/`gh`.

## Install, build, test

```sh
pnpm --dir local-session-bus install     # creates local-session-bus/node_modules + lockfile
pnpm --dir local-session-bus build       # plain-ESM syntax/layout check (no compile step)
pnpm --dir local-session-bus test        # node:test; spawns real bus processes + real HTTP/WS
pnpm --dir local-session-bus test:inbox  # only the bus-inbox adapter tests (real Bus + real files)
```

Last verified on Windows with Node v26.12.1 / pnpm 11.7.0:
`137 tests, 136 passed, 1 skipped (POSIX-only permissions test), 0 failed`
(132 previous tests + 5 new `test/approval-notifications.test.mjs` tests; `pnpm --dir local-session-bus check` passes).

## Files

| Path | Purpose |
| --- | --- |
| `bin/bus.mjs` | Executable entry (`node bin/bus.mjs ...`). |
| `bin/busctl.mjs` | CLI client: status, send, tail, events, conversations, approvals (list/show/decide/cancel/**watch**), dead-letters. |
| `bin/bus-backup.mjs` | Operations tool: online `backup` (read-only `VACUUM INTO` snapshot), read-only `verify`, atomic `restore` (stops required; lock probe, `--force` semantics). |
| `bin/bus-inbox.mjs` | File inbox/outbox adapter: polls `<root>/<conversation>/in/*.json` → idempotent `POST /v1/messages` → `done/` + receipt or `failed/` + error summary; exports agent replies to `out/<seq>-<safe id>.json` with a persisted cursor (`state.json`). Pure Node ESM, no new dependencies. |
| `src/cli.mjs` | Argument handling, process lock, port file, lifecycle/signals. |
| `src/config.mjs` | CLI parsing, principals loading/validation, id patterns. |
| `src/store.mjs` | `node:sqlite` store, schema v3 migrations (approvals), transactions, envelope/event/dead-letter/approval conversion; approval expiry returns the rows it actually transitioned so the server can notify after COMMIT. |
| `src/server.mjs` | HTTP/SSE routing, auth/Host/Origin, messages, worker events, dead letters, approvals, DLP gate, WS wakes/heartbeat and authenticated WS control requests, WS `approval` notification broadcasts (S7), conversations list, /console, `/metrics` Prometheus rendering and bounded request counters. |
| `src/dlp.mjs` | High-confidence credential patterns. |
| `scripts/build.mjs` | `pnpm build`: syntax checks all ESM files and validates the manifest. |
| `test/helpers.mjs` | Spawns the real binary, raw HTTP client, WS client, SSE stream parser, wait/catch-up helpers. |
| `test/cli.test.mjs` | Args, principals, DLP unit tests, startup/shutdown, lock races, legacy lock migration, port discovery. |
| `test/http.test.mjs` | REST contract, idempotency, seq/thread/pagination, limits, DLP/logs/audit, restart. |
| `test/ws.test.mjs` | WS handshake, ID-only wake broadcast, reconnect + REST catch-up, heartbeat, malformed-inbound error responses. |
| `test/v2.test.mjs` | Schema v2 fresh/migration (real v1 fixture), schema_version, thread filters/head_seq, worker events REST/TTL/audit hash, dead letters + replay. |
| `test/sse.test.mjs` | Real-process SSE: handshake/validation, replay + live, thread filter, Last-Event-ID resume, capacity 503, TTL resync, shutdown. |
| `test/approvals.test.mjs` | Real-process approval queue: create/idempotency/conflicts/DLP, list/filter/pagination, decide/cancel state machine, lazy expiry + background sweep, restart persistence, audit hashes/logs, real v2→v3 migration. |
| `test/clients.test.mjs` | Real-process CLI (busctl) integration and HTTP console + conversations API tests. |
| `test/metrics.test.mjs` | Real-process `/metrics`: 401/Host/Origin/405, Prometheus text format, baseline zero series, DB aggregates, WS/SSE gauges, request counters, bounded labels, no body/token/id/canary leaks. |
| `test/backup.test.mjs` | Real Bus process + `bin/bus-backup.mjs`: online backup during concurrent writes → verify → restore → Bus on restored DB; corruption/version/ledger/table verification failures; `--force` overwrite guards; atomic restore, stale sidecar cleanup, running-Bus lock refusal. |
| `test/ws-control.test.mjs` | Real Bus + real WS: send_message human/agent semantics, wake/response isolation, REST-equivalent validation/DLP/dead letters, approval_response/cancel_approval permissions/idempotency/conflicts/expiry (including the S7 approval notification frames), malformed frames/unknown types, in-flight cap, binary/oversized frames (error + close 1009), metadata-only logs. |
| `test/approval-notifications.test.mjs` | Real Bus + real WS + spawned `busctl`: S7 approval frame exact fields for requested/approved/rejected/cancelled/expired, broadcasts to all connections and none for replays/conflicts/forbidden/rollback, lazy expiry via single/list/decide/cancel/create (including expired→approved order in one transaction), background sweep exactly once, WS-control-driven transitions, `approval_event` metadata logs, `busctl approvals watch` `--once`/live/`--count`/`--status`/usage errors. |
| `test/inbox.test.mjs` | Real Bus child process + real temp spool + spawned `bin/bus-inbox.mjs`: CLI/help/usage/exit codes, multi-byte & space file names, derived-id idempotent replays, receipts/state, dead-letter 202 and safe 4xx/local error summaries, no token/body leakage, network/503/stopped-Bus retry, token role vs `--principal-kind`, outbound export/no-rewrite/no-dup/catch-up, corrupt/ahead cursor recovery, >200-message pagination, `--conversation` filtering and root discovery, daemon polling, env defaults. |
| [`../docs/local-session-bus-operations.md`](../docs/local-session-bus-operations.md) | S5 operations runbook: start/stop POSIX & Windows, port-file/pid, lock/single writer, logs & rotation, schema upgrades, backup/restore drills, `/metrics` and alerts, troubleshooting, security, limitations, and §14 bus-inbox operation (run/examples/failures/interval/limits). |

## Starting the bus

```sh
node local-session-bus/bin/bus.mjs \
  --host 127.0.0.1 \
  --port 0 \
  --db /absolute/path/to/state/bus.sqlite \
  --principals /absolute/path/to/principals.json \
  --port-file /absolute/path/to/run/bus.port.json
```

or, from inside the subpackage, `pnpm start -- --db ... --principals ...`.

### CLI flags

| Flag | Default | Meaning |
| --- | --- | --- |
| `--host <addr>` | `127.0.0.1` | Bind address. **Only `127.0.0.1` is accepted**; `0.0.0.0`, `::`, `localhost`, other loopback addresses are rejected at argument validation (exit 2). |
| `--port <n>` | `0` | TCP port `0..65535`; `0` picks an ephemeral port (recommended for tests/E2E). |
| `--db <path>` | required | SQLite file path. Parent directories are created. WAL is enabled. |
| `--principals <path>` | required | JSON principal file (see below). |
| `--port-file <path>` | none | Atomically write `{host,port,url,pid}` JSON after listening; removed on graceful shutdown. |
| `--ws-ping-interval-ms <ms>` | `15000` | WebSocket heartbeat interval (`10..3600000`). |
| `--worker-event-ttl-ms <ms>` | `3600000` | Worker-event retention TTL used for `expires_at` (`1..2592000000`). Expired rows are pruned on worker-event writes/reads and SSE start. |
| `--sse-heartbeat-ms <ms>` | `15000` | SSE comment heartbeat interval (`10..3600000`); tests use small values. |
| `--sse-max-connections <n>` | `64` | Maximum concurrent SSE streams (`1..10000`); one more gets `503 too_many_sse_connections`. |
| `--approval-default-ttl-ms <ms>` | `86400000` | Approval lifetime when `ttl_seconds` is omitted (integer ≥ `100`, and must not exceed the max TTL). |
| `--approval-max-ttl-ms <ms>` | `604800000` | Maximum approval lifetime accepted from `ttl_seconds` (integer ≥ `100`, and ≥ the default TTL); `ttl_seconds` above it → `400 invalid_ttl`. |
| `--approval-sweep-ms <ms>` | `1000` | Background expiry sweep interval (`0..86400000`); `0` disables the background sweep (lazy expiry on API calls still runs). |
| `--help`, `-h` | — | Print usage to stdout and exit 0. |

Both `--flag value` and `--flag=value` forms are accepted. Unknown, duplicate, or
malformed flags print usage and exit 2. Required flags are `--db` and `--principals`.

### Exit codes

| Code | Meaning |
| --- | --- |
| `0` | `--help`, or a clean `SIGINT`/`SIGTERM` shutdown. |
| `1` | Startup failure: unreadable/invalid principals, database already locked by another live bus, unsupported DB schema version, unreadable lock path, listen error, etc. The stderr log has a static `code` (for example `principals_invalid`, `bus_already_running`, `lock_unreadable`, `unsupported_schema_version`, `EADDRINUSE`). |
| `2` | Bad CLI usage (missing/unknown option, non-loopback `--host`, bad port, ...). No DB or port file is created. |

### Port discovery

After the server is listening and the port file is written, stdout contains exactly
one machine-readable line and nothing else ever goes to stdout:

```
LOCAL_SESSION_BUS_LISTENING {"host":"127.0.0.1","port":51234,"url":"http://127.0.0.1:51234","pid":12345}
```

Parse it as: strip the `LOCAL_SESSION_BUS_LISTENING ` prefix and `JSON.parse` the rest.

If `--port-file` is given, the same object is written atomically (temp file + rename)
to that path as JSON. Consumers should prefer the port file for E2E harnesses, and
must verify that `pid` equals the spawned child pid: a hard-killed bus cannot remove
its port file, so a leftover file can be stale.

All logs go to **stderr**. Stdout is reserved for the listening line.

### Process model and single writer

- The bus owns its `bus.sqlite` exclusively. Single-writer election uses an **OS advisory
  write lock** held for the process lifetime by a dedicated SQLite connection on
  `<db>.lock` (`BEGIN IMMEDIATE` with `busy_timeout=0`; the file is a SQLite lock
  database, not JSON). SQLite/the OS acquire that lock atomically, so there is no
  window in which a half-created lock could be mistaken for a stale one. A second bus
  started on the same DB — including several cold starts racing each other — exits 1
  with `bus_already_running` (only one prints the listening line and publishes a port
  file). A crashed or hard-killed process loses its kernel lock automatically, so the
  next start acquires it immediately. `release()` only rolls back/closes this process's
  own connection and never unlinks a lock file, so it cannot delete a lock that another
  process has since acquired. Do not delete or edit `<db>.lock` while a bus is running.
  The lock database is intentionally kept on disk after exit.
- **Migration from the earlier JSON lock:** a pre-fix `<db>.lock` containing
  `{pid, started_at}` is still understood. While that pid is alive the start fails with
  `bus_already_running` and the file is left untouched. If the pid is provably gone, or
  the file is an unparseable leftover older than 2 seconds, it is removed and replaced by
  the advisory lock. An unreadable lock path fails with `lock_unreadable`.
- SQLite file locking on a local filesystem is required; keep the DB and lock on local
  disk, not on a network share.
- All writes are synchronous within the single Node process. Every message insert
  runs in one `BEGIN IMMEDIATE ... COMMIT` transaction that checks idempotency,
  validates the thread, allocates `seq = MAX(seq)+1`, inserts the message, and
  inserts the audit row. There are no `await`s inside the transaction.
- SQLite is opened with `journal_mode=WAL`, `synchronous=FULL`, `busy_timeout=5000`,
`foreign_keys=ON`. `PRAGMA user_version` is `3`; a database with a newer
  `user_version` is refused with `unsupported_schema_version`.
- Wakes are broadcast only **after** the transaction commits.

### Principals file and tokens

`principals.json` is a non-empty JSON array; every entry has exactly `id`, `kind`, and `token`:

```json
[
  { "id": "alice", "kind": "human", "token": "REPLACE-WITH-A-LONG-RANDOM-TOKEN" },
  { "id": "orchestrator", "kind": "agent", "token": "REPLACE-WITH-ANOTHER-LONG-RANDOM-TOKEN" }
]
```

- `kind` is `human` or `agent`. `id` matches `^[A-Za-z0-9][A-Za-z0-9._:@-]{0,63}$`.
- `token` is 1–512 printable ASCII characters without whitespace. Tokens must be unique;
  ids must be unique. Entries with unknown fields, wrong types, or duplicates are rejected
  with a generic error that never echoes a token.
- Tokens are hashed (SHA-256) at startup; raw tokens are not retained, logged, or returned.
- On POSIX, a principals file readable by group/others emits an advisory stderr warning
  `principals_file_permissions_loose`; it is not fatal. Use `chmod 600 principals.json`.
  On Windows, restrict the file with NTFS ACLs (for example
  `icacls principals.json /inheritance:r /grant:r "$env:USERNAME:(R)"`); `chmod`-style
  bits are not a security boundary there. The bus does not silently change your file's ACL.
- There is no token generation, rotation, or revocation in S2; restart the bus after
  editing the file. There are no roles or per-conversation ACLs beyond `human`/`agent`.

## Authentication, Host, Origin

- Business REST endpoints (`/v1/messages`, `/v1/conversations/:id/messages`) and the
  WebSocket upgrade require `Authorization: Bearer <token>`. Missing, malformed, or
  unknown tokens get `401 {"error":{"code":"unauthorized",...}}` with
  `WWW-Authenticate: Bearer`. Query-string tokens (`?token=...`) are never read.
- `GET /healthz` requires no authentication and returns only liveness.
- The authenticated principal determines the envelope sender: `from = {type: principal.kind, id: principal.id}`.
  A client-sent `from` field is rejected (`400 forbidden_field`).
- `Host` is mandatory and must be `127.0.0.1:<actual-port>` or `localhost:<actual-port>`
  (case-insensitive). Anything else (other hostnames, other ports, no port, suffix tricks)
  gets `403 forbidden_host`, including on `/healthz` and on the WS upgrade.
- `Origin`, when present, must be **exactly** `http://<Host>` for the request's accepted
  Host value: with `Host: 127.0.0.1:<port>` only `Origin: http://127.0.0.1:<port>` is
  accepted; with `Host: localhost:<port>` only `Origin: http://localhost:<port>` is
  accepted. `Origin: null`, `https://...`, other ports, other hostnames, or a trailing
  slash get `403 forbidden_origin`. Native clients simply omit `Origin`.
- No CORS headers are ever sent; `OPTIONS` is not a preflight handler. There is no browser
  UI and no browser auth flow in S2.
- The listener binds only to `127.0.0.1`. No TLS: traffic stays on loopback.

## Data model

Schema **v3** (`PRAGMA user_version = 3`). The public tables are (plus SQLite's internal
`sqlite_sequence` used by `AUTOINCREMENT`):

```sql
-- migration ledger (v2): one row per applied schema version
schema_migrations(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL, description TEXT NOT NULL)

conversations(id TEXT PRIMARY KEY, created_at TEXT NOT NULL)

messages(
  id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  from_type TEXT NOT NULL CHECK (from_type IN ('human','agent')),
  from_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('command','status','result')),
  payload_json TEXT NOT NULL,
  correlation_id TEXT,
  created_at TEXT NOT NULL,
  schema_version INTEGER NOT NULL DEFAULT 1,      -- added by v2
  PRIMARY KEY (conversation_id, id),
  UNIQUE (conversation_id, seq),
  FOREIGN KEY (conversation_id) REFERENCES conversations(id)
)
CREATE INDEX messages_thread ON messages (conversation_id, thread_id, seq)

audit_log(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_type TEXT NOT NULL, actor_id TEXT NOT NULL, action TEXT NOT NULL,
  conversation_id TEXT, message_id TEXT, kind TEXT, timestamp TEXT NOT NULL,
  payload_hash TEXT                               -- added by v2 (nullable; old v1 rows are NULL)
)

worker_events(
  event_seq INTEGER PRIMARY KEY AUTOINCREMENT,    -- GLOBAL sequence, never reused
  id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  from_id TEXT NOT NULL,
  type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  correlation_id TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  UNIQUE (conversation_id, id)
)
CREATE INDEX worker_events_conversation ON worker_events (conversation_id, event_seq)
CREATE INDEX worker_events_thread ON worker_events (conversation_id, thread_id, event_seq)

dead_letters(
  id INTEGER PRIMARY KEY AUTOINCREMENT,           -- dead_letter_id
  message_id TEXT, conversation_id TEXT, thread_id TEXT,
  from_type TEXT, from_id TEXT, kind TEXT, payload_json TEXT,
  correlation_id TEXT, reason TEXT, created_at TEXT, replayed_at TEXT,
  UNIQUE (conversation_id, message_id)
)

-- added by v3
approvals(
  approval_no INTEGER PRIMARY KEY AUTOINCREMENT,  -- queue/order cursor
  id TEXT UNIQUE NOT NULL,
  conversation_id TEXT NOT NULL, thread_id TEXT NOT NULL,
  requester_id TEXT NOT NULL,                     -- requesting agent principal id
  summary TEXT NOT NULL,
  action_json TEXT,                               -- canonical JSON object or NULL
  correlation_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending','approved','rejected','expired','cancelled')),
  version INTEGER NOT NULL DEFAULT 0,             -- optimistic CAS counter, +1 per transition
  expires_at TEXT NOT NULL,                       -- absolute UTC ISO time
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  decided_at TEXT, decided_by TEXT, decision_note TEXT,
  cancelled_at TEXT, cancelled_by TEXT, cancel_reason TEXT
)
CREATE INDEX approvals_status ON approvals (status, approval_no)
CREATE INDEX approvals_conversation ON approvals (conversation_id, approval_no)
CREATE INDEX approvals_thread ON approvals (conversation_id, thread_id, approval_no)
CREATE INDEX approvals_expiry ON approvals (status, expires_at)
```

There are no `subscriptions` or control/approval-decision domain tables beyond the ones
above, and no body is stored anywhere except the payload/summary/note columns of
`messages`, `worker_events`, `dead_letters`, and `approvals`.

### Schema migrations (v1/v2 → v3)

`PRAGMA user_version` is the fast gate; `schema_migrations` is the ledger (one row per
version with `applied_at` and a description).

- A **fresh** database starts at `user_version = 0` and applies migrations 1 → 2 → 3 in
  order; it records rows `(1, …, "S1 baseline: …")`, `(2, …, "S2: …")` and
  `(3, …, "S3: approvals …")`, and ends at `user_version = 3`. Migration 1 is the exact
  S1 DDL; migration 2 adds S2 columns/tables/indexes; migration 3 only creates the
  `approvals` table and its indexes.
- An existing **v1** database (`user_version = 1`) gets the ledger table, a backfilled row
  for version 1 (`description` ends in `(backfilled)`), then migrations 2 and 3 in place.
  All existing `messages` rows, ids, threads, per-conversation `seq`, payloads,
  `created_at`, and `audit_log` rows are preserved untouched; existing messages get
  `schema_version = 1` from the column default and existing audit rows keep
  `payload_hash = NULL`. Idempotent replays, conflicts, new `seq` allocation and audit
  lookup continue to work against the migrated rows.
- An existing **v2** database (`user_version = 2`, with or without a populated
  `schema_migrations` ledger) keeps every S2 row/table (messages, audit hashes, worker
  events, dead letters) and only gets migration 3: the `approvals` table + indexes, a
  ledger row `(3, …, "S3: …")`, and `user_version = 3`. Its S2 data is verified through the
  API after upgrade (messages, event listing, dead letters and idempotent replay).
- Each pending migration runs inside its own `BEGIN IMMEDIATE … COMMIT` transaction
  together with its ledger row and `PRAGMA user_version` bump. Migration is additive only:
  no existing table/row is dropped or rewritten; there is no downgrade path.
- A database with `user_version > 3` is refused at startup (`unsupported_schema_version`);
  it is never modified.

### Message envelope

Every successful message POST and every item from `GET …/messages` has this exact shape
(key order is not significant):

```json
{
  "schema_version": 1,
  "id": "cmd-1",
  "conversation": "local",
  "thread": "cmd-1",
  "seq": 1,
  "from": { "type": "human", "id": "alice" },
  "kind": "command",
  "payload": { "text": "please fix the login page" },
  "correlation_id": null,
  "created_at": "2026-12-17T16:20:14.200Z"
}
```

| Field | Notes |
| --- | --- |
| `schema_version` | Number `1`. Always emitted; a future incompatible envelope version will use another number. |
| `id` | Client-supplied or server-generated UUID; unique within a conversation. |
| `conversation` | Conversation id. |
| `thread` | Thread id (always equal to the root command's message id). |
| `seq` | Per-conversation sequence, starting at 1; assigned inside the write transaction. |
| `from.type` | `human` or `agent`, derived from the token's principal. |
| `from.id` | Principal id. |
| `kind` | `command` (human only), `status` or `result` (agent only). |
| `payload` | Messages accept exactly `{ "text": "<non-empty string>" }`. |
| `correlation_id` | String (1–128 chars, no control characters) or `null`; absent and `null` are equivalent. |
| `created_at` | Server UTC timestamp, `new Date().toISOString()` format. |

Worker-event objects carry `schema_version: 1` too but use `seq` for their global
`event_seq` and have no `kind`/`text` payload restriction (see [Worker events](#worker-events-rest--sse)).

## REST API

All error responses have exactly `{"error":{"code":"<stable_code>","message":"<static text>"}}`
with `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`. Error messages are
static and never echo request bodies, field values, tokens, or matched credential fragments.
Successful responses are `application/json; charset=utf-8`.

### `GET /healthz`

No authentication. Returns `200 {"ok":true}`. Nothing else. Host/Origin rules still apply.

### `POST /v1/messages`

Headers: `Authorization: Bearer <token>`, `Content-Type: application/json` (a charset
parameter is allowed; any other media type gets `415 unsupported_media_type`).

Request body:

```json
{
  "id": "optional-client-message-id",
  "conversation": "local",
  "thread": "optional-existing-thread-id",
  "kind": "command",
  "payload": { "text": "hello" },
  "correlation_id": "optional-correlation",
  "schema_version": 1
}
```

| Field | Required | Rules |
| --- | --- | --- |
| `schema_version` | no | Optional; when present it must be the number `1` (absent defaults to `1`). Anything else (`2`, `"1"`, `null`, …) is `400 unsupported_schema_version`, checked before dead-letter routing. |
| `id` | no | Client message id, `^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$`. Absent → server generates a UUID (which also becomes the new thread id for a threadless command). |
| `conversation` | yes | Same id pattern. Auto-created by the first threadless command; no separate create/list API. |
| `thread` | conditional | Same id pattern. Must already exist in the same conversation (some message in that conversation has that `thread_id`). See [Threads](#threads). |
| `kind` | yes | A non-empty identifier string matching the same pattern as ids (1–128 chars). The known v1 kinds are `command` (human only), `status` and `result` (agent only). A well-formed **unknown** kind is not a 400: the message is captured in the [dead-letter queue](#dead-letter-queue) with `202` and never becomes a normal message or wake. Absent, non-string, empty, or malformed kinds (spaces, >128 chars) are `400 invalid_kind`. |
| `payload` | yes | Object with only `text`: a non-empty string of at most 16384 UTF-16 code units. Unknown payload keys are rejected. |
| `correlation_id` | no | String 1–128 chars without control characters, or `null`/absent → stored as `null`. |

Any other top-level field is rejected (`400 unknown_field`); a `from` field is rejected
with `400 forbidden_field` ("derived by the server"). `from` cannot be spoofed.

**Kind authorization (by authenticated principal):**

| Principal kind | Allowed `kind` | Other known kinds |
| --- | --- | --- |
| `human` | `command` | `403 forbidden_kind` |
| `agent` | `status`, `result` | `403 forbidden_kind` |

`kind` is shape-checked first, then split into known vs unknown:

- **Known but not allowed** for the authenticated principal's kind → `403 forbidden_kind`
  (e.g. a human sending `status`, an agent sending `command`); nothing is stored.
- **Unknown, well-formed** kind (e.g. `approval_request`, `control`, `future_kind`) → after
  the normal field, schema-version and DLP checks, it goes to the **dead-letter queue** for
  both humans and agents and returns `202 {dead_letter: …}`. It is never an authorization
  bypass: it does not enter `messages`, allocate a message `seq`, or wake WS clients. See
  [Dead-letter queue](#dead-letter-queue).

**Success response: `200`** with the stored envelope. This is the same status for a new
message and for an idempotent replay, so clients can simply treat `200` as accepted and
check the returned `id`/`seq`. Dead-letter captures return `202` with a different body.

**Idempotency and conflicts** (scoped to `(conversation, id)`):

- A repeated POST with the same principal, same `kind`, same resolved `thread`, same
  canonical payload `{"text": ...}`, and same `correlation_id` returns `200` with the
  **original envelope** (same `seq`, `created_at`, etc.). It allocates no new `seq`,
  writes no audit row, and emits **no wake**. JSON key order/whitespace differences do
  not matter; `correlation_id` absent and `null` are equivalent; an implicit thread (for
  a command) equals the same thread sent explicitly (`thread == id`).
- Any difference — payload text, `kind`, resolved thread, `correlation_id`, or a
  different principal (even when the payload is identical) — is
  `409 {"error":{"code":"id_conflict",...}}`. A conflict never consumes a seq and never
  writes anything.
- The same `id` may be used independently in different conversations.
- There are no idempotency tombstones: the stored message itself is the idempotency record.

### `GET /v1/conversations/{id}/messages?after_seq=<n>&limit=<n>&thread=<id>`

Headers: `Authorization: Bearer <token>`. Any valid principal may read any conversation
(no per-conversation ACL in S2).

- `after_seq` (optional, default `0`): non-negative decimal integer (no sign, no leading
  zeros except `0`, safe integer); returns messages with `seq > after_seq` in ascending
  `seq` order.
- `limit` (optional, default `50`): positive integer; values above `200` (including huge
  values) are clamped to `200`. `0`, negatives, fractions, and non-numeric values are
  `400 invalid_limit`.
- `thread` (optional, v2): id-pattern filter. Only messages of that thread in this
  conversation are returned; ordering remains ascending `seq`, and `after_seq`/`limit`/
  `next_seq` keep working on the filtered stream. A thread with no messages (or a
  conversation that does not exist) returns an empty page, never an error. A malformed
  value → `400 invalid_thread`.
- Unknown query parameters or repeated parameters get `400 invalid_query`.
- A conversation that does not exist (or has no messages) returns
  `200 {"items":[],"next_seq":<after_seq>,"head_seq":0}`; GET never creates a conversation.

Response:

```json
{ "items": [ { "schema_version": 1, "id": "...", "seq": 1, "...": "full envelope" } ], "next_seq": 1, "head_seq": 1 }
```

**`next_seq` semantics:** it is the cursor to pass as the next `after_seq` — the `seq`
of the last item returned, or the request's `after_seq` unchanged when the page is empty.
It is never a high-water mark beyond the returned page, so a client cannot skip items.

**`head_seq` (v2):** the conversation-wide maximum `seq` currently stored (`0` when the
conversation has no messages). It is independent of `thread=`, `after_seq=` and `limit=`:
even `?after_seq=1000000` on a conversation whose last message is seq 6 returns
`head_seq: 6`. This lets a first-time consumer position itself at the latest message
(`after_seq = head_seq`) without replaying history. Worker events and dead letters never
change `head_seq`.

A standard catch-up loop:

```js
let cursor = storedCursor ?? 0
for (;;) {
  const page = await get(`/v1/conversations/${encodeURIComponent(conv)}/messages?after_seq=${cursor}&limit=100`, agentToken)
  for (const message of page.items) await receive(message)
  const advanced = page.next_seq
  if (page.items.length === 0 || advanced === cursor) break
  cursor = advanced
  if (page.items.length < 100) break   // use the effective limit (<= 200) here
}
// persist cursor only after all received messages were handled successfully
```

See also [S3 decisions and known limitations](#s3-decisions-and-known-limitations):
`after_seq=0` reads all retained history; a fresh Source that wants only new messages should
start from `head_seq`.

### `WS /v1/ws` — wake broadcast + authenticated control requests (S4)

- Upgrade requires a valid `Host` (same rules as REST), `Origin` if present (exact
  same-origin as Host), and `Authorization: Bearer <token>` in the HTTP upgrade headers.
  Query tokens are not accepted. Rejections are plain HTTP responses with the same JSON
  error shape: `401 unauthorized`, `403 forbidden_host`, `403 forbidden_origin`,
  `404 not_found` (wrong path).
- **Server → client `wake` frames are unchanged.** After a newly created message commits,
  the server broadcasts to every open authenticated connection exactly:

  ```json
  { "type": "wake", "conversation_id": "local", "seq": 42, "message_id": "reply-123" }
  ```

  Those four keys are the complete whitelist. No body, `kind`, `from`, `correlation_id`,
  or other untrusted content is pushed. Idempotent message replays, dead-letter captures,
  worker events, approval changes and all rejected/failed requests emit no wake. There is
  no subscribe protocol: every authenticated connection receives wakes for every
  conversation.
- **S7 approval notifications (`type:"approval"`)** are a second broadcast frame kind, sent
  in addition to wakes. Every committed approval transition is broadcast once to every
  open authenticated connection (including the requester/acting connection):

  ```json
  {
    "type": "approval",
    "event": "approved",
    "approval_id": "ap-1",
    "approval_no": 1,
    "status": "approved",
    "conversation": "local",
    "thread": "cmd-1",
    "version": 1,
    "updated_at": "2026-12-19T04:00:00.000Z"
  }
  ```

  Those nine keys are the complete whitelist. `event` is one of `requested`, `approved`,
  `rejected`, `expired`, `cancelled`; `status` is the stored status (`pending` for
  `requested`; otherwise the same word as `event`); `version` is the post-transition
  version (`0` for a new `requested` approval); `updated_at` is the transition timestamp.
  Frames never contain `summary`, `action`/`arguments_preview`, decision `note`, cancel
  `reason`, requester, correlation id, token or any message body. They do not consume a
  message `seq`, worker-event `event_seq` or audit row of their own (the existing
  approval audit rules are unchanged).

  | `event` | Emitted when (exactly once per committed transition) |
  | --- | --- |
  | `requested` | `POST /v1/approvals` creates a **new** approval. An idempotent replay (same id/requester/content, even with a different TTL), `409 approval_id_conflict`, validation/DLP/403 failures emit none. |
  | `approved` / `rejected` | REST `decide` or WS `approval_response` wins the pending→approved/rejected CAS. Idempotent same-decision repeats, `approval_not_pending` conflicts, `forbidden_role` and DLP rejections emit none. |
  | `cancelled` | REST `cancel` or WS `cancel_approval` wins the pending→cancelled CAS (human or requester agent). Same-actor repeats and other conflicts/forbidden attempts emit none. |
  | `expired` | One pending→expired CAS winner, whether expiry was performed lazily inside any approval API transaction or by the background sweep (`--approval-sweep-ms`). Each approval gets at most one `expired` frame per lifetime; repeated sweeps/lazy reads never repeat it. |

  **Only after COMMIT:** broadcasts happen after the SQLite transaction returns
  successfully; a rolled-back transaction (e.g. a conflict thrown before COMMIT) emits
  nothing. `store.expireDueApprovals` returns the rows whose CAS it actually won, so a
  transaction that expires several due approvals emits one `expired` frame per row, in
  `approval_no` order, followed by the requesting transition (if any). Examples: deciding
  a live approval while another is due emits `expired(other…)` then `approved`/`rejected`;
  deciding a due approval commits its expiry (one `expired` frame) and then returns
  `409 approval_expired` (no approved/rejected frame); cancelling a due approval emits
  `expired` then returns `409 approval_not_pending` (no cancelled frame). This also
  holds when the request ultimately returns 403/404 or an idempotent replay/create commits
  expiries of other due approvals: those committed `expired` frames are still broadcast
  before the HTTP/WS error or response is sent. Approval list/get/create/decide/cancel
  all run lazy expiry, so any of them can be the trigger.
  - For WS `approval_response`/`cancel_approval`, the shared REST core broadcasts the
    approval frame(s) immediately after COMMIT, **before** the WS control `response` frame
    is sent. The requester receives both (correlate responses by `request_id`); other
    connections receive only the `approval` frame(s), never the response. Existing WS
    `send_message` ordering (response then its wake) is unchanged.
  - Approval frames use the same transport/backpressure rule as wakes: if a client's
    `bufferedAmount` exceeds 64 KiB, that frame is dropped for that client (it is a hint;
    re-read `GET /v1/approvals` or `/v1/approvals/{id}` for the authoritative state).
    There is no acknowledgement/retry/replay and no SSE approval frame.
  - Each broadcast also writes one metadata-only `approval_event` log line (see
    [Logs](#logs)); it is written even when no WS client is connected.
- **Wakes are hints only.** They can be dropped or missed (disconnect, slow client); the
  source of truth is `GET .../messages?after_seq=`. On (re)connect, always perform a REST
  catch-up from your stored cursor first; then let each wake schedule/coalesce another
  catch-up. The server does not replay wakes and does not store cursors or acks.
- **Heartbeat:** the server sends a WebSocket ping frame every `--ws-ping-interval-ms`
  (default 15 s) and marks a connection alive when its pong arrives. A client that has
  not answered by the next tick is terminated. The `ws` client answers pings automatically.
- **Backpressure:** before sending a wake or approval frame the server checks the client's
  buffered amount; if it exceeds 64 KiB, that frame is dropped for that client (the client
  recovers by REST). Wakes/approval frames are not queued per client; a slow or
  disconnected client never blocks a commit or another client. (Control requests have
  their own bounded per-connection queue below.)
- A connection does not authenticate mid-stream: to change principal/token, reconnect.

#### Client → server control requests

After the same authenticated upgrade, the client may send UTF-8 JSON **text** frames; one
request per frame. Each request has a required `type` and `request_id` plus type-specific
fields. The server answers only the requesting connection with a `response` frame:

```json
{ "type": "response", "request_id": "req-1", "ok": true, "result": { } }
{ "type": "response", "request_id": "req-1", "ok": false, "error": { "code": "forbidden_kind", "message": "This principal may not send this kind of message." } }
```

- `request_id`: required printable ASCII string (`0x20`–`0x7e`), length 1–64; echoed on
  every response when valid. Missing/invalid → `{type:"response",ok:false,error:{code:"invalid_ws_request",…}}`
  **without** `request_id`. `request_id` is a correlation token only, **not** a dedupe
  key: a repeated `request_id` is processed again and the business idempotency rules
  (message id, approval state) decide whether anything changes.
- A `response` is sent only to the requesting connection; it is never broadcast. Other
  connections never see another client's response or request.
- **Business errors reuse the exact REST error `code` and `message`** (e.g.
  `forbidden_kind`, `invalid_payload`, `text_too_large`, `dlp_rejected`, `id_conflict`,
  `forbidden_role`, `approval_not_found`, `approval_expired`, `approval_not_pending`,
  `invalid_decision`, `invalid_note`, `invalid_reason`, `invalid_approval_id`, …). They
  are returned as `ok:false` responses and **do not close the connection**. All business
  validation, role checks, DLP, idempotency, conflicts, audits, dead-letter capture and
  state transitions run through the shared REST core functions inside the same SQLite
  transactions.

| `type` | Request fields (strict; extra top-level fields → `invalid_ws_request`) | Result (`result` on `ok:true`) |
| --- | --- | --- |
| `send_message` | `message`: the REST `POST /v1/messages` body object — `{id?, conversation, thread?, kind, payload:{text}, correlation_id?, schema_version?}` | **Known kind:** the stored message envelope, identical to REST `200` (same `from`, `seq`, id, payload, `created_at`, …). **Unknown kind:** a dead-letter capture, matching the REST `202` body: `{ "dead_letter": { …item, "received_at": … } }` (no envelope, no message seq, no wake). `ok:true` in both cases. |
| `approval_response` | `approval_id`, `decision: "approved" \| "rejected"`, `note?` (≤1000 chars) | The approval object, identical to REST `POST /v1/approvals/{id}/decide` (human-only). Same idempotent repeat (same human + decision + note → 200-equivalent `ok:true` same object), conflicts (`approval_not_pending`), expiry (`approval_expired`, expiry committed first), `forbidden_role`, DLP `dlp_rejected`. |
| `cancel_approval` | `approval_id`, `reason?` (≤1000 chars) | The approval object, identical to REST `POST /v1/approvals/{id}/cancel`. Allowed for any human or the requesting agent only (other agent → `forbidden_role`); same idempotent same-actor repeat (`ok:true` original object), other non-pending → `approval_not_pending`; DLP `dlp_rejected`. |
| `cancel_task` | — (recognized type, not implemented) | Never executed: `ok:false`, `error.code: "unsupported_operation"` (other fields are ignored for this type). |

- **`send_message` details:** exactly the REST permissions apply (humans: `command`;
  agents: `status`/`result`; known kind of the wrong role → `forbidden_kind`). Unknown
  kinds from either role are captured as dead letters for human replay, exactly as over
  REST. `from` inside `message` → `forbidden_field`; malformed message fields use REST
  codes (`invalid_kind`, `invalid_payload`, `invalid_message_id`, `invalid_thread`,
  `invalid_conversation`, `invalid_correlation_id`, `unsupported_schema_version`,
  `unknown_field`, `text_too_large`, `thread_required`, `conversation_not_found`,
  `thread_not_found`, `dlp_rejected`, `id_conflict`, …). A newly stored known-kind
  message is written in one transaction (message + `message.created` audit) and then:
  the requester's `response` is queued **before** the broadcast, so the requester
  observes `response` then its own `wake`; every connection including the requester
  still receives the ID-only `wake`. An idempotent replay returns the original envelope
  with `ok:true` and emits no new wake; an unknown-kind dead letter emits no wake.
- **`approval_response` / `cancel_approval` details:** these are the REST decide/cancel
  cores verbatim (`decided_by`/`cancelled_by` use the resolved principal id, audit rows
  and versions are identical). They never wake clients or push SSE frames. `decision`
  must be present for `approval_response` (absent → `invalid_ws_request`; present but not
  `approved`/`rejected` → `invalid_decision`). Missing/non-string `approval_id` →
  `invalid_ws_request`; a present but malformed id → `invalid_approval_id`. `note`/`reason`
  have the same type/length/DLP rules as REST (`invalid_note` / `invalid_reason` /
  `dlp_rejected`). `approval_response` from an agent is always `forbidden_role` (checked
  before its other fields, like REST dispatch); `cancel_approval` authorization is
  resolved from the stored approval (other agent → `forbidden_role`; nonexistent id →
  `approval_not_found`).
- **Frame-level errors** (do not close the connection; no `request_id` is echoed unless
  stated):

  | Condition | `error.code` |
  | --- | --- |
  | Text frame is not valid JSON, or empty | `invalid_json` |
  | JSON is not an object (array/string/number/null), or a **binary** frame was sent, or `request_id` is missing/invalid | `invalid_ws_request` (no `request_id` echoed) |
  | `type` missing / not a non-empty string | `invalid_ws_request` (valid `request_id` echoed) |
  | Unknown `type` string | `unknown_ws_type` (valid `request_id` echoed) |
  | `type: "cancel_task"` | `unsupported_operation` (valid `request_id` echoed) |
  | Known type, extra top-level field, missing required fields (`message`, `approval_id`, `decision`) or wrong container type | `invalid_ws_request` (valid `request_id` echoed) |
  | More than the in-flight bound on this connection | `too_many_requests` (valid `request_id` echoed; request not executed; connection stays open) |
  | Inbound text message payload exceeds 64 KiB | `message_too_large` (no `request_id`); a final error frame is sent and the connection is then closed with **1009** |

  Binary frames are rejected with `invalid_ws_request` and leave the connection usable.
  Malformed JSON, unknown types and all business errors leave the connection usable for
  later requests. Oversized text frames are the only client-request condition that closes
  the connection (frames beyond the ws-level hard cap are closed by `ws` with 1009
  directly). One bad frame never crashes the process or affects other connections.
- **Ordering, in-flight bound and limits:** each connection has a FIFO queue processed
  serially — one request executes at a time, in arrival order, so message writes and
  approvals are ordered and idempotency-safe. In-flight means queued + currently
  executing; the bound is **8 per connection**. Requests arriving while 8 are in flight
  get `too_many_requests` immediately (not queued, not executed, no retry); after the
  earlier responses drain, later requests are accepted normally. A burst larger than 8
  sent without waiting can therefore produce some `ok:true` responses and some
  `too_many_requests` errors; clients should bound their own outstanding requests and
  match responses by `request_id`. Inbound message payload limit: **64 KiB**; frame
  handling is bounded by the `ws` hard cap (~129 KiB) before automatic 1009. Closing the
  connection drops its queued requests and releases its state.
- **Logging / metrics:** each handled WS control request logs one metadata-only
  `ws_request` line: `{event:"ws_request", actor, type, ok, code}` where `type` is one of
  `send_message`, `approval_response`, `cancel_approval`, `cancel_task`, `other` (unknown
  raw type strings are never logged) and `request_id`, bodies, notes, summaries, tokens
  are **never** logged. WS control requests do not increment the HTTP
  `local_session_bus_http_requests_total` counter; only `/v1/ws` upgrade attempts are
  logged as `ws_upgrade`; open sockets count in `local_session_bus_ws_connections`.
- **Client example (Node.js, `ws` package):**

  ```js
  import WebSocket from 'ws'

  const ws = new WebSocket('ws://127.0.0.1:51234/v1/ws', {
    headers: { Authorization: `Bearer ${process.env.BUS_TOKEN}` },
  })
  let nextId = 0
  const pending = new Map()

  function call(type, fields) {
    const request_id = `req-${++nextId}`
    return new Promise((resolve, reject) => {
      pending.set(request_id, { resolve, reject })
      ws.send(JSON.stringify({ type, request_id, ...fields }))
    })
  }

  ws.on('message', (data) => {
    const frame = JSON.parse(data.toString('utf8'))
    if (frame.type === 'wake') {
      // ID-only hint: fetch GET /v1/conversations/{conversation_id}/messages?after_seq=... and coalesce.
      return
    }
    if (frame.type !== 'response') return
    if (!frame.request_id || !pending.has(frame.request_id)) {
      // Frame-level error (invalid_json / invalid_ws_request / message_too_large) has no echo to correlate.
      if (frame.ok === false) console.error('uncorrelated WS error', frame.error)
      return
    }
    const { resolve, reject } = pending.get(frame.request_id)
    pending.delete(frame.request_id)
    if (frame.ok) resolve(frame.result)
    else reject(Object.assign(new Error(frame.error.message), { code: frame.error.code }))
  })

  ws.on('open', async () => {
    try {
      const envelope = await call('send_message', {
        message: { conversation: 'local', kind: 'command', payload: { text: 'hello from ws' } },
      })
      console.log('stored', envelope.id, 'seq', envelope.seq)
    } catch (error) {
      console.error('send_message failed', error.code, error.message) // socket stays open; fix and retry
    }
    try {
      const approval = await call('approval_response', {
        approval_id: 'ap-1', decision: 'approved', note: 'ship it',
      })
      console.log('approval', approval.status, approval.version)
    } catch (error) {
      console.error('approval_response failed', error.code, error.message)
    }
    // await call('cancel_approval', { approval_id: 'ap-2', reason: 'no longer needed' })
    ws.close()
  })
  ```

  Browsers cannot set an `Authorization` header on `WebSocket`; use a native Node/Python
  client (or the bus's same-origin `/console`, which is local-only).

## Worker events (REST + SSE)

Worker events are append-only, conversation-scoped telemetry/status records written by an
`agent` principal. They have their own **global** `event_seq` stream and never occupy a
message `seq`, never appear in `messages`, and never trigger WebSocket wakes. They are
retained for a TTL (default 1 hour) and then pruned.

### `POST /v1/worker-events`

Headers: `Authorization: Bearer <agent token>`, `Content-Type: application/json`.

- **Agent only**: a valid `human` token gets `403 forbidden_role`; missing/bad tokens get
  `401 unauthorized`. `from` cannot be supplied.
- Request body (strict; unknown fields → `400 unknown_field`, `from` → `400 forbidden_field`):

| Field | Required | Rules |
| --- | --- | --- |
| `id` | no | Event id, same id pattern; absent → server-generated UUID. Unique within `(conversation, id)`. |
| `conversation` | yes | Id pattern. The conversation/thread must already exist; worker events never create them. |
| `thread` | yes | Id pattern. Must already exist in that conversation (a message in the conversation has that `thread_id`). Missing/invalid → `400 invalid_thread`; unknown conversation → `404 conversation_not_found`; unknown thread → `404 thread_not_found`. |
| `type` | yes | One of `thinking`, `tool_call`, `tool_result`, `status`, `done`, `error`; anything else → `400 invalid_event_type`. |
| `payload` | yes | Any JSON **object** (nested objects/arrays/primitives allowed, `{}` allowed; array/null/string/number → `400 invalid_event_payload`). It is canonicalized (object keys sorted recursively; arrays keep order) before size checks, storage and hashing. The canonical serialization must be ≤ `16384` UTF-8 bytes, else `413 event_payload_too_large`. |
| `correlation_id` | no | Same rules as messages; absent/`null` → `null`. |
| `schema_version` | no | Optional for symmetry with messages; when present must be the number `1`, else `400 unsupported_schema_version` (not in the minimum strict field list; accepted as a documented S2 convenience). |

**DLP:** the canonical payload JSON, `correlation_id`, `id`, `conversation`, `thread`, and
`type` are scanned before any SQL write. A match → `422 dlp_rejected` and nothing is stored
(no event, no conversation, no audit).

**Success: `200`** with the complete event object:

```json
{
  "schema_version": 1,
  "seq": 7,
  "id": "ev-1",
  "conversation": "local",
  "thread": "cmd-1",
  "from": { "type": "agent", "id": "orchestrator" },
  "type": "thinking",
  "payload": { "text": "inspecting the repository", "step": 2 },
  "correlation_id": "ticket-1",
  "created_at": "2026-12-18T17:42:06.748Z"
}
```

`seq` is `worker_events.event_seq` (global, `AUTOINCREMENT`, strictly increasing across all
conversations and never reused even after pruning). `expires_at = created_at + --worker-event-ttl-ms`
is stored but not included in the public object. `from` is always `{type:'agent', id:<token
principal id>}`.

**Idempotency / conflicts** (scoped to `(conversation, id)`):

- Same `(conversation, id)` with the same agent principal, `type`, `thread`, canonical
  payload and `correlation_id` → `200` with the **original event and original `seq`**, no new
  audit row, no SSE push. Reordered object keys in the payload are the same content.
- Any difference (payload, type, thread, correlation id, or agent principal) → `409
  event_id_conflict`; nothing is written.
- The same `id` may exist independently in another conversation.
- Because expired events are pruned, idempotency lasts only while the original event is
  retained: re-posting the same body after expiry creates a new event with a new `seq`.

**TTL / pruning:** every worker-event write, every worker-event GET and every SSE stream
start first deletes rows with `expires_at <= now` (server time). Expired events are never
returned or pushed.

**Audit:** a new event writes one `audit_log` row with `action='worker_event.created'`,
`actor_type='agent'`, `actor_id=<principal>`, `message_id=<event id>`,
`kind=<event type>`, `timestamp=created_at`, and
`payload_hash=sha256(utf8(canonical payload_json))`. Idempotent replays and rejections
write no audit row.

### `GET /v1/conversations/{id}/events?after_event=<n>&limit=<n>&thread_id=<id>`

Headers: `Authorization: Bearer <token>`; any valid principal may read.

- `after_event` optional, default `0`: non-negative safe integer; returns events with
  `event_seq > after_event` in ascending `seq` order. Invalid → `400 invalid_after_event`.
- `limit` optional, default `50`, maximum `200` (clamped); invalid → `400 invalid_limit`.
- `thread_id` optional: id-pattern filter within the conversation; invalid → `400 invalid_thread`.
- Unknown/duplicate query parameters → `400 invalid_query`.
- The read prunes expired events first.

Response:

```json
{
  "items": [ { "schema_version": 1, "seq": 4, "id": "ev-1", "...": "event object" } ],
  "next_event": 4,
  "oldest_event": 3,
  "last_event": 9,
  "resync_required": false
}
```

- `next_event` is the cursor for the next `after_event`: the `seq` of the last returned
  item, or the request's `after_event` when the page is empty. It is a page cursor, not a
  high-water mark.
- `oldest_event` is the **global** minimum retained `event_seq` across all conversations
  (after pruning), or `null` when no worker events are retained anywhere. It is independent
  of `thread_id`/`after_event` and is informational (retention visibility); by itself it
  cannot detect holes in the middle of the retained set (see below).
- `last_event` is the highest `event_seq` ever assigned (the `AUTOINCREMENT` high-water
  mark, which survives pruning and is **not** lowered when rows expire; `0` when no event
  has ever been assigned anywhere). It is independent of `thread_id`/`after_event`.
- `resync_required` is a server-computed boolean telling a polling client whether its
  `after_event` cursor can be continued gap-free by replaying retained events after that
  cursor. It uses **exactly the same cursor-continuity rule as SSE**, and it is a property
  of the global event stream (filters `conversation`/`thread_id` do not change it).
  `after_event=0` is the explicit "replay whatever is retained" cursor and always yields
  `resync_required: false`.

**Continuity rule (shared by REST `resync_required` and SSE `resync_required`):** let `c`
be the requested cursor (non-negative), `last` the highest assigned `event_seq`, and
`next(c) = MIN(event_seq)` over **all** retained rows with `event_seq > c` (or none):

| Condition | Gap / resync? |
| --- | --- |
| `c == 0` | no — explicit from-the-start replay; process whatever is retained |
| `c > last` (ahead of anything ever assigned) | **yes** |
| `c == last` (already at the high-water mark) | no — nothing newer was ever assigned; wait for new events, even if the table is empty |
| `c < last` and `next(c) == c + 1` | no — event `c+1` is retained, so replaying `seq > c` is contiguous |
| `c < last` and (`next(c)` is none, or `next(c) != c + 1`) | **yes** — event `c+1` was pruned or never existed; the gap cannot be filled |

`oldest_event` is **not** used to decide continuity: TTL changes across restarts can leave
older events retained while a hole opens in the middle. For example with retained
`{1,2,3}`, `last_event = 6`, `oldest_event = 1` and `after_event = 3`, event 4 is gone, so
`next(3)` is none and `resync_required` is `true` (event 5/6 are also gone). In the simple
single-TTL prefix-pruning case this rule is equivalent to "`c >= oldest_event - 1` or
`c == last`".

**Client polling algorithm** (`c` = your last processed `event_seq`; start with `c = 0` for
a full retained replay):

```js
for (;;) {
  const page = await get(`/v1/conversations/${encodeURIComponent(conv)}/events?after_event=${c}&limit=100`, token)
  if (page.resync_required) {
    // Gap: your incremental cursor cannot be continued (c+1 is no longer retained, or c is ahead).
    // Rebuild: e.g. reset c = 0 and replay all retained events, refetch higher-level state, or
    // recover from another authoritative snapshot. Do not just continue from next_event.
    c = 0
    continue
  }
  for (const event of page.items) { process(event); c = event.seq } // contiguous: c starts at old c+1
  c = page.next_event
  if (page.items.length === 0) break                 // caught up; poll again later or wait for SSE
  if (page.items.length < 100) break                 // use the effective limit (<= 200) here
}
```

- A non-existent conversation or thread simply yields an empty page (the global
  `oldest_event`/`last_event`/`resync_required` are still reported). Reads never create
  conversations and never change the continuity decision via filters.

### `GET /v1/events` — SSE stream

`GET /v1/events?conversation_id=<required>&thread_id=<optional>&after_event=<optional>`

- **Authentication:** `Authorization: Bearer <token>` in the HTTP header only; any valid
  principal (human or agent) may read. Query-string tokens are never read. Host/Origin
  validation is identical to REST (bad ones get JSON `403 forbidden_*` before any stream
  headers). All validation errors and `503` are ordinary JSON error responses.
- **Query:** `conversation_id` is required (id pattern; missing/invalid →
  `400 invalid_conversation`), `thread_id` optional (`400 invalid_thread`), `after_event`
  optional non-negative integer (`400 invalid_after_event`). Unknown/duplicate parameters →
  `400 invalid_query`; `limit` is not an SSE parameter.
- **Cursor precedence:** `Last-Event-ID` request header (non-empty; must be a non-negative
  integer, else `400 invalid_last_event_id`; surrounding whitespace is trimmed) **wins
  over** `?after_event=`; then `?after_event=`; with **no cursor at all the stream is
  live-only and does not replay history**.
  - `after_event=0` or `Last-Event-ID: 0` is an explicit cursor: replay all retained events
    in the conversation/thread from the beginning of the retention window; it never triggers
    `resync_required`.
- **Ordering / atomicity:** the server prunes expired events, determines replay/resync and
  registers the subscriber in one synchronous step, so no commit can fall between the
  replay snapshot and live subscription. Replayed events are written before any live event.
  Only events committed in a transaction are pushed, after `COMMIT`.
- **Worker-event frame** (exactly these lines, blank line terminated):

  ```
  id: 4
  event: worker_event
  data: {"schema_version":1,"seq":4,"id":"ev-1",...}

  ```

  `id` is the global `seq`; `data` is the full event object on one line. Replay and live
  delivery use the same frame. Only events matching `conversation_id` (and `thread_id`, if
  given) are delivered. Continuity/resync is decided on the global `event_seq` stream with
  the cursor-based rule below (filters do not affect it); `oldest_event` remains the global
  minimum retained seq or `null`.
- **Heartbeat:** every `--sse-heartbeat-ms` (default 15 s) the server writes the SSE comment
  frame `: heartbeat\n\n` to each stream. Comment frames are not events and do not advance
  the cursor.
- **Resync:** if the requested cursor is non-zero and cannot be continued contiguously from
  the retained set, the server first writes (no `id:` line):

  ```
  event: resync_required
  data: {"oldest_event":4}

  ```

  then the stream continues with **live events only** — retained events are not replayed on
  this stream. A client that receives `resync_required` should catch up/resynchronize via
  REST (`GET …/events?after_event=…`, restarting from cursor 0 or higher-level state) and
  rely on its cursor for deduplication. The trigger is **the same cursor-based continuity
  rule** described for REST polling (`resync_required`): let `c` be the requested cursor,
  `last` the highest `event_seq` ever assigned, and `next(c) = MIN(event_seq)` over all
  retained rows with `event_seq > c`:

  | Condition | resync? |
  | --- | --- |
  | `c == 0` | never — explicit from-the-start replay of whatever is retained (possibly nothing) |
  | `c > last` (ahead of anything ever assigned) | **yes** |
  | `c == last` (already at the high-water mark) | no — replay nothing, wait for live events (even if the table is empty) |
  | `c < last` and `next(c) == c + 1` | no — replay retained events with `seq > c` (starting at `c+1`) |
  | `c < last` and (`next(c)` is none, or `next(c) != c + 1`) | **yes** — event `c+1` is missing/pruned |

  `oldest_event` in the resync data is still the global minimum retained `event_seq` or
  `null` (nothing retained anywhere); it is informational and is **not** what decides
  continuity. In the normal single-TTL prefix-pruning case, `next(c) == c + 1` is equivalent
  to `c >= oldest_event - 1` (so that boundary still does not resync). If TTL changes across
  restarts leave older events retained behind a middle hole, a cursor before that hole is
  resynced even though `c >= oldest_event - 1`. An ahead cursor (`c > last`) does resync,
  but subsequent live events are still pushed regardless of their numeric relation to `c`.
- **Capacity:** at most `--sse-max-connections` streams (default 64) may be open at once;
  one more gets `503 {"error":{"code":"too_many_sse_connections",...}}` with `Retry-After: 1`
  and nothing else changes (normal REST, WS and worker-event writes are unaffected).
  Authentication/validation happen first.
- **Disconnect cleanup:** closing the HTTP connection removes the subscriber immediately;
  capacity slots are released; the server forgets the client. The server never stores SSE
  cursors; clients own them (`Last-Event-ID`). Disconnecting/restarting loses nothing while
  the cursor is still inside the retention window; outside it the next stream gets
  `resync_required`.
- **Backpressure:** writes are non-blocking and never queue per client. If a slow client's
  response buffer (`res.writableLength`) exceeds 1 MiB, that stream is destroyed and the
  client must reconnect with its last seen id. One slow reader never blocks commits or
  other streams. SSE heartbeat timer and all streams are closed on bus shutdown.

Minimal consumer loop: open the stream with `Last-Event-ID: <last seen seq>` (or
`after_event=`); for every `worker_event` frame process `JSON.parse(data)` idempotently by
`seq` and remember it; on `resync_required` fetch `GET /v1/conversations/{id}/events` from
the appropriate cursor (or rebuild state), then continue consuming live frames. Use
periodic REST polling as a fallback if the connection can be unavailable, and honor the
REST response's `resync_required`/`last_event` fields with the cursor-continuity rule
above (do not infer gaps from `oldest_event` alone).

## Dead-letter queue

`POST /v1/messages` sends a message to the dead-letter queue when its `kind` is a
well-formed identifier string (same pattern as ids, 1–128 chars) that is **not** one of the
known v1 kinds (`command`, `status`, `result`). This applies to both human and agent
senders; known-but-disallowed kinds still get `403 forbidden_kind`, and non-string, empty,
or malformed kinds still get `400 invalid_kind`. Dead letters never occupy a message `seq`,
never enter `messages`, never change `head_seq`, and never trigger WS wakes or SSE frames.
The normal field, `schema_version`, payload-size, correlation-id and DLP validations run
first (a DLP match rejects with `422` and writes nothing). For an unknown kind the supplied
`thread` is stored as given (it is not required to exist; `null` when omitted). A client
`id` is generated if absent, exactly as for messages.

**Success: `202`** with:

```json
{
  "dead_letter": {
    "dead_letter_id": 3,
    "id": "future-1",
    "conversation": "local",
    "thread": null,
    "from": { "type": "human", "id": "alice" },
    "kind": "future_kind",
    "payload": { "text": "hello" },
    "correlation_id": null,
    "reason": "unknown_kind",
    "created_at": "2026-12-18T17:50:00.000Z",
    "replayed_at": null,
    "received_at": "2026-12-18T17:50:00.000Z"
  }
}
```

`received_at` is an alias of `created_at` in this 202 response. `dead_letter_id` is the
auto-increment queue id; `id` is the client/server message id inside the conversation.

**Idempotency / conflicts** (scoped to `(conversation, message id)`):

- Same principal, kind, thread, canonical payload `{text}` and `correlation_id` → `202`
  with the original record (including its `replayed_at`), no new row, no audit row.
- Any difference, or when a stored **message** with the same `(conversation, id)` already
  exists → `409 id_conflict`. Dead letters and messages share one message-id namespace per
  conversation **in both directions**: the normal message write path also checks
  `dead_letters` and returns `409 id_conflict` when a dead letter with the same
  `(conversation, id)` exists (the only exemption is the replay of that very dead letter).
  A dead letter therefore reserves its id even after it has been replayed: later
  `POST /v1/messages` calls with that id are `409`; only the replay endpoint can realize
  it, and repeating the replay returns the same message.
- A dead letter writes one `audit_log` row: `action='dead_letter.received'`, actor = the
  sender, `message_id` = the message id, `kind` = the unknown kind, `payload_hash =
  sha256(utf8(canonical payload_json))`.

### `GET /v1/dead-letters?after=<n>&limit=<n>`

Headers: `Authorization: Bearer <token>`; any valid principal may read. No request body.

- `after` optional, default `0`: non-negative safe integer; returns rows with
  `dead_letter_id > after`, ascending. Invalid → `400 invalid_after`.
- `limit` optional, default `50`, maximum `200` (clamped); invalid → `400 invalid_limit`.
- Unknown/duplicate parameters → `400 invalid_query`.
- Response `{ "items": [ … ], "next": <cursor> }` where each item has exactly:
  `dead_letter_id`, `id`, `conversation`, `thread`, `from`, `kind`, `payload`,
  `correlation_id`, `reason`, `created_at`, `replayed_at`. `from` is the original sender
  (`{type, id}`); `payload` is the stored `{text}` object; `reason` is `unknown_kind`;
  `replayed_at` is `null` until a successful replay. `next` is the last returned
  `dead_letter_id`, or `after` itself when the page is empty.

### `POST /v1/dead-letters/{dead_letter_id}/replay`

Headers: `Authorization: Bearer <human token>`. No request body is defined (any bytes are
drained/ignored).

- **Human only:** a valid agent token gets `403 forbidden_role`.
- `dead_letter_id` must be a positive decimal integer (`400 invalid_dead_letter_id`
  otherwise); unknown id → `404 dead_letter_not_found`.
- If the stored `kind` is still unknown to this bus → `409 kind_not_replayable`
  (the dead letter stays untouched).
- **Original sender preserved:** the replayed message is written with the dead letter's
  original `from` (`from_type`/`from_id`), not the operator's identity. Normal kind
  authorization applies to that original sender — a human-origin `status`/`result` or an
  agent-origin `command` gets `403 forbidden_kind`. A human operator can therefore replay
  agent-origin `status`/`result` dead letters once the bus knows those kinds.
- The write then follows the normal message rules: same field/DLP checks, thread rules
  (`command` + `thread=null` opens `thread=id` and creates the conversation on demand;
  supplied threads must exist; agent kinds need a `thread` → `400 thread_required`),
  per-conversation message `seq`, idempotency/`409 id_conflict`, WS wake on creation, and
  `message.created` audit with `payload_hash`. The dead letter's `replayed_at` is set in
  the same transaction and a `dead_letter.replayed` audit row records the **human operator**
  (`actor_type='human'`, `actor_id=<operator>`, `message_id` = message id, `payload_hash` =
  SHA-256 of the dead-letter payload JSON).
  The replay call is the one write path exempt from the dead-letter-id reservation check
  (otherwise it could not convert its own dead letter into the message). The dead-letter
  row is kept, so the same `(conversation, id)` remains reserved: a normal known-kind
  `POST /v1/messages` with that id is `409 id_conflict` even after a successful replay.
- **Success: `200`** with the stored message envelope (the same shape as `POST /v1/messages`).
  Repeating the replay returns `200` with the same envelope, no new `seq`/message/audit row
  and no second wake; `replayed_at` is not moved. If an identical message already exists by
  other means the normal idempotency rule returns it and the dead letter is marked replayed;
  if an existing message differs → `409 id_conflict`.
- Note: the current bus only knows `command`/`status`/`result`, so every dead letter produced
  through the public API is `kind_not_replayable` in S2. Successful replay is the
  forward-compatible path for rows captured by an earlier version (or a future version that
  knows more kinds); tests seed such known-kind rows directly into `dead_letters`.

## Approval queue

S3 adds a persistent approval queue: an agent asks a human to approve something with a
summary (and an optional structured action), any human may approve/reject it, and a human
or the requesting agent may cancel it while it is pending. Approvals are independent of
messages/worker events/dead letters: they have their own id namespace, never consume a
message `seq` or an `event_seq`, and never emit a WebSocket wake or SSE frame.

### Approval object

Every approval endpoint returns this exact shape (key order not significant):

```json
{
  "schema_version": 1,
  "id": "ap_3f0c1d2e-4b5a-4c6d-8e7f-9a0b1c2d3e4f",
  "approval_no": 1,
  "conversation": "local",
  "thread": "cmd-1",
  "status": "pending",
  "summary": "Deploy release 1.2 to production",
  "action": { "op": "deploy", "env": "prod" },
  "correlation_id": "ticket-1",
  "requester": { "type": "agent", "id": "orchestrator" },
  "expires_at": "2026-12-20T02:00:00.000Z",
  "created_at": "2026-12-19T02:00:00.000Z",
  "updated_at": "2026-12-19T02:00:00.000Z",
  "decided_at": null,
  "decided_by": null,
  "decision_note": null,
  "cancelled_at": null,
  "cancelled_by": null,
  "cancel_reason": null,
  "version": 0
}
```

| Field | Notes |
| --- | --- |
| `schema_version` | Number `1`. |
| `id` | Client-supplied or server-generated (`ap_<uuid>`); unique across all approvals (not scoped to a conversation). |
| `approval_no` | Auto-increment queue number; list ordering and the `after` cursor use it. |
| `conversation`, `thread` | The existing message thread this approval belongs to. |
| `status` | `pending`, `approved`, `rejected`, `expired`, or `cancelled`. |
| `summary` | Non-empty string, ≤ `1000` characters. |
| `action` | Canonical JSON object supplied at creation, or `null`. |
| `correlation_id` | String ≤ 128 chars or `null` (same rules as messages). |
| `requester` | Always `{ "type": "agent", "id": <requesting agent principal id> }`. |
| `expires_at` | Absolute UTC ISO time = `created_at + TTL` (`ttl_seconds*1000` or the default TTL). |
| `created_at`, `updated_at` | UTC ISO times; `updated_at` changes on every transition. |
| `decided_at`, `decided_by`, `decision_note` | Set by a successful `approved`/`rejected` decision; otherwise `null`. `decided_by` is the deciding human principal id. |
| `cancelled_at`, `cancelled_by`, `cancel_reason` | Set by a successful cancel; otherwise `null`. `cancelled_by` is the principal id of the human or requesting agent that cancelled. |
| `version` | Optimistic CAS counter: starts at `0`; exactly `+1` on each state transition (`decided`, `cancelled`, `expired`). Reads/idempotent repeats never change it. |

### State machine

```
             decide approved / rejected (human)
pending ─────────────────────────────────────────▶ approved | rejected     (terminal)
   │
   ├──────── cancel (human or requester agent) ───▶ cancelled              (terminal)
   │
   └──────── expires_at <= now (lazy or sweep) ───▶ expired                (terminal)
```

- Terminal states (`approved`, `rejected`, `expired`, `cancelled`) can never change again.
- Every transition is a version CAS inside one `BEGIN IMMEDIATE` transaction
  (`UPDATE … WHERE id = ? AND status = 'pending' AND version = ?`); the audit row is inserted
  in the same transaction. A failed CAS changes nothing and writes no audit.
- `expires_at` is absolute and based on server time at creation; it is never extended by
  reads, idempotent creates, repeats or restarts.

### `POST /v1/approvals` — request an approval (agent only)

Headers: `Authorization: Bearer <agent token>`, `Content-Type: application/json`. A valid
human token gets `403 forbidden_role`.

Request body (strict; unknown fields → `400 unknown_field`, `from` → `400 forbidden_field`):

| Field | Required | Rules |
| --- | --- | --- |
| `id` | no | Same id pattern; absent → `ap_<uuid>` (satisfies the id pattern). Bad → `400 invalid_approval_id`. |
| `conversation` | yes | Id pattern; must exist (`404 conversation_not_found`). |
| `thread` | yes | Id pattern; must already exist in that conversation as a message thread (`404 thread_not_found`); approvals never create conversations/threads. |
| `summary` | yes | Non-empty string, ≤ `1000` characters (`400 invalid_summary`). |
| `action` | no | JSON **object** (nested values allowed; `null`/absent → `null`). Canonical JSON (keys sorted recursively) must be ≤ `16384` UTF-8 bytes; wrong type → `400 invalid_action`; too large → `413 approval_payload_too_large`. |
| `correlation_id` | no | Same rules as messages (`400 invalid_correlation_id`). |
| `ttl_seconds` | no | Positive integer. Effective TTL = `ttl_seconds * 1000` ms; must be ≤ `--approval-max-ttl-ms` (default `604800000` ms = 7 days), else `400 invalid_ttl`. When omitted, `--approval-default-ttl-ms` (default 24 h) is used. Values such as `0`, negatives, fractions, strings and `null` are `400 invalid_ttl`. |
| `schema_version` | no | Optional; only the number `1` is accepted (`400 unsupported_schema_version` otherwise). |

**DLP:** `summary`, the canonical `action` JSON, `correlation_id`, `id`, `conversation` and
`thread` are scanned before any SQL write. A match → `422 dlp_rejected`; nothing is stored
and no audit row is written.

**Success: `200`** with the approval object, `status: "pending"`, `version: 0`,
`expires_at = now + effective TTL`.

**Idempotency / conflicts** (global approval `id`):

- Same `id` + same requesting agent + same `conversation`/`thread`/`summary`/canonical
  `action`/`correlation_id` → `200` with the existing approval in its **current state**
  (if it was already decided/cancelled/expired, that state is returned; it is never reset
  to pending and no new audit row is written). **`ttl_seconds` is ignored on replay**: a
  different TTL neither conflicts nor changes the original `expires_at`. The POST
  transaction runs lazy expiry **before** the idempotency lookup, so replaying an
  approval whose `expires_at` has passed commits and returns its `expired` state
  (`version` + 1, one `approval.expired` audit) instead of a stale `pending` object.
- Same `id` with different content or a different requesting agent → `409
  approval_id_conflict`; nothing is written.
- Approval ids live in their own namespace (they need not match any message/event/dead-letter
  id).

**Side effects:** exactly one `approval.requested` audit row on creation (none on
idempotent replay/conflict/validation failure); no message/event/dead-letter row; no seq
consumption; no WebSocket wake or SSE frame.

### `GET /v1/approvals?status=&conversation=&thread=&after=&limit=`

Headers: `Authorization: Bearer <token>`; any authenticated principal may list.

- Lazy expiry first (see [Expiry](#expiry-and-the-background-sweep)): all due pending
  approvals are transitioned to `expired` (version + 1, one `approval.expired` audit each)
  in the same read transaction.
- Filters (all optional): `status` must be one of the five states (otherwise `400
  invalid_status`); `conversation` and `thread` are id patterns (`400 invalid_conversation`
  / `invalid_thread`) and match exact values (no existence requirement: unknown values just
  return an empty page).
- `after`: non-negative safe integer approval_no cursor (default `0`; invalid → `400
  invalid_after`); only approvals with `approval_no > after` are returned.
- `limit`: positive integer, default `50`, values above `200` clamped to `200`; invalid →
  `400 invalid_limit`.
- Unknown/duplicate query parameters → `400 invalid_query`.
- Response: `{ "items": [ approval objects… ], "next": <cursor> }`, ordered by
  `approval_no` ascending (mixes all statuses unless filtered). `next` is the
  `approval_no` of the last returned item, or the request's `after` when the page is empty.
  It is a page cursor, not a high-water mark.

### `GET /v1/approvals/{id}`

Headers: `Authorization: Bearer <token>`; any authenticated principal. Lazy-expires due
pending approvals first (all due ones in this transaction), then returns the current
approval object (`200`).

- Malformed id (not matching the id pattern) → `400 invalid_approval_id`.
- Well-formed but unknown id → `404 approval_not_found`.
- Repeated reads are stable and never bump `version` or duplicate `approval.expired`.

### `POST /v1/approvals/{id}/decide` — approve or reject (human only)

Headers: `Authorization: Bearer <human token>`, `Content-Type: application/json`. A valid
agent token gets `403 forbidden_role`. Body is strict `{ "decision": "approved" | "rejected", "note"?: string }`:

- `decision` must be exactly `approved` or `rejected` (`400 invalid_decision` otherwise).
- `note` optional: string ≤ `1000` characters; absent/`null` → `null`; other types/too long
  → `400 invalid_note`. DLP scans the note (`422 dlp_rejected` before any transition).
- Any other field (including `from`, `schema_version`) → `400 unknown_field`; `from` alone →
  `400 forbidden_field`. Wrong content type → `415 unsupported_media_type`; malformed JSON
  → `400 invalid_json`.

Inside one transaction (lazy expiry of all due approvals first, then the target read and
version CAS):

- Unknown id → `404 approval_not_found` (malformed id → `400 invalid_approval_id` before the
  body is used).
- Target is `pending` and `expires_at <= now` → it is transitioned to `expired` (version + 1,
  `updated_at`, one `approval.expired` audit row by `system`/`bus`) and the request returns
  `409 {"error":{"code":"approval_expired",…}}`. The expiry transition is committed.
- Target is already `expired` (by the sweep or an earlier lazy call) → `409 approval_expired`.
- Target is `pending` (and not due) → `status = decision`, `decided_at = now`,
  `decided_by = <human principal id>`, `decision_note = note ?? null`, `updated_at = now`,
  `version = version + 1`; one `approval.decided` audit row is written in the same
  transaction. Response `200` with the updated approval object.
- **Idempotent repeat:** target is already `approved`/`rejected`, with the same `decision`,
  the same `decided_by` human, and the same `decision_note` (absent and `null` are the same)
  → `200` with the stored approval object; no version change, no audit row.
- Every other non-pending case (a different decision, a different human, the same decision
  with a different note, `cancelled`) → `409 approval_not_pending`. Terminal approvals can
  never be flipped or overridden.

### `POST /v1/approvals/{id}/cancel` — cancel a pending approval

Headers: `Authorization: Bearer <token>`. The body may be omitted entirely (no
`Content-Type` needed) or be `{ "reason"?: string }`:

- `reason` optional: string ≤ `1000` characters; absent/`null` → `null`; other types/too
  long → `400 invalid_reason`. DLP scans the reason (`422 dlp_rejected` before any
  transition). Unknown fields → `400 unknown_field`; a non-empty non-JSON body → `415`;
  malformed JSON → `400 invalid_json`.

Authorization, lazy expiry and the CAS all happen in one transaction:

- Unknown id → `404 approval_not_found`; malformed id → `400 invalid_approval_id`.
- **Allowed actors:** any `human`, or the `agent` whose principal id equals the approval's
  `requester.id`. Any other agent → `403 forbidden_role` (checked before state changes; it
  never transitions an approval).
- Target is `pending` (and not due) → `status = cancelled`, `cancelled_at = now`,
  `cancelled_by = <actor principal id>`, `cancel_reason = reason ?? null`,
  `updated_at = now`, `version = version + 1`; one `approval.cancelled` audit row is written
  in the same transaction. Response `200` with the updated approval object.
- **Idempotent repeat:** target is already `cancelled` and `cancelled_by` equals the calling
  actor → `200` with the stored object unchanged (the original `cancel_reason`, timestamp
  and version stand; a different reason on the repeat is ignored; no audit row).
- Other non-pending situations (`approved`, `rejected`, `expired`, or `cancelled` by a
  different actor) → `409 approval_not_pending`. A pending approval that is already due is
  first lazily expired and therefore also returns `409 approval_not_pending` (it becomes
  `expired`, not `cancelled`).

### Expiry and the background sweep

- Expiry is absolute: a `pending` approval is due when `expires_at <= now` (UTC ISO strings,
  server clock). Terminal approvals are never expired retroactively.
- **Lazy expiry:** every approval list/get/decide/cancel call **and every
  `POST /v1/approvals` (before its idempotency lookup)** runs
  `expireDueApprovals(now)` inside its transaction before acting. It selects all due pending
  approvals (`WHERE status='pending' AND expires_at <= now`), then for each performs the
  version CAS `pending → expired` (`version = version + 1`, `updated_at = now`) and writes
  exactly one `approval.expired` audit row with `actor_type='system'`, `actor_id='bus'`,
  `kind='expired'`, `payload_hash=NULL`. Already-expired rows and concurrent/repeated calls
  change nothing (the `WHERE status='pending' AND version=?` CAS succeeds at most once).
- **Background sweep:** when `--approval-sweep-ms > 0` (default `1000` ms), the server runs
  the same `expireDueApprovals` in a transaction on that interval, so due approvals expire
  (and are audited) even while no API calls arrive. The timer is `unref()`'d and cleared on
  shutdown; a sweep error is logged as metadata only (`approval_sweep_error` with an error
  code). `--approval-sweep-ms 0` disables the timer; lazy expiry still applies.
- Repeated sweeps / reads never bump the version or audit an expired approval twice. An
  expired approval can never be decided or cancelled, and a cancelled/decided approval can
  never expire.

### Approval audit actions

All are metadata-only rows in the same transaction as the transition; `message_id` carries
the approval id, `conversation_id` the approval's conversation, `kind` the resulting
status, and `payload_hash` is SHA-256 hex (lowercase) over the UTF-8 bytes of the canonical
JSON described below (never the raw request body; summary/notes/reasons never appear in
logs or audit rows):

| Action | Actor (`actor_type`/`actor_id`) | `kind` | `payload_hash` input (canonical JSON) |
| --- | --- | --- | --- |
| `approval.requested` | `agent` / requesting principal | `pending` | `{"action": <object or null>, "summary": <string>}` |
| `approval.decided` | `human` / deciding principal | `approved` or `rejected` | `{"decision": <"approved"\|"rejected">, "note": <string or null>}` |
| `approval.cancelled` | cancelling `human` or requester `agent` / its principal id | `cancelled` | `{"reason": <string or null>}` |
| `approval.expired` | `system` / `bus` | `expired` | `NULL` (no payload) |

Idempotent repeats, conflicts, validation failures, DLP rejections and forbidden attempts
write no audit row. `timestamp` is `created_at` for requested and the transition time
(`updated_at`) for decided/cancelled/expired.

### Live approval notifications (S7)

In addition to the REST API, every committed approval transition is pushed to all open
authenticated WebSocket connections as one `{type:"approval", event, approval_id,
approval_no, status, conversation, thread, version, updated_at}` frame — `requested` on
creation, `approved`/`rejected` on a decision, `cancelled` on cancel, `expired` when a
due pending approval is lazily expired or swept. Frames are metadata-only (no summary,
action, note, reason, requester, token or correlation id), are emitted only after COMMIT,
and are strictly once per transition: idempotent repeats, conflicts, forbidden/validation
attempts and rolled-back transactions emit none. A transaction may emit several
`expired` frames (due approvals in `approval_no` order) before its own transition; see
[`WS /v1/ws`](#ws-v1ws--wake-broadcast--authenticated-control-requests-s4) for ordering,
backpressure and examples. Approval notifications are hints; `GET /v1/approvals` is the
source of truth. For scripts/people who prefer polling (or need no WS client),
`busctl approvals watch` prints new/status-changed approvals as JSON lines (below).

## Threads

- A **new thread root** is opened only by a `command` that **omits** `thread`: the server
  sets `thread = id` (client-supplied id, or the generated id). The conversation is
  created on demand.
- Every other call — a command that supplies `thread`, and every agent `status`/`result`
  — must reference a thread that already exists in the **same conversation**, i.e. some
  stored message in that conversation already has that `thread_id` (created by a root
  command). Explicitly passing a new id as `thread` is not a way to open a root:
  `404 thread_not_found`.
- Agent `status`/`result` omitting `thread` gets `400 thread_required`.
- Unknown conversation → `404 conversation_not_found`; known conversation but unknown
  thread → `404 thread_not_found`. A `status`/`result` addressed to a nonexistent
  thread is what a channel maps to "gone".
- Threads are not separately stored; a thread exists exactly while at least one message
  in that conversation carries its id. Thread roots are message ids and cannot be
  deleted in S2.

## Sequence numbers

- Message `seq` is per conversation, starts at `1`, and is allocated inside the same synchronous
  `BEGIN IMMEDIATE` transaction as the message insert and audit row.
- Successfully created messages are contiguous (`1,2,3,...`) in normal operation.
  Replays, conflicts, and rejected requests do not allocate or consume a seq.
- Under concurrent submissions from multiple HTTP clients the Node event loop executes
  transactions one at a time, so seqs are unique and monotonic; concurrent identical
  submissions of one id produce one message and one seq.
- `PRIMARY KEY (conversation_id, id)` and `UNIQUE (conversation_id, seq)` back this up in
  SQLite. There is no global cross-conversation sequence.
- Worker events use a **separate global** `event_seq` (`worker_events.event_seq`,
  `INTEGER PRIMARY KEY AUTOINCREMENT`): it increases across all conversations, is
  independent of message `seq`, and is never reused after TTL pruning. The latest
  assigned value is kept in `sqlite_sequence` even when the table is empty.
- Dead letters use their own `dead_letter_id` (`dead_letters.id AUTOINCREMENT`) and never
  consume a message `seq` or a worker-event `event_seq`.

## Plan limits (S7)

| Limit | Value | Behaviour when exceeded |
| --- | --- | --- |
| HTTP request body | `65536` bytes (64 KiB) | `413 body_too_large`; nothing parsed or stored. Bodies up to 4 MiB are drained before replying so the client can read the 413; if `Content-Length` exceeds 4 MiB (or a streamed body passes 4 MiB) the bus replies `413` with `Connection: close` immediately. |
| `payload.text` | `16384` UTF-16 code units (non-empty) | `413 text_too_large` (or `400 invalid_payload` if empty/not a string) |
| `correlation_id` | `128` chars, no control characters | `400 invalid_correlation_id` |
| `id` / `conversation` / `thread` | 1–128 chars, `^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$` | `400 invalid_message_id` / `invalid_conversation` / `invalid_thread` |
| Principal id | 1–64 chars, same alphabet as ids | startup `principals_invalid` |
| Principal token | 1–512 printable ASCII, no whitespace | startup `principals_invalid` |
| GET `limit` | default `50`, maximum `200` | larger values clamped to 200; invalid values `400 invalid_limit` |
| WS outbound buffer per client | `65536` bytes | wake dropped for that client only |
| WS ping interval | default `15000` ms (`--ws-ping-interval-ms`, 10..3600000) | unresponsive clients terminated on the next tick |
| WS inbound message payload (text control request) | `65536` bytes (64 KiB) | `message_too_large` error response, then that connection is closed with **1009**; frames beyond the ws hard cap (~129 KiB) are closed by `ws` with 1009 directly. Binary frames → `invalid_ws_request` without closing. |
| WS control `request_id` | printable ASCII `0x20`–`0x7e`, 1–64 chars | missing/invalid → `invalid_ws_request` with no `request_id` echoed |
| WS control in-flight requests per connection | `8` (queued + executing) | additional requests get `{ok:false,error:{code:"too_many_requests"}}` immediately; not executed, connection stays open; FIFO one-at-a-time processing |
| Approval WS notifications | one `type:"approval"` frame per committed approval transition per open authenticated connection | same bounded-drop transport as wakes: skipped for a client whose `bufferedAmount > 64 KiB`; no per-client queue/ack/replay (hints only; re-read `GET /v1/approvals`) |
| `busctl approvals watch` | default `--interval 1000` ms (`1..3600000`); initial snapshot (current pending, or current `--status S`) then polls | `--count N` counts only post-startup change lines and exits 0; `--once` prints the snapshot and exits 0; bad `--status`/`--interval`/`--count` → exit 2; `--conversation C` filters |
| Worker-event payload | canonical JSON `16384` UTF-8 bytes (must be a JSON object; `{}` allowed) | `413 event_payload_too_large` |
| Worker-event TTL | default `3600000` ms (`--worker-event-ttl-ms`, 1..2592000000) | `expires_at = created_at + ttl`; rows with `expires_at <= now` are pruned on worker-event writes/reads and SSE start and never returned |
| GET `…/events` `limit` | default `50`, maximum `200` | clamped to 200; invalid → `400 invalid_limit` |
| GET `/v1/dead-letters` `limit` | default `50`, maximum `200` | clamped to 200; invalid → `400 invalid_limit` |
| SSE concurrent streams | default `64` (`--sse-max-connections`, 1..10000) | `503 too_many_sse_connections` (`Retry-After: 1`) |
| SSE heartbeat interval | default `15000` ms (`--sse-heartbeat-ms`, 10..3600000) | a `: heartbeat` comment frame per interval |
| SSE outbound buffer per stream | `1048576` bytes (1 MiB) | that stream is destroyed; reconnect with `Last-Event-ID` |
| Message text storage | one `payload_json` per message, no retention | messages are never pruned in S3 |
| Dead-letter storage | one row per unknown-kind message | no TTL in S3 (retained until the DB is removed) |
| Approval `summary` | non-empty, ≤ `1000` characters | `400 invalid_summary` |
| Approval `action` | JSON object, canonical JSON ≤ `16384` UTF-8 bytes | `400 invalid_action` / `413 approval_payload_too_large` |
| Approval decision `note` / cancel `reason` | ≤ `1000` characters each | `400 invalid_note` / `invalid_reason` |
| Approval TTL | default `86400000` ms (`--approval-default-ttl-ms`, min 100); max `604800000` ms (`--approval-max-ttl-ms`, default TTL must not exceed it); `ttl_seconds` positive integer with `ttl_seconds*1000 <= max` | `400 invalid_ttl` |
| Approval sweep interval | default `1000` ms (`--approval-sweep-ms`, 0 disables, 0..86400000) | due pending approvals transition to `expired` once, with one `approval.expired` audit each |
| GET `/v1/approvals` `limit` | default `50`, maximum `200` | clamped to 200; invalid → `400 invalid_limit` |
| Approval storage | one row per approval, retained | no TTL/purge of approval rows in S3 (only status changes to `expired`) |

No rate limiting is implemented in S3. There is no server-side limit on the number of
conversations, threads, messages, dead letters, approvals, or WS connections (only SSE connections are capped).

## Error codes

| HTTP | `code` | When |
| --- | --- | --- |
| 400 | `invalid_json` | Body is not valid UTF-8 JSON. |
| 400 | `invalid_request` | Body is not a JSON object, bad Content-Length, malformed target, aborted body. |
| 400 | `forbidden_field` | Request body contains `from`. |
| 400 | `unknown_field` | Request body has a top-level field outside the allowed set. |
| 400 | `unsupported_schema_version` | Request `schema_version` is present and is not the number `1` (messages, worker events and approvals). |
| 400 | `invalid_payload` | Message `payload` is not exactly `{text: non-empty string}` (also a dead letter whose stored payload cannot be replayed). |
| 400 | `invalid_message_id` / `invalid_conversation` / `invalid_thread` / `invalid_correlation_id` | Field fails its shape/length rules. |
| 400 | `invalid_event_id` | Worker-event `id` fails the id pattern. |
| 400 | `invalid_event_type` | Worker-event `type` is missing or not one of `thinking`, `tool_call`, `tool_result`, `status`, `done`, `error`. |
| 400 | `invalid_event_payload` | Worker-event `payload` is missing or is not a JSON object. |
| 400 | `invalid_summary` / `invalid_action` / `invalid_ttl` | Approval request: summary empty or > 1000 chars; action is not a JSON object; `ttl_seconds` is not a positive integer or exceeds the configured max TTL. |
| 400 | `invalid_decision` / `invalid_note` | Approval decide: decision is not `approved`/`rejected`; note is not a string ≤ 1000 chars. |
| 400 | `invalid_reason` | Approval cancel: reason is not a string ≤ 1000 chars. |
| 400 | `invalid_status` | Approval list: `status` filter is not one of `pending`, `approved`, `rejected`, `expired`, `cancelled`. |
| 400 | `invalid_kind` | `kind` is missing, not a string, empty, or does not match the identifier pattern. A well-formed **unknown** kind is not this error: it is a `202` dead letter. |
| 400 | `thread_required` | Agent `status`/`result` omitted `thread` (also on dead-letter replay). |
| 400 | `invalid_after_seq` / `invalid_after_event` / `invalid_after` / `invalid_limit` / `invalid_query` | Bad GET query (messages, worker events, dead letters, approvals, SSE). `after` is the dead-letter or approval_no cursor; `after_event` is the worker-event cursor. |
| 400 | `invalid_last_event_id` | SSE `Last-Event-ID` header is present, non-empty, and not a non-negative safe integer. |
| 400 | `invalid_dead_letter_id` / `invalid_approval_id` | Dead-letter replay path id is not a positive decimal integer; approval path/body id does not match the id pattern. |
| 401 | `unauthorized` | Missing/malformed/unknown bearer token (also WS upgrade and SSE). Includes `WWW-Authenticate: Bearer`. |
| 403 | `forbidden_host` | `Host` is not `127.0.0.1:<port>` or `localhost:<port>` for the actual port. |
| 403 | `forbidden_origin` | `Origin` is present and not exactly `http://<Host>`. |
| 403 | `forbidden_kind` | Known `kind` not allowed for this principal kind (human non-command, agent non-status/result), or a replayed dead letter's original sender is not allowed to send its now-known kind. |
| 403 | `forbidden_role` | Valid principal not allowed for the endpoint/action: human `POST /v1/worker-events`; human `POST /v1/approvals`; agent `POST /v1/approvals/{id}/decide`; agent `POST /v1/approvals/{id}/cancel` when it is not the approval's requester. |
| 404 | `not_found` | Unknown route (also wrong WS upgrade path). |
| 404 | `conversation_not_found` | A `thread` was supplied for a conversation that does not exist. |
| 404 | `thread_not_found` | Supplied thread does not exist in that conversation (including cross-conversation threads). |
| 404 | `dead_letter_not_found` | Replay targeted a dead-letter id that does not exist. |
| 404 | `approval_not_found` | Approval/get/decide/cancel targeted a well-formed approval id that does not exist. |
| 405 | `method_not_allowed` | Wrong method on a known route; `Allow` header is set. |
| 409 | `id_conflict` | `(conversation, id)` already exists with different content, thread, correlation, kind, or principal (messages and dead letters share this namespace). |
| 409 | `event_id_conflict` | Worker-event `(conversation, id)` already exists with a different payload, type, thread, correlation id, or agent principal. |
| 409 | `kind_not_replayable` | Dead-letter replay was requested but the stored kind is still not a known bus kind. |
| 409 | `approval_id_conflict` | Approval create: the id already exists with different content or a different requesting agent. |
| 409 | `approval_not_pending` | Approval decide on a cancelled/other-conflicting terminal state, or cancel on any non-pending approval (including an expired one or a cancellation by a different actor). |
| 409 | `approval_expired` | Approval decide on an approval that is (or just became) `expired`; the expiry transition is committed first. |
| 413 | `body_too_large` | Request body exceeds 64 KiB. |
| 413 | `text_too_large` | `payload.text` exceeds 16384 UTF-16 code units. |
| 413 | `event_payload_too_large` | Worker-event canonical payload JSON exceeds 16384 UTF-8 bytes. |
| 413 | `approval_payload_too_large` | Approval `action` canonical JSON exceeds 16384 UTF-8 bytes. |
| 415 | `unsupported_media_type` | POST is not `application/json` (optional charset allowed). |
| 422 | `dlp_rejected` | Write-time credential guard matched (messages, worker events, dead-letter captures/replay, approval summary/action/ids, decision note, cancel reason). Generic message; no matched text is returned and nothing is stored. |
| 500 | `internal_error` | Unexpected server failure. Body is generic; details are never logged with request content. |
| 503 | `too_many_sse_connections` | The SSE connection cap is reached; includes `Retry-After: 1`. |

## Write-time credential guard (minimal DLP)

The guard runs synchronously before every write that can store text:

- `POST /v1/messages`: `payload.text`, `correlation_id`, `id`, `conversation`, `thread`, and
  `kind` are scanned. This covers normal messages **and** unknown-kind dead-letter captures.
- `POST /v1/worker-events`: the canonical payload JSON, `correlation_id`, `id`,
  `conversation`, `thread`, and `type` are scanned.
- Dead-letter replay re-checks the stored payload and metadata before writing the message.

A match rejects the request with `422 dlp_rejected` and
`{"error":{"code":"dlp_rejected","message":"Message rejected by content policy."}}`.
Nothing is stored (no conversation, message, worker event, dead letter, or audit row), no
wake/SSE frame is sent, and the matched fragment is never echoed in the response, an error
message, or a log line. The rejection is logged by code only (rejections are not audited).

Rule families (high-confidence shapes only; unchanged from S1):

| Rule family | Example shape |
| --- | --- |
| Fine-grained GitHub PAT | `github_pat_` followed by at least 6 `[A-Za-z0-9_]` characters |
| Classic GitHub tokens | `ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_` followed by at least 6 ASCII alphanumerics |
| PEM private-key headers | `-----BEGIN PRIVATE KEY-----`, `-----BEGIN RSA PRIVATE KEY-----`, `-----BEGIN EC PRIVATE KEY-----`, `-----BEGIN OPENSSH PRIVATE KEY-----`, `-----BEGIN ENCRYPTED PRIVATE KEY-----`, and similar `-----BEGIN <WORDS> PRIVATE KEY-----` |
| `sk-` API secret keys | `sk-` followed by at least 6 `[A-Za-z0-9_-]` characters (covers `sk-proj-`, `sk-ant-`, `sk-svcacct-`, `sk-admin-`, and test strings such as `sk-test-secret`) |

Ordinary lookalikes such as `task-1234567890`, `sk-short`, `ghp_short`, or
`-----BEGIN PUBLIC KEY-----` are not matched. This is a small best-effort guard, not a
DLP engine: there is no decoding/normalization/entropy analysis, no scanning of stored
history, no way to override a false positive, and obfuscated or novel credential formats
can pass. Body text is scanned as raw Unicode only.

## Audit log

`audit_log` records **metadata only**. A row is written in the same transaction as the
state change it describes:

| `action` | When | `actor_type` / `actor_id` | `message_id` | `kind` | `payload_hash` |
| --- | --- | --- | --- | --- | --- |
| `message.created` | A new message is stored (normal `POST /v1/messages` or dead-letter replay). | The message sender (`human`/`agent`, derived from the token; on replay, the dead letter's original sender). | Message id | Message kind | SHA-256 hex of the stored canonical `payload_json` (UTF-8). |
| `worker_event.created` | A new worker event is stored. | `agent` / writing principal | Event id | Event type | SHA-256 hex of the stored canonical `payload_json`. |
| `dead_letter.received` | A well-formed unknown kind is captured. | Original sender | Message id | Unknown kind | SHA-256 hex of the dead-letter payload JSON. |
| `dead_letter.replayed` | First successful replay of a dead letter. | `human` / the operator who called replay. | Message id | Replayed kind | SHA-256 hex of the dead-letter payload JSON. |
| `approval.requested` | A new approval is created. | `agent` / requesting principal | Approval id | `pending` | SHA-256 hex of canonical `{"action": <object or null>, "summary": <string>}` (UTF-8). |
| `approval.decided` | A pending approval becomes approved or rejected. | `human` / deciding principal | Approval id | `approved` or `rejected` | SHA-256 hex of canonical `{"decision": <decision>, "note": <string or null>}`. |
| `approval.cancelled` | A pending approval is cancelled. | Cancelling `human` or requester `agent` / its principal id | Approval id | `cancelled` | SHA-256 hex of canonical `{"reason": <string or null>}`. |
| `approval.expired` | A due pending approval is expired lazily or by the sweep (CAS, at most once). | `system` / `bus` | Approval id | `expired` | `NULL` (no payload). |

Columns: `id` (autoincrement), `actor_type`, `actor_id`, `action`, `conversation_id`,
`message_id`, `kind`, `timestamp` (ISO), `payload_hash` (nullable; added in v2).

**`payload_hash`** is lowercase `SHA-256` hex over the UTF-8 bytes of canonical JSON. For
messages it is the stored canonical `{"text":"..."}`; for worker events and dead letters
the key-sorted canonical JSON that is also stored. For approval actions it is the hash of
the canonical "relevant content" listed in the table above (summary/action, decision/note,
or reason); the free text itself is never copied into `audit_log` or logs. It lets an
operator detect later payload tampering, but it is not a keyed hash and low-entropy bodies
can be guessed offline; there is no HMAC chain. Rows migrated from a real v1 database keep
`payload_hash = NULL` ("no hash available for old rows").

Idempotent replays/repeats, conflicts, validation failures, authentication failures, DLP
rejections, forbidden attempts, and failed replay/conflict/transition attempts write **no**
audit row. Rows contain no body, text, summary, note, reason, correlation id, token, or
matched credential fragment. There is no HMAC chain, tamper evidence, or audit retention in S3.

## Logs

Stderr receives one JSON object per line. Possible events:

- `started` — `{host, port, url, principals}` after listening.
- `request` — `{method, route, status, code, duration_ms, actor?, ...}` where `route` is a
  route template (`/healthz`, `/v1/messages`, `/v1/worker-events`, `/v1/events`,
  `/v1/dead-letters`, `/v1/dead-letters/:id/replay`, `/v1/approvals`, `/v1/approvals/:id`,
  `/v1/approvals/:id/decide`, `/v1/approvals/:id/cancel`, `/v1/conversations`,
  `/v1/conversations/:id/messages`,
  `/v1/conversations/:id/events`, `/metrics`, `/console`, `/console/app.js`, or `other`), never the raw path or query string.
  - successful message writes add `conversation`, `message_id`, `seq`, `kind`, `created`;
  - dead-letter captures add `conversation`, `message_id`, `kind`, `dead_letter: true`, `created`;
  - worker-event writes add `conversation`, `event_id`, `seq`, `type`, `created`;
  - message GETs add `conversation`, `after_seq`, `returned`, `next_seq`, `head_seq` (+ `thread` when filtered);
  - worker-event GETs add `conversation`, `after_event`, `returned`, `next_event`, `oldest_event`, `last_event`, `resync_required`;
  - dead-letter GETs add `after`, `returned`, `next`; replay adds `replay: true` with message fields;
  - approval requests add `conversation`, `approval_id`, `approval_no`, `approval_status`, `version`, `created`; approval list/get add `approval_no`, `approval_status`, `version` (list: `after`, `returned`, `next`, optional filters); decide adds `approval_id`, `approval_no`, `approval_status`, `version`, `decision`, `transitioned`; cancel adds `approval_id`, `approval_no`, `approval_status`, `version`, `transitioned`. The HTTP `status` remains the numeric response status; approval state is logged as `approval_status`;
  - an accepted SSE stream adds `conversation`, `sse_clients`, `cursor` or `live_only: true`, and `resync: true` when applicable (logged with status 200 when the stream is opened).
- `ws_upgrade` — `{status, code, actor?}`.
- `ws_request` — metadata for each authenticated WS control request: `{event:"ws_request", actor:"<kind>:<id>", type:"send_message"|"approval_response"|"cancel_approval"|"cancel_task"|"other", ok:true|false, code:"ok"|"<error code>"}`. `type` is a finite vocabulary (raw unknown type strings are logged as `other`); `request_id`, frame text, message bodies, approval summaries/actions/notes/reasons and tokens are never logged. Frame-level errors (`invalid_json`, `invalid_ws_request`, `unknown_ws_type`, `message_too_large`, …) log `type:"other"`.
- `approval_event` — metadata for each committed approval transition that is broadcast: `{event:"approval_event", approval_id, approval_no, approval_event:"requested"|"approved"|"rejected"|"expired"|"cancelled", approval_status, version}`. One line per committed transition, even if no WS client is connected; never includes summary/action/note/reason/token/request_id or any body. Idempotent/conflict/forbidden/rolled-back attempts log none.
- `warning` — `{code}` (for example `principals_file_permissions_loose`).
- `startup_error`, `internal_error`, `server_error`, `approval_sweep_error` — static `code`/`error_code` only.
- `shutdown`, `stopped`.

Log lines never contain message bodies, worker-event or dead-letter payloads, approval
summaries/actions/notes/reasons, `payload.text`, `correlation_id`, tokens, Authorization
headers, query strings, raw request paths, SSE frames/data, or raw error messages.

## Operations (S5): metrics, backup and recovery

The complete operator runbook is
[`docs/local-session-bus-operations.md`](../docs/local-session-bus-operations.md):
installation, POSIX/Windows start-stop patterns, port-file/pid discovery, lock and
single-writer rules, stderr JSON logs and rotation, schema upgrade procedure,
backup/verify/restore drills, metric meanings and alert suggestions, troubleshooting,
security notes and known limitations. S5 adds **no schema change** (still v3) and **no
new runtime dependency**.

### `GET /metrics`

- **Auth:** `Authorization: Bearer <token>` for any valid principal (human or agent).
  Missing/malformed/unknown token → `401 unauthorized` (JSON error). Host and Origin
  rules are the same as every route (`403 forbidden_host`/`forbidden_origin`); only `GET`
  is allowed (`405 method_not_allowed`, `Allow: GET`). No CORS; no separate port; no
  read-only principal kind (a scraper token is a full principal — use a dedicated one).
- **Success:** `200`, `Content-Type: text/plain; version=0.0.4; charset=utf-8`,
  `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, Prometheus text
  exposition format with `# HELP`/`# TYPE` lines and numeric samples.
- **Bounded, body-free labels only:** route **templates** from the finite dispatch set
  (`/healthz`, `/metrics`, `/v1/messages`, `/v1/worker-events`, `/v1/events`,
  `/v1/dead-letters`, `/v1/dead-letters/:id/replay`, `/v1/approvals`,
  `/v1/approvals/:id`, `/v1/approvals/:id/decide`, `/v1/approvals/:id/cancel`,
  `/v1/conversations`, `/v1/conversations/:id/messages`, `/v1/conversations/:id/events`,
  `/console`, `/console/app.js`, `other`), normalized method (`GET`, `POST`, `PUT`,
  `PATCH`, `DELETE`, `HEAD`, `OPTIONS`, anything else `OTHER`), status **class**
  (`1xx`…`5xx`), and fixed enum values (`kind`, `from_type`, approval `status`). No
  tokens, principal ids, actor names, message/event/approval ids, conversation/thread
  names, raw paths or query strings, bodies, payloads, summaries, actions, notes,
  reasons or correlation ids ever appear in labels or samples. `/metrics` output is
  scanned by tests for body/DLP canaries and ids.

| Metric | Type | Labels | Meaning |
| --- | --- | --- | --- |
| `local_session_bus_uptime_seconds` | gauge | — | Seconds since the HTTP server started listening. |
| `local_session_bus_db_size_bytes` | gauge | — | `PRAGMA page_count * page_size` (does not include WAL/SHM file growth). |
| `local_session_bus_ws_connections` | gauge | — | Current authenticated WebSocket connections. |
| `local_session_bus_sse_connections` | gauge | — | Current open SSE streams. |
| `local_session_bus_messages_total` | counter | `kind`, `from_type` | Rows in `messages`, with all 6 allowed `kind` × `from_type` series always emitted (zero-filled). Dead letters/worker events are not messages. |
| `local_session_bus_worker_events_retained` | gauge | — | Rows currently retained in `worker_events` (may include expired rows not yet pruned). |
| `local_session_bus_dead_letters_total` | counter | — | Rows in `dead_letters` (captured unknown kinds; no TTL/deletion). |
| `local_session_bus_approvals` | gauge | `status` | Approvals by current stored status; all 5 statuses always emitted (zero-filled). |
| `local_session_bus_http_requests_total` | counter | `method`, `route`, `status` | HTTP requests completed since server start, by normalized method, finite route template and status class. Only observed combinations are emitted. |

- **Notes:** database-derived numbers are read at scrape time from SQLite. Request
  counters are **in-memory** and reset on Bus restart. The current `/metrics` request is
  counted after its response is rendered, so it appears on the **next** scrape.
  Host/Origin rejections happen before routing → `route="other"`; `/metrics` auth/method
  failures count under `route="/metrics"`. SSE handshakes count once; WS upgrades count
  in `ws_connections` but not in the HTTP request counter. `/metrics` does **not** run
  lazy approval expiry: with `--approval-sweep-ms 0`, due `pending` rows can remain
  pending in the gauge until an approval API call expires them. `db_size_bytes` excludes
  WAL/SHM; `worker_events_retained` includes expired rows not yet pruned. There are no
  latency histograms or per-actor/conversation labels.
- **Troubleshooting:** 401 → token/credentials file; 403 → Prometheus target host:port
  must equal `127.0.0.1:<actual port>` or `localhost:<actual port>` (re-read port-file;
  `--port 0` changes) and no Origin header; 405 → only GET. Prometheus example/alert
  suggestions are in the runbook.

### `bin/bus-backup.mjs` — online backup, verify and restore

Pure Node ESM, no new dependencies. Commands:

```sh
node local-session-bus/bin/bus-backup.mjs backup  --db <bus.sqlite> --out <backup.sqlite> [--force]
node local-session-bus/bin/bus-backup.mjs verify  --file <backup.sqlite>
node local-session-bus/bin/bus-backup.mjs restore --backup <backup.sqlite> --db <bus.sqlite> [--force]
```

Every successful command prints exactly one JSON line on stdout (`ok: true`, `command`,
paths, `bytes`, `userVersion: 3`, `schemaVersions: [1,2,3]`, `counts` for
`conversations`, `messages`, `audit_log`, `worker_events`, `dead_letters`, `approvals`);
the summary contains no bodies, tokens or ids. Any failure exits **1**, prints nothing on
stdout and one JSON line on stderr: `{"ok":false,"error":{"code":"…","message":"…"}}`.
`--help` prints usage and exits 0. The backup artifact is a plaintext SQLite database
containing all messages, worker events, dead letters, approvals, audit rows and schema
ledger; `principals.json`/tokens are **not** included and must be backed up separately.

- **`backup`** opens the source **read-only** and runs SQLite `VACUUM INTO` into a private
  temporary file in the output directory, fsyncs it, verifies that copy (integrity,
  `user_version = 3`, ledger rows `1,2,3`, required tables, counts), then atomically
  renames it to `--out` (creating parent directories). It is safe while the Bus is
  running in WAL mode: the result is a transactionally consistent point-in-time snapshot
  of committed state; the Bus continues accepting writes and may commit before/after the
  snapshot (those writes may or may not be included; writes after the tool exits are
  never included). It never writes the source DB, its sidecars or its `.lock`, and never
  takes the writer lock. Existing `--out` is refused (`output_exists`) unless `--force`;
  output equal to the source DB, its `-wal`/`-shm`/`-journal` or `.lock` is refused
  (`invalid_output`) even with `--force`. Requires free disk roughly the DB size for the
  temporary copy; with WAL mode the Bus is not blocked, but a long backup can let WAL
  grow. Use this tool instead of copying `bus.sqlite` alone while the Bus is running.
- **`verify`** opens the file **read-only** and checks: `PRAGMA integrity_check` returns
  exactly `ok`; `PRAGMA user_version == 3` (`unsupported_schema_version` otherwise);
  required tables exist (`missing_table`); `schema_migrations` contains exactly versions
  `1,2,3` with valid `applied_at`/non-empty `description` (`schema_ledger_invalid`);
  key-table `COUNT(*)` values are readable and returned as `counts` (`schema_invalid`).
  Missing/garbage/corrupt files fail non-zero (`file_not_found`, `not_a_database`,
  `integrity_check_failed`, …). It never repairs or modifies a file. A v1/v2 source DB
  fails `unsupported_schema_version` until upgraded by a Bus start.
- **`restore`** first verifies the backup read-only (a corrupt backup never creates or
  changes the target). An existing target is refused with `target_exists` unless
  `--force`; restoring to a brand-new path needs no `--force`. **Stop the Bus first:**
  restore probes `<db>.lock` with a separate SQLite connection and refuses with
  `bus_running` while a live Bus holds the writer lock (an unreadable/legacy lock gives
  `target_in_use`). It then copies to a same-directory temp file, fsyncs it, re-verifies
  the copy, removes stale SQLite sidecars (`-wal`, `-shm`, `-journal`) of the old target,
  and atomically renames the temp file over the target (on Windows, if rename cannot
  replace an existing file, it falls back to moving the old file aside then renaming;
  errors restore the old file when possible). Temp files are cleaned on success/failure.
  The JSON result includes `replaced` and a `warning` telling the operator to stop the
  Bus. Restore affects only the target; the backup file is never modified. After a
  successful restore start the Bus on `--db` as usual. Restoring a backup discards every
  write committed after that snapshot — including newer approvals/audit/expiry
  transitions; `expires_at` is absolute, so pending approvals restored from an old
  snapshot may expire immediately. `<db>.lock` may remain from the stopped old Bus; a
  new Bus reuses it normally (do not delete it).
- **No built-in scheduling/rotation/offsite/encryption/compression or PITR:** create
  periodic backups with cron/Task Scheduler/your backup system, retain several
  generations, copy them to protected media, and rehearse restores into an isolated path
  regularly. The tool only makes full snapshots; there is no WAL archiving or
  point-in-time recovery. See the runbook for the drill checklist, error-code table,
  POSIX/Windows examples and RPO/RTO guidance.

## S3 decisions and known limitations

These are intentional S3 choices or explicit debt. S1/S2 behaviour is unchanged unless
called out below; all of it should be revisited for the full protocol v1.

1. **Successful message POSTs always return `200`** (new and idempotent replay alike) so a
   channel can treat any 200 as accepted and verify the returned `id`/`seq`. Dead-letter
   captures return `202` with `{dead_letter}`; SSE capacity returns `503`. There is no
   `201`/`304`.
2. **`next_seq` is a page cursor, not a high-water mark**: last returned `seq`, or the
   request's `after_seq` when the page is empty. GET on an unknown conversation returns an
   empty `200` page (`next_seq = after_seq`, `head_seq = 0`) and does not create it.
   `head_seq` is the separate conversation-wide maximum `seq` (`0` when empty).
3. **Host aliases:** the listener binds only `127.0.0.1`; both `127.0.0.1:<port>` and
   `localhost:<port>` are accepted as Host. Prefer `http://127.0.0.1:<port>` for client
   URLs (with `localhost`, the client must resolve/fall back to IPv4).
4. **`from` is rejected** (`400 forbidden_field`) rather than ignored. Unknown fields and
   unknown payload keys are also rejected strictly.
5. **Idempotency compares more than text:** principal, kind, resolved thread, payload
   `{text}`, and `correlation_id`. Any difference on the same `(conversation, id)` is `409`.
   A `command` replay may omit `thread` or send the resolved root id explicitly; both are
   the same content.
6. **Threads:** only a threadless `command` opens a root (`thread = id`). An explicit
   `thread` that does not exist is always `404 thread_not_found`; an agent message without
   `thread` is `400 thread_required`. Agent messages never open roots.
7. **Limits chosen here:** message text 16384 UTF-16 code units; default page 50; max page
   200 (clamped) for messages, worker events, dead letters and approvals alike; body 64 KiB;
   worker-event canonical payload 16384 UTF-8 bytes; worker-event TTL default 3,600,000 ms;
   SSE heartbeat default 15,000 ms; SSE max connections default 64; SSE buffer disconnect
   threshold 1 MiB; WS buffered-drop threshold 64 KiB; 64 KiB WS max inbound frame;
   approval summary/note/reason ≤ 1000 characters; approval action canonical JSON ≤ 16384
   UTF-8 bytes; approval default TTL 86,400,000 ms (min 100), max TTL 604,800,000 ms;
   approval sweep interval default 1000 ms (0 disables).
8. **DLP status is `422`** with a generic message; additional GitHub token prefixes and
   `sk-` variants beyond the minimum corpus are covered. Rule names and fragments are never
   returned. There is no override path for false positives. S2 extends the scan to worker
   events and dead-letter captures/replay; it is still a raw-Unicode regex guard, not a DLP
   engine (no decoding/normalization/entropy rules).
9. **Audit actions in S3:** `message.created`, `worker_event.created`,
   `dead_letter.received`, `dead_letter.replayed`, `approval.requested`,
   `approval.decided`, `approval.cancelled`, `approval.expired` — each in the same
   transaction as the state change, metadata + `payload_hash` only. Rejected attempts,
   conflicts and idempotent repeats are not audited. `payload_hash` is SHA-256 over
   canonical content (not a keyed HMAC, no chain, NULL for migrated old rows and for
   `approval.expired`). There is no audit read API.
10. **Conversations are implicit:** the first threadless command creates one; there is no
    create/list/close API and no "gone" state other than absent thread/conversation (`404`).
11. **`GET /healthz` returns exactly `{"ok":true}`** and is unauthenticated; Host/Origin
    checks still apply. `GET /metrics` is a separate Bearer-authenticated Prometheus-text
    endpoint (S5); it is not linked from `/healthz` and exposes no bodies.
12. **WS:** server→client `wake` broadcast to all authenticated connections; no
    subscriptions; wake frame fields are exactly `type`, `conversation_id`, `seq`,
    `message_id`; no replay. `ws` ping/pong is the heartbeat. Slow/blocked clients have
    individual wakes dropped once `bufferedAmount > 64 KiB`. Since S4 the same socket also
    accepts authenticated client→server control requests (`send_message`,
    `approval_response`, `cancel_approval`; `cancel_task` is recognized but returns
    `unsupported_operation`) with a `response` frame sent only to the requester; see the
    `WS /v1/ws` section and item 26. S7 adds metadata-only `approval` broadcasts
    (requested/approved/rejected/cancelled/expired) to all connections; see item 28.)
13. **Debt still carried forward:** the Bus itself keeps no server-side cursors/acks for
    messages or SSE (clients own them; `Last-Event-ID` is purely a hint from the client); no
    subscription APIs (WS control is limited to the S4 request types; there is no general
    control-message/cancel-task API); no approval editing/delegation/bulk purge or scheduled
    reminders beyond the one-time S7 WS notifications (only the S3 REST + WS control endpoints); no incremental/PITR backup,
    built-in backup scheduling/rotation/encryption or log rotation (use `bin/bus-backup.mjs`
    for consistent online snapshots; stop the Bus before restore); no rate limiting, encryption at rest,
    token rotation, or per-conversation ACLs (every principal may read every conversation);
    dead letters have no TTL/pruning and no automatic redelivery; worker events have a
    single global TTL (no per-type/per-event TTL), no separate end-state retention, and no
    ack/replay API beyond SSE `Last-Event-ID` within the window.
14. **SQLite internals:** `audit_log`, `worker_events`, `dead_letters` and `approvals` use
    `AUTOINCREMENT`, so SQLite creates/uses its internal `sqlite_sequence` table. WAL files (`bus.sqlite-wal`,
    `bus.sqlite-shm`) exist while the bus runs; never copy the main DB alone — use `bin/bus-backup.mjs` for an online snapshot. A
    hard-killed process releases its kernel advisory lock automatically but can leave a
    stale port file; the next start overwrites the port file when it listens. `<db>.lock`
    is the SQLite lock database and is intentionally left on disk (never unlink it while a
    bus is running).
15. **Schema v3 / migration:** fresh DBs apply migrations 1→2→3 sequentially; a real v1 DB
    is upgraded in place with a backfilled ledger row for v1 (`(backfilled)` suffix); a real
    v2 DB keeps all its rows/tables and just gains `approvals` + ledger row 3. Migration is
    additive only: no table/row is dropped or rewritten, old audit rows keep
    `payload_hash = NULL`, old messages get `schema_version = 1` via the column default.
    `user_version > 3` is refused without modifying the file. There is no downgrade path.
16. **`schema_version` acceptance:** message envelopes and worker-event objects always
    carry number `1`. `POST /v1/messages` accepts optional `schema_version` (only numeric 1).
    `POST /v1/worker-events` also accepts optional numeric `schema_version: 1` as a
    convenience beyond the minimum strict field list — no other extra field is accepted.
    `POST /v1/approvals` likewise accepts optional numeric `schema_version: 1`; approval
    decide/cancel bodies do not accept `schema_version` (unknown field).
    Any other value (including string `"1"`, `null`, `2`) is `400 unsupported_schema_version`.
17. **History queries:** `thread=` is a pure filter over `messages`; it never changes
    `next_seq` semantics or `head_seq` (always conversation-wide). Unknown/non-existent
    threads and conversations return an empty `200`; malformed thread → `400 invalid_thread`.
    `head_seq` is not included in the POST response (only `GET …/messages`).
18. **Worker events:** payload is canonicalized recursively (sorted object keys) before
    size/DLP/storage/idempotency comparison; payload may be any JSON object including `{}`.
    Idempotency compares principal, type, thread, canonical payload and correlation; it lasts
    only while the event is retained (after TTL expiry the same POST creates a new event with
    a new `seq`). `event_seq` is global `AUTOINCREMENT`; pruning never resets it. Worker
    events are not included in WS wakes and do not affect message `seq`/`head_seq`. They
    require an existing message thread (never create conversations/threads). In the JSON GET
    response `oldest_event` (global minimum retained seq or null) and `next_event` (page
    cursor, not a high-water mark) are joined by `last_event` (highest `event_seq` ever
    assigned, `0` when none; survives pruning) and `resync_required` (server-computed gap
    flag for `after_event`, `false` for `after_event=0`). `resync_required` follows the
    cursor-based continuity rule: with `c = after_event` and `last = last_event`, `c==0`
    is never a gap; `c>last` is a gap; `c==last` is not; for `c<last` it is a gap exactly
    when `MIN(event_seq)` over retained rows with `event_seq > c` is missing or differs
    from `c+1`. `oldest_event` is informational and is not used to decide gaps, so holes
    in the middle of the retained set (e.g. TTL changed across restarts) are detected.
    Filters (`conversation`, `thread_id`) do not change the decision. The `type` set is
    fixed to the six S2 values. No per-event retention.
19. **SSE semantics chosen here:** no cursor = **live-only** (no history replay); explicit
    `after_event=0` / `Last-Event-ID: 0` = replay all retained events and never resync;
    `Last-Event-ID` header takes priority over `?after_event=` (invalid non-empty header →
    `400 invalid_last_event_id`). Cursors are global `event_seq` values; thread filtering
    affects only which events are delivered, not the continuity decision. On
    `resync_required` the server sends `data: {"oldest_event": <number|null>}` and switches
    to **live-only** (it does not replay retained events on that stream); an ahead cursor
    (`> last assigned`) also gets resync but still receives subsequent live events.
    SSE uses the same cursor-based continuity rule as REST `resync_required`: `c == last`
    never resyncs; for `c < last`, continuity holds exactly when the smallest retained
    `event_seq` greater than `c` is `c+1` (otherwise resync). The frame's `oldest_event`
    is informational (global minimum retained seq or null) and is not the decision input;
    the `c == oldest_event - 1` boundary is therefore contiguous only in the normal
    single-TTL prefix-pruning case, not when a middle hole exists. SSE has no client→server
    control frames, no query-token auth and no `limit`; capacity is per bus process; a slow
    stream over 1 MiB buffered is destroyed. Heartbeats are `: heartbeat\n\n` comment
    frames.
20. **Dead letters:** a well-formed unknown `kind` (same id pattern, 1–128 chars) is
    **202** `{dead_letter: {…full item…, received_at}}`; this replaces S1's
    `400 invalid_kind` for unknown kinds (an intentional S1→S2 change; `invalid_kind` now
    means missing/non-string/malformed). Both human and agent unknown kinds are captured
    (DLP/field/schema checks still apply). Thread existence is not validated for unknown
    kinds (stored as given, possibly dangling). Dead letters and messages share the
    message-id namespace per conversation **bidirectionally**: an unknown-kind capture
    conflicts when a message with that id exists, and a normal known-kind message write
    conflicts when an unreplayed (or replayed) dead letter with that id exists — the normal
    write path checks `dead_letters` inside its transaction and returns `409 id_conflict`
    unless the call is the replay of that exact dead letter. The same `id_conflict` code
    is used in both directions. **Replay preserves the original sender** and applies normal kind
    authorization to that sender; the calling human only authorizes the operator action.
    Replay success returns the message envelope (`200`) and sets `replayed_at`; repeated
    replays return the same envelope with no extra seq/wake/audit; unknown kinds remain
    `409 kind_not_replayable`. In S2 every API-created dead letter has an unknown kind, so
    successful replay is forward-compatibility tested with directly seeded known-kind rows.
    Dead letters are not pruned in S3; there is no bulk purge API.
21. **Audit hash:** `payload_hash = sha256(utf8(canonical payload_json))` lowercase hex,
    where the canonical `payload_json` is the same string stored in the row (`{"text":…}`
    for messages). For approvals it is the SHA-256 of the canonical relevant content:
    `{"action":<object|null>,"summary":<string>}` for `approval.requested`,
    `{"decision":<decision>,"note":<string|null>}` for `approval.decided`,
    `{"reason":<string|null>}` for `approval.cancelled`, and `NULL` for
    `approval.expired`. It is computed server-side, never over raw request bytes. Actions
    with a hash: `message.created`, `worker_event.created`, `dead_letter.received`,
    `dead_letter.replayed`, `approval.requested`, `approval.decided`, `approval.cancelled`;
    migrated v1 rows stay `NULL`. The hash is unkeyed (offline guessing of low-entropy text
    is possible) and there is no HMAC chain.
22. **S1 compatibility notes:** additive fields `schema_version` (envelopes/events) and
    `head_seq` (GET messages) are the only changes to existing success shapes; non-strict
    JSON consumers (including the S1 Source's Zod schemas) ignore them. WS wake frames are
    unchanged (`type`, `conversation_id`, `seq`, `message_id` only) and are still emitted
    only for newly stored messages. Unknown kinds now return 202 instead of 400; S1 tests
    were updated accordingly. `GET /healthz` remains `{ok:true}`.
23. **Explicitly out of scope after S5 + S4 WS control + file inbox + S7 notifications:** subscriptions /
    server-pushed events beyond ID-only wakes and metadata-only approval frames, `cancel_task` (returns
    `unsupported_operation`), worker-event control/ack, SSE resume beyond TTL/pruning,
    per-conversation ACLs, log rotation, retention/archival jobs, built-in backup
    scheduling/rotation/offsite copies or PITR, encryption at rest or of backups, HMAC
    audit chain, multi-process bus, real browser auth (SSE/WS are native-client only),
    scheduled approval reminders/escalations beyond the one-time WS broadcast, editing/withdrawing a decided approval, delegation or
    quorum/multi-approver rules, bulk purge/retention of approval rows, and a server-side
    inbox/spool (the file inbox is the client-side `bin/bus-inbox.mjs` adapter of item 27).
    S5 implements `/metrics` and the backup/verify/restore tool; see item 25.
24. **Approval queue decisions:** approvals have their own id namespace (global
    `approvals.id`, not shared with messages/dead letters/events) and a separate
    `approval_no` cursor. `POST /v1/approvals` idempotency compares requester + id +
    conversation/thread/summary/canonical action/correlation_id and **ignores
    `ttl_seconds`**; an idempotent repeat returns the existing approval in its **current
    state** (never resets it to pending, never extends `expires_at`). DLP applies to the
    approval summary/action/ids/correlation_id, decision note and cancel reason. `decide`
    is human-only; an idempotent decide requires the same decision + same deciding human +
    same note, otherwise any non-pending state is `409 approval_not_pending`, except that
    a due/expired approval returns `409 approval_expired` (the pending→expired transition,
    version + 1 and `approval.expired` audit are committed before the 409 is sent).
    `cancel` is allowed for any human or the requesting agent only; a pending approval
    that is already due is lazily expired first and cancel returns `409
    approval_not_pending`; the same actor repeating a cancel gets `200` with the original
    stored object (original reason/timestamp/version, audit not repeated). `version`
    starts at 0 and increments by exactly 1 per transition; terminal states never change.
    `approval.expired` audits always use `actor_type='system'`, `actor_id='bus'`,
    `payload_hash=NULL`. Expiry is absolute `expires_at <= now` (server clock); lazy expiry
    runs in every approval read/decide/cancel/list/idempotent-create transaction and the optional background
    sweep runs the same version-CAS (`--approval-sweep-ms`, default 1000, 0 disables). Approval
    transitions never emit `wake` frames or SSE; S7 adds metadata-only WS `approval` frames
    (item 28) with the same committed-transition/CAS rules.
25. **S5 operations decisions:** `/metrics` is authenticated with any valid Bearer
    principal (no read-only role), uses Prometheus text 0.0.4, and only fixed enum
    values, route templates, normalized methods and status classes as labels — never
    bodies, ids, tokens or actors. Request counters are in-process and reset on restart;
    DB-derived gauges/counters are read at scrape time. The scrape does not trigger lazy
    approval expiry; with `--approval-sweep-ms 0` due pending approvals can remain
    `pending` in the gauge. The current scrape is counted after rendering. DB size is
    `page_count * page_size` and excludes WAL/SHM; `worker_events_retained` includes
    expired-but-unpruned rows. `bin/bus-backup.mjs` makes full snapshots only: `backup`
    is a read-only `VACUUM INTO` of the live WAL DB to a private temp file, fsynced,
    verified, then renamed (`--force` required to replace `--out`); it never touches the
    source/lock and runs concurrently with Bus writes. `verify` is read-only and requires
    `user_version=3`, ledger 1,2,3, required tables and `integrity_check=ok`.
    `restore` requires a verified backup, refuses existing targets without `--force`,
    probes `<db>.lock` and refuses `bus_running`, copies to a same-directory temp file,
    fsyncs, re-verifies, removes stale target sidecars, then renames (Windows fallback
    moves the old file aside). Stop the Bus before restoring; writes after the backup
    snapshot are lost. Backups are plaintext SQLite and exclude principals/tokens. There
    is no scheduling, rotation, encryption, compression, offsite copy, WAL archiving or
    point-in-time recovery; use external tooling and rehearse restores (runbook:
    `docs/local-session-bus-operations.md`). `bus-backup` failures exit 1 with one JSON
    error line on stderr and empty stdout; `--help` exits 0.
26. **WS control decisions (S4):** `/v1/ws` keeps Bearer+Host/Origin upgrade and the
    ID-only wake broadcast. Inbound UTF-8 JSON **text** frames may be `send_message`,
    `approval_response`, or `cancel_approval`; `cancel_task` is recognized but returns
    `unsupported_operation`. Every request requires `request_id` (printable ASCII 1..64),
    which is echoed on responses; frame-level errors for missing/invalid `request_id`,
    invalid JSON, non-object JSON or binary frames omit `request_id`. `request_id` is a
    correlation id, not a dedupe key. Structural errors use `invalid_ws_request` /
    `unknown_ws_type` / `invalid_json`; business failures reuse the exact REST `code` and
    `message` and return `ok:false` **without closing the socket**. `send_message` reuses
    the REST message write core (roles, DLP, validation, idempotency, conflicts,
    dead letters, audit); known-kind success `result` is the envelope, unknown-kind
    success is `{dead_letter:{…}}` (no wake). A newly created WS message queues the
    requester's `response` before broadcasting the `wake`; every connection including the
    requester still gets the wake. `approval_response` (human only) and `cancel_approval`
    (human or requester agent) reuse the REST decide/cancel cores and return approval
    objects; no wakes. Per connection, requests are queued FIFO and executed one at a time;
    at most **8** are in flight (queued + executing) and further requests get
    `too_many_requests` immediately without closing or being retried. Inbound message
    payloads over **64 KiB** get a final `message_too_large` error then the socket closes
    with **1009**; binary frames get `invalid_ws_request` and leave the socket usable;
    malformed JSON/unknown types do not close it. Closing a connection drops queued
    requests. WS control requests are metadata-logged as `ws_request` (actor, finite type,
    ok, code) with no request_id/body/token; they do not increment the HTTP request
    counter. There is no per-request timeout/retry and no subscription protocol.
27. **File inbox adapter decisions (`bin/bus-inbox.mjs`, v0.5.0):** a client-side adapter only —
    no Bus schema/endpoint change and no new dependency. Layout
    `<root>/<conversation>/{in,done,failed,out}` plus adapter-owned `state.json`; `in/` inputs
    are regular `*.json` files (hidden/temp names, subdirectories and symlinks ignored),
    processed in ascending name order. Missing `id` → `inbox-` + first 40 hex chars of
    SHA-256 over `"bus-inbox/v1\0" + conversation + "\0" + fileName + "\0" + raw bytes`, which
    makes crash/timeout retries idempotent on the Bus; editing or renaming a pending file
    changes its id. `conversation` is the directory name; an optional file `conversation` must
    match (`conversation_mismatch` locally, nothing sent). `kind` defaults to `command` when
    absent. `200` → moved to `done/` + atomic `<name>.receipt.json`
    (`ok,status:"stored",id,seq,thread,kind,httpStatus,conversation,file,derived_id,processed_at`);
    `202` dead letters → moved to `failed/` + `<name>.error.json` (`status:"dead_letter"`,
    `error.code:"dead_letter"`, `httpStatus:202`, `dead_letter_id`, `reason`, no payload); any
    other `4xx` → `failed/` + safe static error summary (`status:"failed"`, `error.code`,
    `error.message`, `httpStatus`); `408`/`429`, `5xx`, redirects, network/timeout, unverifiable
    `200`/`202` and move failures keep the input in `in/` for the next round. HTTP error
    messages come from a whitelist of Bus codes with static messages; unknown bodies become
    `http_<status>`, so responses can never inject bodies or tokens into `failed/`. Local
    failures: `invalid_json`, `invalid_request`, `conversation_mismatch`, `file_too_large`
    (inputs over 1 MiB are rejected without being read/POSTed). Name collisions get a numeric
    suffix before `.json` (`a.json` → `a.1.json`) with the companion renamed to match; receipts
    and error summaries are written atomically before the source is renamed (if the rename
    fails the companion is removed and the input stays in `in/`). Outbound: cursor
    `out_cursor` in `<root>/<conversation>/state.json` (initial `0` = export all retained agent
    history; written only when it changes); paginated
    `GET …/messages?after_seq=<cursor>&limit=200`; only `from.type === "agent"` messages are
    written atomically to `out/<seq>-<safe id>.json` as the full envelope (unsafe/reserved ids
    are sanitized with a hash suffix: non-`[A-Za-z0-9._-]` → `_`, Windows device names, trailing
    dot/space or >64 chars get `-<sha256(id)[0..8]>`); human messages are skipped but advance
    the cursor; the cursor is persisted only after every agent file of the page was written;
    corrupt state → `state_invalid`; cursor above `head_seq` → `cursor_ahead`; reset/delete
    `state.json` to rebuild `out/` (same-named files are atomically replaced, never duplicated).
    `--once` exits 0 only for a clean round (no `failed`/`deferred` inputs, no outbound/state
    errors), 1 otherwise (including any file moved to `failed/`); exit 2 is usage error.
    `--principal-kind` is informational — the token decides the role. The adapter assumes a
    trusted local filesystem (no encryption/signing/per-file auth), a single adapter process per
    root/conversation (no locking), and does not cap transient retries. `--interval` is
    `50..3600000` ms (default 1000).
28. **S7 approval notifications / watch decisions:** every committed approval transition
    emits exactly one WS broadcast frame
    `{type:"approval", event, approval_id, approval_no, status, conversation, thread, version, updated_at}`
    (`event`/`status`: `requested`/`pending`, `approved`, `rejected`, `cancelled`, or
    `expired`) to every open authenticated connection. The frame has exactly those nine
    keys: no summary, action/arguments_preview, note, reason, requester, correlation id,
    token or message body. Broadcasts happen only after COMMIT. `requested` is only for a
    newly inserted approval (idempotent create replay/conflict/validation/DLP/403 emit
    none); `approved`/`rejected` only when a decide CAS wins (REST or WS
    `approval_response`); `cancelled` only when a cancel CAS wins (REST or WS
    `cancel_approval`); `expired` once per pending→expired CAS winner, whether lazy
    expiry inside any approval transaction (list/get/create/decide/cancel) or the
    background sweep. `store.expireDueApprovals` returns the transitioned rows (approval_no
    order), so one transaction can emit several `expired` frames followed by its own
    transition: e.g. deciding a live approval while another is due emits `expired` then
    `approved`/`rejected`; deciding/cancelling a due approval commits and emits `expired`
    and then returns its 409 (no approved/rejected/cancelled frame). Committed expiries
    are also broadcast before a later 403/404/idempotent response from the same request.
    Rolled-back/conflict/idempotent/forbidden attempts never announce the target.
    Broadcasts use the same bounded-drop transport as wakes (a client with
    `bufferedAmount > 64 KiB` may miss a frame; re-read REST) and are hints only — no
    acknowledgement, retry, replay, per-client queue or SSE approval frame. They add no
    new message/event seq or DB row; the existing approval audit rules apply unchanged.
    For WS `approval_response`/`cancel_approval`, the shared core emits approval frame(s)
    immediately after COMMIT, before the WS control `response` (requester receives both;
    observers only approval frames). `busctl approvals watch` is deliberately polling
    based: it GETs all pages/statuses for the optional `--conversation`, prints one
    approval JSON object per line, prints a startup snapshot (current pending, or current
    `--status S`), then prints newly appearing approvals or status/version changes. With
    `--status S`, an approval is reported when newly seen in `S` or when a change has the
    previous or current status `S` (so `--status pending` also shows resolutions of
    watched pending approvals). `--interval` defaults to 1000 ms (`1..3600000`);
    `--count N` exits 0 after N **post-startup** change lines (the initial snapshot does
    not count); `--once` prints the startup snapshot and exits 0; SIGINT/SIGTERM exit 0;
    invalid options exit 2. Polling itself triggers lazy expiry, so a watcher may observe
    `expired` for due pending approvals even without other API traffic; changes between
    polls appear once as their latest object (polling granularity). There is no
    server-side approval subscription/delivery log, no reminder scheduler beyond TTL
    expiry, and no historical event replay for frames missed while disconnected.

## Manual smoke test (PowerShell / curl-style)

```sh
# 1. Start (from repo root), with a principals file limited to your user
node local-session-bus/bin/bus.mjs --host 127.0.0.1 --port 0 \
  --db "$PWD/tmp/bus.sqlite" --principals "$PWD/tmp/principals.json" \
  --port-file "$PWD/tmp/bus.port.json"
# stdout: LOCAL_SESSION_BUS_LISTENING {"host":"127.0.0.1","port":...,"url":"...","pid":...}
```

```sh
PORT=<port from the listening line or port file>
curl -s "http://127.0.0.1:$PORT/healthz"
# {"ok":true}

curl -s -X POST "http://127.0.0.1:$PORT/v1/messages" \
  -H "Authorization: Bearer $HUMAN_TOKEN" -H "Content-Type: application/json" \
  -d '{"id":"hello-1","conversation":"local","kind":"command","payload":{"text":"hello"}}'
# 200 { "schema_version":1, "id":"hello-1", "thread":"hello-1", "seq":1, "from":{"type":"human","id":"alice"}, ... }

curl -s "http://127.0.0.1:$PORT/v1/conversations/local/messages?after_seq=0&limit=50" \
  -H "Authorization: Bearer $AGENT_TOKEN"
# { "items": [ ... ], "next_seq": 1, "head_seq": 1 }

curl -s -X POST "http://127.0.0.1:$PORT/v1/messages" \
  -H "Authorization: Bearer $AGENT_TOKEN" -H "Content-Type: application/json" \
  -d '{"id":"reply-1","conversation":"local","thread":"hello-1","kind":"result","payload":{"text":"done"},"correlation_id":"ticket-1"}'
# 200 seq 2, from {type:"agent", id:"orchestrator"}

# S2: worker event, its polling view, SSE stream (curl -N keeps it open), and a dead letter
curl -s -X POST "http://127.0.0.1:$PORT/v1/worker-events" \
  -H "Authorization: Bearer $AGENT_TOKEN" -H "Content-Type: application/json" \
  -d '{"id":"ev-1","conversation":"local","thread":"hello-1","type":"status","payload":{"text":"working"}}'
# 200 { "schema_version":1, "seq":1, "id":"ev-1", "conversation":"local", "thread":"hello-1", "from":{"type":"agent","id":"orchestrator"}, ... }

curl -s "http://127.0.0.1:$PORT/v1/conversations/local/events?after_event=0&limit=50" \
  -H "Authorization: Bearer $AGENT_TOKEN"
# { "items": [ ... ], "next_event": 1, "oldest_event": 1, "last_event": 1, "resync_required": false }

curl -sN "http://127.0.0.1:$PORT/v1/events?conversation_id=local&after_event=0" \
  -H "Authorization: Bearer $AGENT_TOKEN"
# id: 1
# event: worker_event
# data: {"schema_version":1,"seq":1,"id":"ev-1",...}

curl -s -X POST "http://127.0.0.1:$PORT/v1/messages" \
  -H "Authorization: Bearer $HUMAN_TOKEN" -H "Content-Type: application/json" \
  -d '{"id":"future-1","conversation":"local","kind":"future_kind","payload":{"text":"later"}}'
# 202 { "dead_letter": { "id":"future-1", "reason":"unknown_kind", ... } }

curl -s "http://127.0.0.1:$PORT/v1/dead-letters?limit=50" -H "Authorization: Bearer $HUMAN_TOKEN"
# { "items": [ ... ], "next": 1 }

# S3: request an approval as the agent, list pending as a human, then approve it
curl -s -X POST "http://127.0.0.1:$PORT/v1/approvals" \
  -H "Authorization: Bearer $AGENT_TOKEN" -H "Content-Type: application/json" \
  -d '{"id":"ap-1","conversation":"local","thread":"hello-1","summary":"Deploy to production","action":{"env":"prod"},"ttl_seconds":600}'
# 200 { "schema_version":1, "id":"ap-1", "approval_no":1, "status":"pending", "version":0, ... }

curl -s "http://127.0.0.1:$PORT/v1/approvals?status=pending" -H "Authorization: Bearer $HUMAN_TOKEN"
# { "items": [ ... ], "next": 1 }

curl -s -X POST "http://127.0.0.1:$PORT/v1/approvals/ap-1/decide" \
  -H "Authorization: Bearer $HUMAN_TOKEN" -H "Content-Type: application/json" \
  -d '{"decision":"approved","note":"ship it"}'
# 200 { ... "status":"approved", "version":1, "decided_by":"alice", "decision_note":"ship it", ... }
```

For WebSocket in Node: `new WebSocket('ws://127.0.0.1:<port>/v1/ws', { headers: { Authorization: 'Bearer <agent token>' } })`
(the `ws` package accepts headers; browser WebSocket cannot set Authorization and is not supported).

## Conversations list API

`GET /v1/conversations?limit=<n>&after=<id>` lists every conversation that exists, ordered
by `id` descending (newest first). Requires a valid bearer token (any principal).

- `after` (optional, default first page): conversation `id` cursor for pagination.
- `limit` (optional, default `50`, max `200` clamped): page size.

Response:

```json
{
  "items": [
    {
      "id": "local",
      "created_at": "2026-12-19T01:00:00.000Z",
      "message_count": 3,
      "last_seq": 3,
      "last_message_at": "2026-12-19T02:00:00.000Z"
    }
  ],
  "next": "local"
}
```

`next` is the id of the last returned conversation, or `null` when the page is empty.
Pass it as `?after=` to get the next page.

## CLI (`bin/busctl.mjs`)

A pure-Node ESM CLI with no additional dependencies. Single-file; uses only
`node:util parseArgs`, `fetch`, `ReadableStream`, and `node:fs`.

### Global options

```
--url <http://127.0.0.1:port>   Bus base URL (or env LOCAL_SESSION_BUS_URL)
--token-file <path>              File with one-line bearer token (or env LOCAL_SESSION_BUS_TOKEN_FILE)
--token <token>                  Bearer token inline (or env LOCAL_SESSION_BUS_TOKEN; prefer file)
--help, -h                       Print usage and exit 0
```

`--url` is required; missing → exit 2 with a usage message. Tokens set via `--token` or env
`LOCAL_SESSION_BUS_TOKEN` emit a warning to stderr (prefer files).

Exit codes: `0` success, `1` HTTP/network/business error (stderr has code/message, never the token or body), `2` usage error.

### Subcommands

```sh
# Liveness (no auth required)
node bin/busctl.mjs --url http://127.0.0.1:PORT status
# → {"ok":true}

# Send a message (stdin with --text -)
node bin/busctl.mjs --url http://127.0.0.1:PORT --token-file /path/to/token \
  send --conversation local --kind command --id cmd-1 --text "hello world"
# → full envelope JSON

node bin/busctl.mjs --url http://127.0.0.1:PORT --token-file /path/to/token \
  send --conversation local --text - < payload.txt

# Tail messages (paginates fully; --follow polls)
node bin/busctl.mjs --url http://127.0.0.1:PORT --token-file /path/to/token \
  tail --conversation local --after-seq 0
node bin/busctl.mjs ... tail --conversation local --thread cmd-1 --after-seq 5 --follow --interval 500

# Events (polling; --follow uses SSE)
node bin/busctl.mjs --url http://127.0.0.1:PORT --token-file /path/to/token \
  events --conversation local --after-event 0
node bin/busctl.mjs ... events --conversation local --after-event 0 --follow

# List conversations
node bin/busctl.mjs --url http://127.0.0.1:PORT --token-file /path/to/token \
  conversations

# Approvals
node bin/busctl.mjs ... approvals list --status pending
node bin/busctl.mjs ... approvals list --status pending --conversation local
node bin/busctl.mjs ... approvals show ap-1
node bin/busctl.mjs ... approvals decide ap-1 approved --note "ship it"
node bin/busctl.mjs ... approvals cancel ap-1 --reason "not needed"

# Watch approvals: poll and print JSON lines (new / status-changed approval objects)
node bin/busctl.mjs --url http://127.0.0.1:PORT --token-file /path/to/token \
  approvals watch --status pending --interval 500
node bin/busctl.mjs ... approvals watch --once                 # print current pending snapshot, exit 0
node bin/busctl.mjs ... approvals watch --once --status approved
node bin/busctl.mjs ... approvals watch --interval 100 --count 3  # exit 0 after 3 post-startup changes
node bin/busctl.mjs ... approvals watch --conversation local --interval 250

# Dead letters
node bin/busctl.mjs ... dead-letters list
node bin/busctl.mjs ... dead-letters replay 3
```

### `approvals watch` semantics (S7)

- Each stdout line is one complete approval JSON object (the same shape as `approvals
  show`), not a wrapper. It polls `GET /v1/approvals?conversation=…&limit=200&after=…`
  (all pages, **all statuses**) every `--interval` ms (default `1000`, accepted
  `1..3600000`). Polling itself runs the server's lazy expiry, so a watcher may observe
  `expired` for due approvals even when no other approval API traffic occurs.
- **Startup snapshot:** prints current **pending** approvals by default (in
  `approval_no` order); with `--status S` prints current approvals in status `S`. These
  snapshot lines are baseline: they are **not** counted toward `--count` and are never
  repeated later as changes.
- **After startup:** prints a line for every approval that newly appears or whose
  `status`/`version` changed since the previous poll (new object first; comparisons are
  per approval id). `--status S` narrows reporting to approvals known in `S` or currently
  in `S`: new approvals only if currently `S`, and a transition only if the previous or
  current status is `S`. Thus `--status pending` prints the pending queue and still shows
  when a watched pending approval becomes `approved`/`rejected`/`cancelled`/`expired`.
  Without `--status`, every new approval and every transition is reported. If several
  changes happen between polls, only the latest object is printed once (polling
  granularity; each line reflects the state at that poll). Terminal approvals are never
  printed twice.
- `--once` performs only the startup poll, prints the snapshot and exits 0 (it does not
  wait for changes). `--count N` (positive integer) exits 0 after **N post-startup change
  lines**; snapshot lines do not count. Without `--once`/`--count` it runs until Ctrl-C
  (SIGINT/SIGTERM exit 0). `--conversation C` restricts polling/reporting to one
  conversation. Invalid `--status`, `--interval`, `--count`, extra positionals or unknown
  options are usage errors (exit 2). An HTTP/auth/network error exits 1 with `busctl:`
  stderr.
- Example: with one pending approval already present, `approvals watch --interval 40
  --count 2` first prints that snapshot, then prints one line when a new approval appears
  and another when a new or existing approval changes state; it exits 0 after the second
  change line. To wait for N notifications without relying on WS, this is the polling
  equivalent of the `approval` WS frames.

## File inbox adapter (`bin/bus-inbox.mjs`)

`bin/bus-inbox.mjs` is an optional **client-side** adapter (pure Node ESM, Node built-ins only,
no new dependencies, no schema change) for humans and scripts that prefer dropping JSON files
into a directory over calling the REST API. It bridges a local spool root to the same
`POST /v1/messages` and `GET /v1/conversations/{id}/messages` endpoints using a bearer token
file. The Bus itself is unchanged: it has no server-side inbox, no spool awareness, no new
endpoints and no new tables; every guarantee below comes from the adapter plus the Bus's
existing idempotency and pagination rules.

### Quick start

```sh
# one round (for cron / Task Scheduler / scripts): exit 0 if the round was clean, 1 otherwise
node local-session-bus/bin/bus-inbox.mjs \
  --root /var/lib/local-session-bus/inbox \
  --url http://127.0.0.1:51234 \
  --token-file /etc/local-session-bus/alice.token \
  --once

# daemon: poll every 1000 ms until SIGINT/SIGTERM (POSIX graceful; see Exit codes)
node local-session-bus/bin/bus-inbox.mjs \
  --root /var/lib/local-session-bus/inbox \
  --url http://127.0.0.1:51234 \
  --token-file /etc/local-session-bus/alice.token \
  --interval 1000
```

Drop a command file into `<root>/local/in/hello.json`:

```json
{ "payload": { "text": "please fix the login page" } }
```

After a round, the file is in `<root>/local/done/hello.json` together with
`<root>/local/done/hello.json.receipt.json`, and the message exists in conversation `local`
under a derived id. Agent `status`/`result` replies appear as
`<root>/local/out/<seq>-<safe id>.json`.

### CLI flags

| Flag | Default | Meaning |
| --- | --- | --- |
| `--root <dir>` | required (env `LOCAL_SESSION_BUS_INBOX_ROOT`) | Spool root. Created recursively if missing; an existing non-directory is fatal (exit 1). |
| `--url <url>` | required (env `LOCAL_SESSION_BUS_URL`) | Bus base URL, e.g. `http://127.0.0.1:51234`. Trailing slashes are stripped; must be `http:` or `https:`. |
| `--token-file <path>` | required (env `LOCAL_SESSION_BUS_TOKEN_FILE`) | File with one bearer token; surrounding whitespace, CR/LF and a UTF-8 BOM are ignored. The token is sent only in the `Authorization` header: never printed, logged, or written to receipts, error summaries or state. |
| `--conversation <id>` | all discovered conversations | Process only this conversation id (must match the Bus id pattern). Its `<root>/<id>/{in,done,failed,out}` directories are created if missing. Without it, every direct child of `<root>` that is a real directory, has an id-pattern name, and contains an `in/` directory is processed (sorted by name). |
| `--interval <ms>` | `1000` | Daemon-mode sleep between rounds; integer `50..3600000`. Ignored with `--once`. |
| `--once` | off | Run exactly one round, print one JSON summary line to stdout and exit. |
| `--principal-kind human\|agent` | `human` | **Informational only** (echoed in the round summary as `principal_kind`). The Bus derives the sender's role from the token; this flag never grants or restricts anything. |
| `--help`, `-h` | — | Print usage to stdout and exit 0. |

Both `--flag value` and `--flag=value` are accepted. Unknown, duplicate, malformed or positional
arguments print a one-line error to stderr and exit **2** without touching the filesystem or the
Bus. Missing/unreadable/empty/multi-token token files and an unusable `--root` exit **1** with a
static message (no token echo). Explicit flags win over environment defaults. stdout carries
only machine-readable JSON (one summary line per round); diagnostics go to stderr.

### Exit codes and `--once`

| Code | Meaning |
| --- | --- |
| `0` | `--help`; a clean `--once` round (summary `ok: true`: every input either reached `done/` or was skipped because it vanished, and every outbound/state operation succeeded; nothing to do is clean too); or a daemon stopped by `SIGINT`/`SIGTERM` after finishing its current round (POSIX; on Windows `Stop-Process`/`taskkill` is a hard kill and every step is crash-safe instead). |
| `1` | A `--once` round where at least one input went to `failed/` (bad file, Bus `4xx`, `202` dead letter), at least one input stays in `in/` for retry (network/timeout/`408`/`429`/`5xx`/protocol error/move failure), or an outbound/state error occurred (other items were still processed); also fatal startup errors (token file, unusable root). The daemon only exits 1 on a fatal error — per-file failures and transient errors never stop it. |
| `2` | Usage error (bad/missing flags); no Bus request, no directory or file is created. |

Each round prints one compact JSON summary line to stdout (and nothing else ever goes to
stdout):

```json
{"ok":true,"event":"round","round":1,"principal_kind":"human","started_at":"2026-12-19T03:00:00.000Z","finished_at":"2026-12-19T03:00:00.120Z","conversations":[{"conversation":"local","ok":true,"done":1,"failed":0,"deferred":0,"outWritten":2,"outCursor":3,"errors":[]}],"done":1,"failed":0,"deferred":0,"outWritten":2,"errors":[]}
```

`done`/`failed`/`deferred` count inbound inputs of the round (`deferred` = left in `in/` for
retry); `outWritten` counts `out/` files written in the round; `outCursor` is the conversation's
cursor at the end of the round (`null` if unreadable). `errors` entries are metadata only:
`{conversation, scope:"in"|"out"|"conversation", file?, code, httpStatus?, seq?}` — file names,
stable error codes and HTTP statuses, never payload text or tokens. Per-conversation `ok` is
`failed === 0 && deferred === 0 && errors.length === 0`; the round `ok` is true iff every
conversation is ok.

### Directory layout

```text
<root>/
  <conversation>/                 directory name = Bus conversation id
    in/                           *.json message files to deliver (polled)
    done/                         delivered inputs (original name, collision suffix) + <name>.receipt.json
    failed/                       permanently rejected inputs + <name>.error.json
    out/                          agent status/result replies: <seq>-<safe id>.json
    state.json                    adapter-owned outbound cursor (atomic writes)
```

- Input files are regular files directly in `in/` whose names end in `.json` (case-insensitive
  extension) and do **not** start with `.`. Everything else is ignored and left untouched:
  `*.tmp`, `*.part`, `.hidden.json`, `*.json.tmp`, subdirectories, symlinks, non-JSON files.
- Files are processed in ascending file-name order (deterministic seq assignment for a batch).
- Companion files (`*.receipt.json`, `*.error.json`) are written atomically (same-directory
  `.bus-inbox-*.tmp` file, `fsync`, rename) and the source file is then moved with a same-volume
  rename (transient Windows sharing violations are retried briefly). If the rename still fails,
  the companion is removed again and the input stays in `in/` for the next round. If a rename
  loses a naming race, the next numeric suffix is used.
- Collisions never overwrite: `hello.json` → `hello.1.json` → `hello.2.json` (suffix inserted
  before the final extension, so `a.b.json` → `a.b.1.json`); the companion is named after the
  final file: `hello.1.json.receipt.json` / `hello.1.json.error.json`.
- A hard crash can leave an orphan `.bus-inbox-*.tmp` file (ignored by everything) or, if it
  happens between the atomic companion write and the rename, a companion without its sibling
  input. The input is then re-delivered idempotently and moved under the next suffix; orphan
  companions are harmless metadata and may be removed when no adapter is running.

### Inbound file schema

```json
{
  "id": "optional-client-message-id",
  "thread": "optional-existing-thread-id",
  "kind": "command",
  "payload": { "text": "non-empty message text" },
  "correlation_id": "optional-correlation",
  "schema_version": 1,
  "conversation": "local"
}
```

| Field | Required | Rules |
| --- | --- | --- |
| `id` | no | Bus message id (`^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$`). Absent → derived stable id (below). Present but invalid → Bus `400 invalid_message_id` → `failed/`. |
| `thread` | no | Same id rules. A `command` without `thread` opens thread `id`; an explicit thread must already exist (`404 thread_not_found` → `failed/`). |
| `kind` | no | Defaults to `"command"` when the key is absent. Known kinds follow the token principal's role (`human`: `command`; `agent`: `status`/`result`); wrong role → `403 forbidden_kind` → `failed/`. An unknown well-formed kind is captured by the Bus as a dead letter (`202`) → `failed/` with code `dead_letter`. |
| `payload` | yes | Exactly `{ "text": "<non-empty string>" }`, ≤16384 UTF-16 code units (Bus rules). |
| `correlation_id` | no | String 1–128 chars without control characters, or `null`/absent. |
| `schema_version` | no | When present must be numeric `1`, else `400 unsupported_schema_version` → `failed/`. |
| `conversation` | no | Optional and redundant: the directory name is authoritative. When present it must equal the directory name, otherwise the file fails locally with `conversation_mismatch` and nothing is sent. |

Any other top-level key (including `from`) is sent to the Bus as-is and rejected there under the
normal write rules (`400 unknown_field` / `400 forbidden_field`). JSON is parsed strictly as
UTF-8 (no replacement characters); a leading UTF-8 BOM is tolerated. Empty files, invalid UTF-8,
invalid JSON, non-object JSON and files over 1 MiB fail locally (see below) without being
POSTed. Files up to 1 MiB are re-serialized compactly before the POST, so the Bus's own 64 KiB
body limit applies to what is actually sent (`413 body_too_large` → `failed/`).

**Derived id:** when `id` is absent the adapter sends
`"inbox-" + SHA-256("bus-inbox/v1\0" + conversation + "\0" + fileName + "\0" + rawFileBytes).hex.slice(0, 40)`
(a lowercase 46-character id matching the Bus id pattern). The same unchanged file therefore
yields the same id on every retry, and the Bus's idempotency returns the original envelope with
no new `seq` if a previous POST committed but the file was not moved (crash, timeout, move
failure). Consequences: renaming or editing a file that may already have been accepted changes
its derived id and creates a **new** message; treat `in/` files as immutable once dropped, and
do not edit a file left in `in/` after a timeout unless you know the POST did not commit.

### Delivery outcomes

The adapter POSTs the file's fields (with `conversation` forced to the directory name, a missing
`kind` defaulted to `command`, and `id` added when missing) to `POST /v1/messages` with
`Authorization: Bearer <token>` and `Content-Type: application/json`.

| Outcome | Where the input goes | Companion file |
| --- | --- | --- |
| `200` with an envelope whose `id`, `seq` and `conversation` verify | `done/<name>` | `<name>.receipt.json` |
| `202` dead-letter capture (unknown kind) | `failed/<name>` | `<name>.error.json` with `status:"dead_letter"`, `error.code:"dead_letter"`, `httpStatus:202`, `dead_letter_id`, `reason` |
| Any other `4xx` (e.g. `400 invalid_payload`, `401 unauthorized`, `403 forbidden_kind`, `404 thread_not_found`, `409 id_conflict`, `413 text_too_large`/`body_too_large`, `422 dlp_rejected`) | `failed/<name>` | `<name>.error.json` with `status:"failed"`, `error.code`, `error.message`, `httpStatus` |
| `408` / `429` | stays in `in/` | none; retried next round |
| `5xx`, other unexpected statuses, redirects | stays in `in/` | none; retried next round |
| Network error / 15 s timeout / connection refused / Bus stopped | stays in `in/` (bytes untouched) | none; retried next round |
| `200`/`202` with an unparseable or unverifiable body, or a `200` whose `id`/`seq`/`conversation` do not match the request | stays in `in/` | none; retried next round (a `200` retry is idempotent) |
| Local parse error, `conversation_mismatch`, file >1 MiB | `failed/<name>` | `<name>.error.json` (no `httpStatus`) |
| Companion or move failure after a `200`/`4xx`/`202` | stays in `in/` | companion removed again; retried next round |

`408` and `429` are the only `4xx` statuses treated as transient (the Bus never emits them; a
fronting proxy might). All other `4xx` responses are definitive for that file and are never
retried automatically. Dead letters are marked in `failed/` (not `done/`): the Bus captured the
message for human review; it did not become a delivered message. Replaying it is a separate
human action through `POST /v1/dead-letters/{id}/replay` (`bin/busctl.mjs dead-letters replay`).

A rejected input never blocks the others: every matching `*.json` in `in/` is attempted in name
order, and a failure of one (including a locked file that cannot be moved) is recorded as an
`internal_error` deferral and the round continues. Failed and dead-letter files are terminal;
moving a failed input back into `in/` re-submits it (idempotently if its id and content already
exist on the Bus; otherwise it is delivered or rejected again according to the current Bus state
and token).

**Receipt (`done/<final name>.receipt.json`)** — metadata only, no token, no body:

```json
{
  "ok": true,
  "status": "stored",
  "id": "cmd-1",
  "seq": 1,
  "thread": "cmd-1",
  "kind": "command",
  "httpStatus": 200,
  "conversation": "local",
  "file": "cmd-1.json",
  "derived_id": false,
  "processed_at": "2026-12-19T03:00:00.000Z"
}
```

`file` is the original input name (it can differ from the final name after a collision suffix);
`derived_id` says whether `id` was derived. There is no `created` flag: a Bus `200` is identical
for a new message and an idempotent replay (compare `seq`/`id` and the audit log if you need to
know which happened).

**Error summary (`failed/<final name>.error.json`)** — metadata only, no token, no body:

```json
{
  "ok": false,
  "status": "failed",
  "httpStatus": 403,
  "error": { "code": "forbidden_kind", "message": "This principal may not send this kind of message." },
  "id": "status-1",
  "derived_id": false,
  "conversation": "local",
  "file": "status-1.json",
  "processed_at": "2026-12-19T03:00:00.000Z"
}
```

For HTTP failures, `error.code`/`error.message` come from a fixed whitelist of Bus error codes
with static messages; an unrecognised error body becomes `http_<status>` with a generic
message. Raw response text is never copied, so a misbehaving server or proxy cannot inject the
request body or token into `failed/`. Local failures use the adapter codes `invalid_json` (bad
UTF-8 / bad JSON / empty file), `invalid_request` (JSON is not an object),
`conversation_mismatch` and `file_too_large`, with no `httpStatus`. `id` is present only when it
is a valid Bus id; `dead_letter` summaries additionally carry `dead_letter_id` and `reason`.

### Outbound: agent replies in `out/`

Each round, after inbound processing, the adapter runs a REST catch-up per conversation:

```text
GET /v1/conversations/<conversation>/messages?after_seq=<out_cursor>&limit=200
```

- Pages are followed (ascending `seq`, up to 200 per page) until a page returns fewer than 200
  items. `after_seq` is always the persisted cursor, never `head_seq`.
- For every item with `from.type === "agent"` (the Bus only stores `status`/`result` for
  agents), the full envelope exactly as returned by the Bus (including `schema_version`, `id`,
  `conversation`, `thread`, `seq`, `from`, `kind`, `payload`, `correlation_id`, `created_at`)
  is written pretty-printed to `out/<seq>-<safe id>.json` via atomic temp-file + rename. Human
  messages are never exported; they only advance the cursor.
- `<safe id>` is the message id with every character outside `[A-Za-z0-9._-]` replaced by `_`.
  If anything was replaced, or the id is longer than 64 characters, is a Windows reserved device
  name (`CON`, `PRN`, `AUX`, `NUL`, `COM1`…`LPT9`) or ends in a dot or space, the sanitized id is
  truncated and suffixed with `-<first 8 hex of sha256(id)>`. Examples: `status-1` →
  `2-status-1.json`; `res:1@node` → `3-res_1_node-<hash>.json`; `CON` → `2-CON-<hash>.json`.
  The original id stays unchanged inside the JSON. The `<seq>-` prefix keeps names unique and
  ordered even if two ids sanitize identically.
- The cursor (`out_cursor`, the highest message `seq` processed) is persisted to
  `<root>/<conversation>/state.json` **only after every agent file of the page was written**.
  If the adapter crashes after writing some files but before persisting, the next round re-reads
  the same page and rewrites the same deterministic file names with identical bytes; files are
  never duplicated and no message is skipped. Outbound errors (network, non-200 GET, unreadable
  response, write failure) leave the cursor where it was; the page is retried next round.
- `out/` is a delivery spool: consumers may read, move or delete files there. Deleting an `out/`
  file after the cursor has advanced does **not** regenerate it. To rebuild the directory from
  the Bus's retained message history, reset `out_cursor` to `0` (see below); the same names are
  rewritten atomically, so a rebuild does not create duplicates.
- Inbound and outbound are independent: an inbox that ran before any agent message existed still
  persists the cursor past the human messages, and later agent replies are exported on the next
  round. The first run without a state file starts at cursor `0`, i.e. it exports **all
  retained agent messages** of that conversation. Position the cursor deliberately (write a
  valid `state.json` with the desired `out_cursor`, or start from a fresh conversation
  directory) if you only want new replies. Worker events and approvals are never exported.

**State file (`<root>/<conversation>/state.json`)** — adapter-owned, written atomically:

```json
{ "schema_version": 1, "conversation": "local", "out_cursor": 3, "updated_at": "2026-12-19T03:00:00.000Z" }
```

- Missing file = cursor `0`. It is written only when there is a cursor to persist (an empty
  conversation leaves no file).
- A file that is not valid JSON, has a different `schema_version`/`conversation`, or a negative
  or non-integer `out_cursor` is reported as outbound error `state_invalid` (exit 1 with
  `--once`); inbound processing still runs. The file is left untouched for the operator.
- If the cursor is greater than the Bus's `head_seq` for the conversation (edited state, state
  copied from another database, or the Bus DB restored to an older backup), outbound reports
  `cursor_ahead` (exit 1) instead of silently skipping replies up to the cursor.
- Reset/rebuild: stop the adapter, set `out_cursor` to `0` in `state.json` (or delete it) and run
  again. Keep the same `conversation` value. Never point one state file at a different
  conversation or database. The next round exports all retained agent messages from seq 1,
  atomically replacing the same-named files in `out/`.
- There is no file locking between adapters: run **one** adapter process per root (or at least
  per conversation). Two concurrent adapters could both write the same files or race on inbound
  moves; Bus idempotency still prevents duplicate messages for unchanged inputs, but `out/` and
  `state.json` are last-writer-wins.

### Security notes

- **Trust the local filesystem only.** The spool root is as sensitive as the Bus database: any
  local user/process that can write `in/` can submit messages as the token's principal (subject
  only to Bus validation/DLP), and anyone who can read `out/`, `done/` or `failed/` can read
  message bodies. Restrict the root (POSIX `chmod 700` on directories and `600` on files, or
  NTFS ACLs via `icacls`), keep it on a local disk, and **do not share a root across trust
  boundaries** (multi-user hosts, network shares, sync folders).
- **No encryption, no signing, no per-file authentication.** Files are plaintext JSON in and
  out; integrity comes only from filesystem permissions and the Bus being the authority for what
  was actually stored. The adapter never creates or validates signatures on input files.
- **Token handling:** pass `--token-file` (or `LOCAL_SESSION_BUS_TOKEN_FILE`), never a token on
  the command line (process lists/shell history). The adapter reads the file once at startup,
  keeps the token in memory, sends it only in the `Authorization` header, and never writes it to
  receipts, error summaries, state, stdout or stderr. The token's principal decides the role: a
  human token can only deliver `command`s; an agent token can only deliver `status`/`result`
  into existing threads. `--principal-kind` changes nothing.
- **Metadata exposure:** receipts, error summaries, state and the stdout round summary contain
  ids, seqs, kinds, file names, counts and stable error codes — not bodies or tokens. File names
  in `in/`/`done/`/`failed/` and `out/<seq>-<safe id>.json` are visible to anyone who can list
  the directory, so do not put secrets in file names.
- **DLP** is the Bus's minimal write-time credential guard (`422 dlp_rejected` → `failed/`); the
  adapter adds none. Failed inputs are kept in `failed/` in plaintext — remove them according to
  your retention policy.

### Limits and non-goals

- Client-side adapter only: no server-side spool, no new Bus endpoints/schema, no subscriptions,
  no worker-event/approval export, no delivery to remote hosts (the Bus is loopback only).
- No automatic retry cap/backoff for transient failures: an input that stays in `in/` is retried
  once per round (`--interval`, default 1 s) indefinitely; an unreachable Bus or wrong URL keeps
  it there untouched. Fix the Bus/token and restart (or run `--once` from cron).
- No partial-file handling: a producer must write a complete JSON file before it is visible as
  `*.json`. Write to a non-`.json` temporary name and rename into place; a file still being
  written when a round lists it may be read partially and moved to `failed/`.
- No dedupe by content across different file names or edited bytes (only the derived id of an
  unchanged file is stable); no replay automation for `failed/` or dead letters; no outbound
  acknowledgment to the Bus (deleting out files does not affect Bus state).
- No file locking / leader election across multiple adapter instances; no Windows service
  integration (run under a process manager or scheduled `--once`).
- `state.json` is tied to the Bus database and conversation; it is not part of Bus backups, and
  Bus backups/restores do not include the spool. After restoring the Bus DB to an older
  snapshot, expect `cursor_ahead` or missing/duplicated export semantics — reset the cursor to
  `0` to rebuild `out/` from the restored history.
- Input size cap 1 MiB (files above → `failed/file_too_large`); Bus limits (text 16384 UTF-16
  code units, body 64 KiB, id patterns) still apply. Each round performs at least one GET per
  conversation even when `in/` is empty; keep `--interval` reasonable.

## Web console (`/console`)

The bus serves a lightweight browser console at `/console` (HTML) and `/console/app.js` (JS),
same-origin only (no CORS). No external CDNs, fonts, or third-party resources are loaded.

### Security

- **CSP:** `default-src 'self'; connect-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'`.
- Security headers: `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Cache-Control: no-store`.
- **No TLS** — the bus listens on loopback only (`127.0.0.1`); the token never leaves the machine.
- **Token stored in `sessionStorage` only**, not in URL, query string, or `localStorage`. Cleared when the tab closes.
- **All dynamic output uses `textContent`** (not `innerHTML`) to prevent XSS from message text.
- The console HTML contains no embedded data; it is a static shell.
- No auth is required to load the HTML/JS shell, but every API call from the console requires a
  bearer token entered by the user.
- The console is **not** a general-purpose IM client: it is a local diagnostic tool for the bus
  operator. Assumes the user already has a valid token.

### Features

- Enter bearer token in the top bar; restored from `sessionStorage` on refresh.
- Left panel: conversation list from `GET /v1/conversations`.
- Main area (tab-based): messages (with send form), worker events, approvals (with approve/reject/cancel buttons), dead letters (with replay).
- Paginated "Load More" for each view.
- All API errors display safe text messages; no stack traces or tokens are echoed.

Open `http://127.0.0.1:<port>/console` in a browser on the same machine after starting the bus.

## Integration notes for the `localsession` Source/Channel (S1-05)

- Start a real bus process with a temporary port (`--port 0`), temp DB, temp principals file,
  and `--port-file`; wait for the port-file with your child's `pid` (or the stdout listening
  line). Use `http://127.0.0.1:<port>` as `busUrl`.
- `channel.send`: `POST /v1/messages` with `Authorization: Bearer <agent token from tokenFile>`,
  `Content-Type: application/json`, body
  `{id: message.id, conversation, thread, kind, payload: {text: message.text}, correlation_id?}`
  and **no** `from`. Map acknowledgement/notice → `status`, reply → `result`.
  - `200` → verify the response `id` equals `message.id` (and has an integer `seq`), return `'sent'`
    (also for an idempotent replay).
  - `404`/`410` → return `'gone'` (Bus uses `404` with `conversation_not_found` or `thread_not_found`).
  - Any other non-200 (including `400`, `401`, `403`, `409`, `413`, `415`, `422`, `5xx`),
    network errors, or timeouts → throw so the Outbox retries/backs off. Do not treat those as `gone`.
- Watch loop: `GET /v1/conversations/<encodeURIComponent(conversation)>/messages?after_seq=<cursor>&limit=<n>`
  with `Authorization: Bearer <agent token from tokenFile>`; only consume messages with
  `from.type === 'human'` and `kind === 'command'`; advance the cursor only after each
  message is handled successfully. `next_seq` is the next `after_seq` (see pagination recipe).
- WS: connect to `ws://127.0.0.1:<port>/v1/ws` with the `Authorization` header; treat
  `{"type":"wake",...}` only as a hint to run the REST catch-up; on every (re)connect run
  the REST catch-up first; also poll on `pollSeconds` as a fallback. The server sends pings;
  the client library should answer them automatically. Tokens are never put in URLs.
- S1 replay debt: a fresh Source cursor of `0` replays the conversation's existing history.
  With Bus v2 a Source can instead position itself at the latest message: read
  `GET /v1/conversations/{id}/messages?after_seq=0&limit=1` and take `head_seq` as the
  baseline cursor (no replay); the response also remains compatible if `head_seq` is absent.
- `threadContext` may pass `thread=<trigger thread>` to `GET …/messages` to get only that
  thread's messages (the `head_seq` field is conversation-wide regardless of `thread`).

## Integration notes for S2 consumers (worker events, SSE, dead letters)

- **Worker-event producer (`POST /v1/worker-events`):** use the agent token; send
  `{id, conversation, thread, type, payload, correlation_id?}` with a stable `id` per logical
  event (retry-safe only while the event is retained by the TTL). `thread` must already exist
  as a message thread. A `200` event object carries the global `seq` to remember. A `422`
  (DLP), `404` (thread/conversation), `413`/`400` are permanent for that body; retry only
  transport/5xx. Worker events never wake WS clients and never occupy a message `seq`.
- **SSE consumer (`GET /v1/events`):** use the `Authorization` header; remember the highest
  `worker_event` `id`/`seq` you processed and send it as `Last-Event-ID` on reconnect (or
  `after_event=`). With **no** cursor the stream is live-only, so pass a cursor if you need
  the retained backlog. Handle frames by `event:` (`worker_event`, `resync_required`) and
  ignore comment heartbeats. On `resync_required` (`data.oldest_event` is a number or null,
  informational only) the gap decision was cursor-based; rebuild/catch up through
  `GET /v1/conversations/{id}/events?after_event=…` (or your own state) — that stream will
  not replay the retained gap. Use periodic polling as a fallback and honor its
  `resync_required` boolean and `last_event` (server-computed with the same cursor-continuity
  rule); do not infer a gap from `oldest_event` alone. SSE is not durable storage and a slow
  stream can be dropped (reconnect with the last `id`). Capacity exhaustion is a JSON
  `503 too_many_sse_connections`; retry later.
- **Dead letters:** treat `202 {dead_letter}` from `POST /v1/messages` as "captured for human
  review", not as a delivered message/wake. Operators list with `GET /v1/dead-letters` and
  replay known kinds via the human-only `POST /v1/dead-letters/{dead_letter_id}/replay`
  (response is a normal message envelope; a successful replay wakes WS clients). In S2 a
  row produced through the public API keeps `kind_not_replayable` until a future bus version
  knows its kind. A dead letter reserves its `(conversation, id)` in both directions: normal
  `POST /v1/messages` writes with that id get `409 id_conflict` (even after replay; only the
  replay endpoint is exempt), and unknown-kind captures conflict with an existing message id.
  Do not put secrets in dead-letter text: DLP still applies before capture.
- **Legacy `localsession` Source/Channel:** unchanged for `command`/`status`/`result`; the
  extra `schema_version`/`head_seq` fields are additive. `channel.send` still checks status
  `200` + returned `id`/`seq`; a `202` would only occur for an unknown kind (the channel
  only sends known kinds) and is not a successful message send.

## Integration notes for S3 consumers (approval queue)

- **Requesting agent (`POST /v1/approvals`):** use the agent token and an existing
  message thread (`thread` must already exist in `conversation`). Use a stable `id` per
  logical approval request: a retry with identical content (requester + id +
  conversation/thread/summary/canonical action/correlation_id) returns `200` with the
  existing approval in its **current** state; `ttl_seconds` differences are ignored on
  replay. A `409 approval_id_conflict` means the id is already used with different content
  or by another agent principal — do not retry with changed content under the same id. DLP
  (`422`), size (`413 approval_payload_too_large`), summary/action/TTL validation (`400`)
  and unknown thread (`404`) are permanent for that request. An approval never consumes a
  message `seq`, never wakes WS clients and never appears on SSE; poll `GET
  /v1/approvals/{id}` (or the list) to observe the outcome.
- **Humans / UI:** `GET /v1/approvals?status=pending&after=<approval_no>&limit=<n>` is
  ordered by `approval_no`; `next` is the next `after` cursor (last item's number or the
  same `after` when empty). `GET /v1/approvals/{id}` and all list/decide/cancel calls lazily
  expire due pending approvals first, so a returned status is always current as of that
  call. Show `version` and reload on a `409` to detect a stale view.
- **Deciding:** `POST /v1/approvals/{id}/decide` with `{decision:'approved'|'rejected',
  note?}` is human-only (`403 forbidden_role` for agents). `200` means the approval is in
  the returned terminal state with `version` incremented by 1 and `decided_by` = your
  principal id. Retrying the same decision with the same human/note returns `200` with the
  stored object (safe retry). `409 approval_expired` means the approval is (now) expired —
  it cannot be decided; `409 approval_not_pending` means another decision/cancel won or the
  note/human differs from the recorded decision. `409`/`403`/`422`/`400` responses are
  definitive for that request; never retry a different decision under the same id in a
  loop.
- **Cancelling:** `POST /v1/approvals/{id}/cancel` with an optional `{reason?}` body (it may
  be omitted entirely) is allowed for any human or the requesting agent only; other agents
  get `403 forbidden_role`. Repeating the cancel as the same actor returns `200` with the
  original cancelled object (original reason/timestamp/version); any other terminal state
  or a different actor gets `409 approval_not_pending`.
- **Expiry / retries:** `expires_at` is absolute; due approvals become `expired`
  (version + 1, `approval.expired` audit by `system`/`bus`) lazily on the next approval API
  call or via the background sweep (`--approval-sweep-ms`). A `decide` racing expiry gets
  `409 approval_expired`; a `cancel` racing expiry gets `409 approval_not_pending`.
  Terminal approvals never revive, so retrying a stale decision/cancel will not create a
  second transition; use `version` and the returned object as the source of truth.
