# ADR-0008: Queues delivery-mode spike (pull consumer semantics)

- Status: Proposed — executed in Phase 1 (agent.md §21 P1)
- Date: 2026-11-29

## Context

ADR-0007 locks Cloudflare Queues. The open question is operational: the
HTTP **pull consumer** API (long-poll from Oracle) versus push-to-Worker
consumers, and the exact visibility-timeout/retry behavior for jobs that
can run 10+ minutes.

## Decision (spike plan; amend this ADR with results)

1. Build a throwaway harness that enqueues N synthetic jobs and consumes
   them from an Oracle-like host via the pull API.
2. Measure: empty-poll cost, batch latency, ack/retry behavior on crash
   (kill -9 mid-job), visibility-timeout redelivery, ordering guarantees.
3. Decide: pull consumer (expected) vs push consumer vs hybrid; set
   `QUEUE_VISIBILITY_TIMEOUT_S` ≥ p99 job duration (default 30 min).
4. Record results here as an addendum; wire the chosen mode into
   `ingest-worker` (Phase 1 acceptance criterion).
5. Fallback if pull API proves unsuitable: keep Queues for `events`/
   `webhooks` and move `ingest-jobs` to a Postgres SKIP LOCKED queue —
   this would amend ADR-0007 and needs owner approval (Locked change).

## Consequences

- Positive: we adopt the transport with measured semantics, not assumed.
- Negative: one spike's worth of throwaway code in Phase 1.
