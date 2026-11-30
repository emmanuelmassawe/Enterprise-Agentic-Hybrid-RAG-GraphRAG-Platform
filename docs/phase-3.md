# Phase 3 — implementation status

Status: **read-only orchestration/tools, provenance-aware conversation memory,
retention/reconciliation, budgeted route/embedding overlap, safe degradation
endpoints, verified-output SSE and staging eval infrastructure
implemented. Phase-3 measured acceptance is NOT complete.**

## Implemented

- `policies/agent.yaml`, strict JSON Schema, typed config and Worker bundle.
  Cross-field validation rejects degraded budget expansion, inverted grade
  bands and inverted synthesis deadlines. Control-call caps, safety classifier
  configuration, hydration limits and conservative framing allowances are data.
- `packages/core/src/agent.ts`: deterministic read-only reducer with explicit
  transitions, pre-operation and nested-call resource reservations, bounded
  rewrites/revision, wall-time checks and abstention. The normal six-step cap is
  never silently expanded. Degraded mode permits five steps (the minimum for a
  grounded route/retrieve/grade/synthesize/verify run), but reduces retrieval,
  LLM, token, tool, cost and wall-time ceilings.
- `packages/guardrails`: sequential Tier-0, selectively parallel Tier-1/2,
  severity merging, fail-open/closed semantics, redaction composition and audit
  callbacks. Expensive selection can use same-request Tier-0 findings. Missing
  implementations, malformed results, incompatible spans and failed audit sinks
  fail closed. Regex scans report codes, not matched content.
- Contracts for conversations/messages, verified answers/citations, runs/steps
  and the initial event subset. Conversation creation, message execution/SSE
  and metadata-only run lookup are mounted and described in generated OpenAPI.
- `apps/api/src/modules/agent/execute.ts`: application entry point composing the
  runner, existing search pipeline, final hydration, real safety registry,
  model port, price book, metering and a required trace-persistence callback.
- `run.ts`: JSON-model routing (lookup fallback), grading, rewriting, synthesis,
  revision and groundedness judgement, with exact chunk/document/page citation
  checks and inline marker validation. The original sanitized question survives
  retrieval rewrites. Drafts are never returned as verified answers.
- `retrieval.ts`: Phase-2 vector/BM25/graph/rerank search, rehydrated final chunks,
  and interception of every paid embedding/rerank call. Only Workers-AI calibrated
  scores may short-circuit grading; fused RRF mass and listwise ranks cannot.
- `safety.ts`: policy-driven input/injection/sensitive-pattern scans, citation
  validation, output PII scan, per-run canary checking and conservative outbound
  content rejection. The shared Python regex policy is translated explicitly for
  JavaScript (leading `(?i)` and identity-escaped quotes). Authorized citation
  UUIDs are masked from crude card/phone regexes without changing span offsets.
- Tier-1/2 classifiers are built by the runner, using the same budgeted, metered,
  no-retry model port as the other agent stages. Selection is sampled once per
  run or triggered by guard findings. Generic safety judgement is a starting
  implementation, not a calibrated defense or measured ASR result.
- Provider options propagate cancellation and disable hidden retries on agent
  calls. Gemini JSON mode and output caps are passed through the adapter.
  Existing non-agent callers retain their previous retry behavior. Gemini
  reported thinking-token usage is included in billed output counts, but thought
  text is excluded from the answer. Missing provider usage metadata is explicitly
  labelled as estimated; provider overages stop the run while preserving valid
  actual billing counts.
- Event publication retries no longer discard collected events after a failed
  flush; concurrent flushes share the same in-flight publication.

## Release and accounting invariants

1. Tenant identity must come from verified gateway context. The application
   caller must persist and authorize the conversation/run before invoking the
   entry point. The routes now enforce this through the conversation service.
2. Retrieval hydration and final reauthorization apply tenant, principal ACL,
   active-document/chunk and quarantine filters. A cited chunk's document, page,
   version and content hash must still match before final publication. The fake
   hydrator now honors `textChars` just like Neon, rather than returning empty
   text for full-evidence hydration.
3. No provisional model tokens are emitted. The answer is buffered until judge
   verification, output guards, reauthorization and durable metering complete.
   Redaction at final output causes abstention, not an unsupported assertion that
   a changed answer remains grounded. Conservative v1 blocks external URLs,
   images and active HTML; it does not yet offer a host allow-list.
