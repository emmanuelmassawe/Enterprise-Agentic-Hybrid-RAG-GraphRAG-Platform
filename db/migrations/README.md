# Database migrations

Forward-only, numbered SQL applied with a migration runner (golang-migrate
or dbmate; the runner itself is wired in Phase 1 — ADR pending).

Conventions:
- One transactional migration per logical change.
- Idempotent DDL (`IF NOT EXISTS`) so re-runs are safe.
- **Never** log document content, prompts, or PII from migration scripts.

`0001_baseline.sql` creates the full core schema (agent.md §6.1) with
Postgres RLS enforced per tenant via `current_setting('app.tenant_id')`.
`0002_rls_empty_tenant_context.sql` makes that predicate fail closed when the
setting is empty rather than raising a uuid cast error.

## Apply (local)

```sh
DATABASE_URL=postgres://… scripts/db-migrate.sh   # every file, in order
```

## Apply (Neon, Phase 1+)

The CI job runs migrations against a shadow database first, then against
Neon (`DATABASE_URL` from the environment). See `.github/workflows/ci.yml`.
