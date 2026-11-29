import type { IngestionWorkflowParams } from "@platform/contracts";
import type { WorkflowStarter } from "../ports/index.js";

/**
 * Ingestion Workflow starter (agent.md §4.5 A.4).
 *
 * The instance id is **deterministic** (`ingest:{versionId}`) so a retried
 * `complete` call cannot start a second workflow for the same version — the
 * platform's idempotency rule (§17 rule 3) applied to orchestration.
 */
export class CloudflareWorkflowStarter implements WorkflowStarter {
  constructor(private readonly workflow: Workflow) {}

  async startIngestion(params: IngestionWorkflowParams): Promise<{ instanceId: string }> {
    const instanceId = `ingest:${params.versionId}`;
    try {
      const instance = await this.workflow.create({ id: instanceId, params });
      return { instanceId: instance.id };
    } catch (error) {
      // "already exists" means a previous request started it: idempotent success.
      const message = error instanceof Error ? error.message : String(error);
      if (/already exists|duplicate/i.test(message)) return { instanceId };
      throw error;
    }
  }
}

export class RecordingWorkflowStarter implements WorkflowStarter {
  readonly started: IngestionWorkflowParams[] = [];
  private readonly counter = { n: 0 };

  async startIngestion(params: IngestionWorkflowParams): Promise<{ instanceId: string }> {
    this.started.push(params);
    this.counter.n += 1;
    return { instanceId: `wf_${this.counter.n}` };
  }
}