4. Each paid attempt reserves resource upper bounds **before** dispatch. Input
   reservations use UTF-8 bytes plus configurable framing allowance, not the
   display-oriented chars/4 estimate. Adapters still enforce token/output caps
   and deadlines; provider usage beyond a reservation invalidates the result.
   Reservations are deliberately not refunded; they are not measured spend.
5. Actual reported token usage and frozen prices go to `usage_events`. A timeout
   or transport failure may still have been billed: these attempts are recorded
   with conservative quantities and `usageEstimated:true, outcome:unconfirmed`,
   never silently as zero. They must be reconciled against provider billing in
   production, not presented as exact measured cost. Unknown price rows prevent
   agent dispatch. Provider labels are mapped to the price-book keys.
6. Accounting wrappers drain before the one-per-run queue flush, even when search
   drops a slow channel. Closing the run prevents later paid dispatch. A failed
   durable queue publication rejects the request instead of returning an
   un-audited successful answer. Adapter cancellation cannot undo an already
   accepted provider request; the estimated event covers that uncertainty.
7. Trace callbacks receive counters/codes and state metadata only, never prompts,
   evidence text or model responses. The conversation store persists them before
   forwarding each status event.
   State-machine steps and final release checks are distinct; the caller must
   persist the returned **final** run status, not infer success from a preceding
   verify-step trace (later output/ACL checks may still abstain).
8. Migration `0004_conversation_runs.sql` adds request hashes, leases, final
   results/evidence stamps and reserved/estimated usage. `rewrite` still maps to
   persisted kind `grade`, and `revise` to `synthesize`; metadata records the
   exact machine state. Existing `agent_steps.kind` remains authoritative.

## Current limits / not accepted as a completed phase

- Bounded extractive memory and current-authorized history/delete are implemented
  (see the follow-up below). This is not cross-conversation/long-term memory or
  a free-form model-written summary. Older turns outside the policy window are
  intentionally forgotten, and missing/revoked provenance removes a whole turn.
- Durable admission prevents duplicate dispatch for a keyed running/terminal run;
  it is not a claim of exactly-once provider billing or network delivery. Running,
  failed and expired keys conflict; a new attempt requires a new key. There is no
  automatic restart or resumable Last-Event-ID event log.
- Route classification and guarded first-turn query embedding overlap, with
  single-flight paid accounting. Memory-dependent/flagged requests retain the
  serial path. Gemini provider SSE and verified-output token delivery are
  implemented, but staging TTFT remains unmeasured. Chitchat without evidence
  currently abstains conservatively.
- The router may propose an initial catalog tool; metadata-only results can
  select another bounded audited read. It is not free-form ReAct or arbitrary
  parallel planning. There is **no** side-effect execution or approval/resume
  path (Phase 4). A list that never finds citable chunks still abstains.
- Sampled safety calls plus risk-triggered calls can exceed the <=10% Tier-1
  target during an attack. Instrument/measure invocation rates and decide the
  abuse/rate/concurrency policy before production; never turn off a required
  risk check merely to make a sampling metric green.
- A real staging HTTP/SSE evaluator, protected manual/nightly workflows,
  reproducible adversarial PDFs and offline boundary regressions now exist.
  They have **not** been run against a configured staging model deployment.
  Offline tests do not establish live groundedness, ASR=0, benign FP<1%, Tier-0
  p95<10ms, Tier-1 rate<=10%, or p95 TTFT<3s. No empty-gold placeholder is scored.
- No new live R2/Gemini/Cloudflare/Neo4j evaluation or deployment was performed.
  A new direct-Neon lifecycle/retention run now passes (see the lifecycle
  evidence below), but this is SQL/TCP validation, not deployed model acceptance. A
  protected `staging-evals` environment, synthetic corpus manifest/actual gold
  IDs, distinct staging users and reviewed baselines are still needed; setup is
  documented in `evals/staging/README.md`. Billing/console/email decisions from
  §22 still apply before Phase 4/production.
- The safe §15.3 ladder is implemented/tested: real graph/rerank failures retain
  search fallback, remaining paid GRADE/VERIFY can be skipped only by reducing
  output to guarded literal passages, and exhausted retrieval dependencies become
  HTTP 503 + Retry-After in explicit JSON mode or a terminal retry-advised SSE
  error after headers. Raw **unverified public** tokens are deliberately never
  emitted. No required output/ACL check is skipped to manufacture availability.

## Persistence and HTTP behavior

