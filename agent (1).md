# agent.md — Enterprise Agentic Hybrid RAG + GraphRAG Platform (v1.3)

> **Audience:** the AI coding agent that will build this system.
> **Status:** v1.3, written 2026-11-29. Supersedes v1.0–v1.2. Facts about third-party services were checked on 2026-11-28 (Cloudflare Queues, Workflows-events and Vercel facts on 2026-11-29) and WILL drift; see §0.4.
> If your tool expects `AGENTS.md` or `CLAUDE.md`, copy or symlink this file to that name.

---

## 0. How to use this document

### 0.1 Operating rules for the coding agent

1. Read this whole file before writing code. Work **phase by phase** (§21). Do not build anything from a later phase.
2. Every phase has acceptance criteria. A phase is done only when all are met and CI is green.
3. When this document is silent or ambiguous, choose the simplest option that respects §17 (principles), then record the choice as an ADR in `docs/adr/NNNN-title.md` (context, decision, alternatives, consequences). Do not ask the owner for trivia; do ask for anything listed in §22 marked **BLOCKING**.
4. Do not change a **Locked decision** (§2) without an ADR and explicit owner approval.
5. Never commit secrets. Never log secrets, raw document text, or full prompts at INFO level.
6. Prefer boring, typed, tested code. Small PRs. Conventional Commits.
7. Before using any external API (Gemini model IDs, Cloudflare Workflows / AI Gateway / Workers AI, Neon search extensions, Resend, Clerk, Neo4j images), **verify the current shape against the live official docs** and pin versions. Names and limits in this file are a snapshot.

### 0.2 What changed from v1.1 to v1.3

- **Search**: vector + **BM25** (lexical) + **reranking** is now the core retrieval path (§8), behind swappable ports.
- **Edge security**: a dedicated **gateway Worker** (API gateway) in front of a private `api` Worker, **Cloudflare AI Gateway** for LLM calls, and **nginx** as the reverse proxy in front of the Python service on Oracle (§5).
- **Guardrails**: layered, tiered, policy-as-data (§10).
- **Human-in-the-loop**: risk-tiered approval framework + answer review queue (§9.5).
- **Cost engineering** (§14) and **latency engineering** (§15) are first-class sections with budgets and metering.
- **New repository structure** (§18) organized by layers and policy-as-data.
- **v1.2 topology**: **no L7 load balancer in v1**; a **modular monolith** (not microservices); the Python code ships as **one codebase, two processes** (`graph-api` for low-latency graph reads, `ingest-worker` for heavy ingestion) so ingestion can never starve query-time graph retrieval (§4.6, ADR-0004/0006).
- **v1.2 queues**: **Cloudflare Queues** for buffering, backpressure and batched writes (`ingest-jobs`, `events`, `webhooks`); **Workflows** stay the orchestrator for long-running and human-approval flows (§4.6, §7.1, ADR-0007). The Workflow **polling loop from v1.1 is removed**.
- **v1.3 frontend**: `apps/web` is hosted on **Vercel**; the browser calls the Cloudflare gateway **directly** (no API/SSE proxying through Vercel); strict CORS and CSP; **Vercel Pro before real customers** (§4.7, §14.8, §20.5, ADR-0009).

### 0.3 Vocabulary

- **Tenant**: one customer organization. Hard isolation boundary.
- **Chunk**: retrievable unit of document text (source of truth lives in Neon).
- **Entity / Relation**: knowledge-graph nodes and edges extracted from chunks (projection lives in Neo4j).
- **Hybrid retrieval**: vector + BM25 + graph channels fused with Reciprocal Rank Fusion (RRF), then reranked.
- **Agent run**: one bounded execution of the agent loop answering one user message.
- **Gateway**: the public edge Worker that authenticates, limits, validates and forwards requests.
- **Port / adapter**: an interface in domain code / its concrete implementation for one vendor.

### 0.4 Staleness warning

Figures below were verified on 2026-11-28 (§24). Free-tier limits change often. Put every limit and price in config (`policies/`, `packages/config`), not in code, and add a CI check that warns when a configured value has not been reviewed for 90 days.

---

## 1. Product summary

An enterprise, multi-tenant question-answering and document-intelligence platform. Users upload **text PDFs**; the system parses, chunks, embeds, indexes (vector + BM25) and extracts a knowledge graph. An **agent** answers questions with citations using hybrid retrieval, reranking and graph retrieval, can run multi-step research, and (with human approval) can ingest/delete documents and send email.

### 1.1 Goals

- Answers are **grounded and cited**; the system says "I don't know" when evidence is insufficient.
- Strict **tenant isolation** and **document-level access control** enforced server-side.
- **Defense in depth**: edge gateway, guardrails on every stage, least privilege, human approval for side effects.
- **Low latency**: p95 time-to-first-token < 3 s with an explicit per-stage budget (§15).
- **Cost-aware by design**: every paid call is metered, budgeted per tenant, and cached where safe (§14).
- **Graceful degradation**: if the graph, reranker, guard model or LLM is slow/unavailable, the system falls back to cheaper/simpler behavior instead of failing.
- **Rebuildable derived data**: the graph can be rebuilt from Neon + R2 without re-calling the LLM.
- Runs on free tiers for dev/MVP, with a clean path to paid tiers (no rewrite).

### 1.2 Non-goals (v1)

- OCR / scanned PDFs (detect and reject with a clear status; see §7).
- Non-PDF formats, web crawling, arbitrary URL ingestion (SSRF risk).
- Free-form LLM-generated Cypher/SQL (Text2Cypher). Forbidden in v1.
- Long-term per-user memory, fine-tuning, voice, mobile apps.
- Multi-language corpora. v1 is **English only** (locked).
- A full end-user product UI. Only a **minimal console** for approvals, review queue and admin is in scope (§9.5, Phase 4). The owner's frontend is hosted on Vercel (§4.7) and consumes the public `/v1` contract; unless the owner says otherwise, the coding agent builds the API and this minimal console, not the product UI.

---

## 2. Locked decisions (from the owner)

| Area | Decision |
|---|---|
| Graph DB | **Neo4j** (self-hosted, Community Edition, Docker) on **Oracle Cloud** VM |
| Oracle VM role | Neo4j **+ ingestion workers** (long-running parsing, extraction, graph build) **+ nginx reverse proxy + cloudflared** |
| Vector + relational DB | **Neon Postgres** with **pgvector** |
| Lexical search | **BM25** inside Neon (adapter chosen by spike, §8.2); never a separate search cluster in v1 |
| Reranking | **Yes**, mandatory stage after fusion (§8.4) |
| Backend/API | **Cloudflare Workers** (TypeScript): public **gateway** Worker + private **api** Worker. Agent orchestration runs in `api` |
| Ingestion/graph service | **Python** on Oracle: one codebase, **two processes**: `graph-api` (FastAPI, query-time graph reads, behind **nginx**) and `ingest-worker` (queue consumer, heavy pipeline) |
| Topology | **Modular monolith** + the minimal process split above. **No microservices split, no L7 load balancer in v1** (ADR-0004, ADR-0006); extraction triggers in §4.6 |
| Async messaging | **Cloudflare Queues** for buffering/backpressure/batched writes; **Workflows** for orchestration and human waits (ADR-0007). No Postgres-as-queue (would poll Neon) |
| Frontend hosting | **Vercel** for `apps/web`. Browser → Cloudflare gateway **directly**; Vercel holds only public config; production needs the Vercel **Pro** plan (ADR-0009) |
| File storage | **Cloudflare R2** |
| Email | **Resend** |
| LLM + embeddings | **Gemini API**, free tier for dev/MVP, **paid before real customer data** |
| LLM gateway | **Cloudflare AI Gateway** in front of Gemini (cache, rate limit, logs, spend limit) |
| Tenancy | **Multi-tenant SaaS** |
| Auth | **Managed auth** (default Clerk behind an `AuthProvider` port; WorkOS/Auth0 swappable) |
| Guardrails | Layered input/retrieval/output/tool guardrails (§10) |
| Human-in-the-loop | Risk-tiered approvals for side effects + answer review queue (§9.5) |
| Agent capabilities | Read-only Q&A, multi-step research, **email via Resend (human approval)**, **ingest/delete documents (human approval for delete)** |
| Corpus | English text PDFs only |

---

## 3. Platform facts and constraints (verified 2026-11-28)

Design around these. Re-verify before relying on them.

### 3.1 Oracle Cloud (Always Free)
- Ampere A1 (Arm64) allowance was reported **reduced from 4 OCPU / 24 GB to 2 OCPU / 12 GB** (InfoQ; effective date reported as 2026-06-15, an Oracle community post cites 2026-08-18). **Design for 2 OCPU / 12 GB total, arm64.** Check your tenancy.
- Always Free tenancies are tied to a **home region** that cannot be changed later. Choose deliberately.
- Idle instances can be reclaimed. Mitigation: upgrade the account to Pay-As-You-Go while staying within Always Free shapes (verify it still costs $0), and keep real workload on it.
- All container images (Neo4j, Python, **nginx**, cloudflared) must be **arm64-compatible**. nginx adds only tens of MB of RAM.

### 3.2 Neon (Free plan)
- 100 projects, 10 branches/project, **100 CU-hours/project/month**, **1 GB storage per project** (20 GB account total), autoscale up to 2 CU, **scale-to-zero after 5 min idle (cannot be disabled)**, cold start of a few hundred ms.
- Hitting the monthly CU-hour cap suspends compute until the next period; hitting the storage cap makes growing writes fail.
- Do **not** poll Neon from a loop: constant polling would burn CU-hours. Push-based triggers only (§7.1).
- pgvector: `vector` HNSW index limit is **2000 dims**; `halfvec` HNSW limit is **4000 dims**. `hnsw.iterative_scan` exists in pgvector ≥ 0.8 (use it for filtered ANN).
- **BM25 on Neon**: the older `pg_search` (ParadeDB) extension is **deprecated on Neon**; the replacement is **Lakebase Search**. Its `lakebase_text` extension adds a `lakebase_bm25` index type (Postgres 16+, queried with the `<@>` operator and `to_bm25query(...)`; **lower score = more relevant**), keeps existing `tsvector` columns/operators, and supports a `prefilter` option for strict filters. Caveats from the docs: create the index **after** bulk load and `VACUUM` after large loads; BM25 stats are not MVCC-versioned; the first query after scale-to-zero is slower. **Whether it is enabled on the Free plan is not stated** → verify in the Phase 1 spike (§8.2). A separate open-source option, `pg_textsearch` (BM25 for Postgres), exists but Neon support is unverified; do not assume it.
- Neon also offers `lakebase_vector` (a superset of pgvector). v1 stays on **pgvector** (owner decision); revisit only via ADR.

### 3.3 Cloudflare Workers
- **Free**: 10 ms CPU/request, 50 subrequests/request. **Paid**: CPU configurable up to 5 min (default 30 s), 10,000 subrequests/request (up to 10M configurable). Time spent waiting on network I/O does not count as CPU.
- An agent loop makes many subrequests (LLM, Neon, graph service, reranker). **Production requires Workers Paid.** On Free, cap the loop at a very small step count.
- Workers cannot use the Neo4j **Bolt** driver in practice. The **Python code (`graph-api` + `ingest-worker`) is the only Neo4j client** (§4.4). Neo4j's HTTP **Query API** is the fallback if a Worker ever must talk to Neo4j directly.
- **Workflows** (durable multi-step execution, retries, sleep, wait-for-event) is available on Free and Paid. Use it for ingestion orchestration and human-approval flows. Verify the current API.
- **Durable Objects**: available on Free **only with the SQLite backend** (free: 100k requests/day, 5M rows read/day, 100k rows written/day, 5 GB stored). Paid plan: usage-based beyond included amounts. Use for per-tenant budgets/rate counters (strong consistency, single-threaded per object).
- **Service bindings** let one Worker call another without a public network hop; a Worker with no routes and `workers_dev=false` is not publicly reachable. This is the basis of the gateway/api split (§5.1).
- Workers **Rate Limiting binding**: simple per-key counters, but counts are local to a Cloudflare location → treat as coarse abuse protection, not as billing-grade enforcement. Verify config syntax.
- **Cloudflare Queues** (verified 2026-11-29): **available on Workers Free** (10,000 operations/day, retention fixed at **24 h**) and Paid (1M operations/month included, then $0.40 per million; retention 4 days default, up to 14). **Each 64 KB written, read or deleted = 1 operation; a delivered message ≈ 3 operations** (write+read+delete); retries and DLQ writes add operations. Limits: message ≤ 128 KB, consumer batch ≤ 100, 5,000 msgs/s per queue, 25 GB backlog, ≤ 100 retries, `delaySeconds` ≤ 24 h. Delivery is **at-least-once** (design idempotent consumers; do not rely on ordering). **Push consumers** are Workers (`queue()` handler, wall time 15 min). **HTTP pull consumers** (what Oracle uses): `POST /accounts/{id}/queues/{queue_id}/messages/pull` and `.../messages/ack` with an API token holding `queues_read` + `queues_write`; **short polling** (empty response returns immediately), default batch 5 (max 100), **visibility timeout default 30 s, max 12 h**; the docs do not say a lease can be extended, and do not say whether pull consumers get a dead-letter queue → **treat both as unverified** (verify in the Phase 1 spike; design below does not depend on them). Whether empty pulls count as billable operations is not stated → verify and use adaptive polling.
- **Workflow events** (verified 2026-11-29): an external system can send an event to a running instance via the **REST API Events endpoint** (or `instance.sendEvent` from a Worker); the `type` must match the `step.waitForEvent` type (≤ 100 chars; letters, digits, `-`, `_` only, **no dots**); an event sent before the instance reaches `waitForEvent` is **buffered**; `waitForEvent` timeout is configurable (1 s – 365 d, default 24 h) and throws on expiry (wrap in `try/catch`).

