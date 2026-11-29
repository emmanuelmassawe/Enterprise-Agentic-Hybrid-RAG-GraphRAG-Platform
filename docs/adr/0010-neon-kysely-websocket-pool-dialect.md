# ADR-0010: Neon access from Workers — hand-written Kysely dialect over the WebSocket pool

- Status: Accepted
- Date: 2026-11-29
- Relates to: agent.md §6.1, §12.3 (RLS), §17 rule 1 (ports/adapters), §3.2 (Neon)

## Context

The api Worker and the Ingestion Workflow both talk to Neon, and **every**
tenant-scoped statement must run inside a transaction that first executes
`SET LOCAL app.tenant_id = $1` so Postgres row-level security can enforce
isolation in the database rather than in application code (§12.3). That needs
three things from a driver:

1. **Interactive transactions** (`BEGIN … SET LOCAL … statements … COMMIT`) on
   one session, because `SET LOCAL` only lives for the transaction.
2. **Sessions**, i.e. a stable connection rather than a stateless HTTP request.
3. Works inside the **Workers runtime** (no Node `net`/`tls`, no `pg` package).

Candidates examined (versions pinned from the npm registry on 2026-11-29):

| Option | Verdict |
| --- | --- |
| `neon()` HTTP driver from `@neondatabase/serverless@1.2.2` | Rejected: each query is an independent HTTPS request. No session, so `SET LOCAL` cannot survive to the next statement. |
| `kysely-neon@3.0.0` (`NeonDialect`) | Rejected: wraps the HTTP driver; its `NeonDriver.beginTransaction` **throws**, so Kysely transactions are unavailable. Exactly the capability RLS needs. |
| `pg` / `postgres.js` over TCP | Rejected: Workers has no raw TCP sockets for Postgres; `cloudflare:sockets` is `connect()`-only and neither library supports it. |
| `@neondatabase/serverless` **`Pool`** (WebSocket) + a hand-written Kysely `Dialect` | **Chosen.** `Pool.connect()` returns a `PoolClient` with real `BEGIN`/`COMMIT`/`ROLLBACK` and per-session `SET LOCAL`. The library sets `NeonConfig.webSocketConstructor`, and Workers has a global `WebSocket`. |

## Decision

1. Implement `NeonPoolDialect` in `apps/api/src/adapters/neon/dialect.ts`:
   a Kysely `Dialect`/`Driver`/`DatabaseConnection` triple over
   `new Pool({ connectionString, max: 3 })`.
2. Transactions are driven with **raw** `BEGIN` / `COMMIT` / `ROLLBACK`
   statements through `PoolConnection.exec()`, because Kysely's
   `beginTransaction` hook is the only place a session-scoped `SET LOCAL` can
   be issued before the caller's statements run.
3. `withTenant()` / `withTenantReadOnly()` (`adapters/neon/tenant.ts`) are the
   **only** way module code reaches the database. They assert the tenant id is
   a UUID, open the transaction, `SET LOCAL app.tenant_id`, run the callback
   and commit/rollback. A store obtained from `forTenant(scope)` cannot issue
   an unscoped statement.
4. Read-only paths use `BEGIN READ ONLY` so a replica can serve them later
   without a code change.
5. Pool size is 3 per isolate: Workers isolates are numerous and short-lived,
   and Neon Free allows a small number of concurrent connections. This is a
   deliberate ceiling, not a tuning knob to raise under load (§14.7).
6. Streaming (`streamQuery`) is **not supported** and throws: no v1 code path
   streams a result set, and a fake capability would be worse than an explicit
   error (§17 anti-patterns).
7. The database **type** (`adapters/neon/schema.ts`) is hand-written, not
   introspected at build time: `dbmate` migrations are the source of truth and
   an integration test asserts the two agree (Phase 1 acceptance).
   Postgres types with no TS analogue are mapped deliberately —
   `bigint`/`numeric` → `string`, `halfvec`/`tsvector` → `string` (cast in SQL).

## Consequences

**Positive**

- RLS is enforced by Postgres on every statement; a missing `WHERE tenant_id`
  in application code cannot leak another tenant's rows (§12.3 defense in depth).
- Kysely gives typed, composable queries without an ORM's runtime magic, and
  the dialect is ~120 lines we fully control.
- One dependency (`@neondatabase/serverless`) instead of two; no reliance on a
  third-party dialect whose transaction support is absent.

**Negative**

- We own driver code: connection lifecycle, error mapping and transaction
  semantics are ours to test. Mitigated by the integration suite that runs
  against a real `pgvector` Postgres in CI.
- WebSocket pooling has slightly higher first-query latency than the HTTP
  driver; §15.4's `POST /v1/warmup` exists precisely to absorb that on console
  open, and it is **not** a keep-alive cron (which would burn CU-hours).

**Risks / follow-ups**

- If `kysely-neon` later ships interactive transactions, this dialect can be
  replaced without touching modules — that is the point of the port boundary.
- `max: 3` must be revisited if a Durable-Object-based connection broker is
  introduced (§13.2 mentions DO leases for quota, not connections).
