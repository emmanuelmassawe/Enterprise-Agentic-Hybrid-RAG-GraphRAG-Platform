# Project implementation and release status

## Current owner decisions

- **Host:** EC2 for Python ingest-worker, graph-api and Neo4j. Oracle and Hugging
  Face are no longer the active target; historical ADRs/config remain for context.
- **Keep:** Cloudflare Workers/Queues/Workflows/R2/KV, Neon, Vercel and Clerk.
- **Now:** code, safety tests, offline packaging, diagrams and runbooks.
- **Later:** deployment. Do not launch instances, mutate live data, dispatch paid
  evaluations, upgrade accounts or request passwords/tokens in chat.

## Completion matrix

“Implemented” means code exists, not that a deployed acceptance gate passed.
Spec phase definitions remain in `agent (1).md` §21; ADR-0022 overrides host choice.

| Phase                         | Implemented / prepared                                                                                   | Still required                                                                                                            |
| ----------------------------- | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| 0 — foundations               | Monorepo, contracts, edge identity/CORS, RLS, policies, CI; EC2 Compose/proxy/package added              | Approved EC2/Tunnel/Access setup and live boundary verification                                                           |
| 1 — ingestion/search/metering | Upload, Workflow, pull worker, PDF stages/checkpoints, vectors/lexical search, usage ledger              | Real synthetic PDF E2E, kill/restart and lost-event runs, measured retrieval comparisons and billing reconciliation       |
| 2 — rerank/graph              | Reranker ports, graph artifacts/rebuild, closed queries/writes, bounded fusion/fallback                  | Measured nDCG gain, warm p95, graph contention/outage/rebuild acceptance                                                  |
| 3 — read-only agent           | Bounded orchestration, guards, owned conversations, verified SSE/JSON, offline evaluator tooling         | Reviewed seeded corpus/baseline, live quality/adversarial/latency/cost report                                             |
| 4 — actions/HITL/console      | Metadata console and GETs; pure risk/hash/evidence validator                                             | Durable proposal/votes/re-auth/Workflow, atomic execution/outbox, safe purge, feedback workflows and action acceptance    |
| 5 — governance/hardening      | Per-run accounting; pure tenant reservation reducer; EC2 resource/network boundaries and restore runbook | Durable tenant budget coordination/wiring, alerts, load/soak/restore drills, offboarding, paid-tier data guard acceptance |
| 6 — optional scale            | No completion claimed                                                                                    | Community summaries, OCR, expanded formats, semantic cache, HA and scale work if requested                                |

**Full project completion is NOT claimed.** Implementing the missing action and
budget integrations requires additional code; those gaps cannot be classified
as “deployment only”. Existing approval/outbox tables are not a complete action
workflow. Gateway still uses `allowAllBudget()`; a dashboard is not a hard cap.

## This delivery

- `infra/ec2/`: explicit profiles for ingestion, edge and schema maintenance;
  no host app ports; internal Neo4j, runtime-only secrets, per-service caps.
- New internal graph readiness uses bounded async query and returns 503 when
  config/catalog/store is unavailable. Graph driver is closed on app shutdown.
  Health remains liveness, not ingestion/retrieval acceptance.
- Default-deny Docker context and tracked-source-only release archive with a
  per-file checksum manifest; source-only manual Actions workflow. No AWS keys,
  owner DB URL, runtime `.env`, private key or DB dump in the artifact.
- Disposable Docker CI checks Python startup, proxy allowlist and missing-auth
  rejection with synthetic config only. Does not start ingest-worker or call
  provider/cloud services. Sandbox without Docker cannot validate that job;
  GitHub Actions result must be reported separately, not inferred.
- Seven [diagram topics](diagrams/README.md): architecture, ingestion,
  retrieval/agent, HITL boundary, budget boundary, logical data, delivery/recovery.

## Ordered implementation backlog before production

1. Design durable approval/vote evidence and real server-side re-auth semantics;
   keep model/client booleans out of authorization. Add atomic execution claims,
   audited outbox, provider idempotency/ambiguous-outcome reconciliation and
   verified multi-store deletion. Prove retries/injection/expiry/tenant isolation.
2. Add tenant-scoped Durable Object persistence/coordinator and wire fail-closed
   reserve-before-dispatch and settlement across paid entrypoints. Test crashes,
   duplicate calls, overlapping requests, retained reservations and rollover.
3. Extend console only after authenticated write/decision APIs exist; no fake
   enabled buttons or stubs labelled complete.
4. With explicit approval, deploy synthetic staging on the eligible EC2 plan;
   validate Tunnel/Access, service JWT, RLS and queue leases. No real customer
   corpus before the threat/retention review.
5. Run approved live evaluations/load/restore/cost reconciliation and archive
   actual reports. Resolve failures, then sign off each phase's acceptance.

## Security review and operational gates

| Risk                   | Current control                                                                            | Required release evidence                                              |
| ---------------------- | ------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------- |
| Cross-tenant access    | RLS, authenticated scope, exact tenant-user mapping, closed Cypher + params, ACL hydration | Migrated DB/SQL multi-session tests plus deployed isolation smoke      |
| Prompt/tool injection  | Bounded read-only tools, scan/quarantine and output guards, no action dispatch             | Reviewed adversarial and benign corpus report                          |
| Duplicate side effect  | Send/delete not connected; primitive hash binding                                          | Durable execution/outbox/reconciliation tests before enabling          |
| Unexpected spend       | Per-run ceilings and usage, explicit ingestion profile                                     | Tenant-wide coordinator plus measured provider/invoice reconciliation  |
| Exposed graph/admin    | No Compose app ports, internal Neo4j, exact nginx routes, Access + JWT                     | Approved security group and deployed hostname negative tests           |
| Credentials in release | Default-deny context, tracked allowlist, no runtime secrets                                | Artifact review, scoped runtime settings and rotation process          |
| Data loss              | Neon/R2 authoritative, graph rebuild path, persistent local graph volume                   | Versioned backup configuration and isolated restore drill with RPO/RTO |
| Downtime/overload      | Bounded resources, retry/checkpoints, explicit degradation                                 | Synthetic restart and load/soak tests; no single-host HA claim         |

## Entry points

- [Architecture and sequence diagrams](diagrams/README.md)
- [EC2 preparation and later rollout/restore runbook](../infra/ec2/README.md)
- [Phase-3 acceptance setup](../evals/staging/README.md)
- [Existing implementation notes](remaining-phases.md)
- [OpenAPI](api/openapi.json)

Test results for each commit belong in the PR/Actions run. Older green CI or a
provider preview build is not evidence that new changes, live services or phase
acceptance have passed.