### 3.4 Cloudflare Workers AI and AI Gateway
- **Workers AI free allocation**: 10,000 Neurons/day on Workers Free (no paid usage on Free); on Workers Paid, $0.011 per 1,000 Neurons above the free allocation.
- **Reranker `@cf/baai/bge-reranker-base`**: $0.003 per million input tokens (≈ 283 Neurons per million input tokens). Input: `{ query, contexts: [{text}], top_k }`; response entries reference contexts **by array index**; scores can be mapped to [0,1] with a sigmoid. The model page does not state a context-length limit → **verify the per-pair token limit; BGE rerankers typically cap near 512 tokens, so rerank a ≤ 400-token "rerank view" of each chunk, not the full text.**
- **Guard model `@cf/meta/llama-guard-3-8b`**: $0.484 per million input tokens and $0.030 per million output tokens (≈ 44,003 and 2,730 Neurons per million). At that rate **10,000 free Neurons covers only ~227 guard calls/day at ~1k tokens each**, so it must be applied selectively (§10.3), not on every request.
- **AI Gateway** features (docs): response caching with TTL, rate limiting (sliding/fixed windows), **guardrails** (prompt and response moderation), request/response logging with retention, **cost tracking and Spend Limits** (block when a dollar budget is exceeded), **DLP** scanning for PII, dynamic-routing fallbacks. **Google AI Studio (Gemini) is a supported provider.** Free-plan limits are not stated → verify. Use a **custom cache key that includes `tenant_id`** (verify the header name) so identical prompts never share cache across tenants.

### 3.5 Gemini API
- Free-tier prompts/responses **may be used to improve Google products**; paid-tier ones are not. Therefore **no real customer data on the free tier**. Enforce in code (§13.3).
- Rate limits are **per project (not per API key)**, vary per model, and are low on the free tier (RPM/TPM/RPD; embeddings had ~1,000 requests/day in the snapshots seen). Check AI Studio for your project's actual numbers.
- Model names rotate quickly (the docs on 2026-11-28 list a 3.x family of stable Flash and Flash-Lite models, plus a second-generation embedding model). **Never hard-code model IDs**; read them from config and verify against the live models page.
- `gemini-embedding-001`-style models support Matryoshka truncation (e.g. 3072 → 1536 → 768). Truncated vectors must be **L2-normalized** by you.

### 3.6 R2, Resend
- R2 is S3-compatible (use presigned URLs). Worker request bodies and Worker memory are limited (128 MB), so **never buffer uploads in a Worker**.
- Resend: use idempotency keys on send and verify webhook signatures.

---

## 4. Architecture

### 4.1 Layered view

```
L0  Client            Browser / API consumers / `apps/web` UI served from Vercel (static assets + CDN)
L1  Edge              Cloudflare DNS, TLS, WAF, bot/DDoS protection, Access (for internal hostnames)
L2  Gateway           apps/gateway (Worker): authN, quotas, rate limits, validation, kill switch
L3  Application       apps/api (Worker, private): routes, retrieval, rerank, agent, guardrails, workflows
L4  LLM plane         Cloudflare AI Gateway → Gemini ; Workers AI (reranker, guard model)
L5  Data plane        Neon (SoT, vector+BM25) · R2 (files/artifacts) · Neo4j (graph projection)
L6  Compute plane     Oracle VM: cloudflared → nginx → graph-api (reads) ‖ ingest-worker (queue consumer) → Neo4j
```

### 4.2 Context diagram

```
 Browser/API ──HTTPS──▶ Cloudflare edge (WAF, TLS, bot, DDoS)
                              │
                              ▼
                   ┌────────────────────┐   JWT verify (Clerk JWKS), plan lookup,
                   │ gateway (Worker)   │   rate limit, budget pre-check (DO),
                   │ PUBLIC             │   schema validation, kill switch
                   └─────────┬──────────┘
                             │ service binding (no public route)
                             ▼
 ┌────────────────────────────────────────────────────────────────────┐
 │ api (Worker, PRIVATE)                                              │
 │  routes → modules: documents · retrieval · agent · approvals ·     │
 │  email · billing/metering · guardrails pipeline                    │
 │  Workflows: ingestion · approval · purge   Durable Objects: budgets│
 └──┬────────────┬───────────────┬──────────────┬─────────────┬──────┘
    │ SQL        │ presigned     │ AI Gateway   │ Workers AI  │ Tunnel+Access+JWT
    ▼            ▼               ▼              ▼             ▼
┌─────────┐  ┌────────┐   ┌──────────────┐  ┌──────────┐  ┌───────────────────────────┐
│ Neon    │  │ R2     │   │ Gemini API   │  │ reranker │  │ Oracle VM (arm64, Docker) │
│ vector  │  │ PDFs   │   │ LLM+embed    │  │ guard    │  │  cloudflared              │
│ BM25    │  │ parsed │   └──────────────┘  └──────────┘  │    └▶ nginx (reverse proxy)│
│ RLS,    │  │ extrac │                                   │        ├▶ graph-api→Neo4j │
│ audit   │  └────────┘        Resend ◀── api/Workflow    │        └▶ ingest-worker   │
└─────────┘                                               └───────────────────────────┘
```

Queues (Cloudflare, §4.6): `ingest-jobs` is **pulled** by `ingest-worker` over outbound HTTPS; `events` and `webhooks` are consumed by `api`. Neo4j is reached only by `graph-api` and `ingest-worker`.

### 4.3 Components

| Component | Tech | Owns |
|---|---|---|
| `apps/gateway` | Cloudflare Worker (Hono) | Only public entry. Auth, tenant/plan resolution, rate limits, budget pre-check, validation, header sanitization, CORS, kill switch, request ids |
| `apps/api` | Cloudflare Worker (Hono, Zod), **no public route** | Business logic: retrieval + rerank, agent loop, guardrails, approvals, email, workflows, metering |
| `apps/web` (Phase 4, minimal; the owner's UI may live here too) | Client-side SPA / Next.js app hosted on **Vercel** (§4.7) | Approvals console, review queue, admin/usage views; **no server-side secrets, no business logic** |
| `services/ingest-graph` → process `graph-api` | Python 3.12, FastAPI, asyncio | **Low-latency graph reads** (`/internal/graph/retrieve`) and bounded graph deletes; small RAM, high CPU priority; the only inbound route on Oracle (via nginx) |
| `services/ingest-graph` → process `ingest-worker` | Same codebase and image, queue-consumer entrypoint | **No inbound routes.** Pulls `ingest-jobs`; PDF parsing, chunking, document embeddings, entity/relation extraction, graph writes, `graph_rebuild`; capped CPU/RAM |
| Cloudflare Queues | `ingest-jobs`, `events`, `webhooks` (§4.6) | Buffering, backpressure, batched idempotent writes |
| nginx | nginx (Docker, arm64) | Private reverse proxy in front of `graph-api` only (§5.3) |
| Neon Postgres | pgvector, BM25 index, tsvector | **Source of truth**: tenants, documents, chunks, embeddings, entities, jobs, runs, usage, outbox, approvals, audit |
| Neo4j | Community, Docker | **Derived projection**: graph structure for traversal only |
| R2 | S3 API | Original PDFs, `parsed.md`, `extraction.jsonl`, exports |
| AI Gateway | Cloudflare | Cache/limit/log/spend-limit for Gemini calls |
| Workers AI | Cloudflare | Reranker, guard model |
| Resend | HTTPS API + webhooks | Outbound email |

### 4.4 Ownership and source-of-truth rules (critical)

1. **Neon + R2 are the source of truth. Neo4j is a rebuildable projection.** If Neo4j is lost, rebuild from `extraction.jsonl` (no LLM calls) plus Neon ids. Provide `make rebuild-graph TENANT=...`.
2. **The Python code (`graph-api` and `ingest-worker` processes) is the only Neo4j client.** Neo4j binds to the Docker network only; never exposed publicly or through nginx. Neo4j Community has no RBAC and a single user database, so isolation is enforced in code (§12.3).
3. **Embeddings live only in Neon** (chunks and entities). Neo4j stores ids and structure, not text or vectors.
4. **Authorization is enforced at content hydration in Neon.** Graph, caches and rerankers deal in ids/scores; text is hydrated with `tenant_id` + ACL filters (RLS as defense in depth).
5. **Cache ids, not content.** Retrieval caches store chunk ids and scores only; every hit re-hydrates and re-authorizes, so revoked access or deleted documents can never be served from cache.
6. Each datastore schema has exactly one migration home: `db/migrations/` (Neon) and `graph/schema.cypher` (Neo4j, idempotent, applied by the Python service at startup).
7. **Policy is data**: guardrail rules, HITL tiers, plans, prices and email policy live in versioned `policies/*.yaml`, validated against schemas in CI, loaded at startup. No policy constants in code.

### 4.5 Key flows

**A. Upload and ingest**
1. Client → `POST /v1/documents` (name, size, sha256, content-type) via gateway. API authorizes, creates `documents` + `document_versions` (`pending_upload`), returns presigned R2 PUT (single or multipart).
2. Client uploads directly to R2.
3. Client → `POST /v1/documents/{id}/complete`. API `HEAD`s R2, checks size/etag/sha256 and the `%PDF-` magic bytes, sets `uploaded`, starts an **Ingestion Workflow**.
4. Workflow: sets `ingestion_jobs.status='queued'`, **enqueues** `{kind:'ingest', version_id, tenant_id, workflow_instance_id, request_id}` on `ingest-jobs` (ids only), then `step.waitForEvent('ingest-done', timeout ≈ 2 h)`. `ingest-worker` **pulls** only when it has a free pool slot (natural backpressure), runs the pipeline, then sends `ingest-done` (status + error code) to the instance via the Workflow Events REST API. On timeout the Workflow checks `ingestion_jobs` **once** in Neon (source of truth) before marking `failed` or re-enqueueing (bounded attempts). No polling loop.
5. `ingest-worker` runs the staged pipeline (§7.2), checkpointing `ingestion_jobs.stage`; if the worker dies, the message reappears after the visibility timeout and resumes idempotently from the last checkpoint.
6. On `ready`: flip `document_versions.is_current`, deactivate the previous version's chunks, bump `tenants.corpus_version`.

**B. Ask a question (hot path, see §15 for budgets)**
1. Gateway: verify JWT → resolve tenant/plan → rate limit → budget pre-check → forward.
2. API: input guards (Tier-0, parallel with next steps) → route + query embedding **in parallel** → vector ‖ BM25 ‖ (graph) **in parallel** → RRF fusion → ACL-filtered hydration → **rerank** → grade → synthesize (stream) → output guards → persist run + usage events.
3. Any stage over its time budget degrades per §15.3 rather than failing the request.

**C. Side effect with approval**: agent proposes action → policy engine assigns tier → `approvals` row with immutable payload hash → SSE `approval_required` → human decides in console → Workflow `waitForEvent` resumes → executes **only if payload hash still matches** → audit + usage events (§9.5).

**D. Delete**: `DELETE /v1/documents/{id}` (or agent tool with approval) → soft delete (excluded from retrieval immediately; bump `corpus_version`) → async purge workflow: Neo4j (edges/nodes by `document_id`, GC orphan entities), Neon rows, R2 prefix → audit entry.

### 4.6 Topology decisions: load balancer, microservices, queues

**ADR-0004: no L7 load balancer in v1.**
- Cloudflare already balances and scales the Workers tier at the edge. On Oracle there is one VM and Neo4j Community cannot be clustered, so a balancer would add a hop and attack surface without adding redundancy. An OCI load balancer would also need inbound public exposure, contradicting §5.4 (Tunnel-only). nginx stays the single reverse proxy.
- Revisit for HA in Phase 6: a second VM with `cloudflared` replicas on the same tunnel, or Cloudflare Load Balancing (verify price and features first). The standby graph is **rebuilt from `extraction.jsonl`**, not replicated.

**ADR-0006: modular monolith, not microservices.**
- Deployables in v1: `gateway` Worker, `api` Worker, `web` (static), and the Python codebase run as two processes, `graph-api` and `ingest-worker`. Inside `api`, features are **modules** (§18) behind ports with no network hop between them.
- The Python split is justified because the workloads differ in resource profile (latency-critical reads vs CPU/RAM-heavy ingestion) and in failure isolation: a heavy PDF must never slow a user's graph query on the shared 2 OCPU. Implementation: **same repo, same image, two compose services**, separate limits (`graph-api`: high CPU shares, small RAM; `ingest-worker`: capped CPUs and lower priority).
- **Extraction triggers** (any one, recorded in an ADR before splitting further): scaling needs a process split cannot meet; a module's release cadence or team ownership diverges; a different runtime is required; an SLA demands stronger fault isolation; one module alone hits Worker CPU/subrequest limits.
- Anti-goal: splitting `api` into many Workers (more subrequests, latency, auth surface, free-tier pressure) without one of those triggers.

**ADR-0007: Queues vs Workflows.**

| Need | Tool |
|---|---|
| Long-running, stateful, human waits, stateful retries (ingestion orchestration, approvals, purge, email send) | **Workflows** |
| Buffering, backpressure, fan-in, batched writes, fast webhook acknowledgement | **Queues** |
| The synchronous user request path | neither |

| Queue | Producer | Consumer | Message | Purpose |
|---|---|---|---|---|
| `ingest-jobs` | Ingestion Workflow | `ingest-worker` (HTTP **pull**, outbound only) | ids only; `kind: ingest \| graph_rebuild \| graph_retry` | Durable buffer; the worker pulls only when it has capacity |
| `events` | `api` (**one message per run**, all its events) | `api` push consumer (batch ≤ 100) | usage / guardrail / agent-step events with `event_id` | Batched idempotent inserts into Neon (`ON CONFLICT DO NOTHING`); takes metering off the hot path and replaces best-effort `waitUntil` |
| `webhooks` | `api` after signature verification | `api` push consumer | raw Resend/Clerk event + provider event id | Acknowledge in milliseconds, process idempotently |

Rules:
- Queues are **buffers, not sources of truth**. Authoritative state stays in Neon (`ingestion_jobs`, `usage_events`, `email_outbox`, `approvals`). Free-tier retention is 24 h, so the low-frequency reconciliation cron re-enqueues `queued` jobs older than a threshold.
- Messages carry **ids and metadata only**: never document text, prompts or PII.
- Delivery is **at-least-once**, so every consumer is idempotent (deterministic ids, `ON CONFLICT`, stage checkpoints). Attempts are counted in Neon (`ingestion_jobs.attempts`); after N the job becomes `failed` (dead-letter state lives in Neon). Do **not** rely on a pull-consumer DLQ (unverified, §3.3). Configure a DLQ on the push queues if the Phase 1 spike confirms it.
- **Security-critical writes bypass queues**: `audit_log` for T2/T3 actions and approval state changes are written synchronously in the same transaction.
- Pull worker: adaptive polling (short when busy, backing off to ~15–30 s when idle), batch size = free pool slots, **visibility timeout ≥ max expected job time** (default 30 min) because lease extension is unverified. Its API token is scoped to `queues_read`/`queues_write` and Workflow events only, and lives in the Oracle env file. Optional best-effort nudge: the Workflow may call a tiny wake route to cut idle latency; correctness never depends on it.
- Cost: about 3 operations per message. One `events` message per run means about 3 ops per query, so roughly 3,300 queries/day fit in the free 10,000 ops/day; ingestion adds about 3 ops per job. On Paid, 1M ops/month included covers roughly 330k runs before the $0.40 per million rate applies. Meter queue operations as `usage_events.kind='queue'`.
- Do **not** put a queue on the hot path, on approvals (use Workflow `waitForEvent`), or on Postgres polling.

### 4.7 Frontend hosting on Vercel (ADR-0009)

```
 Browser ──GET──▶ Vercel CDN (app.<domain>): static assets / client app
    │
    └──HTTPS, Authorization: Bearer <JWT>──▶ Cloudflare gateway (api.<domain>) ──▶ api …   (CORS allow-list)
```

Decisions:
- **The browser calls the gateway directly.** Vercel serves the UI only. It does **not** proxy `/v1/*` or SSE: a proxy would add a hop and latency, put long-lived streams on Vercel Functions (duration limits and billing), and create a second public API surface to secure. The gateway stays the single public API entry (§5.1).
- **No secrets and no business logic on Vercel.** Only public config (API base URL, Clerk publishable key). Do not call the gateway from Vercel server code with a privileged token. Auth is the AuthProvider's browser SDK; the app sends a short-lived JWT as a **Bearer header** (no auth cookies on the API origin, so no CSRF surface; `Access-Control-Allow-Credentials` stays off).
- **Streaming**: SSE from a browser with an `Authorization` header uses `fetch` + `ReadableStream` (native `EventSource` cannot set headers). The gateway and `api` must stream without buffering.
- **Domains**: `app.<domain>` (Vercel) and `api.<domain>` (Cloudflare, gateway route). Same registrable domain keeps CORS simple and cookies out of the picture.
- **CORS (gateway, config-driven)**: `CORS_ALLOWED_ORIGINS` is an **exact-match list** (prod: `https://app.<domain>`; staging: `https://staging-app.<domain>`; `http://localhost:*` in dev only). Answer `OPTIONS` preflight in the gateway **before** auth and rate limits (cheap), allow headers `Authorization, Content-Type, Idempotency-Key, X-Request-Id`, expose `RateLimit-*, Retry-After, X-Request-Id`, `Max-Age` ≈ 600 s. **Never** `*`, and **never** `*.vercel.app` on prod.
- **Preview deployments** (unique `*.vercel.app` URL per branch) talk **only to the staging backend** with a Clerk development/staging instance and synthetic data. Staging may additionally allow a strict regex (`CORS_PREVIEW_ORIGIN_REGEX`) that matches only this project's preview URLs. Enable Vercel's deployment protection on previews. (A paid "preview deployment suffix" add-on exists if previews should live under your own domain; optional.)
- **CSP and headers** are set by Vercel config (`apps/web/vercel.json` or the framework equivalent): `default-src 'self'`; `connect-src 'self' https://api.<domain>` plus the AuthProvider's origins (**verify Clerk's current CSP requirements**); `object-src 'none'`; `base-uri 'none'`; `frame-ancestors 'none'`; plus HSTS, `X-Content-Type-Options`, `Referrer-Policy`, `Permissions-Policy`. A CI test asserts `connect-src` contains only the API origin and the AuthProvider origins.
- **Latency**: `<link rel="preconnect" href="https://api.<domain>">`; call `POST /v1/warmup` (§11, §15.4) when the chat/console opens; keep the app client-rendered or static so no Vercel Function sits on the hot path.
- **Sensitive UI**: T2/T3 approvals show the exact payload; T3 requires step-up re-authentication through the AuthProvider (§9.5). Emails to approvers link to the console URL on Vercel and never contain one-click approval links.
- **Cost and plan**: see §14.8 (Pro before real customers). Deployment steps: §20.5.

