import { EventsMessageSchema } from "@platform/contracts";
import type { Logger } from "@platform/observability";
import type { Backend } from "../ports/index.js";
import type { TenantScope } from "../ports/types.js";

/**
 * `events` queue consumer (agent.md §4.6): batched, idempotent inserts of
 * usage/guardrail events into Neon.
 *
 * This is what takes metering off the hot path: the api Worker publishes one
 * message per run/job and never blocks a response on a metering write.
 *
 * Idempotency: `usage_events.event_id` is unique and inserts use
 * `ON CONFLICT DO NOTHING`, so at-least-once redelivery cannot double-count
 * cost (§14.3). Poison messages (schema-invalid) are acked and logged — they
 * would fail identically forever, and retrying burns queue operations.
 */

export interface QueueMessageLike {
  body: unknown;
  ack(): Promise<void>;
  retry(): Promise<void>;
}

export interface EventsConsumerDeps {
  backend: Backend;
  logger: Logger;
}

function scopeForMessage(tenantId: string, requestId: string): TenantScope {
  return {
    tenantId,
    userId: "system:events-consumer",
    role: "admin",
    roles: ["admin"],
    plan: "free",
    requestId,
  };
}

export async function consumeEvents(
  deps: EventsConsumerDeps,
  messages: readonly QueueMessageLike[],
): Promise<{ inserted: number; poison: number; retried: number }> {
  let inserted = 0;
  let poison = 0;
  let retried = 0;

  for (const message of messages) {
    const parsed = EventsMessageSchema.safeParse(message.body);
    if (!parsed.success) {
      poison += 1;
      // Log codes only — a message body may contain metadata we must not echo.
      deps.logger.warn("dropping malformed events message", {
        issues: parsed.error.issues.length,
      });
      await message.ack();
      continue;
    }

    const event = parsed.data;
    try {
      const scope = scopeForMessage(event.tenantId, `events_${event.runId ?? event.jobId ?? "batch"}`);
      const usage = deps.backend.usage.forTenant(scope);
      inserted += await usage.insertUsage(event.usageEvents);
      inserted += await usage.insertGuardrails(event.guardrailEvents);
      await message.ack();
    } catch (error) {
      retried += 1;
      deps.logger.error("events insert failed; retrying", {
        name: error instanceof Error ? error.name : "unknown",
      });
      await message.retry();
    }
  }

  return { inserted, poison, retried };
}
