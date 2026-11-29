import { describe, expect, it } from "vitest";
import { createLogger } from "@platform/observability";
import type { IngestDoneEvent, IngestJobMessage, IngestionWorkflowParams } from "@platform/contracts";
import { IngestJobMessageSchema } from "@platform/contracts";
import { orchestrateIngestion, type WorkflowStepPort } from "./ingestion.js";
import { FakeBackend, TENANT_A, USER_A, createWorld } from "../testing/fakes.js";

/**
 * Ingestion orchestration (agent.md §4.5 A.4).
 *
 * The properties that matter:
 *   * ids only ever cross the queue — never document text
 *   * Neon is the source of truth on the timeout path (checked ONCE)
 *   * re-enqueue is bounded, so a lost event cannot loop forever
 *   * a malformed completion event fails the job instead of guessing
 */

const DOC = "11111111-aaaa-4bbb-8ccc-000000000001";
const VERSION = "11111111-aaaa-4bbb-8ccc-0000000000a1";

function params(overrides: Partial<IngestionWorkflowParams> = {}): IngestionWorkflowParams {
  return {
    tenantId: TENANT_A,
    documentId: DOC,
    versionId: VERSION,
    requestId: "req_ingest",
    maxAttempts: 3,
    ...overrides,
  };
}

interface Harness {
  sent: IngestJobMessage[];
  steps: string[];
  waits: number;
  /**
   * Scripted outcome per wait, in order. `null` = the wait timed out. A thunk
   * runs first, which is how a test simulates "the worker finished while its
   * event was lost" (§4.5 A.4).
   */
  events: Array<IngestDoneEvent | null | (() => Promise<IngestDoneEvent | null>)>;
  step: WorkflowStepPort;
}

function harness(
  events: Array<IngestDoneEvent | null | (() => Promise<IngestDoneEvent | null>)>,
): Harness {
  const h: Harness = { sent: [], steps: [], waits: 0, events, step: undefined as never };
  h.step = {
    async do<T>(name: string, fn: () => Promise<T>): Promise<T> {
      h.steps.push(name);
      return fn();
    },
    async waitForEvent(name, opts) {
      h.steps.push(`${name}:${opts.type}:${opts.timeoutMs}`);
      const next = h.events[h.waits];
      h.waits += 1;
      const value = typeof next === "function" ? await next() : next;
      return value ?? null;
    },
    async sleep(name) {
      h.steps.push(`sleep:${name}`);
    },
  };
  return h;
}

function doneEvent(overrides: Partial<IngestDoneEvent> = {}): IngestDoneEvent {
  return {
    type: "ingest-done",
    versionId: VERSION,
    tenantId: TENANT_A,
    status: "done",
    stage: "finalize",
    attempts: 1,
    stats: { chunks: 12, tokens: 4800 },
    ...overrides,
  } as IngestDoneEvent;
}

function depsFor(h: Harness, world = createWorld(), backend = new FakeBackend(world)) {
  return {
    world,
    backend,
    deps: {
      backend,
      logger: createLogger({}, () => {}),
      enqueue: async (message: IngestJobMessage) => {
        h.sent.push(message);
      },
      waitForEventTimeoutMs: 60_000,
      retryDelayMs: 10,
    },
  };
}

const SYSTEM_SCOPE = {
  tenantId: TENANT_A,
  userId: USER_A,
  role: "admin",
  roles: ["admin"] as const,
  plan: "free",
  requestId: "req_seed",
};