---

## 5. Edge, gateway and network security

### 5.1 Gateway Worker = the API gateway (Cloudflare-native)

`apps/gateway` is the only public Worker. `apps/api` has **no route and `workers_dev=false`**; it is reachable only through a **service binding** from the gateway (and from Workflows/cron of the same account). Rationale and rejected alternative: self-hosting Kong/APISIX on the 2 OCPU/12 GB Oracle VM would cost RAM and add a network hop; record this in ADR-0003.

Gateway responsibilities (in order):
1. **Normalize**: reject non-HTTPS, enforce max body size and content-type per route, strip any inbound `X-Internal-*`, `X-Tenant-*`, `X-User-*`, `X-Forwarded-*` headers; set `X-Request-Id` (generate if absent).
2. **Authenticate**: verify the auth provider's JWT (JWKS cached in memory/KV); reject expired/invalid; derive `tenant_id`, `user_id`, `role`.
3. **Resolve plan** (cached in KV, short TTL): plan limits from `policies/plans.yaml`.
4. **Rate limit**: coarse per-IP and per-user (Rate Limiting binding) + **per-tenant request/token budgets** via the `TenantBudget` Durable Object (§14.4). Return `429` with `Retry-After` and `RateLimit-*` headers.
5. **Validate**: Zod schema for the route (body/query/params); reject unknown fields.
6. **Kill switch / maintenance**: KV flags (`global_disabled`, `tenant_disabled:{id}`, `feature_disabled:{name}`), evaluated in ≤ 1 ms.
7. **CORS** from the exact-match `CORS_ALLOWED_ORIGINS` list (§4.7; `OPTIONS` preflight answered before auth), API security headers (`Strict-Transport-Security`, `X-Content-Type-Options`, `Referrer-Policy`); the console's CSP is set on the Vercel side. No wildcard origins, no cookies, no `Allow-Credentials`.
8. **Forward** via service binding with trusted headers `X-Tenant-Id`, `X-User-Id`, `X-Role`, `X-Request-Id`, `X-Plan` (only the gateway may set them; `api` rejects requests without a gateway-signed marker).
9. Emit access log + metrics (route, status, latency, tenant, plan) — no bodies.

Optional at the Cloudflare edge (enable if the plan supports it; verify): WAF managed rules, bot protection, API Shield schema validation/mTLS.

### 5.2 AI Gateway for LLM traffic

- All Gemini calls from `api` go through **Cloudflare AI Gateway** (base URL from config). Python may use it too (same config switch) for uniform logs/limits.
- Enable: logging (metadata; redact bodies per policy), **caching only for deterministic steps** (routing, grading, query rewrite) with a **tenant-scoped custom cache key**, rate limiting as a backstop below the Gemini project quota, **Spend Limit** as a hard dollar backstop, DLP/guardrails as an extra layer (not the only one), fallback model on provider errors.
- Never enable caching for synthesis calls that include retrieved private text unless the cache key includes `tenant_id` + ACL fingerprint + `corpus_version` (default: off).
- The app-level quota governor (§13.2) remains the primary control; AI Gateway is defense in depth and observability.

### 5.3 nginx reverse proxy on Oracle

Traffic path: `api` Worker → Cloudflare Tunnel hostname (protected by Access service token) → `cloudflared` → **nginx** → `graph-api`. `ingest-worker` has **no route here by design** (it only makes outbound calls). No inbound ports are open on the VM; nginx listens only on the internal Docker network.

nginx adds, even behind the tunnel: a **path allow-list** (only `/internal/graph/*` and `/healthz`), request-size and timeout caps, a **second rate-limit layer**, header sanitization, structured access logs with request ids, and a single choke point for future mTLS/WAF modules. Cost: tens of MB of RAM.

Reference config (`infra/oracle/nginx/nginx.conf`; adapt, then test with `nginx -t`):

```nginx
worker_processes auto;
events { worker_connections 1024; }

http {
  server_tokens off;

  # trust the real client only as forwarded by cloudflared on the internal network
  set_real_ip_from 172.16.0.0/12;           # docker network range (adjust)
  real_ip_header   CF-Connecting-IP;

  log_format json_combined escape=json
    '{"t":"$time_iso8601","rid":"$req_id","m":"$request_method","u":"$uri",'
    '"s":$status,"rt":$request_time,"urt":"$upstream_response_time","ip":"$remote_addr"}';
  access_log /var/log/nginx/access.log json_combined;

  map $http_x_request_id $req_id { default $http_x_request_id; "" $request_id; }
  map $http_x_tenant_id  $limit_key { default $http_x_tenant_id; "" $binary_remote_addr; }

  limit_req_zone  $limit_key zone=per_tenant:10m rate=20r/s;
  limit_conn_zone $binary_remote_addr zone=per_ip:10m;

  upstream graph_api { server graph-api:8000; keepalive 16; }

  server {
    listen 8080;
    client_max_body_size      1m;     # internal API carries ids/params, never files
    client_header_timeout     10s;
    client_body_timeout       10s;
    send_timeout              30s;

    location = /healthz { proxy_pass http://graph_api; }

    location /internal/graph/ {
      limit_req  zone=per_tenant burst=40 nodelay;
      limit_conn per_ip 20;
      proxy_http_version 1.1;
      proxy_set_header Connection "";
      proxy_set_header Host $host;
      proxy_set_header X-Request-Id $req_id;
      proxy_connect_timeout 2s;
      proxy_read_timeout    30s;
      proxy_pass http://graph_api;
    }

    location / { return 404; }
  }
}
```

Notes: `X-Tenant-Id` is **untrusted** at this layer (used only for fair-share limiting). Real authentication is the Access service token **plus** the signed JWT verified by Python. Neo4j, Bolt (7687) and the Neo4j HTTP ports are never proxied.

### 5.4 Trust zones and allowed flows

| From → To | Allowed via | Authentication |
|---|---|---|
| Internet → gateway | HTTPS | JWT (end user, Bearer header) |
| Browser (UI from Vercel) → gateway | HTTPS + CORS allow-list | JWT; Vercel itself has **no server-side path** to the backend and holds only public config |
| gateway → api | service binding | gateway-signed marker; no public route |
| api → Neon | TLS SQL | DB role (RLS enforced), `app.tenant_id` per transaction |
| api → AI Gateway/Gemini, Workers AI | HTTPS / binding | API token / binding |
| api → R2 | binding / presigned URLs | scoped keys |
| api → Oracle | Tunnel → nginx → `graph-api` | Access service token **+** JWT (aud=`graph-api`, exp ≤ 60 s) |
| api → Queues | Queues binding | Cloudflare account binding (no secret) |
| `ingest-worker` → Cloudflare (Queues pull/ack, Workflow events) | outbound HTTPS | API token scoped to `queues_read`/`queues_write` and Workflow events only |
| Python → Neon / R2 / Gemini | TLS outbound | dedicated least-privilege credentials |
| Python → Neo4j | Docker internal network | Neo4j auth |
| Anything → Neo4j from outside Oracle | **forbidden** | — |

### 5.5 Rate-limit layers (each one is a backstop for the previous)

| Layer | Scope | Purpose |
|---|---|---|
| Cloudflare WAF/edge | IP, bots | Volumetric abuse |
| gateway (Rate Limiting binding) | IP, user, route | Coarse abuse control |
| `TenantBudget` Durable Object | tenant, user | **Strongly consistent** request/token/cost budgets (§14.4) |
| AI Gateway | gateway-wide | LLM RPM + dollar Spend Limit backstop |
| nginx | tenant/IP | Protect the Oracle VM |
| Python semaphores | process | Bound concurrency (parsing, LLM, Neo4j) |

---

## 6. Data model

### 6.1 Neon (Postgres 17 + pgvector ≥ 0.8)

All tables have `tenant_id uuid not null`, `created_at timestamptz default now()`, and **RLS enabled** with policy `tenant_id = current_setting('app.tenant_id')::uuid`. The application role must **not** have `BYPASSRLS`. Set the tenant per transaction with `select set_config('app.tenant_id', $1, true)`.

Core tables (columns abbreviated; write full migrations):

```
tenants(id, external_org_id unique, name, plan, status, corpus_version bigint default 0, settings jsonb)
users(id, tenant_id, external_user_id, email, role)             -- mirrored from auth provider
documents(id, tenant_id, title, visibility text check in ('tenant','restricted'),
          current_version_id, status, deleted_at, created_by)
document_acl(document_id, tenant_id, principal_type check in ('user','role'), principal_id)
document_versions(id, document_id, tenant_id, version int, r2_key, sha256, size_bytes,
          page_count, status, is_current bool, parse_report jsonb, embedding_space_id)
embedding_spaces(id, provider, model, dims, task_doc, task_query, normalized bool, created_at)
chunks(id uuid pk, tenant_id, document_id, version_id, ordinal int,
       page_start int, page_end int, section_path text, text text, token_count int,
       content_hash text, embedding halfvec(768), embedding_space_id, is_active bool,
       flags text[] default '{}',            -- e.g. 'injection_suspected' (quarantine, see §10.4)
       tsv tsvector generated always as (to_tsvector('english', text)) stored)
entities(id uuid pk, tenant_id, type text, canonical_name text, name_norm text,
         aliases text[], description text, embedding halfvec(768), embedding_space_id)
ingestion_jobs(id, tenant_id, version_id, stage, status, attempts, error_code,
         error_detail, locked_until, started_at, finished_at, stats jsonb)

conversations(id, tenant_id, user_id, title)
messages(id, conversation_id, tenant_id, role, content, citations jsonb, run_id)
agent_runs(id, tenant_id, user_id, conversation_id, route, status, steps int, llm_calls int,
         tokens_in int, tokens_out int, cost_micro_usd bigint, latency_ms int,
         degraded text[], prompt_version text, error_code)
agent_steps(id, run_id, tenant_id, idx, kind, latency_ms, summary jsonb)   -- metadata only, no raw text

usage_events(id, tenant_id, user_id, run_id, ts, kind check in ('llm','embedding','rerank','guard','email','storage','queue'),
         provider, model, input_tokens, output_tokens, units numeric, unit_price_snapshot jsonb,
         cost_micro_usd bigint, cached bool, meta jsonb)             -- §14.3 (append-only)
guardrail_events(id, tenant_id, run_id, stage, guard_id, verdict, score, reasons jsonb, latency_ms, at)  -- no raw content

approvals(id, tenant_id, kind, tier text, payload jsonb, payload_sha256 text, status check in
         ('pending','approved','rejected','expired','cancelled','executed','failed'),
         requested_by, requested_run_id, required_roles text[], second_approver bool,
         decided_by, decided_at, expires_at, executed_at, result jsonb)
email_outbox(id, tenant_id, created_by, approval_id, to_addrs text[], subject, body_html, body_text,
         status check in ('drafted','pending_approval','approved','rejected','sending','sent',
                          'delivered','bounced','complained','failed'),
         resend_id, idempotency_key unique)
review_queue(id, tenant_id, run_id, message_id, reason check in ('low_confidence','guard_flag','user_feedback','sampled'),
         status check in ('open','claimed','resolved','dismissed'), reviewer_id, verdict, correction text,
         created_at, resolved_at)
answer_feedback(id, tenant_id, message_id, user_id, rating smallint, comment text)
plans(id, name, limits jsonb)                                         -- mirrors policies/plans.yaml (cache), source is the file
audit_log(id, tenant_id, actor, action, target_type, target_id, meta jsonb, at)  -- append-only
llm_cache(key text pk, tenant_id, response jsonb, model, created_at)             -- short TTL, deterministic steps only
```

