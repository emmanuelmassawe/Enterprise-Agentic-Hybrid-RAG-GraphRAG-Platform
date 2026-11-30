# ADR-0019 — Provenance-preserving memory and verified-output streaming

Status: Accepted implementation; live Phase-3 acceptance remains pending.

## Context

Saved assistant prose can leak revoked source material if re-fed without current
ACL/version checks. A model-written summary with no dependency provenance makes
revocation transitive and uncheckable. Raw first-provider-token streaming would
also release content before output PII/canary/citation checks could reject it.
An SSE status/header is not a token and cannot prove a TTFT SLO.

## Decision

- Load only completed evidence-bearing turns from the same tenant, exact actor
  and conversation, newest-first with a policy limit. Exclude failed/running and
  abstained turns. The store never elevates an admin above conversation ownership.
- Batch rehydrate **all** historical evidence dependencies through current tenant,
  principal ACL, activity, quarantine, content hash and version checks. Omit an
  entire dependent turn if any dependency is unavailable. Fail closed on lookup
  errors/timeouts. Missing provenance does not become permission to use plaintext.
- Build deterministic **extractive** rolling navigation context: prioritize recent
  turns; compress older turns into bounded extracts. Retain all included stamps.
  No summarizer call can invent facts or lose revocation lineage. No plaintext
  summary in KV, queue, trace or shared cache. Turns outside the bounded history
  window are intentionally forgotten; this is not long-term memory.
- Mark navigation untrusted and guard it for injection/PII. Remove previous inline
  source markers from navigation so they cannot become this run's evidence.
  The budgeted router may resolve references into a guarded contextual query.
  Only fresh retrieval/hydration can supply factual citations.
- Reauthorize memory dependencies again before completion, include their union
  in the stored run's evidence stamps, and check that union on replay/history.
  Thus a later answer depending on memory cannot outlive a revoked ancestor.
  Bound the union and leave room for new evidence; over-budget turns are omitted.
- Metadata-only tool results can request another explicit catalog call in the
  RETRIEVE state. Every call repeats schema, permission, plan, risk, budget and
  synchronous summary audit checks. Bounded attempts do not expand state-machine
  steps or paid-call budgets. Metadata is navigation, never citation evidence.
- Expose owner-only bounded GET history and DELETE conversation. Deletion conflicts
  with live leases, uses admission's per-owner advisory lock, removes owned
  messages/runs/steps atomically, and appends a summary-only audit. Billing/audit
  ledgers remain append-only. This is not document deletion or a Phase-4 tool.
- Daily cron uses an **explicit tenant registry** and ordinary tenant-scoped RLS
  transactions, not a privileged cross-tenant function or a frequent keep-alive.
  Expire abandoned leases without redispatching paid calls. Delete 30-day old
  terminal run/message/step/guard metadata, legacy orphan messages and empty old
  conversations in fixed batches. Do not prune billing/audit ledgers. Bounds and
  cutoff are policy data; invalid registry entries fail before any tenant work.
- Persist tool-event summaries and guard timing/invocation aggregates for the
  metadata-only run API. No arguments/results/prompts/error text enter telemetry.
- Stream **verified-output fragments** only after output guards, current ACL
  reauthorization, durable metering and atomic completion. Unicode codepoints
  are not split. `done` remains authoritative. Replay follows the same gate and
  performs no new provider dispatch. No provisional model tokens are released.
- On a model **transport** failure, or a denied paid/step reservation as specified
  by [ADR-0020](0020-budgeted-embedding-overlap-and-safe-degradation.md), the ladder
  may return literal authorized source passages, confidence 0, explicitly
  labelled not a synthesized answer. It never recycles an invalid draft. Recheck
  lowered degraded budgets, output guards, provenance and current ACLs. Guard or
  policy denial, malformed output, cancellation or exhausted ceilings still
  abstain/fail closed. Mark `grade_verify`, `reduced_context`, `retrieval_only`;
  never falsely mark graph/rerank dropped if they actually contributed evidence.

## Acceptance boundaries

Gemini synthesis now uses bounded provider SSE with separate first-visible-delta
and completion deadlines; thought parts remain private and cumulative billed
usage is counted once. The port returns the buffered result, not callbacks that
could publish unverified data. Split UTF-8/SSE frames, malformed/empty/oversized
streams, cancellation, thought-only TTFT timeout and slow healthy completion are
covered offline. This does **not** claim raw public provider-token streaming or
<3s verified-output TTFT. [ADR-0020](0020-budgeted-embedding-overlap-and-safe-degradation.md)
adds guarded first-turn route/embedding overlap, shared paid-call accounting,
remaining-paid-judge skip through literal extracts only, and explicit HTTP JSON
503 / terminal SSE-error semantics. Memory-dependent or flagged queries retain
the safe serial path. No unverified synthesized output is published merely to
skip a required judge or manufacture a latency result.

The staging runner measures request-to-first-actual-verified-token, stage/run
metadata, synthetic closed-extract correctness/citations, abstention, attack
execution, benign false positives, invocation rates and costs. It refuses empty
gold, errors, unknown usage or unreviewed baselines. Offline adversarial-provider
regressions and real PDF parser/scanner tests are useful but not live model ASR.
A protected staging deployment, seeded IDs and reviewed baselines are still
required. See `evals/staging/README.md`; no measured result is invented here.
