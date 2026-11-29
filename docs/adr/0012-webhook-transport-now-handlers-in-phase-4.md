# ADR-0012: Webhook transport ships in Phase 1; handlers and the system role wait for Phase 4

- Status: Accepted
- Date: 2026-11-29
- Relates to: agent.md §4.6 (queue rules), §11 (integrations), §12.3 (RLS), §21 Phase 1 / Phase 4

## Context

§4.6 fixes the *transport* rules for provider webhooks: the raw provider event
is acknowledged in milliseconds, one message per event, processing is
idempotent, and nothing about a webhook may block a request path. Phase 1
acceptance criteria include the `webhooks` queue and its consumer, because the
gateway/api routing and the queue contract are Phase 1 surface.

The two providers that actually send webhooks in v1 — Clerk (identity) and
Resend (email delivery events) — are **Phase 4** features (§21). Their handlers
need something Phase 1 must not create:

* **Cross-tenant writes.** `users.external_user_id` upserts and
  `email_outbox.resend_id` transitions are keyed by a *provider* id, not by the
  `app.tenant_id` session setting that every RLS policy compares against. A
  handler therefore needs either a `BYPASSRLS` role or a per-event tenant
  lookup performed as the database owner.
* Introducing that role now, with no handler to use it, would widen the blast
  radius of §12.3 for zero Phase 1 benefit: the only code holding the
  credential would be code that does not exist yet.

The alternative — deferring the whole consumer to Phase 4 — would mean Phase 1
ships a queue with no consumer, which cannot demonstrate the §4.6 ack/retry
semantics the acceptance criteria ask for.

## Decision

1. **Phase 1 ships the transport only.** `consumeWebhooks()` validates against
   `WebhookMessageSchema`, resolves a handler by `${provider}:${eventType}`
   (with a `${provider}:*` fallback), and returns
   `{processed, poison, retried, unhandled}` counters. The registry is **empty**
   by default (`handlers?` is optional), so every event is counted as
   `unhandled` and acknowledged.
2. **Unknown events are acked, never retried.** A provider event we have no
   handler for cannot become handleable by redelivery. Acking keeps the queue
   from accumulating poison messages while the counters keep the gap visible in
   logs and, from Phase 4, in the §14.6 dashboard.
3. **Malformed messages are poison, handler failures are transient.** A
   schema-invalid body is acked (retrying cannot succeed); a handler that
   throws is retried by the queue, because that is usually a database or
   provider outage.
4. **No dedupe table.** Idempotency comes from natural unique keys
   (`email_outbox.resend_id`, `users.external_user_id`) with upsert /
   status-transition semantics, per §17 rule 3.
5. **The system role is a Phase 4 decision.** When the Clerk/Resend handlers
   land, they will be accompanied by their own ADR covering either a narrowly
   scoped `BYPASSRLS` role limited to those two tables or an owner-privileged
   migration path, plus the audit rows §12.4 requires for cross-tenant writes.
6. **Signature verification stays in the HTTP route**, before anything is
   queued (§11): the consumer only ever sees authenticated events, so it cannot
   be used to inject a forged one.

## Consequences

**Positive**

- Phase 1 can prove the §4.6 semantics (ack in ms, retry only transient
  failures, one message per event) with tests and no provider credentials.
- §12.3 stays intact: no role in the Phase 1 system can write across tenants.
- Phase 4 adds handlers by constructing a `ReadonlyMap` — no change to the
  consumer, the queue, or the schema.

**Negative**

- Until Phase 4, provider events that arrive (for example from a Resend test
  send) are counted and dropped. That is intentional and observable, but it
  means webhook-driven state such as `email_outbox.status` does not move yet.
- The `eventTypeOf()` helper guesses where the event type lives in a payload
  (`type` / `event` / `event_type`). Phase 4 must pin that per provider once
  real payloads are inspected against provider docs, and the guess must not be
  treated as a contract.

**Follow-ups**

- Phase 4: per-provider event-type mapping + handler registry, the system-role
  ADR, and audit rows for every cross-tenant write.
- Phase 5: alert when `unhandled` is non-zero for a provider we believe we have
  integrated, which turns "not yet implemented" into "we dropped something".