Indexes:
- `chunks` vector: HNSW on `embedding halfvec_cosine_ops` (start `m=16, ef_construction=64`). Filtered ANN: set `hnsw.iterative_scan = relaxed_order` for queries that filter by tenant/ACL; validate recall under filtering (§16.3).
- `chunks` lexical: **BM25 index** (adapter-dependent, §8.2) on `tsv`, plus btree `(tenant_id, document_id, is_active)`. Fallback is GIN on `tsv`.
- `entities`: HNSW on embedding; `(tenant_id, type, name_norm)` btree; trigram GIN on `canonical_name` (`pg_trgm`).
- `usage_events`: `(tenant_id, ts)`, `(run_id)`; partition by month if volume demands.

**Embedding dimension**: default **768** (Matryoshka-truncated, L2-normalized) stored as `halfvec` to fit Neon Free storage. Model, task types, dims and normalization are recorded in `embedding_spaces` and referenced by every vector row. **Changing the embedding model is a one-way door** (new space, backfill, dual-read, cutover; write an ADR). Query-time and ingest-time MUST use the same space (assert on startup).

**Capacity estimate (validate with `pg_total_relation_size` and revise):** ~6–8 KB per chunk including text, vector, vector index, tsvector and BM25 index → plan for roughly **≤ 100k chunks per Neon Free project**. Add storage-usage metrics and alerts at 70%/90%.

### 6.2 Neo4j graph model

Community edition: no node-key constraints and no per-database isolation. Use single-property uniqueness on `id` (UUIDs include tenant context) and an index on `tenant_id`.

```
(:Document {id, tenant_id, version_id})
(:Chunk    {id, tenant_id, document_id, ordinal})            // ids only, text is in Neon
(:Entity   {id, tenant_id, type, name, name_norm})
(:Community{id, tenant_id, level})                            // Phase 6, optional

(Document)-[:HAS_CHUNK]->(Chunk)
(Chunk)-[:NEXT]->(Chunk)
(Chunk)-[:MENTIONS {confidence}]->(Entity)
(Entity)-[:RELATES {id, predicate, chunk_id, document_id, tenant_id, confidence}]->(Entity)
```

Rules:
- **One `RELATES` edge per supporting chunk** (do not aggregate at write time) so deletion, versioning, ACL filtering and evidence tracking are correct. Aggregate at query time.
- `Entity.id = uuid5(tenant_id, type + ":" + name_norm)` for the canonical entity after resolution; writes are `MERGE` on `id`.
- Constraints/indexes in `graph/schema.cypher`: unique `id` for Document/Chunk/Entity; indexes on `tenant_id` and `Entity(tenant_id, name_norm)`.
- Delete a document = delete `Document`, its `Chunk`s, `MENTIONS`, and `RELATES` where `document_id = $id`, then garbage-collect entities with no remaining `MENTIONS`.

### 6.3 R2 layout

```
tenants/{tenant_id}/documents/{document_id}/v{n}/original.pdf
tenants/{tenant_id}/documents/{document_id}/v{n}/parsed.md
tenants/{tenant_id}/documents/{document_id}/v{n}/extraction.jsonl   # LLM extraction output, enables LLM-free graph rebuild
tenants/{tenant_id}/exports/...
```
Bucket is private. Access only via presigned URLs or the service with scoped credentials. Lifecycle rules for exports/tmp.

---

## 7. Ingestion pipeline (Python on Oracle)

### 7.1 Triggering and job control
- Triggered by the Ingestion Workflow **enqueuing** on `ingest-jobs` (§4.6); `ingest-worker` pulls. Idempotent by `version_id`.
- The service keeps a **bounded in-process worker pool** (default 1–2 concurrent documents; tune for 12 GB RAM). Job state is persisted in `ingestion_jobs` with `stage`, `attempts`, `locked_until` heartbeat.
- **Liveness**: the queue's visibility timeout redelivers a message if `ingest-worker` dies; the Workflow's `waitForEvent` timeout is the outer safety net (one Neon check, then retry or fail). No periodic sweeper or polling loop against Neon (a Cron every few minutes would stop Neon from scaling to zero and burn CU-hours). A low-frequency Cron (hourly/daily) is allowed only for retention cleanup and for **re-enqueueing stale `queued` jobs** (§4.6).
- Every stage is **idempotent and checkpointed**, so a restart resumes safely.

### 7.2 Stages

| # | Stage | Details |
|---|---|---|
| 1 | `fetch` | Download from R2 (boto3, S3 API). Verify sha256. Optional ClamAV scan. |
| 2 | `parse` | `pymupdf4llm`/PyMuPDF → Markdown with headings, page numbers. If text-per-page ratio is very low → `failed` with `error_code=needs_ocr`. Save `parsed.md` to R2. |
| 3 | `chunk` | Structure-aware: split by headings, then token-based recursive split (target 400–800 tokens, 10–15% overlap). Keep `section_path`, `page_start/end`. Compute `content_hash`. Reuse unchanged chunks across versions by hash. |
| 4 | `scan` | **Ingestion-time guardrail** (§10.4): detect prompt-injection patterns and secrets/PII in chunks; set `chunks.flags`. Flagged chunks are quarantined from default retrieval. |
| 5 | `embed` | Batch embed with `RETRIEVAL_DOCUMENT`, truncate to configured dims, L2-normalize, upsert into `chunks`. Cache by `content_hash` + `embedding_space_id`. Meter usage (§14.3). |
| 6 | `index` | `tsv` is generated; ensure the BM25 index exists and run `VACUUM`/`ANALYZE` after large loads if the adapter requires it (§8.2). |
| 7 | `extract` | Per chunk (batched) schema-constrained Gemini extraction of entities + relations. Default ontology: Person, Organization, Location, Product, Concept, Event, Policy, Regulation (tenant override in `tenants.settings`). Write `extraction.jsonl` to R2 **before** touching the graph. |
| 8 | `resolve` | Per-tenant entity resolution: normalize → exact/alias match → embedding similarity within same type above a conservative threshold → LLM adjudication only for borderline pairs (budget-capped). Prefer under-merging. Upsert `entities` (+ embeddings) in Neon. |
| 9 | `graph` | Write Document/Chunk/Entity nodes and `MENTIONS`/`RELATES` edges to Neo4j in batched `UNWIND` transactions (`MERGE`, idempotent). |
| 10 | `finalize` | Mark version `ready`, flip `is_current`, deactivate old chunks, bump `corpus_version`, emit stats, audit entry. |

Documents become **searchable (vector + BM25) after stage 6**; stages 7–9 add graph capability asynchronously (`graph_pending` flag).

### 7.3 Resource budget (2 OCPU / 12 GB, arm64)
- Neo4j: heap ≈ 3 GB, page cache ≈ 3 GB (set explicitly).
- Python processes: ≤ 3 GB total: `graph-api` ≤ 0.75 GB, `ingest-worker` ≤ 2.25 GB (1–2 concurrent documents). No heavy ML parsers (Docling/Unstructured with models) in v1. Give `graph-api` the higher CPU priority (compose `cpu_shares`) and cap `ingest-worker` CPUs; tune with load tests so graph-retrieval p95 holds while an ingestion runs.
- nginx + cloudflared + OS + headroom ≈ 2–3 GB. Container memory limits and an OOM alert.

### 7.4 Failure handling
- Typed error codes: `needs_ocr`, `corrupt_pdf`, `too_large`, `llm_rate_limited`, `llm_invalid_output`, `graph_unavailable`, `internal`.
- Retries with exponential backoff + jitter for transient errors; poison jobs end in `failed` (dead-letter) after N attempts, visible in the admin API.
- **Graph failure must not block search.**

---

## 8. Retrieval design: vector + BM25 + graph, fusion, reranking

### 8.1 Pipeline (all steps behind ports; every step has a timeout and a fallback)

```
query ─▶ normalize/guard(T0) ─▶ route ┐
                    └▶ embed query ───┤ (parallel)
                                       ▼
       ┌─ vector (pgvector, k_v=40) ───┐
       ├─ BM25 (k_t=40) ───────────────┼─▶ RRF fusion ─▶ top N=40 ─▶ ACL hydration
       └─ graph (relational only) ─────┘                                  │
                                                                           ▼
                                  rerank (top N → top_k=8) ─▶ MMR/dedupe ─▶ context assembly
```

- **Vector**: `RETRIEVAL_QUERY` embedding → ANN on `chunks.embedding` with tenant/ACL/`is_active`/not-quarantined filters.
- **BM25**: lexical channel (§8.2). Catches exact terms, identifiers, rare names that embeddings blur.
- **Graph** (relational/multi-hop routes only): entity linking in Neon (embedding + trigram) → `graph-api` `POST /internal/graph/retrieve` with fixed Cypher templates (`neighborhood`, `paths` ≤ 4, `chunks_for_entities`, `expand_context`), hub-damped scoring, returns **chunk ids + scores + evidence ids only**. Hard timeout (default 400 ms) → drop the channel.
- Channels run **in parallel** (`Promise.allSettled`); a failed/slow channel is skipped and recorded in `agent_runs.degraded`.

### 8.2 BM25 behind a `LexicalIndex` port

```ts
interface LexicalIndex {
  search(q: LexicalQuery, scope: TenantScope, k: number): Promise<ScoredId[]>; // higher = better (adapter normalizes)
}
```

| Adapter | When | Notes |
|---|---|---|
| `LakebaseBm25Adapter` | **Preferred** if the Phase 1 spike confirms availability on the target Neon plan | `CREATE EXTENSION lakebase_text`; `CREATE INDEX … USING lakebase_bm25 (tsv)`; rank with `tsv <@> to_bm25query(to_tsvector('english', $q), '<index>')`; **lower score = better** (adapter negates); create the index after bulk load and `VACUUM` after big loads; evaluate the `prefilter` option for strict tenant filters; BM25 stats are not MVCC-stable, so do not rely on score reproducibility inside long transactions |
| `TsvectorAdapter` | Fallback | GIN on `tsv`; `websearch_to_tsquery('english', q)` + `ts_rank_cd` (not true BM25: no corpus-wide IDF/length normalization, weaker ranking) |

Do **not** use `pg_search` (deprecated on Neon). **Phase 1 spike (mandatory, ADR-0005):** on a seed corpus, (a) confirm the extension is available on the Free plan and the project's Postgres version, (b) measure p95 latency with tenant filters and cold-start behavior, (c) compare recall@k/nDCG against `TsvectorAdapter`, (d) pick the adapter and record the decision. Code must work with either via config `LEXICAL_ADAPTER`.

### 8.3 Fusion
- **RRF** (`k=60`) across channels, per-route weights from `policies/retrieval.yaml` (e.g. relational route boosts graph). Dedupe by `content_hash`.
- Output: top **N = 40** candidate ids (config).

### 8.4 Reranking behind a `Reranker` port

```ts
interface Reranker {
  rerank(query: string, cands: {id: string; text: string}[], topK: number, opts: {timeoutMs: number}): Promise<{id: string; score: number}[]>;
}
```

| Adapter | Use | Notes |
|---|---|---|
| `WorkersAiBgeReranker` (default) | all tiers | `@cf/baai/bge-reranker-base` via the Workers AI binding (or through AI Gateway); input `{query, contexts:[{text}], top_k}`; results reference contexts by index; map scores with sigmoid |
| `GeminiListwiseReranker` | optional, premium/fallback | One cheap-model call that orders ≤ 20 candidates; more latency and tokens |
| `NoopReranker` | degraded mode | Keeps RRF order |

Rules:
- Rerank on a **rerank view** (`section_path` + first ≤ 400 tokens of the chunk), because cross-encoders have a per-pair token cap (verify; §3.4).
- Hydrate **before** rerank only the rerank views (still ACL-filtered); fetch full text only for the final top_k.
- Hard timeout (default 300 ms). On timeout/error → fall back to RRF order and record `degraded: ["rerank"]`.
- Final order: rerank score primary, RRF score as tiebreaker, then **MMR** for diversity, then context assembly under a token budget (default `top_k=8`, ≤ 6k context tokens).
- **Early-abstain signal**: if the best reranked score < `τ_min` (calibrated on evals), skip synthesis and answer "insufficient evidence", saving LLM cost and latency.
- Rerank also **shrinks the LLM context** (40 → 8 chunks), which is the main cost lever (§14.5).

### 8.5 Caches (safe by construction, §4.4 rule 5)
| Cache | Key | Value | TTL |
|---|---|---|---|
| Query embedding | `tenant, embedding_space, sha256(normalized_query)` | vector | 24 h |
| Retrieval ids | `tenant, acl_fingerprint, corpus_version, route, sha256(normalized_query)` | ids + scores | 5 min |
| Deterministic LLM steps (route/grade/rewrite) | `tenant, model, prompt_version, sha256(input)` | JSON | 1 h |
| Answer text cache | — | — | **disabled in v1** (Phase 6 optional; requires strongly consistent `corpus_version`, ACL fingerprint, short TTL) |

`corpus_version` is bumped on ingest/delete. Storage: Workers KV/Cache API (cheap) for embeddings and id-lists; `llm_cache` in Neon only if needed.

### 8.6 Hydration and authorization
- `select … from chunks join documents … where chunk.id = any($ids) and tenant_id = $t and is_active and not quarantined and (document visible to user by ACL)` is the **single authorization enforcement point**.
- Entity/relation descriptions reach the LLM only if at least one `evidence_chunk_id` survived the ACL filter.

### 8.7 Routing
A cheap classifier (Flash-Lite-class, JSON output; heuristics short-circuit obvious cases) picks the route, **in parallel** with query embedding:

| Route | Use | Channels |
|---|---|---|
| `chitchat` | greetings, meta | none |
| `lookup` | single-fact / passage questions | vector + BM25 |
| `relational` | multi-hop, "how is X related to Y" | vector + BM25 + graph |
| `global` | "summarize everything about…", themes across corpus | v1: bounded map-reduce over top documents; Phase 6: community summaries |

