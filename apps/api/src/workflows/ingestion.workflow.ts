import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import type { IngestDoneEvent, IngestionWorkflowParams } from "@platform/contracts";
import { createApiDeps, type ApiDeps } from "../deps.js";
import type { ApiEnv } from "../env.js";
import { orchestrateIngestion, type WorkflowStepPort } from "./ingestion.js";

/**
 * Cloudflare Workflow entrypoint (agent.md §4.5 A.4, ADR-0007).
 *
 * Thin adapter only: all orchestration logic lives in `ingestion.ts` behind the
 * `WorkflowStepPort`, so it is unit-tested without the Workers runtime.
 */

let cachedDeps: ApiDeps | null = null;

function deps(env: ApiEnv): ApiDeps {
  cachedDeps ??= createApiDeps({ env });
  return cachedDeps;
}

export class IngestionWorkflow extends WorkflowEntrypoint<ApiEnv, IngestionWorkflowParams> {
  override async run(
    event: Readonly<WorkflowEvent<IngestionWorkflowParams>>,
    step: WorkflowStep,
  ): Promise<unknown> {
    const d = deps(this.env);

    return orchestrateIngestion(
      {
        backend: d.backend,
        logger: d.logger,
        enqueue: async (message) => {
          const queue = this.env.INGEST_JOBS_QUEUE;
          if (!queue) throw new Error("INGEST_JOBS_QUEUE binding is not configured");
          await queue.send(message);
        },
      },
      event.payload,
      toStepPort(step),
      event.instanceId,
    );
  }
}

/**
 * Adapts the runtime `WorkflowStep` to the testable `WorkflowStepPort`.
 *
 * Two runtime quirks are absorbed here and nowhere else:
 *   * `step.do` constrains payloads to `Rpc.Serializable<T>`; our values are
 *     plain JSON rows, so the cast is sound and stays at this boundary.
 *   * `waitForEvent` signals a timeout by THROWING, so a throw maps to "no
 *     event arrived" — which is exactly the §4.5 A.4 timeout path.
 */
function toStepPort(step: WorkflowStep): WorkflowStepPort {
  return {
    do<T>(name: string, fn: () => Promise<T>): Promise<T> {
      return step.do(
        name,
        fn as unknown as () => Promise<Rpc.Serializable<T>>,
      ) as unknown as Promise<T>;
    },
    async waitForEvent(name, opts) {
      try {
        const received = await step.waitForEvent<IngestDoneEvent>(name, {
          type: opts.type,
          timeout: opts.timeoutMs,
        });
        return received.payload;
      } catch {
        return null;
      }
    },
    sleep: (name, ms) => step.sleep(name, ms),
  };
}