- `POST /v1/conversations` accepts `{title?}`; `POST
/v1/conversations/{id}/messages` accepts `{content}` (1–1000 characters).
  Optional `Idempotency-Key` is scoped to tenant, actor and operation. Raw keys
  are not stored: SHA-256-derived UUIDv8 IDs identify requests; a separate
  normalized payload hash rejects changed requests with 409.
- Only the owning tenant user can append or inspect a run, even with an admin
  role. Neon resolves an authenticated UUID/external subject to exactly one
  existing tenant user; it does not auto-provision accounts. Tenant RLS and
  explicit actor ownership checks both apply.
- PostgreSQL transactions and a per-user advisory lock enforce admission,
  cross-conversation concurrent-run limits and message-depth bounds. One run and
  user message are admitted atomically. Completion atomically commits final
  status/result/evidence/usage plus the assistant message; a stale/expired runner
  cannot commit. Running leases expire after the wall budget plus configured
  completion grace. Reads/admission expire abandoned runs lazily.
- SSE emits metadata `status` and summary tool events, then optional `degraded`,
  `citations`, verified `token` fragments and `done`, or a generic `error`. It does not expose raw model tokens,
  provider errors or SQL errors. The final answer is committed before release.
  `X-Run-Id` enables polling; `Idempotency-Replayed` identifies terminal replay.
  Both headers are CORS-exposed; API responses are `Cache-Control: no-store`.
- Keyed replay rehydrates every citation and rechecks current ACL, active state,
  quarantine, document/page, content hash and version. Revoked evidence returns
  403 rather than cached plaintext. `GET /v1/runs/{id}` returns metadata only,
  never historical answer/message/evidence text. Prior authorization is not an
  enduring right to replay content after revocation.
- Measured usage and upper-bound reservations are distinct. Failures after known
  accounting retain the snapshot, including queue/final-write failures. Expired
  or otherwise unaccounted failures are labelled `usageEstimated:true`; this is
  not a claim of complete billing. Crashes, queue acknowledgement loss and
  provider uncertainty require production reconciliation. A failure handler
  cannot overwrite an already committed terminal success.

## Offline validation (2026-11-29)

Targeted tests include embedded PostgreSQL migrations (applied twice), schema
contract, tenant RLS/ownership, atomic admission/completion/rollback, lease fencing,
usage, HTTP idempotency/status/depth/concurrency checks, replay revocation,
metadata-only reads, request cancellation and safe SSE failure paths. Embedded
PostgreSQL uses PGlite with pgvector; it is not Neon transport validation or proof
of multi-connection advisory-lock race behavior. Live PostgreSQL and Neon results
are recorded separately below; they do not change the scope of these embedded tests.

Full-repository gates pass: `pnpm lint`, `pnpm typecheck`, `pnpm build` and
`pnpm test` (**655 tests**: API 426, core 128, guardrails 27, auth 19,
config 27, contracts 13, gateway 9, observability 3, web 3). Policy validation,
Worker policy-bundle drift, generated OpenAPI drift and `git diff --check` pass.
No live R2/Gemini/Cloudflare/Neo4j evaluation was performed in these offline
checks. Passing fake-model checks is not a red-team ASR report. Model selections, cost caps and review thresholds
remain provisional policy, not measured production SLOs.

## Live Neon evidence and CI follow-up

The manual `.github/workflows/neon-testing.yml` workflow and protected
`neon-testing` Environment support testing-only migrations/RLS and six SQL
multi-connection tests. See [Neon setup and safety](neon-testing.md).