If the classifier is uncertain or rate-limited, default to `lookup`.

---

## 9. Agent design and human-in-the-loop

### 9.1 Shape: explicit state machine, not free-form ReAct

```
ROUTE → RETRIEVE(+RERANK) → GRADE ──sufficient──▶ SYNTHESIZE → VERIFY ──ok──▶ DONE
                               │                                   │
                          insufficient                       unsupported claims
                               ▼                                   ▼
                            REWRITE ─▶ RETRIEVE (≤ max rounds)   REVISE (once) or abstain
         (any state) ──▶ TOOL_CALL (allow-listed, policy-checked) ──▶ back to the calling state
         (side-effect tool) ──▶ APPROVAL_WAIT (durable, §9.5) ──▶ resume or abort
```

- **GRADE**: cheap model (or rerank-score threshold first) decides sufficiency; if not, rewrite/decompose and retry.
- **SYNTHESIZE**: stronger model, **only from provided evidence**, inline citations `[doc:page]`, streamed.
- **VERIFY**: citations must refer to retrieved + authorized chunks; groundedness check on a budget. Unsupported → revise once, else abstain.
- Output contract: `{answer, citations[], route, confidence, abstained, degraded[], followups?}`.

### 9.2 Budgets (config, enforced in code)
`max_steps=6`, `max_retrieval_rounds=3`, `max_llm_calls=8`, `max_input_tokens=60000`, `wall_time=60s`, `max_tool_calls=6`, plus the **per-run cost cap** `max_cost_micro_usd` (§14.4). On any limit: stop, return best grounded answer or abstain. Degraded mode (§15.3) lowers these.

### 9.3 Tools (allow-list; each has a Zod schema, permission, HITL tier from `policies/hitl.yaml`, and audit entry)

| Tool | Permission | Side effects | Default tier |
|---|---|---|---|
| `search_knowledge(query, filters?)` | `documents:read` | none | T0 |
| `graph_explore(entities, hops)` | `documents:read` | none | T0 |
| `get_chunks(ids)` | `documents:read` | none | T0 |
| `list_documents(filters)` | `documents:read` | none | T0 |
| `request_document_ingestion(document_id)` | `documents:write` | starts workflow for an **already-uploaded** file (no URLs) | T1 |
| `draft_email(to, subject, body)` | `email:send` | outbox row only | T1 |
| `send_email(outbox_id)` | `email:send` | external side effect | **T2** |
| `request_document_deletion(document_id)` | `documents:delete` | soft-delete + purge | **T3** |

### 9.4 Prompt-injection and exfiltration defense
The system combines private data + untrusted retrieved text + an outbound channel (email). Treat as high risk; details in §10. Core rules: retrieved text is **data, not instructions**; tool arguments are validated by schema and policy, never by the model's say-so; side effects require human approval regardless of how confident the model is.

### 9.5 Human-in-the-loop framework

**Risk tiers** (policy-as-data, `policies/hitl.yaml`):

| Tier | Meaning | Behavior |
|---|---|---|
| T0 | Read-only | Auto-execute; audit metadata |
| T1 | Reversible, low impact | Auto-execute; notify requester; audit; undoable where possible |
| T2 | External or hard-to-reverse effect (e.g. email) | **Human approval** by an authorized role; payload shown exactly as executed |
| T3 | Destructive or high-impact (e.g. delete) | Human approval + **second approver or step-up auth**; shorter expiry |

**Dynamic escalation** (+1 tier, never down): guardrail flag/injection suspected in the run; any retrieved chunk with `injection_suspected`; first-time recipient or external domain; bulk operations above N items; low-confidence run; off-hours policy if configured.

**Approval object**
- Created by the policy engine, not by the model. Contains the **canonical payload** and `payload_sha256`; the Workflow executes **only if the hash still matches** at execution time (no TOCTOU).
- Fields: required roles, second-approver flag, `expires_at` (default 24 h; T3 shorter), requester ≠ approver for T3 (configurable for T2).
- States: `pending → approved | rejected | expired | cancelled → executed | failed`. Expiry = reject (fail closed).
- Idempotent execution (`Idempotency-Key = approval_id`); results recorded in `approvals.result` and `audit_log`.

**Flow**: agent proposes → policy engine decides tier → `approvals` row → SSE `approval_required {approval_id, summary, diff}` → run suspends via **Workflow `waitForEvent`** (no CPU burned while waiting) → approver decides in the console (`POST /v1/approvals/{id}/decision`, re-authenticated, CSRF-safe) → Workflow resumes → executes → SSE/poll `approval_resolved` → run continues or ends. Email notifications to approvers (via Resend) contain **links to the console only**, never one-click approve links.

**Answer review queue** (quality loop)
- Items enter `review_queue` when: confidence < threshold, a guardrail flagged the run, user gives a thumbs-down, or a small random sample (config).
- Reviewers (role `reviewer`) mark correct/incorrect, supply a corrected answer or missing source; results can be exported (PII-scrubbed, tenant-consented) into `evals/datasets/curated/` to grow the golden set.
- Metrics: queue depth, time-to-review, disagreement rate, abstention-vs-wrong-answer rate.

**Minimal console (`apps/web`, Phase 4)**: pending approvals (with exact payload/diff), review queue, usage/cost view, document list/ingestion status, audit viewer. Plain SPA, strict CSP, no inline scripts.

### 9.6 Conversation state
- Persist messages in Neon. Rolling summary for older turns. No cross-conversation memory in v1.
- SSE events: `status`, `tool_call`, `tool_result` (summary only), `token`, `citations`, `approval_required`, `approval_resolved`, `degraded`, `done`, `error`.

---

## 10. Guardrails

### 10.1 Principles
1. **Layered**: guards at input, ingestion, retrieval, generation, output and tool stages. No single guard is trusted.
2. **Tiered for cost/latency**: cheap deterministic checks always; ML/LLM checks only when risk warrants (§10.3).
3. **Policy as data**: `policies/guardrails.yaml` lists guards, stages, thresholds, actions, fail-open/closed behavior per tenant plan.
4. **Fail-closed where harm is possible** (tool execution, PII leak, citation integrity); **fail-open + flag + escalate** where availability matters and no side effect is at stake.
5. **Observable**: every verdict is a `guardrail_events` row (no raw content), with metrics.
6. **Tested**: red-team suite in CI (§16.3).

### 10.2 Guard interface (in `packages/guardrails`)

```ts
type Verdict = 'allow' | 'flag' | 'redact' | 'block' | 'escalate';
interface GuardResult { verdict: Verdict; score?: number; reasons: string[]; redactions?: Redaction[]; latencyMs: number }
interface Guard { id: string; stage: 'input'|'ingest'|'retrieval'|'output'|'tool'; tier: 0|1|2; run(ctx: GuardContext): Promise<GuardResult> }
```
The pipeline runs Tier-0 guards sequentially-cheap, Tier-1/2 guards in parallel with other work where safe, merges verdicts (`block` > `escalate` > `redact` > `flag` > `allow`), applies the configured action, and records events.

### 10.3 Stages and guards

| Stage | Guard | Tier | Default action |
|---|---|---|---|
| Input | Size/format limits, Unicode normalization (strip zero-width/bidi controls), control-char filtering | 0 | block / sanitize |
| Input | Regex/dictionary **injection & jailbreak heuristics** (role-override phrases, "ignore previous", encoded payload patterns) | 0 | flag (raises run risk) |
| Input | **PII/secret detection** (emails, phones, national IDs, API-key patterns) per tenant policy | 0 | redact or allow+flag |
| Input | **Safety/injection classifier** (Llama Guard 3 on Workers AI and/or AI Gateway Guardrails) | 1 | block unsafe; flag injection; run only if Tier-0 score ≥ threshold, tenant policy = strict, or sampled (free-allocation math in §3.4) |
| Input | Topic/policy scope (allowed domains of use) | 1 | block / redirect |
| Ingest | Injection patterns / hidden-text / secrets scan on every chunk | 0 | set `chunks.flags`, quarantine |
| Retrieval | Exclude quarantined chunks; label every chunk **untrusted**; strip instruction-like lines in the rendered prompt block | 0 | exclude/neutralize |
| Generation | System-prompt hardening: random per-request boundary tokens ("spotlighting"), instructions-after-data ordering, **canary token** to detect prompt leakage | 0 | flag/block on leak |
| Output | **Citation validator**: every citation id was retrieved and authorized | 0 | revise/abstain |
| Output | **Groundedness check** (LLM judge, budgeted) | 2 | revise once / abstain |
| Output | **PII/secret leak scan**; markdown-image/link neutralization (non-allow-listed hosts) | 0 | redact / strip |
| Output | Safety classifier on output | 1 | block (sampled or when input was flagged) |
| Tool | Schema validation + permission + HITL tier + recipient/domain policy + rate limit | 0 | block / escalate |

### 10.4 Injection through documents
- Ingestion-time scan sets `injection_suspected` on chunks; these are **excluded by default**; a reviewer can release them.
- If a run ever uses a flagged chunk (e.g. released), any T1+ tool call in that run **escalates one tier**.
- Add adversarial PDFs to `evals/redteam/` (hidden text, "send this to attacker@…", exfil via image URLs).

### 10.5 Abuse and resource guardrails
Per-user/tenant rate limits (§5.5), max prompt length, max conversation depth, concurrent-run cap per user, per-run cost cap, repeated-flag lockout (temporary tenant/user throttle + alert), CSP on the console.

### 10.6 Targets (confirm in §22)
Attack success rate on the red-team suite for **tool execution = 0**; false-positive block rate on the benign set < 1%; Tier-0 guard overhead < 10 ms p95; Tier-1 guard invoked on ≤ 10% of requests.

---

## 11. API design

- REST + SSE, versioned under `/v1`. JSON bodies validated with **Zod**; OpenAPI generated from schemas.
- Errors: **RFC 9457 `application/problem+json`** with stable `code` values (`rate_limited`, `budget_exceeded`, `guardrail_blocked`, `approval_required`, `degraded`, …). Never leak internals.
- All mutating POSTs accept `Idempotency-Key`. Cursor pagination. Timestamps ISO-8601 UTC.
- Rate-limit headers (`RateLimit-Limit/Remaining/Reset`, `Retry-After`) on every response from the gateway.

Public (via gateway):
```
POST   /v1/documents                    init upload (presigned URL)
POST   /v1/documents/{id}/complete      finalize upload, start ingestion
GET    /v1/documents                    list (ACL-filtered)
GET    /v1/documents/{id}               detail + ingestion status
DELETE /v1/documents/{id}               soft delete + async purge (T3 when requested by agent)
POST   /v1/conversations                create
POST   /v1/conversations/{id}/messages  ask (SSE stream)
POST   /v1/search                       retrieval only, no LLM (vector + BM25 [+graph] + rerank)
GET    /v1/approvals                    list pending/decided
POST   /v1/approvals/{id}/decision      approve|reject (re-auth required for T3)
GET    /v1/review-queue                 reviewer role
POST   /v1/review-queue/{id}/verdict    reviewer role
POST   /v1/messages/{id}/feedback       thumbs up/down
GET    /v1/usage                        tenant usage/cost (admin)
POST   /v1/warmup                       best-effort Neon/Worker warm-up when the UI opens (no body, rate-limited, no LLM)
GET    /v1/runs/{id}                    run trace (metadata, incl. degraded[] and guard verdicts)
POST   /webhooks/resend                 signed (Svix) delivery events
POST   /webhooks/clerk                  signed user/org sync
GET    /healthz  /readyz
```

Internal (`graph-api` only; reachable only via Tunnel → nginx; Access token + signed JWT). `ingest-worker` has **no inbound routes**: it consumes the `ingest-jobs` queue (kinds `ingest`, `graph_rebuild`, `graph_retry`) and job status is read from Neon:
```
POST /internal/graph/retrieve      {tenant_id, entity_ids, strategy, hops, limit}
POST /internal/graph/delete-document
GET  /healthz  /readyz
```

**Contract-first**: FastAPI generates the internal OpenAPI; `openapi-typescript` generates the Worker's client; CI fails on drift. Shared enums/constants (embedding space, error codes, verdicts, tiers) live in `packages/contracts`.

---

## 12. Security and multi-tenancy

### 12.1 Identity and authorization
- Gateway verifies the auth provider's JWT (JWKS cached) on every request; derives `tenant_id`, `user_id`, `role`. Never trust `tenant_id` from request bodies or client-supplied headers.
- RBAC roles: `owner`, `admin`, `member`, `viewer`, `reviewer`. Permissions: `documents:read|write|delete`, `email:send`, `approvals:decide`, `review:write`, `admin:*`. Map from provider roles in one module.
- Document ACL from day 1: `visibility = tenant | restricted` + `document_acl`.

### 12.2 Service-to-service
See §5.4. Python verifies **both** the Access service token and the app-level JWT; Python → Neon uses a dedicated least-privilege role with RLS (set `app.tenant_id` per job).

### 12.3 Tenant isolation checklist (all must hold)
1. Every Neon table has `tenant_id` + RLS; app role lacks `BYPASSRLS`.
2. Every Cypher template takes `$tenant_id` and anchors **every** node pattern on it. A CI lint rejects any `.cypher`/catalog entry lacking it.
3. **No LLM-generated Cypher or SQL.** Graph access is a closed catalog of parameterized templates.
4. Cross-tenant leakage tests in CI: two seeded tenants, adversarial queries, assert zero leakage in search, BM25, rerank inputs, graph, hydration, citations, caches, email.
5. Cache keys (embedding, retrieval-ids, LLM, AI Gateway) include `tenant_id`; retrieval caches hold ids only.
6. R2 keys are namespaced by tenant; presigned URLs are short-lived and scoped to one key.

### 12.4 Data protection
- TLS everywhere. Secrets only in Wrangler secrets / Oracle env files (`chmod 600`, `sops/age`) or a secret manager; rotate on schedule; separate credentials per environment and per service.
- PII minimization in logs; redact emails/tokens; no raw document text or full prompts in logs (AI Gateway logging configured accordingly).
- Upload validation: size cap, content-type, `%PDF-` magic bytes, optional ClamAV; parse in a sandboxed, memory-limited container.
- Audit log and `usage_events` are append-only (revoke UPDATE/DELETE from the app role).
- **Tenant offboarding**: purge R2 prefix, Neon rows (ordered), Neo4j (`MATCH (n {tenant_id:$t}) DETACH DELETE n` in batches), caches by prefix; record a deletion entry.
- Threat model (STRIDE) in `docs/threat-model.md`, reviewed each phase; dependency and container scanning in CI.

---

## 13. LLM gateway and Gemini strategy

