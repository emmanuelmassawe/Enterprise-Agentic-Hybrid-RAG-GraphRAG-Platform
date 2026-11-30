import { describe, expect, it, vi } from "vitest";
import { createTestDeps } from "../../testing/deps.js";
import { TENANT_A, TENANT_B } from "../../testing/fakes.js";
import { runMaintenance } from "./maintenance.js";

describe("daily maintenance orchestration", () => {
  it("does nothing without an explicit tenant registry", async () => {
    const { deps } = createTestDeps();
    const store = vi.spyOn(deps.backend.maintenance, "forTenant");
    await runMaintenance(deps, undefined);
    expect(store).not.toHaveBeenCalled();
  });
  it("validates the whole registry before any I/O", async () => {
    const { deps } = createTestDeps();
    const store = vi.spyOn(deps.backend.maintenance, "forTenant");
    await expect(runMaintenance(deps, `${TENANT_A},bad-id`)).rejects.toThrow();
    expect(store).not.toHaveBeenCalled();
  });
  it("deduplicates tenants and applies policy cutoff/batch bounds", async () => {
    const { deps } = createTestDeps();
    const sweep = vi.fn(async () => ({
      expired: 0,
      runs: 0,
      messages: 0,
      guards: 0,
      conversations: 0,
    }));
    const store = vi
      .spyOn(deps.backend.maintenance, "forTenant")
      .mockReturnValue({ sweep });
    const now = Date.now();
    await runMaintenance(deps, `${TENANT_A},${TENANT_A},${TENANT_B}`, now);
    expect(store).toHaveBeenCalledTimes(2);
    expect(sweep).toHaveBeenCalledTimes(2);
    expect(sweep).toHaveBeenCalledWith({
      before: new Date(
        now - deps.policies.agent.retention.days * 86400000,
      ).toISOString(),
      batchSize: deps.policies.agent.retention.batchSize,
    });
  });
  it("stops at the fixed maxBatches even with a never-empty backlog", async () => {
    const { deps } = createTestDeps();
    const sweep = vi.fn(async () => ({
      expired: 0,
      runs: deps.policies.agent.retention.batchSize,
      messages: 0,
      guards: 0,
      conversations: 0,
    }));
    vi.spyOn(deps.backend.maintenance, "forTenant").mockReturnValue({ sweep });
    await runMaintenance(deps, TENANT_A);
    expect(sweep).toHaveBeenCalledTimes(
      deps.policies.agent.retention.maxBatches,
    );
  });
  it("processes other tenants after failure but reports a failed cron", async () => {
    const { deps } = createTestDeps();
    const sweep = vi
      .fn()
      .mockRejectedValueOnce(new Error("SQL secret should not log"))
      .mockResolvedValue({
        expired: 0,
        runs: 0,
        messages: 0,
        guards: 0,
        conversations: 0,
      });
    vi.spyOn(deps.backend.maintenance, "forTenant").mockReturnValue({ sweep });
    await expect(
      runMaintenance(deps, `${TENANT_A},${TENANT_B}`),
    ).rejects.toThrow("maintenance_failed");
    expect(sweep).toHaveBeenCalledTimes(2);
  });
});
