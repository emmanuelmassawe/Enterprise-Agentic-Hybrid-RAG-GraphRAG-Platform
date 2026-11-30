import { UuidSchema } from "@platform/contracts";
import type { ApiDeps } from "../../deps.js";

/** A daily scheduled handler, not an HTTP endpoint. Explicit tenant registry
 * avoids privileged enumeration/RLS bypass. Misconfiguration fails closed.
 * Logs are counters only. Estimated bills remain in the append-only usage ledger
 * for provider reconciliation; an expired run is never retried automatically. */
export async function runMaintenance(
  deps: ApiDeps,
  configured: string | undefined,
  now = Date.now(),
) {
  if (!configured?.trim()) {
    deps.logger.warn("maintenance tenant registry not configured", {});
    return;
  }
  const ids = [
    ...new Set(
      configured
        .split(",")
        .map((id) => UuidSchema.parse(id.trim()).toLowerCase()),
    ),
  ];
  if (ids.length > 100) throw new Error("maintenance_tenant_budget");
  const p = deps.policies.agent.retention;
  const before = new Date(now - p.days * 86400000).toISOString();
  let failures = 0;
  for (const tenantId of ids) {
    try {
      const store = deps.backend.maintenance.forTenant({
        tenantId,
        userId: "system:daily-maintenance",
        role: "admin",
        roles: ["admin"],
        plan: "free",
        requestId: crypto.randomUUID(),
      });
      for (let batch = 0; batch < p.maxBatches; batch++) {
        const result = await store.sweep({ before, batchSize: p.batchSize });
        deps.logger.info("daily maintenance batch", { batch, ...result });
        if (Object.values(result).every((n) => n < p.batchSize)) break;
      }
    } catch {
      failures++;
      deps.logger.error("daily maintenance failed", {
        code: "maintenance_failed",
      });
    }
  }
  if (failures) throw new Error("maintenance_failed");
}