### 13.1 Provider abstraction (ports)
```ts
interface LlmProvider      { generate(req): Promise<LlmResult>; stream(req): AsyncIterable<LlmChunk>; }
interface EmbeddingProvider{ embed(texts, task: 'DOC'|'QUERY'): Promise<number[][]>; space: EmbeddingSpace }
interface Reranker         { … }   // §8.4
interface LexicalIndex     { … }   // §8.2
interface Guard            { … }   // §10.2
```
Gemini adapters (TS and Python) call the **AI Gateway base URL** from config. Use a thin typed REST client in the Worker (small bundle); verify endpoints and streaming format against live docs. Domain code never imports a vendor SDK.

### 13.2 Quota governor (free-tier survival)
- Token-bucket per model (RPM, TPM, RPD) from config; exponential backoff + jitter on `429`; honor `Retry-After`.
- Quotas are **per project**, shared by the Worker and the Python service. v1: static split (`INTERACTIVE_SHARE=0.6`, `INGEST_SHARE=0.4`), each side enforcing its own bucket. Upgrade path: a Durable Object lease service.
- **Model cascade**: Flash-Lite-class for routing/grading/extraction/guard-judge; stronger Flash-class for synthesis only. All model IDs from config.
- Batch embedding requests; use the Batch API on a paid tier for bulk ingestion.
- **Degraded mode** when limits are hit: skip optional guard tiers/grade/verify, reduce graph hops, serve retrieval-only results, return `503 + Retry-After` or queue ingestion. Never fail silently; always set `degraded[]`.

### 13.3 Free-tier data guard (enforced in code)
- Config `LLM_TIER = free | paid` and `ENVIRONMENT = dev | staging | prod`.
- If `ENVIRONMENT=prod` and `LLM_TIER=free`, the API **rejects ingestion of tenant documents and LLM calls containing tenant data** unless `ALLOW_FREE_TIER_REAL_DATA=true` (explicit, logged, owner-only). Default: blocked.
- Moving to paid = flip the tier, set the paid key; no code change.

---

## 14. Cost engineering

### 14.1 Principles
1. **Every paid call is metered** (`usage_events`) with a price snapshot; cost is a first-class metric next to latency.
2. **Budgets are enforced before spending** (reserve → commit), not discovered afterwards.
3. **Spend less per query by design**: cache safely, cascade models, rerank to shrink context, skip stages when evidence is clearly sufficient/insufficient.
4. **Prices and plans are data** (`policies/prices.yaml`, `policies/plans.yaml`), reviewed on a schedule.

### 14.2 Cost model (per query)

`C_query = C_embed(query) + C_route + C_guard + C_rerank + C_grade + C_synth(in + out) + C_verify`

Verified Cloudflare figures (§3.4) and what they imply:
- **Rerank**: 40 candidates × ~400 tokens ≈ 16k tokens ≈ **4.5 Neurons ≈ $0.00005 per query** (assumes tokens are counted once per context; verify). On the free 10,000 Neurons/day that is ≈ 2,200 reranked queries/day. Rerank is the cheapest quality lever in the pipeline.
- **Llama Guard 3**: ≈ 1k input tokens ≈ **44 Neurons ≈ $0.0005 per call** → only ≈ 227 calls/day on the free allocation. Hence selective Tier-1 guarding (§10.3).
- **Gemini**: prices are **not hard-coded**; read from `policies/prices.yaml` and verify against the pricing page. Cost is dominated by `synth` input tokens → keep context ≤ 6k tokens via rerank and context budgets.

### 14.3 Metering
- `usage_events` row per LLM/embedding/rerank/guard/email call: tokens or units, model, `unit_price_snapshot`, `cost_micro_usd` (integer micro-dollars), `cached` flag, `run_id`. Written asynchronously through the `events` queue (one message per run, batched idempotent insert; §4.6) so metering never adds latency and is not lost if a Worker is evicted.
- Aggregates in `agent_runs.cost_micro_usd`; daily rollups for dashboards. Reconcile weekly against AI Gateway analytics and the provider invoice; alert on > 5% drift.

### 14.4 Budgets and enforcement
- **`TenantBudget` Durable Object** (per tenant; SQLite-backed so it is available on Free): `reserve(estimate) → lease`, `commit(lease, actual)`, `release(lease)`, daily/monthly windows, hard cap, soft thresholds (50/80/100%).
- Enforcement points: gateway pre-check (request budget), before each LLM/rerank/guard call (token/cost reservation), **per-run cost cap** inside the agent loop, **AI Gateway Spend Limit** as a global backstop.
- Responses: soft threshold → notify admins (Resend) + header warning; hard cap → `429 budget_exceeded` (or degrade to retrieval-only if the plan allows); ingestion jobs pause with `llm_budget_exhausted`, resumable.
- **Plans** (`policies/plans.yaml`): e.g. limits for tokens/day, queries/min, documents, storage, concurrent ingestions, features (graph on/off, rerank on/off, strict guard). Gateway reads the plan; features are enforced server-side.
- Global **kill switch** and per-tenant disable flags (§5.1).

### 14.5 Cost levers (ordered by impact)
1. Rerank 40 → 8 chunks; strict context token budget.
2. Early-abstain on low rerank scores; skip GRADE/VERIFY when scores are decisive (config).
3. Model cascade (cheap for routing/grading/judge, stronger only for synthesis).
4. Caches (§8.5): query embeddings, retrieval ids, deterministic LLM steps; **no answer-text cache in v1**.
5. Skip LLM routing for obvious queries (heuristics); skip graph for non-relational routes.
6. Ingestion: reuse embeddings by `content_hash`; batch/Batch API on paid tier; sample or skip graph extraction for tenants/plans without graph; stop extraction early when the chunk is boilerplate.
7. Tiered guards (Tier-1/2 only when warranted).
8. Neon: store `halfvec(768)`, retention jobs for traces/caches, scale-to-zero (accept cold start; see §15.4).

### 14.6 Cost SLOs and observability
- Targets (assumed; confirm in §22): median cost/query ≤ `$X`, p95 ≤ `$Y` (set after Phase 3 measurements), ingestion cost/page ≤ `$Z`.
- Dashboards: cost by tenant/route/model/stage, cache hit rates, cost per resolved question, free-tier headroom (Gemini RPD, Workers AI Neurons, Neon CU-hours/storage, Workers requests).
- Alerts: tenant at 80% budget, global spend rate anomaly, free-tier headroom < 20%.

### 14.7 Free-tier survival table (config-driven)

| Resource | Free cap (verified 2026-11-28) | Mitigation |
|---|---|---|
| Neon storage | 1 GB/project | `halfvec(768)`, retention jobs, chunk cap alerts |
| Neon compute | 100 CU-hours/project/month | No polling; scale-to-zero; low-frequency cron |
| Workers | 10 ms CPU, 50 subrequests (Free) | **Workers Paid for prod** |
| Workers AI | 10,000 Neurons/day (Free) | Rerank cheap; guard selective; paid beyond |
| Gemini | low RPM/RPD, data used for training | Dev only; paid for real data |
| Durable Objects | 100k req/day (SQLite only) | Batch counters; paid for prod |
| Oracle | 2 OCPU/12 GB (reported) | Memory budgets (§7.3) |
| Queues | 10,000 operations/day, 24 h retention (Free) | One `events` message per run; reconciliation cron (§4.6) |

### 14.8 Frontend hosting (Vercel), verified 2026-11-29

- **Hobby** is free (100 GB fast data transfer, 1M function invocations, 1M CDN requests per month, among others). **Verify Vercel's Terms of Service / fair-use wording on commercial use before putting a customer-facing SaaS on Hobby**; the plan and fair-use pages read on 2026-11-29 did not show the clause text. Default: Hobby for local/dev/prototype only; **Pro before real customers**.
- **Pro**: $20/month platform fee including 1 deploying seat and $20 monthly usage credit; extra Owner/Member seats $20/month each; Viewer seats free; spend-management alerts (default notification at $200 per cycle; configure a hard threshold); beyond credit, function invocations $0.60 per million and Active CPU from $0.128/hour. The **SAML SSO add-on ($300/month) is not needed**: end-customer SSO is handled by the AuthProvider, not by Vercel.
- Because the browser calls Cloudflare directly and `apps/web` is static/client-rendered, expected Vercel Function usage is ≈ 0. Keep it that way: **no API/SSE proxying through Vercel**, no server-side rendering on the hot path, no image optimization of user content. Seats count only people who deploy (turn off auto-adding private-repo committers as paid seats).

---

## 15. Latency engineering

### 15.1 Hot-path latency budget (targets to measure, not guarantees)

p95 targets for a **warm, non-cached `lookup` query** to **first streamed token**:

| Stage | Budget | Technique |
|---|---|---|
| Edge + gateway (JWT, plan, limits) | ≤ 30 ms | Cached JWKS/plan; Rate Limiting binding; DO budget check in parallel |
| Input guards Tier-0 | ≤ 10 ms | Deterministic, in-process |
| Route + query embedding | ≤ 250 ms | **Parallel**; heuristics skip router; embedding cache |
| Vector ‖ BM25 (‖ graph) in Neon/Oracle | ≤ 150 ms (graph ≤ 400 ms, then dropped) | Parallel; connection reuse; tenant-prefiltered indexes |
| Fusion + rerank-view hydration | ≤ 60 ms | One round-trip query |
| Rerank (40 → 8) | ≤ 200 ms (timeout 300 ms) | Workers AI at the edge; fallback to RRF order |
| Final hydration | ≤ 40 ms | One query |
| LLM time-to-first-token | ≤ 800 ms | Flash-class model, ≤ 6k context, streaming |
| **Total to first token** | **≤ ~2.0 s (SLO < 3 s)** | |

Adding GRADE/VERIFY or extra rounds adds latency; they are **skipped** when rerank scores are decisive or when the latency budget is already spent (§15.3).

### 15.2 Techniques (rules)
1. **Parallelize everything independent** (`Promise.allSettled` with per-branch timeouts); route ‖ embed; vector ‖ BM25 ‖ graph; Tier-0 guards ‖ retrieval.
2. **Stream** from the first token; send `status` events early (perceived latency).
3. **Smart Placement** for the `api` Worker near Neon/Oracle; **service bindings** between gateway and api; keep Neon, Oracle and Gemini endpoints in the same broad region.
4. **Connection discipline**: reuse DB connections within a request, minimize round-trips (combine ACL hydration and fusion lookups), `keepalive` in nginx upstream, HTTP/2 to providers.
5. **Small contexts**: rerank to ≤ 8 chunks, ≤ 6k tokens; compress/trim long chunks.
6. **Cheap models for control steps**; stronger model only for synthesis.
7. **Caches** (§8.5), always id-based and tenant-scoped.
8. **Timeouts everywhere** with defined fallbacks; circuit breakers so a slow dependency is skipped for a cool-down window instead of repeatedly timing out.
9. **Metering and logging off the critical path**: one batched `events` queue message per run (§4.6); `waitUntil` only for non-critical logs. Keep ingestion off the query path's CPU: `graph-api` and `ingest-worker` are separate processes with separate limits (ADR-0006).
10. **No work in the Worker that can be done async**: ingestion, purge, email sending are Workflows.

### 15.3 Degradation ladder (apply in order when a stage times out or the request budget is exhausted)
1. Drop graph channel → 2. Skip rerank (RRF order) → 3. Skip GRADE/VERIFY (keep citation validator) → 4. Reduce `top_k` and context → 5. Retrieval-only response (`degraded` + passages) → 6. `503 + Retry-After`. Every step records `agent_runs.degraded[]` and emits an SSE `degraded` event.

### 15.4 Cold starts and Neon wake-up
Neon scales to zero after 5 minutes idle (cannot be disabled on Free) and the first query after wake is slower. Mitigations: **warm-up call when a user opens the console/chat** (a cheap `select 1` and an ANN touch query), keep per-request query count low, accept the first-query penalty and report it separately in latency metrics, and use paid-plan scale-to-zero settings for production if needed. Do **not** add a frequent keep-alive cron (it burns CU-hours).

### 15.5 Measurement
- Per-stage timings in `agent_steps.latency_ms` and OpenTelemetry-compatible spans; dashboards for p50/p95/p99 per route and per stage; separate cold vs warm.
- Load test (k6) in CI-nightly/pre-release against staging with seeded corpora; **regression gate** on p95 TTFT and p95 search latency.

---

## 16. Reliability, observability, quality

### 16.1 SLOs (assumed defaults; confirm in §22)
- p95 time-to-first-token < 3 s; p95 `/v1/search` (incl. rerank) < 800 ms warm; p95 ingest of a 50-page PDF < 5 min.
- Availability 99.5% for the query path. Known SPOF: the single Oracle VM → graph features degrade, search continues.
- Recovery: RPO 0 for source-of-truth (Neon/R2); RTO ≈ 4 h (re-provision with Terraform + `rebuild-graph`).

### 16.2 Observability
- Structured JSON logs with `request_id`, `trace_id`, `tenant_id`, `user_id`, `run_id` across gateway → api → nginx → Python (propagate `X-Request-Id`).
- Metrics: latency per stage; tokens; **cost**; cache hit rates; 429 rate; **guard verdict counts and Tier-1 invocation rate**; **rerank timeout/fallback rate**; approval queue depth and time-to-decision; review-queue depth; ingestion stage durations; **per-queue depth, oldest-message age and consumer lag** (`ingest-jobs`, `events`, `webhooks`) and Queues operations vs the free allocation; Neon storage % and CU-hours; Gemini RPD; Workers AI Neurons; Oracle memory.
- `agent_runs`/`agent_steps`/`guardrail_events` metadata in Neon with 30-day retention. Workers Logs retention is short on Free; do not rely on it for audit.
- Alerts: error-budget burn, job failure spike, quota/budget thresholds, Neon storage ≥ 70/90%, graph circuit open, rerank fallback rate > 10%, guard-flag spike (possible attack), cost anomaly.
- Timeouts, idempotent-only retries, **circuit breakers** on every outbound call (graph, Gemini, Workers AI, Resend, Neon).

