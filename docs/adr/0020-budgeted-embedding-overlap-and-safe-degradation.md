# ADR-0020 — Budgeted embedding overlap and safe degradation endpoints

Status: Accepted implementation; live Phase-3 acceptance remains pending.

## Context

§8.7 calls for route classification and query embedding in parallel. Previously
embedding started only after routing and tool admission. Naive speculation could
buy duplicate calls, retry a failed paid request invisibly, race reservations or
send unsafe model-selected arguments before tool checks. §15.3 also permits
skipping paid judges under pressure, but skipping verification must not publish
an unsupported synthesized draft. An already-open SSE response cannot switch
its HTTP status to 503 when a later dependency fails.

## Decision

- After input guards and durable run admission, overlap routing with embedding
  of the **guarded original user query** for unflagged first-turn requests with
  tool budget remaining. This is a provider call, not a document/tool read.
  Permission checks at the application entry point remain mandatory. Do not
  speculate on memory navigation (routing can rewrite it), flagged requests,
  exhausted tool budgets or model-selected arguments.
- Reserve input tokens and priced cost **before dispatch**, using the same run
  reservation callback as routing. Record actual or explicitly estimated usage
  before release even when the vector is unused because a different tool won.
  A denied/invalid tool may therefore have one paid **original-query** embedding;
  it still cannot execute the invalid tool or embed its arguments. This cost is
  deliberate and bounded by the unchanged run cap, not described as free.
- Read the tenant-scoped query-vector cache first. Memoize successful **and failed**
  embedding promises per run by exact normalized query/task. Search shares that
  result without another reservation/event/paid retry. A genuinely rewritten
  query is a distinct paid call. Cache-hit accounting remains search's concern.
- Provider timeouts/failures may leave BM25 available. Missing prices, denied
  reservations, invalid/excess usage and metering failures are fatal accounting
  or policy failures, never swallowed as harmless channel degradation. Drain
  bounded accounting before final meter publication; closing prevents new calls.
- Graph and reranker failure flags continue to report actual attempted/dropped
  channels and preserve RRF fallback. Do not invent graph/rerank failures just to
  fill a ladder array when those channels contributed or were not applicable.
- After a model transport failure or denied paid/step reservation, the configured
  ladder endpoint may skip **remaining paid** GRADE/VERIFY and synthesis only by
  rebuilding output from literal guarded source passages. Reduce to the policy's
  passage/character caps, mark `grade_verify`, `reduced_context`, `retrieval_only`,
  and claim confidence zero with an explicit not-synthesized label. Never reuse
  the generated draft, even if it looks plausible. Malformed provider output,
  tool/guard/permission denial, cancellation and exhausted wall time do not gain
  fallback eligibility. Lowered budget ceilings, output guards, exact citation
  checks, current ACL/version/hash reauthorization, audit, metering and persistence
  still apply. If these cannot finish safely, fail closed.
- When both primary retrieval dependencies fail and nothing authorized can be
  served, publish accounting then fail the run without an assistant message.
  Persist its degradation flags independently of a successful result so the
  metadata API does not hide a dependency outage behind an empty array.
- Default messages remain verified SSE. After headers are sent, emit `degraded`
  then terminal `error` with a bounded policy retry hint, never `token`/`done`.
  **Explicit `Accept: application/json`** runs the same persistence/authorization
  path before replying and can return a real HTTP **503 + Retry-After**. Admission
  or storage failure before SSE also returns HTTP 503 with retry advice. A failed
  idempotency key remains fenced (409); retry advice does not silently redispatch
  the same failed run. A new attempt requires a new key.

## Validation and limits

Offline tests prove actual overlap with interdependent provider barriers, one
reservation/event across preparation and search, no hidden retry after failure,
separate accounting for changed queries, aborted/closed-run rejection and fatal
invalid usage. An orchestration regression exercises all five applicable ladder
flags across graph/reranker failures and paid-budget exhaustion, with no generated
candidate released. HTTP/SSE regressions prove failure signaling, no assistant
message, retained accounting and failed-run degradation telemetry. Embedded and
multi-session SQL cases cover degradation persistence and terminal-writer fencing.

This does not establish a staging TTFT improvement, model quality, attack success
rate, benign false positives or provider invoice reconciliation. Verified public
output remains buffered behind safety and persistence. Actual Gemini embedding
accounting remains estimated and intentionally fails the strict live evaluator.
Protected staging deployment, real seeded gold/provenance, reviewed baselines and
measurements remain mandatory. See `docs/phase-3.md` and `evals/staging/README.md`.
