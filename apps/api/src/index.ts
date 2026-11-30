import { runMaintenance } from "./modules/conversations/maintenance.js";
import { createApiDeps, type ApiDeps } from "./deps.js";
import type { ApiEnv } from "./env.js";
import { createApiApp } from "./app.js";
import {
  consumeEvents,
  type QueueMessageLike,
} from "./queue-consumers/events.consumer.js";
import { consumeWebhooks } from "./queue-consumers/webhooks.consumer.js";

/**
 * Private api Worker entrypoint (agent.md §5.1, §4.6).
 *
 * One isolate hosts three handlers:
 *   * `fetch`  — business API, reached only through the gateway service binding
 *   * `queue`  — push consumers for `events` (metering) and `webhooks`
 *   * `IngestionWorkflow` — exported from ./workflows (bound in wrangler.jsonc)
 *
 * Dependencies are built once per isolate and reused: a Neon pool and provider
 * clients per request would burn subrequests and CPU (§14.7).
 */

let cached: {
  env: ApiEnv;
  deps: ApiDeps;
  app: ReturnType<typeof createApiApp>;
} | null = null;

function bootstrap(env: ApiEnv) {
  if (cached && cached.env === env) return cached;
  const deps = createApiDeps({ env });
  const app = createApiApp(deps);
  cached = { env, deps, app };
  return cached;
}

export default {
  async scheduled(
    _controller: ScheduledController,
    env: ApiEnv,
    ctx: ExecutionContext,
  ): Promise<void> {
    const { deps } = bootstrap(env);
    ctx.waitUntil(runMaintenance(deps, env.MAINTENANCE_TENANT_IDS));
  },
  async fetch(
    req: Request,
    env: ApiEnv,
    ctx: ExecutionContext,
  ): Promise<Response> {
    const { app, deps } = bootstrap(env);
    try {
      return await app.fetch(req, env, ctx);
    } catch (error) {
      deps.logger.error("fetch handler crashed", {
        name: error instanceof Error ? error.name : "unknown",
      });
      return new Response(
        JSON.stringify({
          type: "https://api.example.com/problems/internal",
          title: "Internal error",
          status: 500,
          code: "internal",
        }),
        {
          status: 500,
          headers: { "content-type": "application/problem+json" },
        },
      );
    }
  },

  /**
   * Push consumer for `events` and `webhooks` (§4.6). Dispatch is by queue
   * name; batches are ≤ 100 messages and every message is acked or retried
   * individually so one poison message cannot stall the batch.
   */
  async queue(
    batch: MessageBatch<unknown>,
    env: ApiEnv,
    ctx: ExecutionContext,
  ): Promise<void> {
    const { deps } = bootstrap(env);
    const messages: QueueMessageLike[] = batch.messages.map((m) => ({
      body: m.body,
      ack: async () => m.ack(),
      retry: async () => m.retry(),
    }));

    if (batch.queue === "events") {
      const result = await consumeEvents(
        { backend: deps.backend, logger: deps.logger },
        messages,
      );
      deps.logger.info("events batch consumed", {
        queue: batch.queue,
        size: batch.messages.length,
        inserted: result.inserted,
        poison: result.poison,
        retried: result.retried,
      });
      return;
    }

    if (batch.queue === "webhooks") {
      const result = await consumeWebhooks({ logger: deps.logger }, messages);
      deps.logger.info("webhooks batch consumed", {
        queue: batch.queue,
        size: batch.messages.length,
        processed: result.processed,
        unhandled: result.unhandled,
        poison: result.poison,
        retried: result.retried,
      });
      return;
    }

    deps.logger.warn("unexpected queue batch", { queue: batch.queue });
    for (const m of batch.messages) ctx.waitUntil(Promise.resolve(m.ack()));
  },
};

// Workflow entrypoint must be a named export so wrangler can bind it
// (class_name: "IngestionWorkflow" in wrangler.jsonc).
export { IngestionWorkflow } from "./workflows/ingestion.workflow.js";