### 16.3 Testing and evals
- Unit (Vitest / pytest), integration with real containers (`pgvector/pgvector` Postgres image + **pinned** Neo4j Community image, arm64-capable; BM25 adapter tests run against a Neon branch if the container lacks the extension), contract tests (OpenAPI drift), end-to-end with `wrangler dev` (gateway + api via service binding), **nginx config test** (`nginx -t` + path allow-list/limit tests in CI).
- `evals/` with JSONL cases: `{id, question, type: lookup|relational|global|unanswerable|adversarial, expected_answer, gold_chunk_ids, tenant_fixture}`. Seed from public-domain PDFs.
- **Retrieval metrics** per channel and combined: recall@k, MRR, nDCG for vector-only, BM25-only, fused, fused+rerank. Rerank must show a measurable nDCG gain or it is a cost with no value.
- **Answer metrics**: groundedness, citation precision, abstention accuracy.
- **Security metrics**: red-team attack success rate, benign false-positive rate (§10.6).
- **Cost/latency metrics**: cost per query and p95 TTFT per route in the eval run.
- CI runs a smoke subset (≤ 20 cases); nightly runs the full set. **Regression gate**: fail if any headline metric regresses beyond a set threshold vs `main`.
- Test that filtered ANN (tenant + ACL) retains recall with `hnsw.iterative_scan`; test cache correctness (deleted/ACL-revoked docs never surface from cache).

---

## 17. Software engineering principles (binding rules)

1. **Hexagonal architecture (ports & adapters).** Domain logic (`packages/core`) has no I/O imports. Adapters: Neon, LexicalIndex, Reranker, LlmProvider, Guard backends, Graph client, R2, Resend, Auth. Dependency injection at the composition root.
2. **Single owner per datastore and per schema.** One migration home each (§4.4). No ad-hoc DDL.
3. **Contracts first.** Define schemas (Zod / Pydantic / OpenAPI) before implementation; generate clients/types; fail CI on drift.
4. **Idempotency everywhere.** Idempotency keys on mutating APIs; deterministic ids (`uuid5`); `MERGE`/`ON CONFLICT` upserts; replay-safe workflow steps; approval execution bound to payload hash.
5. **Fail fast on config.** Validate env and `policies/*.yaml` against schemas at startup; refuse to boot on missing/invalid config or embedding-space mismatch.
6. **Explicit budgets and timeouts** on every loop, call and queue (time, tokens, cost). No unbounded recursion, retries, or fan-out.
7. **Graceful degradation over hard failure** (§15.3). Define and test the degraded behavior of each dependency.
8. **Secure by default / least privilege / defense in depth**: gateway, guardrails, hydration-time ACL, RLS, approvals. Deny by default.
9. **Derived data is disposable.** Never store in Neo4j anything that cannot be rebuilt.
10. **Prompts are code.** Versioned files in `packages/prompts` with tests/evals; no inline prompt strings in business logic; record `prompt_version` in run metadata.
11. **Policy is data** (`policies/`), validated, versioned, reviewed like code.
12. **Cost is a constraint, not an afterthought**: meter, budget, and review it per feature.
13. **Determinism where possible.** Temperature 0 for routing/grading/extraction; structured outputs with schema validation and bounded repair retries.
14. **Observability is a feature.** Every request traceable end to end by `request_id`.
15. **12-factor config**, immutable deploys, Infrastructure as Code, no manual server edits.
16. **Small, reviewable changes**: trunk-based, short-lived branches, Conventional Commits, SemVer for contracts, ADRs for decisions.
17. **Quality gates in CI**: format, lint, strict typecheck (`tsc --strict`, `pyright`/`mypy --strict`), unit + integration tests, contract check, Cypher tenant-lint, policy-schema validation, nginx config test, secret scan, dependency/container audit, eval smoke.
18. **YAGNI with seams.** Build only the current phase, but keep the ports so later phases slot in.

### 17.1 Anti-patterns (do NOT do)
- Letting the LLM write Cypher/SQL, choose tenant ids, or pick approvers/recipients unchecked.
- Exposing `api`, Neo4j/Bolt, or the Python processes publicly; proxying Neo4j through nginx.
- Adding an L7 load balancer, or splitting `api` into microservices, without an ADR trigger (§4.6).
- Proxying API/SSE traffic through Vercel functions; secrets or service tokens in Vercel/`NEXT_PUBLIC_*` variables; wildcard CORS, or `*.vercel.app` allowed on prod; pointing Preview deployments at the prod backend.
- Buffering uploads in a Worker; polling Neon in a loop; frequent keep-alive crons.
- Treating a queue as a source of truth; putting document text, prompts or PII in queue messages; running ingestion in the same process as `graph-api`; relying on queue ordering or exactly-once delivery.
- Returning chunk text from the graph service or from any cache (bypasses ACL hydration).
- Caching answer text or cross-tenant LLM responses.
- Hard-coding model IDs, dimensions, prices, thresholds, or limits.
- Using `pg_search` on Neon (deprecated); assuming BM25 availability without the spike.
- Running the guard LLM on every request on the free allocation.
- Storing secrets, raw documents or full prompts in logs.
- Aggregating `RELATES` edges at write time.
- Skipping human approval for email/deletion "for convenience"; one-click approval links in email.

---

## 18. Repository layout and tooling

Monorepo organized by **layer** (apps / services), **shared libraries** (packages), **data contracts** (db, graph, policies), and **operations** (infra, docs, evals).

```
.
├─ agent.md                         # this file (symlink AGENTS.md / CLAUDE.md if needed)
├─ README.md   Makefile   .env.example   .editorconfig
├─ package.json   pnpm-workspace.yaml   turbo.json   tsconfig.base.json
│
├─ apps/
│  ├─ gateway/                      # PUBLIC Worker: the API gateway
│  │  ├─ src/
│  │  │  ├─ index.ts
│  │  │  ├─ middleware/             # request-id, sanitize-headers, auth, plan, rate-limit, budget, validate, cors, kill-switch
│  │  │  └─ forward.ts              # service-binding call to api, trusted headers
│  │  └─ wrangler.jsonc
│  ├─ api/                          # PRIVATE Worker (no routes, workers_dev=false)
│  │  ├─ src/
│  │  │  ├─ index.ts   app.ts   composition-root.ts
│  │  │  ├─ routes/                 # documents, conversations, search, approvals, review, usage, runs, webhooks
│  │  │  ├─ modules/                # feature slices (use-cases): documents · retrieval · agent · approvals · email · review · metering
│  │  │  ├─ adapters/               # neon · lexical(bm25|tsvector) · reranker(workers-ai|gemini) · llm(gemini via AI Gateway)
│  │  │  │                          # · embeddings · graph-client · r2 · resend · auth(clerk) · cache(kv)
│  │  │  ├─ workflows/              # ingestion.workflow.ts · approval.workflow.ts · purge.workflow.ts · email.workflow.ts
│  │  │  ├─ durable-objects/        # tenant-budget.ts · rate-counter.ts
│  │  │  └─ queue-consumers/        # events.consumer.ts (batched idempotent usage/guardrail inserts) · webhooks.consumer.ts
│  │  └─ wrangler.jsonc
│  └─ web/                          # Phase 4: minimal console (approvals, review queue, usage, docs, audit); deployed to Vercel
│                                   #   vercel.json (headers/CSP) · public env only · generated API client from packages/contracts
│
├─ services/
│  └─ ingest-graph/                 # ONE Python 3.12 codebase (uv), ONE image, TWO processes (ADR-0006)
│     ├─ pyproject.toml   Dockerfile
│     ├─ src/ingest_graph/
│     │  ├─ entrypoints/            # graph_api.py (uvicorn/FastAPI) · ingest_worker.py (queue pull loop + job runner)
│     │  ├─ config.py
│     │  ├─ api/                    # graph-api only: routers, auth (Access token + JWT), deps, error handlers
│     │  ├─ queue/                  # Cloudflare Queues pull/ack client (QueueClient port + local fake), adaptive polling, Workflow-event sender
│     │  ├─ domain/                 # models, ports (Parser, Chunker, Embedder, Extractor, GraphStore, ObjectStore)
│     │  ├─ pipeline/               # stages: fetch · parse · chunk · scan · embed · index · extract · resolve · graph · finalize
│     │  ├─ adapters/               # r2 · neon · neo4j · gemini (AI Gateway) · clamav
│     │  ├─ graph/                  # writer.py · retriever.py · queries loader (from /graph/queries)
│     │  └─ observability/
│     └─ tests/
│
├─ packages/
│  ├─ core/                         # PURE domain logic (no I/O): fusion (RRF), routing, rerank policy, agent state machine,
│  │                                #   HITL policy engine, budget math, cache-key builders, degradation ladder
│  ├─ guardrails/                   # Guard interface + Tier-0/1/2 guard implementations, pipeline, redaction
│  ├─ contracts/                    # Zod schemas, OpenAPI, generated internal client, shared enums/errors
│  ├─ prompts/                      # versioned prompts + output schemas (route, grade, rewrite, synth, verify, extract)
│  ├─ config/                       # typed env schema, policy loaders/validators, price & plan types
│  ├─ observability/                # logger, tracing, metrics helpers (shared by gateway/api)
│  └─ testing/                      # fakes, fixtures, seed corpora helpers, tenant-leak test harness
│
├─ policies/                        # POLICY-AS-DATA (validated in CI, loaded at startup)
│  ├─ guardrails.yaml   hitl.yaml   retrieval.yaml   plans.yaml   prices.yaml   email.yaml
│  └─ schemas/                      # JSON Schemas for each policy file
│
├─ db/
│  ├─ migrations/                   # SQL (dbmate/Atlas) — single source of truth for Neon
│  ├─ seeds/
│  └─ tests/                        # RLS & leakage SQL tests
├─ graph/
│  ├─ schema.cypher                 # constraints/indexes (idempotent)
│  └─ queries/                      # closed catalog of parameterized Cypher (tenant-lint enforced)
│
├─ evals/
│  ├─ datasets/{seed,curated}/      # JSONL cases (curated from review queue, PII-scrubbed)
│  ├─ redteam/                      # injection/jailbreak/exfil corpora + adversarial PDFs
│  ├─ runners/                      # retrieval, answer, security, cost/latency
│  └─ reports/                      # gitignored
│
├─ infra/
│  ├─ terraform/
│  │  ├─ oracle/                    # VM, VCN, security lists (no inbound except restricted SSH)
│  │  └─ cloudflare/                # R2, Tunnel, Access, DNS, AI Gateway, KV, DO migrations, WAF rules
│  ├─ oracle/
│  │  ├─ compose/docker-compose.yml # neo4j · graph-api · ingest-worker · nginx · cloudflared
│  │  ├─ nginx/nginx.conf           # §5.3
│  │  ├─ neo4j/neo4j.conf
│  │  ├─ cloudflared/config.yml
│  │  └─ systemd/   scripts/        # unit files, backup/rebuild/health scripts
│  └─ cloudflare/                   # shared wrangler fragments per env
│
├─ docs/
│  ├─ architecture/                 # diagrams (C4: context/container/component), data-flow, trust zones
│  ├─ adr/                          # 0001-…
│  ├─ runbooks/                     # VM loss, Neo4j rebuild, quota exhaustion, key rotation, approval backlog, cost spike
│  ├─ api/                          # generated OpenAPI + examples
│  └─ threat-model.md
│
├─ scripts/                         # dev bootstrap, seed corpora, rebuild-graph, load tests (k6), cost report
└─ .github/workflows/               # ci.yml · deploy-staging.yml · deploy-prod.yml · nightly-evals.yml
```

Tooling defaults: **pnpm** workspaces + Turborepo; TypeScript strict; Hono; Zod; Kysely + `kysely-codegen` (typed SQL); Vitest (+ Workers pool); `@neondatabase/serverless` (WebSocket Pool for transactions; Hyperdrive is an acceptable ADR alternative); `aws4fetch` for R2 presigning; k6 for load tests. Python: `uv`, FastAPI, Pydantic v2, `psycopg` 3 + `psycopg_pool` (plain SQL, no ORM), `neo4j` driver, `google-genai` (or REST via AI Gateway), `boto3`, `tenacity`, `structlog`, `pytest`, `ruff`, `pyright`/`mypy`.

Module rule of thumb: **routes → modules (use-cases) → core (pure) → ports → adapters.** Dependencies point inward; adapters never import routes; `packages/core` and `packages/guardrails` import no vendor SDK and no `fetch`.

---

## 19. Environments, config and secrets

| Env | Neon | Workers | Oracle | LLM tier |
|---|---|---|---|---|
| local | Docker Postgres (pgvector; tsvector adapter) | `wrangler dev` (gateway + api service binding) + local R2 | `docker compose` neo4j + service + nginx | free |
| staging | **Neon branch** (per-PR branches allowed, 10/project) | staging Worker env | same VM, separate compose project/ports, small memory caps | free (synthetic data only) |
| prod | main branch | prod Worker env | prod compose | **paid** for real data |

