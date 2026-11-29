import { WebhookMessageSchema } from "@platform/contracts";
import type { Logger } from "@platform/observability";
import type { QueueMessageLike } from "./events.consumer.js";

/**
 * `webhooks` queue consumer (agent.md §4.6, §11).
 *
 * Signature verification happens in the HTTP route BEFORE anything is queued,
 * so this consumer only deals with authenticated provider events. It
 * acknowledges in milliseconds and processes idempotently.
 *
 * Idempotency model (§17 rule 3): handlers write through natural unique keys
 * (`email_outbox.resend_id`, `users.external_user_id`, …) with
 * upsert/status-transition semantics, so a redelivered event is a no-op rather
 * than a duplicate side effect. No dedupe table is added for this.
 *
 * Phase 1 ships the plumbing (validate → dispatch → ack/retry) with an empty
 * handler registry: the Resend→outbox handler belongs to Phase 4 (email) and
 * the Clerk→user-sync handler to Phase 4 (identity mirroring). Both need a
 * system-level database role for cross-tenant writes, which ADR-0012 records
 * as a Phase 4 decision — introducing a BYPASSRLS role now would weaken §12.3.
 */

export interface WebhookHandlerContext {
  provider: "resend" | "clerk";
  providerEventId: string;
  payload: Record<string, unknown>;
}

export type WebhookHandler = (ctx: WebhookHandlerContext) => Promise<void>;

export interface WebhooksConsumerDeps {
  logger: Logger;
  /** Keyed `${provider}:${eventType}`; `*` matches any event for a provider. */
  handlers?: ReadonlyMap<string, WebhookHandler>;
}

export function eventTypeOf(provider: string, payload: Record<string, unknown>): string {
  const candidate = payload.type ?? payload.event ?? payload.event_type;
  if (typeof candidate === "string" && candidate.length > 0) return candidate;
  return provider === "resend" ? "unknown" : "unknown";
}

export async function consumeWebhooks(
  deps: WebhooksConsumerDeps,
  messages: readonly QueueMessageLike[],
): Promise<{ processed: number; poison: number; retried: number; unhandled: number }> {
  const handlers = deps.handlers ?? new Map<string, WebhookHandler>();
  let processed = 0;
  let poison = 0;
  let retried = 0;
  let unhandled = 0;

  for (const message of messages) {
    const parsed = WebhookMessageSchema.safeParse(message.body);
    if (!parsed.success) {
      poison += 1;
      deps.logger.warn("dropping malformed webhook message", {
        issues: parsed.error.issues.length,
      });
      await message.ack(); // retrying a schema-invalid message cannot succeed
      continue;
    }

    const event = parsed.data;
    const type = eventTypeOf(event.provider, event.payload);
    const handler = handlers.get(`${event.provider}:${type}`) ?? handlers.get(`${event.provider}:*`);

    if (!handler) {
      unhandled += 1;
      await message.ack();
      continue;
    }

    try {
      await handler({
        provider: event.provider,
        providerEventId: event.providerEventId,
        payload: event.payload,
      });
      processed += 1;
      await message.ack();
    } catch (error) {
      retried += 1;
      deps.logger.error("webhook handler failed; retrying", {
        provider: event.provider,
        type,
        name: error instanceof Error ? error.name : "unknown",
      });
      await message.retry();
    }
  }

  return { processed, poison, retried, unhandled };
}
