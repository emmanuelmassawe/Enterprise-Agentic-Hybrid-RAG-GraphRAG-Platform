# Enterprise Agentic Hybrid RAG + GraphRAG Platform

Multi-tenant enterprise Q&A / document-intelligence platform: parse → chunk →
embed → index (vector + BM25 in Neon) → extract a knowledge graph (Neo4j) →
agent answers with citations, abstention, guardrails, and human-in-the-loop
approvals.

Spec: [`agent (1).md`](agent%20(1).md) (v1.3). Decisions: [`docs/adr/`](docs/adr/README.md).

## Hosting target update

The owner has selected **Hugging Face Docker Spaces instead of Oracle** for
Python compute. This migration is not deployed: the existing psycopg/Bolt
transports need Spaces-compatible networking, and graph persistence/lifecycle
need validation. See [ADR-0021](docs/adr/0021-hugging-face-spaces-hosting-target.md).
Neon, R2, Cloudflare and Vercel remain unchanged. No paid upgrade is authorized.

## Architecture (agent.md §4; existing VM-oriented implementation)

```
Browser (Vercel static console)
   │  JWT
   ▼
Cloudflare: gateway Worker (public) ──service binding──▶ api Worker (private)
   │ rate limit · plan · budget · kill switch · CORS        │ Zod · RLS · budgets
   ▼                                                        ▼
Cloudflare AI Gateway ─▶ Workers AI / Gemini      Neon Postgres (pgvector+tsvector)
                                                  R2 (documents, artifacts)
                                                  Oracle VM (Tunnel→nginx→graph-api,
                                                             ingest-worker, Neo4j)
```

- **Neo4j is a rebuildable projection** of `extraction.jsonl` in R2 — Neon+R2
  are the source of truth.
- Python (`services/ingest-graph`) is the only Neo4j client; one codebase,
  two processes (ADR-0006).
- Policies are data: `policies/*.yaml`, validated by JSON Schema in CI.

## Repo layout

| Path | Contents |
| --- | --- |
| `apps/gateway` | Public Cloudflare Worker (Hono): auth, rate limit, plan, kill switch |
| `apps/api` | Private Worker: business logic, Zod, tenant context |
| `apps/web` | Staging Clerk login, smoke tests and manual read-only tenant console |
| `services/ingest-graph` | Python: `graph-api` + `ingest-worker` (FastAPI, uv-ready) |
| `packages/contracts` | Zod schemas → generated OpenAPI (ADR-0003) |
| `packages/config` | Typed env + policy loader/validator |
| `packages/auth` | AuthProvider port, Clerk adapter, dev provider, gateway marker |
| `packages/observability` | Structured JSON logger |
| `policies/` | plans, hitl, retrieval, guardrails, prices, email (+ schemas) |
| `db/migrations` | Neon baseline schema + RLS |
| `graph/` | Neo4j schema + closed Cypher catalog (tenant-linted in CI) |
| `infra/oracle` | compose, nginx, tunnel config, bootstrap |
| `evals/` | golden datasets (Phase 1+) |
| `docs/adr`, `docs/api` | decisions, generated OpenAPI |

## Develop

```sh
make install        # pnpm install
make build          # turbo build
make test           # vitest everywhere + pytest for the Python service
make ci             # full local gate (mirrors .github/workflows/ci.yml)
make dev            # wrangler dev for gateway+api
make dev-web        # Vite staging smoke-test UI (public config required)
make oracle-up      # docker compose stack (needs Docker)
```

## Phases (agent.md §21)

Foundations, ingestion, hybrid retrieval and agent code are implemented with
separate acceptance gates; deployed health checks are not ingestion or quality
acceptance. Phase 4 now has a read-only tenant console and HITL validation
primitives, **not executable human-approved actions**. Phase 5 has pure budget
reservation primitives, **not durable production budget enforcement**; the gateway
still uses `allowAllBudget()`. Oracle is replaced as the hosting target by
Hugging Face Spaces; migration implementation is pending (ADR-0021).

See [remaining phases and evidence](docs/remaining-phases.md),
[Phase 3](docs/phase-3.md) and the spec acceptance criteria before treating any
phase as complete. Live ingestion, quality/safety/latency, action execution and
operational/cost acceptance remain outstanding.

## Staging deployment

- [Cloudflare Workers staging guide (Kiswahili)](docs/cloudflare-staging.md):
  `workers.dev`, required resources/secrets, current config blockers and
  GitHub Actions deployment order.
- [Staging Actions runbook (Kiswahili)](docs/staging-actions.md): exact Variables/
  Secrets, safe app_user migrations and API→gateway deployment. Staging templates
  require your resource IDs; eval workflows do not deploy the app.
- [Staging login and browser smoke tests (Kiswahili)](docs/staging-web-smoke.md):
  Clerk public key/session claims, static web hosting, exact CORS origin and
  manual authenticated ping/DB warmup; no model calls or tokens displayed.
- [Phase-3 acceptance setup](evals/staging/README.md): run only after deployment,
  identity provisioning and synthetic corpus seeding.

## Security notes

- Secrets live in `.env` (never committed; `.env.example` documents names).
- Logs never contain raw document text, prompts, or PII at INFO.
- Tenant isolation: Postgres RLS + `$tenant_id`-anchored Cypher (CI lint) +
  tenant-scoped cache keys + cross-tenant tests.