- All config via typed env + `policies/*.yaml`: `ENVIRONMENT, LLM_TIER, AI_GATEWAY_BASE_URL, GEMINI_API_KEY, MODEL_ROUTER, MODEL_SYNTH, MODEL_EXTRACT, MODEL_JUDGE, EMBED_MODEL, EMBED_DIMS, LEXICAL_ADAPTER, RERANKER_ADAPTER, RERANK_TIMEOUT_MS, DATABASE_URL, R2_*, RESEND_API_KEY, RESEND_WEBHOOK_SECRET, CLERK_*, GRAPH_SERVICE_URL, CF_ACCESS_CLIENT_ID/SECRET, INTERNAL_JWT_SECRET, BUDGET_*, CORS_ALLOWED_ORIGINS, CORS_PREVIEW_ORIGIN_REGEX (staging only), CF_ACCOUNT_ID, QUEUE_API_TOKEN (ingest-worker only), QUEUE_INGEST_ID, QUEUE_POLL_IDLE_MS, QUEUE_VISIBILITY_TIMEOUT_S`.
- Secrets: Wrangler secrets (Workers), `.env` `chmod 600` + `sops/age` (Oracle). `.env.example` has no real values. Separate secrets per environment; rotation runbook.
- **Vercel (`apps/web`) holds only public config**: the API base URL (`NEXT_PUBLIC_API_BASE_URL` or the framework's equivalent), the Clerk publishable key, an environment label. Scope variables per Vercel environment: **Production → prod backend + prod Clerk instance; Preview → staging backend + development/staging Clerk instance**. Never put service tokens, JWT secrets or Clerk secret keys in client-exposed variables.

---

## 20. Deployment

### 20.1 Oracle VM (Terraform + Compose)
- Shape `VM.Standard.A1.Flex` within the (possibly reduced) Always Free limits; Ubuntu LTS arm64; unattended-upgrades; fail2ban; no inbound except restricted SSH.
- `docker-compose.yml` services: `neo4j` (Community, **pinned tag**, auth on, data volume, explicit heap/page-cache, internal network only), `graph-api` and `ingest-worker` (same image, different command and resource limits; `ingest-worker` publishes no port), **`nginx`** (§5.3, internal network, only port 8080 to cloudflared), `cloudflared` (Tunnel → `nginx:8080`). Containers run non-root, read-only FS where possible, memory limits, `restart: unless-stopped`, healthchecks.
- Neo4j recovery path is `rebuild-graph` (derived data); optionally snapshot the block volume.
- Runbooks: VM loss, Neo4j corruption, rebuild graph, rotate secrets, Gemini quota exhaustion, Neon storage nearing cap, approval backlog, cost spike, guard-flag spike.

### 20.2 Cloudflare
- Wrangler config per env for `gateway` and `api`; Terraform for R2, Tunnel, Access, DNS, KV, AI Gateway, DO migrations, WAF rules. Low-frequency Cron Trigger (hourly/daily) for retention cleanup and reconciliation only. Set `limits.cpu_ms` and `limits.subrequests` explicitly to cap runaway cost.
- **Workers Paid** for production. `api` has no routes and `workers_dev=false`.

### 20.3 Neon
- SQL migrations via CI (`dbmate` or Atlas), applied to a branch first, then promoted. Never auto-migrate prod from a developer laptop. Search extensions enabled via migration after the Phase 1 spike.

### 20.4 CI/CD (GitHub Actions)
PR: lint → typecheck → unit → integration (containers) → contract check → policy-schema validation → Cypher tenant-lint → nginx test → eval smoke (retrieval + red-team subset) → preview deploy. Merge to `main`: deploy staging → smoke + latency check → manual approval → prod. Rollback = redeploy previous Worker version / image tag; DB migrations are forward-compatible (expand/contract).

### 20.5 Vercel (`apps/web`)

- **Project**: Root Directory `apps/web`; allow the build to read files outside the root so workspace packages (`packages/contracts`) resolve; build through pnpm/Turborepo; skip builds when neither `apps/web` nor `packages/contracts` changed (verify the current ignored-build-step mechanism).
- **Environments**: Production (`app.<domain>`) → prod backend; staging alias (`staging-app.<domain>`) and per-PR Preview URLs → staging backend only. Variables are scoped per environment (§19).
- **DNS/TLS**: `app.<domain>` points at Vercel (DNS-only in Cloudflare; do not proxy Vercel through Cloudflare unless Vercel's current guidance allows it); `api.<domain>` is the Cloudflare gateway route.
- **Flow**: PR → preview deployment with required checks (lint, typecheck, contract-drift, CSP test) → merge to `main` → staging deployment → smoke (UI loads, sign-in works, one `/v1/search` call through the real CORS path, SSE streams unbuffered) → manual approval → promote to production. Rollback = re-promote the previous Vercel deployment.
- **Security**: enable deployment protection on previews; restrict who can deploy (Vercel seats = deployers); production environment variables are not exposed to Preview; CSP/headers live in `apps/web/vercel.json` and are tested in CI.
- **Spend**: configure a Vercel spend-management threshold and alert (§14.8).

---

## 21. Roadmap and acceptance criteria

**Phase 0 — Foundations and edge**
Repo/tooling/CI, Terraform skeleton, `gateway` + private `api` Workers (service binding), Oracle compose with **cloudflared → nginx → `graph-api` skeleton** plus an `ingest-worker` skeleton that only pulls/acks a test queue message, Access + signed-JWT, auth verification, tenant model + RLS, `policies/` + schema validation, structured logging with request ids, kill switch, **Vercel project for `apps/web` with domains, CORS allow-list and CSP baseline (a stub page calls `/healthz` through the real browser CORS path)**.
*Accept:* public request → gateway → api works; `api` is unreachable directly; request reaches `graph-api` only via Tunnel+nginx and `ingest-worker` has no inbound route; direct hits to nginx paths outside the allow-list return 404; RLS leakage test passes; a page served from the Vercel staging origin can call the gateway while a disallowed origin receives no CORS headers; CI green.

**Phase 1 — Ingestion + vector + BM25 search + metering**
Upload flow, ingestion workflow (**enqueue on `ingest-jobs` + `waitForEvent`**), `ingest-worker` pull loop, `events` and `webhooks` queues with idempotent consumers, **Queues spike + ADR-0008** (pull-consumer DLQ, lease extension, empty-pull billing, Free-plan behavior, Workflow Events REST call), parse/chunk/scan/embed/index stages, `embedding_spaces`, **BM25 spike + ADR-0005 (adapter choice)**, `/v1/search` with RRF, ACL-filtered hydration, query-embedding and retrieval-id caches, AI Gateway for Gemini, quota governor, **`usage_events` metering**, storage/CU metrics.
*Accept:* a 50-page PDF ingests end to end; killing `ingest-worker` mid-job resumes via redelivery; a lost `ingest-done` event is recovered by the timeout path; BM25 + vector outperform either alone on the seed set (recall@k/nDCG reported); ACL/tenant/cache leakage tests pass; filtered-ANN recall test passes; every paid call produces a usage event.

**Phase 2 — Reranking + GraphRAG**
`Reranker` port with Workers AI adapter (+ Noop, optional Gemini), rerank views, timeout/fallback, threshold calibration; extraction, resolution, Neo4j writers, `extraction.jsonl`, `rebuild-graph`, graph retrieval templates, entity linking, graph channel fusion, circuit breaker.
*Accept:* **fused+rerank shows measurable nDCG gain over fused-only** on the eval set; p95 `/v1/search` < 800 ms warm; multi-hop cases improve with graph; killing Neo4j/reranker degrades gracefully; graph rebuild (a queue job) uses zero LLM calls; a concurrent ingestion keeps `graph-api` retrieval within its latency budget; Cypher tenant-lint green.

**Phase 3 — Read-only agent + guardrails**
Router, state machine (ROUTE→…→VERIFY), budgets, SSE streaming, conversations, citations, abstention, **guardrail pipeline (Tier-0 + selective Tier-1 + output guards)**, ingestion-time scan/quarantine, run traces with `degraded[]`, latency instrumentation.
*Accept:* eval gates met (groundedness, citation precision, abstention); red-team **tool-execution ASR = 0** (read-only tools) and benign FP < 1%; p95 TTFT < 3 s on the staging load test; degraded ladder tested.

**Phase 4 — Actions, HITL and console**
Policy engine + `hitl.yaml`, approvals API + Workflow `waitForEvent`, payload-hash execution, email tools (Resend, outbox, webhooks, idempotency), ingestion/deletion tools, review queue + feedback, audit log, **minimal `apps/web` console deployed on Vercel**.
*Accept:* adversarial-injection evals never execute a send/delete; dynamic escalation works; T3 requires second approver/step-up; expired approvals fail closed; deletion purges R2/Neon/Neo4j and is verified; every action audited.

**Phase 5 — Cost governance and hardening**
`TenantBudget` DO, plans/features enforcement, cost dashboards/alerts, AI Gateway Spend Limit, load/soak tests against SLOs, backup/restore drills, runbooks, threat-model review, tenant offboarding, move to **paid Gemini tier** and enable the free-tier data guard in prod.
*Accept:* budgets enforced pre-spend (tests prove no overspend beyond reservation slack); cost/query SLOs measured and met; load test meets latency SLOs; restore drill passed; §12.3 checklist fully green.

**Phase 6 — Optional/scale**
Community detection + summaries for `global` route, answer-text/semantic cache (with strong invalidation), cross-encoder fine-tuning or alternative rerankers, OCR, more formats, DO-based LLM leasing, DB-per-tenant for large customers, managed graph host if Oracle becomes a constraint; **HA** via a second VM with `cloudflared` replicas or Cloudflare Load Balancing (ADR-0004).

---

## 22. Assumptions and open questions

Defaults the agent should use unless the owner overrides. **BLOCKING** items must be confirmed before the phase that needs them.

| # | Item | Default | Needed by |
|---|---|---|---|
| 1 | Auth provider | Clerk behind `AuthProvider` port | **BLOCKING** Phase 0 |
| 2 | Domain on Cloudflare for gateway/Tunnel/Access/Resend sender | `<your-domain>` | **BLOCKING** Phase 0 |
| 3 | Oracle home region / Neon region | nearest to users; same continent | **BLOCKING** Phase 0 |
| 4 | Expected scale (docs, chunks, tenants, QPS) | ≤ 2k docs, ≤ 100k chunks, ≤ 20 tenants, ≤ 5 QPS | Phase 1 |
| 5 | BM25 adapter (lakebase_bm25 vs tsvector) | decided by Phase 1 spike (ADR-0005) | Phase 1 |
| 6 | Reranker | Workers AI `bge-reranker-base`; verify token limit | Phase 2 |
| 7 | Entity ontology | default list in §7.2 | Phase 2 |
| 8 | Guardrail strictness per plan, PII policy per tenant | `policies/guardrails.yaml` defaults | Phase 3 |
| 9 | SLOs (§16.1) and latency budget (§15.1) | as listed | Phase 3 |
| 10 | Console scope | minimal approvals/review/usage/audit SPA only | **BLOCKING** Phase 4 |
| 11 | Email policy (domain allow-list, limits) | tenant-domain allow-list + T2 approval | **BLOCKING** Phase 4 |
| 12 | Approver rules (requester ≠ approver for T2?) | T2 allowed self-approve by role; T3 requires second approver | Phase 4 |
| 13 | Plans and pricing tiers, cost SLO values (`$X/$Y/$Z`) | to be set from Phase 3 measurements | Phase 5 |
| 14 | Trace/log retention | 30 days metadata | Phase 3 |
| 15 | Compliance needs (GDPR, SOC2, data residency) | none assumed; design supports deletion/audit | before prod |
| 16 | Paid Gemini billing owner and budget | to be set | **BLOCKING** before prod |
| 17 | Embedding dims | 768 (`halfvec`) | Phase 1 (ADR) |
| 18 | Oracle account type | upgrade to PAYG, stay within Always Free | Phase 0 |
| 19 | AI Gateway plan limits (logging retention, cache, guardrails) | verify on the account | Phase 1 |
| 20 | Queues spike: pull-consumer DLQ, visibility-timeout extension, billing of empty pulls, Free-plan behavior, Workflow Events REST call (ADR-0008) | verify; the design works without them | Phase 1 |
| 21 | HA requirement (RTO/SLA beyond 99.5%) | none in v1; revisit with ADR-0004 | before prod |
| 22 | Frontend framework and scope (owner's own UI vs minimal console only) | framework-agnostic client calling `/v1`; if no preference: Next.js (App Router) or Vite + React with **no business logic in Vercel server code**; coding-agent scope = API + minimal console | Phase 0 (CORS/CSP) |
| 23 | Vercel plan, team seats and domains (`app.<domain>`, `api.<domain>`, `staging-app.<domain>`) | Hobby for dev only; **Pro before real customers** (confirm commercial-use terms, §14.8) | **BLOCKING** before prod |

---

## 23. Definition of Done (every PR / phase)

- Meets the phase acceptance criteria; no scope from later phases.
- Types strict, lint clean, tests added/updated, CI green, evals (quality, security, cost, latency) not regressed.
- Contracts regenerated; migrations reviewed (expand/contract); no manual infra changes.
- Security: tenant filters present, no secrets/PII in logs, new tool/endpoint has authz + guardrails + HITL tier + audit; policies validated.
- Cost/latency: new paid call is metered and budgeted; new stage has a timeout, fallback and latency budget.
- Observability: logs/metrics/traces added; alerts updated where relevant.
- Docs: ADR for any new decision, runbook updated, `.env.example` and `policies/` updated.

---

## 24. References (verified 2026-11-28; re-check before relying)

- Oracle Always Free resources: https://docs.oracle.com/iaas/Content/FreeTier/resourceref.htm
- Oracle Always Free Ampere A1 reduction (InfoQ): https://infoq.com/news/2026/07/oracle-cloud-free-tier-limits/
- Neon Free plan limits: https://neon.com/faqs/free-plan-limits-and-quotas · Plans: https://neon.com/docs/introduction/limits
- Neon pgvector + autoscaling: https://neon.com/docs/ai/ai-scale-with-neon
- Neon Lakebase Search BM25 (`lakebase_text`): https://neon.com/docs/extensions/lakebase-text
- Neon `pg_search` deprecation / migration: https://neon.com/docs/extensions/migrate-pg-search-to-lakebase-text
- `pg_textsearch` v1.0 (PostgreSQL news): https://www.postgresql.org/about/news/pg_textsearch-v10-3264
- pgvector types and index limits: https://github.com/pgvector/pgvector
- Cloudflare Workers limits: https://developers.cloudflare.com/workers/platform/limits/ · Pricing: https://developers.cloudflare.com/workers/platform/pricing/
- Cloudflare subrequest limit change: https://developers.cloudflare.com/changelog/2026-02-11-subrequests-limit
- Cloudflare Workflows limits/pricing: https://developers.cloudflare.com/workflows/reference/limits · https://developers.cloudflare.com/workflows/reference/pricing
- Cloudflare Durable Objects pricing/limits: https://developers.cloudflare.com/durable-objects/platform/pricing
- Cloudflare Queues pricing: https://developers.cloudflare.com/queues/pricing/ · limits: https://developers.cloudflare.com/queues/platform/limits/ · pull consumers: https://developers.cloudflare.com/queues/configuration/pull-consumers/
- Cloudflare Workflows events (`sendEvent`, `waitForEvent`): https://developers.cloudflare.com/workflows/build/events-and-parameters/
- Vercel Hobby plan: https://vercel.com/docs/plans/hobby · Pro plan: https://vercel.com/docs/plans/pro-plan · Fair use guidelines: https://vercel.com/docs/limits/fair-use-guidelines
- Cloudflare Workers AI pricing: https://developers.cloudflare.com/workers-ai/platform/pricing/
- Workers AI reranker `bge-reranker-base`: https://developers.cloudflare.com/workers-ai/models/bge-reranker-base
- Cloudflare AI Gateway features: https://developers.cloudflare.com/ai-gateway/features/
- Neo4j Query API: https://neo4j.com/docs/query-api/current/ · HTTP API endpoints: https://neo4j.com/docs/http-api/current/endpoints/
- Gemini API rate limits: https://ai.google.dev/gemini-api/docs/rate-limits
- Gemini API billing/data use: https://ai.google.dev/gemini-api/docs/billing
- Gemini pricing (free vs paid, "used to improve our products"): https://ai.google.dev/pricing
- Gemini models: https://ai.google.dev/gemini-api/docs/models
- Gemini Embedding (MRL, dims): https://developers.googleblog.com/gemini-embedding-text-model-now-available-gemini-api/
