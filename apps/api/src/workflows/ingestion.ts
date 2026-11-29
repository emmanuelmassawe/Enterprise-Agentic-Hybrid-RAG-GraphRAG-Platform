import type {
  IngestDoneEvent,
  IngestErrorCode,
  IngestionWorkflowParams,
  IngestionWorkflowResult,
  IngestJobMessage,
} from "@platform/contracts";
import { IngestDoneEventSchema, IngestJobMessageSchema } from "@platform/contracts";
import type { Logger } from "@platform/observability";
import type { Backend, IngestionJobRow, TenantScope } from "../ports/index.js";

/**
 * Ingestion orchestration (agent.md §4.5 A.4, §7.1).
 *
 * Shape: mark queued → enqueue on `ingest-jobs` → `waitForEvent('ingest-done')`
 * with a ~2 h timeout. On timeout the workflow checks Neon **once** (the source
 * of truth) before re-enqueueing (bounded) or failing. There is no polling loop
 * — a Cron every few minutes would stop Neon scaling to zero and burn CU-hours.
 *
 * The step interface is a port so this logic is unit-testable without the
 * Cloudflare runtime; `ingestion.workflow.ts` adapts the real `WorkflowStep`.
 */

export interface WorkflowStepPort {
  do<T>(name: string, fn: () => Promise<T>): Promise<T>;
  /** Resolves `null` when the wait times out. */
  /** This workflow waits for exactly one event type (§4.5 A.4). */
  waitForEvent(
    name: string,
    opts: { type: string; timeoutMs: number },
  ): Promise<IngestDoneEvent | null>;
  sleep(name: string, ms: number): Promise<void>;
}

export interface IngestionDeps {
  backend: Backend;
  /** Sends to the `ingest-jobs` queue (producer binding). */
  enqueue(message: IngestJobMessage): Promise<void>;
  logger: Logger;
  /** Outer wait budget; §4.5 A.4 uses ≈2 h. */
  waitForEventTimeoutMs?: number;
  /** Backoff between bounded re-enqueue attempts. */
  retryDelayMs?: number;
}

/**
 * States the workflow stops on.
 *
 * `searchable` counts as finished because §7.2 makes the document user-visible at
 * stage 6: stages 7-9 (extract/resolve/graph) run afterwards inside the same job,
 * and a failure there is reported as `done` + `graphPending` rather than as a
 * failed ingestion (§7.4, ADR-0017). The workflow therefore never waits on the
 * graph, and never retries a document that is already searchable.
 */
const FINAL_STATUSES = new Set(["done", "searchable", "failed"]);

function isFinal(status: string): boolean {
  return FINAL_STATUSES.has(status);
}

function outcomeFromJob(job: IngestionJobRow, versionId: string): IngestionWorkflowResult {
  return {
    versionId,
    outcome: job.status === "done" ? "done" : job.status === "searchable" ? "searchable" : "failed",
    stage: job.stage,
    attempts: job.attempts,
    errorCode: (job.errorCode as IngestErrorCode | null) ?? undefined,
  };
}

function scopeFor(params: IngestionWorkflowParams, instanceId: string): TenantScope {
  return {
    tenantId: params.tenantId,
    userId: "system:ingestion-workflow",
    role: "admin",
    roles: ["admin"],
    plan: "free",
    requestId: params.requestId || instanceId,
  };
}

export async function orchestrateIngestion(
  deps: IngestionDeps,
  params: IngestionWorkflowParams,
  step: WorkflowStepPort,
  instanceId: string,
): Promise<IngestionWorkflowResult> {
  const waitMs = deps.waitForEventTimeoutMs ?? 2 * 60 * 60 * 1000;
  const retryDelayMs = deps.retryDelayMs ?? 30_000;
  const scope = scopeFor(params, instanceId);
  const jobs = deps.backend.jobs.forTenant(scope);

  // 1. Job row = source of truth for progress (§4.6).
  const job = await step.do("ensure-job", async () => {
    const existing = await jobs.getLatestForVersion(params.versionId);
    return existing ?? (await jobs.create({ versionId: params.versionId, kind: "ingest" }));
  });

  // A restarted/replayed instance must not re-ingest a finished version
  // (§17 rule 3). Neon already holds the answer.
  if (isFinal(job.status)) return outcomeFromJob(job, params.versionId);

  let attempt = 0;
  for (;;) {
    // 2. Enqueue ids only — never document text or prompts (§4.6).
    await step.do(`enqueue-ingest-job-${attempt}`, async () => {
      const message = IngestJobMessageSchema.parse({
        kind: "ingest",
        versionId: params.versionId,
        documentId: params.documentId,
        tenantId: params.tenantId,
        workflowInstanceId: instanceId,
        requestId: scope.requestId,
        attempt,
      });
      await deps.enqueue(message);
      await jobs.update({ jobId: job.id, status: "queued", attempts: attempt });
    });

    // 3. Wait for the worker's completion event.
    const event = await step.waitForEvent("await-ingest-done", {
      type: "ingest-done",
      timeoutMs: waitMs,
    });

    if (event) {
      const parsed = IngestDoneEventSchema.safeParse(event);
      if (parsed.success) {
        await step.do("record-result", async () => {
          await jobs.update({
            jobId: job.id,
            stage: parsed.data.stage,
            status: parsed.data.status,
            attempts: parsed.data.attempts,
            errorCode: parsed.data.errorCode ?? null,
            stats: parsed.data.stats,
          });
        });
        return {
          versionId: params.versionId,
          outcome:
            parsed.data.status === "done"
              ? "done"
              : parsed.data.status === "searchable"
                ? "searchable"
                : "failed",
          stage: parsed.data.stage,
          attempts: parsed.data.attempts,
          errorCode: parsed.data.errorCode,
          // Passed through rather than dropped: the workflow result is the only
          // view the caller gets, and a projection that failed to build is exactly
          // the kind of gap that becomes invisible if nobody carries it (ADR-0017).
          graphPending: parsed.data.graphPending,
        };
      }
      // A malformed event is a bug, not a transient failure: stop.
      deps.logger.error("malformed ingest-done event", { requestId: scope.requestId });
      await jobs.update({
        jobId: job.id,
        status: "failed",
        stage: "failed",
        errorCode: "internal",
        errorDetail: "malformed ingest-done event",
      });
      return {
        versionId: params.versionId,
        outcome: "failed",
        stage: "failed",
        attempts: attempt,
        errorCode: "internal",
      };
    }

    // 4. Timeout path: check Neon ONCE (§4.5 A.4). The worker may have
    //    finished while its event was lost.
    const state = await step.do("reconcile-after-timeout", () =>
      jobs.getLatestForVersion(params.versionId),
    );
    if (state && isFinal(state.status)) {
      return outcomeFromJob(state, params.versionId);
    }

    attempt += 1;
    if (attempt >= params.maxAttempts) {
      await step.do("mark-failed", async () => {
        await jobs.update({
          jobId: job.id,
          status: "failed",
          stage: "failed",
          errorCode: "internal",
          errorDetail: "ingest-done event never arrived",
          attempts: attempt,
        });
      });
      return {
        versionId: params.versionId,
        outcome: "timeout",
        stage: "failed",
        attempts: attempt,
        errorCode: "internal",
      };
    }

    await step.sleep(`backoff-before-retry-${attempt}`, retryDelayMs);
  }
}