describe("orchestrateIngestion", () => {
  it("enqueues ids only and records the worker's result", async () => {
    const h = harness([doneEvent()]);
    const { deps, world } = depsFor(h);
    const result = await orchestrateIngestion(deps, params(), h.step, "instance-1");

    expect(result.outcome).toBe("done");
    expect(result.stage).toBe("finalize");
    expect(h.sent).toHaveLength(1);
    // The queue message must satisfy the wire contract and carry NO text.
    expect(() => IngestJobMessageSchema.parse(h.sent[0])).not.toThrow();
    const serialized = JSON.stringify(h.sent[0]);
    expect(serialized).not.toContain("original.pdf");
    expect(Object.keys(h.sent[0] ?? {}).sort()).toEqual(
      ["attempt", "documentId", "kind", "requestId", "tenantId", "versionId", "workflowInstanceId"].sort(),
    );
    // A job row exists and reached a terminal state.
    expect(world.jobs.size).toBe(1);
    const job = [...world.jobs.values()][0];
    expect(job?.status).toBe("done");
    expect(job?.stage).toBe("finalize");
    expect(job?.stats).toEqual({ chunks: 12, tokens: 4800 });
  });

  it("reuses an existing job row instead of creating a second one", async () => {
    const h = harness([doneEvent()]);
    const { deps, backend, world } = depsFor(h);
    await backend.jobs.forTenant(SYSTEM_SCOPE).create({ versionId: VERSION, kind: "ingest" });
    expect(world.jobs.size).toBe(1);

    await orchestrateIngestion(deps, params(), h.step, "instance-2");
    expect(world.jobs.size).toBe(1); // no duplicate job for the same version
  });

  it("checks Neon once after a timeout and accepts a result that already landed", async () => {
    const world = createWorld();
    const backend = new FakeBackend(world);
    const jobs = backend.jobs.forTenant(SYSTEM_SCOPE);
    const seeded = await jobs.create({ versionId: VERSION, kind: "ingest" });

    // The worker finishes during the wait, but its `ingest-done` event is lost.
    const h = harness([
      async () => {
        await jobs.update({ jobId: seeded.id, status: "done", stage: "finalize" });
        return null;
      },
    ]);
    const { deps } = depsFor(h, world, backend);

    const result = await orchestrateIngestion(deps, params(), h.step, "instance-3");
    expect(result.outcome).toBe("done");
    expect(result.stage).toBe("finalize");
    // Exactly one enqueue: the reconcile found the truth and stopped.
    expect(h.sent).toHaveLength(1);
    expect(world.jobs.size).toBe(1);
  });

  it("re-enqueues a bounded number of times, then times out", async () => {
    const h = harness([null, null, null, null]);
    const { deps, world } = depsFor(h);
    const result = await orchestrateIngestion(deps, params({ maxAttempts: 3 }), h.step, "i-4");

    expect(result.outcome).toBe("timeout");
    expect(result.attempts).toBe(3);
    expect(h.sent).toHaveLength(3);
    expect(h.sent.map((m) => m.attempt)).toEqual([0, 1, 2]);
    // Backoff between attempts, so a stuck queue is not hammered.
    expect(h.steps.filter((s) => s.startsWith("sleep:"))).toHaveLength(2);
    const job = [...world.jobs.values()][0];
    expect(job?.status).toBe("failed");
    expect(job?.stage).toBe("failed");
    expect(job?.errorCode).toBe("internal");
  });

  it("stops immediately when Neon already says failed", async () => {
    const h = harness([null]);
    const { deps, backend, world } = depsFor(h);
    const jobs = backend.jobs.forTenant(SYSTEM_SCOPE);
    const job = await jobs.create({ versionId: VERSION, kind: "ingest" });
    await jobs.update({ jobId: job.id, status: "failed", stage: "parse", errorCode: "corrupt_pdf" });

    const result = await orchestrateIngestion(deps, params(), h.step, "i-5");
    expect(result.outcome).toBe("failed");
    expect(result.errorCode).toBe("corrupt_pdf");
    // The job was already final when the instance ran: no enqueue at all.
    expect(h.sent).toHaveLength(0);
    expect(world.jobs.size).toBe(1);
  });

  it("propagates a worker-reported failure and its error code", async () => {
    const h = harness([doneEvent({ status: "failed", stage: "embed", errorCode: "llm_rate_limited" })]);
    const { deps, world } = depsFor(h);
    const result = await orchestrateIngestion(deps, params(), h.step, "i-6");
    expect(result.outcome).toBe("failed");
    expect(result.stage).toBe("embed");
    expect(result.errorCode).toBe("llm_rate_limited");
    const job = [...world.jobs.values()][0];
    expect(job?.errorCode).toBe("llm_rate_limited");
  });

  it("reports `searchable` as its own outcome (search before graph, §7.2)", async () => {
    const h = harness([doneEvent({ status: "searchable", stage: "index" })]);
    const { deps } = depsFor(h);
    const result = await orchestrateIngestion(deps, params(), h.step, "i-7");
    expect(result.outcome).toBe("searchable");
    expect(result.stage).toBe("index");
  });

  it("carries `graphPending` through a successful ingestion (ADR-0017)", async () => {
    // §7.4: a graph failure must not block search, so the worker reports `done`
    // with the gap flagged. Dropping the flag here would leave the caller with a
    // result that says everything succeeded and no way to see that the document is
    // missing from the graph channel.
    const h = harness([
      doneEvent({
        status: "done",
        stage: "finalize",
        errorCode: "graph_unavailable",
        graphPending: true,
        stats: { chunks: 4, entities: 0, llmCalls: 1 },
      }),
    ]);
    const { deps, world } = depsFor(h);
    const result = await orchestrateIngestion(deps, params(), h.step, "i-graph");

    expect(result.outcome).toBe("done");
    expect(result.graphPending).toBe(true);
    expect(result.errorCode).toBe("graph_unavailable");
    const job = [...world.jobs.values()][0];
    expect(job?.status).toBe("done");
    // The stats survive the round trip, including the graph-stage counters.
    expect(job?.stats).toMatchObject({ entities: 0, llmCalls: 1 });
  });

  it("omits `graphPending` when the projection was built", async () => {
    const h = harness([doneEvent()]);
    const { deps } = depsFor(h);
    const result = await orchestrateIngestion(deps, params(), h.step, "i-graph-ok");
    expect(result.outcome).toBe("done");
    expect(result.graphPending).toBeUndefined();
  });

  it("fails the job on a malformed completion event instead of guessing", async () => {
    const h = harness([{ type: "ingest-done", nonsense: true } as unknown as IngestDoneEvent]);
    const { deps, world } = depsFor(h);
    const lines: string[] = [];
    deps.logger = createLogger({}, (l) => lines.push(l));
    const result = await orchestrateIngestion(deps, params(), h.step, "i-8");
    expect(result.outcome).toBe("failed");
    expect(result.errorCode).toBe("internal");
    expect([...world.jobs.values()][0]?.status).toBe("failed");
    // The log records the shape, never the payload (§12.4).
    expect(lines.join("\n")).not.toContain("nonsense");
  });

  it("passes the ~2h wait budget from §4.5 A.4 by default", async () => {
    const h = harness([doneEvent()]);
    const { deps } = depsFor(h);
    delete (deps as { waitForEventTimeoutMs?: number }).waitForEventTimeoutMs;
    await orchestrateIngestion(deps, params(), h.step, "i-9");
    const wait = h.steps.find((s) => s.startsWith("await-ingest-done:"));
    expect(wait).toBe("await-ingest-done:ingest-done:7200000");
  });
});