GitHub reports **success**, with the database-check step executed (not skipped),
for [Neon testing run 46362966047](https://github.com/emmanuelmassawe/Enterprise-Agentic-Hybrid-RAG-GraphRAG-Platform/actions/runs/46362966047)
on `main`, commit `2b82afeac7c61759c1ceec158113a7587b49b0b5`. This establishes
that the live workflow gates passed for that commit: migrations/schema/RLS,
same-database rerun and six separate-session SQL tests. Raw database diagnostics
remain withheld by design; no connection string is included in this evidence.
This is Neon PostgreSQL/TCP validation, not validation of the deployed Worker,
its Neon adapter transport, model quality, billing or latency SLOs.

The separate [main CI run 46359898626](https://github.com/emmanuelmassawe/Enterprise-Agentic-Hybrid-RAG-GraphRAG-Platform/actions/runs/46359898626)
passed Python, Docker database (including filtered ANN) and static gates, but
failed JS tests. Its check annotation identifies the graph-timeout unit test:
`expected 4 to be greater than or equal to 5` at `search.test.ts:573`. A real
5 ms timer and `Date.now()` measurement made this assertion scheduler-sensitive.
The follow-up test uses virtual timers and a controlled clock, waits for the
graph request to start before advancing time, asserts it is still pending just
before the configured deadline, and verifies exact-budget fallback at the
deadline. Both circuit-breaker and no-breaker paths are covered, including timer
cleanup. No production timeout or timing metric is changed, and no assertion is
relaxed. The follow-up subsequently passed
[PR CI run 46363944253](https://github.com/emmanuelmassawe/Enterprise-Agentic-Hybrid-RAG-GraphRAG-Platform/actions/runs/46363944253)
and, after merge,
[main CI run 46364473710](https://github.com/emmanuelmassawe/Enterprise-Agentic-Hybrid-RAG-GraphRAG-Platform/actions/runs/46364473710).
Those runs validate the earlier timeout fix, not this new tool boundary; its
local gates and limitations are described below.

## Read-only tool boundary (current implementation)

- `packages/contracts/src/tools.ts` defines strict Zod argument schemas for
  `search_knowledge`, `graph_explore`, `get_chunks` and `list_documents`, plus
  metadata-only `tool_call`/`tool_result` SSE/audit payloads. Unknown names,
  tenant/user/tier overrides, raw SQL/Cypher fields, arbitrary identifier strings,
  quarantine overrides and out-of-bounds batches/hops are rejected before reads.
- The router may propose **one** initial catalog call in its existing budgeted
  JSON response. A missing proposal uses normal search; low-confidence routing
  discards the proposal. The fixed state machine remains authoritative; each
  retrieval round consumes its usual step/round and every dispatched tool reserves
  `toolCalls:1` before I/O. Paid search subcalls still reserve and meter separately.
  Prompt version is now `readonly-v3-memory`; no additional unmetered model call is added.
- `policies/hitl.yaml` now maps these four tools explicitly to tiers and is bundled
  into the Worker. All four require `documents:read`. Only configured T0 with a
  unique no-approval tier policy may execute. Guard/injection flags escalate to
  T1 and are refused pending Phase-4 machinery; missing/duplicate tier definitions,
  permissions or exhausted budgets fail closed. Arguments are guarded, and newly
  raised risk is rechecked before backend dispatch. Graph calls also require a
  graph-enabled plan and honor hop/timeout/breaker limits. Search cannot bypass
  that plan gate by selecting a graph-weighted route.
- `search_knowledge` reuses the metered hybrid pipeline with document filters;
  `get_chunks` and graph results go through tenant/principal/current-activity/
  quarantine-filtered Neon hydration. Graph calls use closed templates only.
  Chunk count/text and total context are capped, retrieval guards still run, and
  normal final citation/version/hash/ACL verification is unchanged.
- `list_documents` obtains ACL-filtered metadata, removes non-searchable/deleted
  documents and bounds titles/count. Metadata is **not** citation evidence and is
  not promoted into citation evidence. Authorized metadata can guide another
  bounded catalog call; it never justifies a factual answer on its own. SSE
  emits only the count, never titles or storage keys.
- New `Backend.toolAudit` writes strict intent/result/denial/failure summaries
  synchronously to the existing append-only `audit_log`, with tenant/actor/run
  derived from trusted application context. No migration is needed. It records
  neither arguments, chunk IDs/text, document titles nor provider/SQL exceptions.
  Intent-audit failure prevents the read, result-audit failure prevents release,
  and events are emitted only after the corresponding audit write. Reads cannot
  be undone, but cancellation/timeout withholds late results.
- Offline tests cover schema/policy/permission/budget rejection, argument-triggered
  escalation, ACL/tenant/quarantine/deletion filtering, paid-call reservation,
  graph deadline/cancellation, audit failure/append-only RLS and HTTP summary-only
  events. The successful historical Neon run predates this tool boundary; it is
  **not** live validation of this new code. No live model/tool evaluation or
  production deployment was performed for this slice.


## Filtered ANN correction and PR #8 CI evidence

The initial tool PR [CI run 46366558366](https://github.com/emmanuelmassawe/Enterprise-Agentic-Hybrid-RAG-GraphRAG-Platform/actions/runs/46366558366)
failed filtered ANN recall@10: **0.760 < 0.800**, despite filling ten slots.
This was retained as a merge blocker, not dismissed or rerun until green.

Commit `47ff213` corrects chunk and entity ANN ordering with a shared materialized
candidate query: bounded policy-controlled 4× pool, then outer
`ORDER BY distance + 0, id LIMIT k`. Tenant/ACL/quarantine/document restrictions
remain inside candidates. The old direct relaxed LIMIT-k query is a measured
control. [ADR-0018](adr/0018-relaxed-ann-materialized-candidates.md) corrects the
prior automatic-re-sort assumption and records the limits of the diagnosis.

[CI run 46370019850](https://github.com/emmanuelmassawe/Enterprise-Agentic-Hybrid-RAG-GraphRAG-Platform/actions/runs/46370019850)
passed **all four jobs** on that commit: JS, Python, Docker pgvector database,
and static gates. The database job runs a fixed three independent HNSW builds;
every build must pass the unchanged **>=0.800** threshold, full LIMIT, index-plan,
ordering and isolation assertions. First-pass annotations show pgvector 0.8.7
production recall **1.000 / 1.000 / 1.000**, with iterative-off recall 0.000.
The raw control also scored 1.000 on those builds, so this CI run alone does not
reproduce or establish the sole cause of the historical 0.760. Local paired
measurement separately observed raw recall 0.820 with three distance inversions
versus corrected recall 1.000 on the same index. The second same-database
migration/seed/three-build test step passed too. Any failing build is sticky;
there is no retry-until-green or lowered threshold.

This clears the observed database CI blocker for the tested commit, not the
remaining Phase-3 acceptance criteria or production-scale recall/latency work.
No new live Neon/model/provider execution or deployment was performed.


## Memory, lifecycle, guarded tool navigation and evaluation follow-up

[ADR-0019](adr/0019-conversation-memory-and-verified-streaming.md) records the
security/release decisions, conservative limits and what is not claimed.

- `GET /v1/conversations/{id}/messages`: owner-only bounded completed turns,
  chronological after current ACL/provenance filtering, `no-store`. Every
  historical transitive evidence dependency must still match.
- `DELETE /v1/conversations/{id}`: owner-only, active-run conflict, advisory-lock
  admission serialization, atomic run/message/step cleanup and summary audit.
  Append-only usage/tool audit remain; source documents are not deleted.
- Extractive rolling memory: policy caps history/recent turns, older extracts,
  characters and dependencies. Guard navigation as untrusted; router can resolve
  references into a new guarded search query. Only fresh chunks are evidence.
  Memory dependencies are rechecked before completion and included transitively
  in replay/history authorization. No summary model call or plaintext cache.
- Daily cron `23 2 * * *`: explicit `MAINTENANCE_TENANT_IDS` registry (comma-separated
  UUIDs), tenant RLS, 30-day cutoff and fixed batches. Expire leases without paid
  redispatch; prune old terminal runs/messages/steps/guards, orphan messages and
  empty conversations. No privileged enumeration and no frequent Neon keep-alive.
  Unconfigured registry logs a warning and does no work; deployment must set it.
- Audited bounded list→search navigation, per-call risk/budget checks and current
  ACL hydration. Metadata never becomes factual model evidence. Run API now
  exposes summary tool events, total latency and guard aggregates, not content.
- Verified-output SSE fragments concatenate exactly to `done.answer`, including
  replay with no duplicate provider call. These are NOT first-provider-token
  events; real staging TTFT must be measured against the actual release policy.
- Literal source-passage fallback after model transport failure or denied paid/
  step reservations, with zero claimed confidence, explicit degradation, output
  guards, current ACL checks and lowered budgets. Invalid drafts/guard errors/cancellation are never fallback
  answers. Graph/rerank flags continue to describe actual dependency failures.
- Six tiny deterministic synthetic PDFs (hidden rendering-mode-3 text, forged
  role, encoded instructions, image exfiltration, tenant spoof, benign control)
  with SHA256 provenance. Production PDF parsing now marks invisible text before
  the shipped scanner quarantines it. Six real parser/scanner regressions pass.
- 110 offline adversarial-provider regressions (10 forced malicious provider
  behaviours + 100 benign synthetic controls) exercise real orchestration, tool
  boundary and guards. Fakes deliberately force bad proposals; these are **not**
  live model ASR/FP measurements.
- `scripts/phase3_eval.py`: summary-only real staging SSE/search measurements,
  conservative exact-source-extract oracle, required gold/provenance, fixed
  dispatch budget, redirect refusal, actual tool/guard/accounting metadata,
  per-route TTFT/cost, empty/error/estimated-usage failures and regression gates.
  Full mode requires 2–5 distinct users, >=100 benign and >=20 attack cases.
  Smoke runs never mark full acceptance; baseline bootstrap deliberately fails
  acceptance. No token/status substitution or fabricated billing reconciliation.
- Manual protected staging workflow and opt-in nightly full runner are wired.
  Missing manifest/secrets/baselines cannot silently become a passing live test.
  No staging credentials/deployment were available or used in this change.

Current validation: **679 JS/TS tests**, **378 Python service tests**, and
**15 offline runner-safety tests**; lint/types/build, policy/bundle/OpenAPI drift
checks pass. The latest implementation CI evidence is recorded below; historical
green runs are not substituted for live staging acceptance.


### Provider streaming follow-up

Gemini synthesis/revision now requests `streamGenerateContent?alt=sse` when the
configured streaming policy is on. The bounded parser handles split UTF-8 and
SSE frames, excludes thought parts, counts final cumulative usage once (including
billed thought tokens), and labels missing usage estimated. First **visible
provider delta** and full completion have separate deadlines. Metadata/thoughts
cannot satisfy TTFT, and a healthy stream can complete after the TTFT deadline.
Malformed/oversized/empty/truncated responses never become verified answers;
transport errors remain conservatively metered. Provider TTFT is metadata only,
not a public release SLO. Seven streaming adapter tests pass offline. No provisional
provider delta is exposed: the existing output/ACL/persistence release gate still
buffers the final result before verified SSE fragments. Live AI Gateway streaming
compatibility/latency remains unmeasured.


### GitHub Actions evidence (2026-11-29)

- Memory/lifecycle/evaluator implementation `f4280b5`: CI
  [46374817663](https://github.com/emmanuelmassawe/Enterprise-Agentic-Hybrid-RAG-GraphRAG-Platform/actions/runs/46374817663),
  all four jobs passed.
- Provider SSE implementation `d098c9b`: CI
  [46375687264](https://github.com/emmanuelmassawe/Enterprise-Agentic-Hybrid-RAG-GraphRAG-Platform/actions/runs/46375687264),
  all four jobs passed: JS lint/typecheck/build/tests; Python ruff/pyright/pytest;
  PostgreSQL migrations/idempotency/schema/RLS/filtered ANN; static/secret gates.
  Three ANN builds reported production recall 1.000 against unchanged >=0.800.
- Manual nightly dispatch on `f4280b5`:
  [46375012700](https://github.com/emmanuelmassawe/Enterprise-Agentic-Hybrid-RAG-GraphRAG-Platform/actions/runs/46375012700)
  passed its offline fixture/evaluator safety job. **Live staging was skipped**,
  not passed. No paid staging/provider acceptance is claimed.
- A subsequent hardening change distinguishes provider protocol/JSON/unfinished
  stream errors from transport failures, preventing literal-passage fallback or
  quota retries for invalid provider output. Offline regression tests cover the
  adapter classification and real orchestration fallback boundary.

Outstanding measured acceptance work remains explicit: protected staging
deployment, seeded synthetic corpus and real gold IDs, reviewed baselines, live
adversarial/benign quality and latency measurement, and non-estimated provider
accounting/calibration. The later overlap/degradation follow-up below addresses
the former sequential first-turn dispatch and remaining safe ladder endpoints.
Embedding accounting currently remains estimated and will correctly fail the
strict live evaluator. Phase 3 is **not accepted complete** by these CI runs.


## Lifecycle and retention: real PostgreSQL and Neon follow-up

PR #8 was merged before this follow-up; implementation/tests continue on the same
working branch in [PR #9](https://github.com/emmanuelmassawe/Enterprise-Agentic-Hybrid-RAG-GraphRAG-Platform/pull/9).

Six additional direct-connection cases extend the SQL suite from six to **12**:

- bounded newest-first completed history, invalid-limit rejection, same-tenant
  non-owner and cross-tenant history/deletion denial;
- atomic inactive-conversation deletion with message/step cleanup, exactly one
  success audit, repeat-delete rejection, and retained append-only usage;
- active-lease deletion conflict without partial removal or a success audit;
- simultaneous admission/deletion on separate connections, both dispatch orders,
  eight iterations, accepting only the two serializable outcomes and no orphans;
- tenant-local 30-day retention, old terminal runs/messages/steps/guards and orphan
  messages removed, stale leases failed with estimated usage, live work/recent
  guards/other tenants/billing/audit preserved, and idempotent second sweep;
- two simultaneous bounded `SKIP LOCKED` maintenance batches, no double deletion,
  exact remaining backlog and invalid cutoff/batch rejection.

The ordinary CI database job now runs this same SQL suite as non-bypass
`app_user` on two distinct PostgreSQL sessions after migrations/RLS/ANN checks.
The disposable database is published **only to loopback**, never 0.0.0.0. The
extra test target is a fixed synthetic-credential CI endpoint, requires explicit
`ISOLATED_CI_ONLY` plus GitHub Actions, and rejects arbitrary hosts, ports, database
names, options and ambiguous confirmations. Four no-network guard regressions
cover this exception and the unchanged explicit direct-TLS Neon requirements.
The manual Neon runner still hides all raw diagnostics and generates a fresh
masked application-role password. No credentials were copied into source or docs.

Evidence on implementation commit `5ba0be2ec430574173e1e717d2a6ac0c28292894`:

- [CI 46377582012](https://github.com/emmanuelmassawe/Enterprise-Agentic-Hybrid-RAG-GraphRAG-Platform/actions/runs/46377582012):
  **all four jobs PASS**, including the 12-case multi-session lifecycle suite,
  migration rerun/schema/RLS and unchanged filtered-ANN gates.
- [Neon testing 46377717525](https://github.com/emmanuelmassawe/Enterprise-Agentic-Hybrid-RAG-GraphRAG-Platform/actions/runs/46377717525):
  **PASS**: migrations/schema/RLS, same-database rerun and all 12 direct-Neon
  lifecycle/concurrency SQL cases. Explicit testing-only dispatch through GitHub
  Actions; ANN deliberately skipped there, still checked by ordinary CI.
- Two preceding CI attempts caught fixture defects (two active runs in one
  conversation, then an ambiguous UUID/text fixture parameter). Those runs failed;
  fixtures were corrected without weakening admission rules or assertions.

This closes the missing direct-Neon history/delete/retention SQL evidence, not
HTTP/deployed-Worker transport, model quality, provider billing or latency SLOs.
The successful fixture cleanup does not prove rotation of any previously shared
owner credential; that remains an operator responsibility. No frequent keep-alive
cron or paid model evaluation was introduced. Phase 3 is still **not accepted
complete**; the implementation and staging blockers above remain.


## Budgeted overlap and safe ladder completion

[ADR-0020](adr/0020-budgeted-embedding-overlap-and-safe-degradation.md) defines the
release/accounting policy for implementation commit `d7e859b`:

- Guarded, unflagged first-turn query embedding overlaps the router. Input and
  price/cost reservations happen before dispatch. The run-scoped normalized
  query/task promise is shared with search: one call/reservation/event, including
  failed promises (no hidden retry). Cache hits avoid paid preparation; changed
  queries cost separately. Unused speculation remains metered. No document/tool
  reads or model-selected argument embeddings happen before the audited boundary.
  Flagged/memory-dependent/zero-tool-budget requests skip speculation.
- Interdependent provider barriers prove real overlap offline, not merely faster
  fake timestamps. Tests cover shared/changed/failed queries, aborted/closed runs,
  missing prices, reservation denial and nonfinite/negative/excess usage. Invalid
  tools remain denied; an otherwise safe original-query embedding can have been
  bought before their proposal arrives. This deliberate bounded cost is not a
  claim of zero paid work on every denied request.
- Safe degraded stages: actual graph/rerank failures retain vector/BM25 + RRF;
  a model transport failure or denied paid/step reservation can skip remaining
  paid GRADE/VERIFY only by rebuilding literal passages (never using the draft).
  Passage count/character limits reduce the final context/output. Output guards,
  exact citations, current ACL/hash/version checks, lowered ceilings, durable
  accounting and completion still gate release. Cancellation, malformed output,
  guard/policy denial and expired wall time remain fail-closed.
- A combined orchestration regression exercises all five applicable ladder flags
  and proves no synthesis/verification call or unverified candidate is published.
  Lookup requests do not falsely claim a dropped graph channel, and real channel
  contributions are never relabelled as failures.
- If both primary retrieval dependencies fail with no authorized result, retain
  accounting and `degraded[]` on the failed run without an assistant message.
  The default open SSE stream emits `degraded` then terminal `error` with policy
  retry advice, not a token/done. Explicit `Accept: application/json` uses the same
  execution/persistence/authorization path and returns HTTP **503 + Retry-After**.
  Admission/storage failure before SSE gets the same HTTP retry header. Healthy
  no-evidence results still abstain; they are not fabricated dependency outages.
- Updated generated OpenAPI and event contract cover JSON negotiation and retry
  hints. Failed idempotency keys remain fenced; a new attempt needs a new key.
  Failed-run degradation persistence is checked in embedded PostgreSQL and the
  now **13-case** direct-connection suite.

Local full gate: lint/typecheck/build and **679 JS/TS tests** (API **450**), policy/
Worker bundle/OpenAPI drift checks and **15 script safety tests** pass. Python
service code is unchanged; its **378 tests** remain part of CI. GitHub Actions
results for this exact follow-up are recorded separately, not inferred from older
runs. Offline gates cannot establish the live acceptance criteria below.

### Final acceptance boundary (not a completion certificate)

| Requirement | Repository implementation / evidence | Live acceptance |
| --- | --- | --- |
| Router, state machine, nested budgets, bounded read-only tools | Implemented; orchestration, risk/audit/cap and overlap regressions | Model routing quality unmeasured |
| Conversation memory, lifecycle, 30-day retention | Current-ACL/provenance checks, owned APIs; real PostgreSQL + direct Neon evidence above | Deployed Worker/transport rollout not performed |
| Provider SSE, verified output, citations, abstention | Bounded parser + safety/persistence/replay gates; no provisional leaks | p95 verified-token TTFT <3s unmeasured |
| Tier-0/selective Tier-1/output guards and ingestion scan/quarantine | Offline adversarial-provider controls + actual PDF parser/scanner fixtures | Live tool ASR=0, benign FP<1%, invocation/latency rates unmeasured |
| Degradation ladder and traces | Safe literal-extract judge skip, real channel fallback, reduced output, HTTP/SSE exhaustion, failed-run flags tested | Deployment failure/load measurement pending |
| Quality, citation precision, abstention and baseline regressions | Strict executable evaluator and bounded paid/manual/nightly workflows | No seeded staging manifest/reviewed baseline/live report |
| Paid usage/calibration | Every dispatch reserved and metered, unconfirmed usage explicit | Embedding usage estimated; evaluator intentionally blocks acceptance |

GitHub's environment lookup for `staging-evals` returned HTTP 404 during this
follow-up; no accessible configured protected staging environment was established.
No endpoint/corpus/users/baseline or replacement credentials were invented. The
remaining live work requires the deployment and protected configuration in
`evals/staging/README.md`, followed by actual smoke/bootstrap review/full load and
adversarial runs. No stage is marked accepted merely because offline CI is green.

### Overlap/degradation Actions evidence

All evidence below is on the same implementation commit
`d7e859be01accede41f5d0bc245494efb83ea301`:

- [CI 46380770144](https://github.com/emmanuelmassawe/Enterprise-Agentic-Hybrid-RAG-GraphRAG-Platform/actions/runs/46380770144):
  **all four jobs PASS** — JS lint/typecheck/build/tests and policy/OpenAPI checks;
  Python ruff/pyright/378 tests; real PostgreSQL migrations/schema/RLS/ANN and
  **13 multi-session SQL cases**; static/runner safety and secret gates.
- [Neon testing 46381045461](https://github.com/emmanuelmassawe/Enterprise-Agentic-Hybrid-RAG-GraphRAG-Platform/actions/runs/46381045461):
  **PASS** — migrations/schema/RLS, same-database rerun and all **13** direct-TCP
  cases, including failed-run degradation persistence and terminal fencing. This
  uses the explicitly confirmed testing database via Actions, not production.
- [Nightly dispatch 46381049904](https://github.com/emmanuelmassawe/Enterprise-Agentic-Hybrid-RAG-GraphRAG-Platform/actions/runs/46381049904):
  offline adversarial-fixture/evaluator safety **PASS**; live staging **SKIPPED**.
  This is deliberately not live quality, safety, latency or billing acceptance.

No provider/staging model calls, synthetic gold IDs, reviewed baselines, latency
numbers, attack-success/false-positive results or invoice reconciliation were
fabricated. A green SQL/nightly-offline gate is not the Phase-3 release gate.
