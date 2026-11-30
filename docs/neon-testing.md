# Manual Neon testing with GitHub Actions

This is **not** a production deployment. The workflow applies all migrations,
replaces deterministic synthetic fixtures, and **changes the `app_user` password**.
Use an isolated, disposable Neon testing branch/database that no application or
other CI job is using. Never use a production connection string. The code cannot
infer from a Neon hostname whether its database is production: the human approval
and protected GitHub Environment are essential.

## One-time setup

1. **Rotate any database password that was shared in chat.** Do not reuse it just
   because the database is for testing. Update dependent secrets if necessary.
2. In Neon, create/select a dedicated **testing branch**. In its **Connect** dialog,
   select the database-owner role and turn **connection pooling off**. Copy the
   direct PostgreSQL connection string with `sslmode=require` (or `verify-full`).
   Do not paste it into an issue, chat, source file, workflow YAML or terminal log.
   This runner rejects `-pooler` endpoints because its concurrency checks require
   distinct PostgreSQL sessions. Use the plain connection string, not Markdown,
   a `mailto:` link, or HTML-escaped text.
3. In this GitHub repository, open **Settings → Environments → New environment**.
   Name it **`neon-testing`**. Where the repository plan supports them, configure
   required reviewers, prevent self-review, and restrict deployment branches to
   trusted, reviewed code (normally `main`). If protection features are not
   available, restrict who can edit workflows/run Actions, and use a disposable
   database. Code with access to an environment secret can exfiltrate it.
4. Inside that Environment, add an **environment secret** named
   **`NEON_TEST_DATABASE_URL`** with the newly rotated, direct owner URL.
   No GitHub token or database password needs to be shared in chat. The owner
   must be able to install the schema/extensions and manage the non-bypass
   `app_user` role. If those privileges are missing, the gate fails closed.
5. Publish/review the implementation and merge the workflow onto the repository's
   default branch. GitHub's **Run workflow** button is only available after a
   `workflow_dispatch` definition exists on the default branch. Creating the local
   files alone does not publish or run anything.

## Run

1. Open **Actions → Neon testing (manual) → Run workflow**.
2. Select a trusted branch allowed by the Environment policy.
3. Type **`TESTING_ONLY`** in the confirmation field and start the run.
4. Approve the Environment deployment if a reviewer is configured.
5. Read the job summary. The three reported gates are:
   - migrations, schema contract and tenant-RLS leakage checks;
   - rerun against the **same** database to check migration/fixture idempotency;
   - 13 direct-Neon SQL integration tests for separate non-bypass sessions,
     concurrent same-key admission, cross-conversation concurrency limits,
     user/tenant ownership, atomic completion/rollback, stale-lease fencing,
     bounded completed history, audited deletion, admission/delete races,
     tenant-local retention and simultaneous bounded maintenance sweeps, and failure-degradation metadata.

The job uses a new random application-role password, masks it, and never commits
it. The application pool connects as `app_user`, not as the owner. Owner access
is limited to schema/fixture setup and cleanup. The new tests use randomly scoped
tenants and clean them up when possible; the existing deterministic SQL fixtures
remain. If a job is forcibly stopped, fixtures may remain: discard the test branch
when finished. The workflow serializes its own runs; it cannot exclude outside
clients or unrelated workflows using the same database.

## Logs, failures and limits

- Raw PostgreSQL/Vitest output is deliberately **not** printed or uploaded as an
  artifact: driver errors can contain connection strings or SQL values. The job
  reports only which gate passed or failed. Temporary raw logs are permission-
  restricted and removed when the runner exits normally.
- For diagnosis, reproduce in a private terminal with a dedicated test database
  and inspect locally. Do not paste raw logs until credentials, hostnames and
  sensitive values are removed. A failed gate must not be described as success.
- ANN recall is skipped here (`DB_TEST_SKIP_ANN=1`); the ordinary Docker CI job
  still runs its synthetic filtered-ANN gate. This workflow does not measure
  model quality, Gemini billing, red-team ASR, or streaming latency.
- These tests exercise Neon **PostgreSQL/TCP** sessions and the shared SQL store.
  They do not validate `kysely-neon`'s HTTP transport or a deployed Worker.
- Offline runner-safety checks (mock clients; no network) can be run with:

  ```sh
  python3 -m unittest discover -s scripts/tests -v
  ```

- For a private local run, export the rotated URL securely as `DATABASE_URL`, set
  `NEON_TEST_CONFIRM=TESTING_ONLY`, and run `bash scripts/neon-test.sh` after
  installing pnpm dependencies, building the API's workspace dependencies and
  installing `psql`. Never enable `set -x`. Do not use the old shared password.

A green result is evidence only for the gates actually executed on that run and
commit. The first successful live run and its scope are recorded in
[Phase 3 validation evidence](phase-3.md#live-neon-evidence-and-ci-follow-up); it
does not imply that all other CI gates or Phase 3 acceptance criteria passed.


## Credential-free lifecycle coverage on every PR

The ordinary database CI job also executes the 13 SQL cases against its disposable
PostgreSQL 17 container, as two independent non-bypass `app_user` sessions. It
publishes port 55432 only on `127.0.0.1`. The test entry point accepts that **exact**
fixed synthetic-credential endpoint only with `POSTGRES_TEST_CONFIRM=ISOLATED_CI_ONLY`
and `GITHUB_ACTIONS=true`, and with no Neon confirmation. It cannot be redirected
to an arbitrary database through that exception. This does not weaken the Neon
runner's separate direct-TLS/confirmation checks or give PR jobs Neon secrets.
Four no-network endpoint-guard tests execute in the normal JS suite.

The latest direct-Neon lifecycle evidence, including tested commit and limits,
is recorded in [Phase 3 lifecycle evidence](phase-3.md#lifecycle-and-retention-real-postgresql-and-neon-follow-up).
