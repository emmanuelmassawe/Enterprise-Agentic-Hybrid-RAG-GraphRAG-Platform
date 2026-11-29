# ADR-0007: Cloudflare Queues + Workflows for orchestration

- Status: Accepted — **Locked decision** (agent.md §2)
- Date: 2026-11-29 (records the spec's locked decision)

## Context

Ingestion is a long, staged, resumable job (fetch → … → finalize, §7.2).
Options: Postgres-as-queue (LISTEN/NOTIFY + SKIP LOCKED), a broker
(RabbitMQ/SQS), or Cloudflare-native Queues + Workflows.

## Decision

1. **Cloudflare Queues** for transport: `ingest-jobs` (commands),
   `events` (domain events), `webhooks` (outbound delivery).
2. **Cloudflare Workflows** for orchestration: the ingest Workflow enqueues
   a job and `waitForEvent('ingest-done')`; retries/timeouts are durable.
3. Postgres is explicitly **not** a queue: `ingestion_jobs` holds checkpoint
   state (stage, attempts) as the source of truth for *progress*, while the
   queue is only a delivery buffer (§4.6).
4. `ingest-worker` consumes via the Queues **pull consumer** API (outbound
   HTTPS from Oracle — no inbound firewall hole).
5. Messages carry ids/metadata only — never document text, prompts, or PII.
   Consumers are idempotent (at-least-once delivery).

## Consequences

- Positive: zero broker ops; durable orchestration; fits the Workers tier.
- Negative: vendor lock-in to Cloudflare for transport (accepted; the port
  `QueueClient` in Python keeps the consumer swappable).
- Negative: pull-consumer semantics (batching, visibility timeout) are newer
  — validated by the Phase 1 spike (ADR-0008).
- Cost: queue operations are metered per plan; usage_events records them.
