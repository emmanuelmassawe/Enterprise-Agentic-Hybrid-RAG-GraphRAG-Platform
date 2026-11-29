import type { UsageSummaryQuery, UsageSummaryResponse } from "@platform/contracts";
import type { TenantScope, UsageStore } from "../../ports/index.js";

/**
 * Use case: tenant usage + cost summary (agent.md §11 `GET /v1/usage`, §14.6).
 * Admin-only; numbers come straight from the append-only `usage_events` table
 * plus live storage metrics for free-tier headroom alerts (§14.7).
 */

const DEFAULT_WINDOW_DAYS = 30;

export async function usageSummary(
  deps: { usage: UsageStore },
  scope: TenantScope,
  query: UsageSummaryQuery,
  now: () => Date = () => new Date(),
): Promise<UsageSummaryResponse> {
  const to = query.to ? new Date(query.to) : now();
  const from = query.from
    ? new Date(query.from)
    : new Date(to.getTime() - DEFAULT_WINDOW_DAYS * 86_400_000);

  const [summary, storage] = await Promise.all([
    deps.usage.summarize({ from, to, groupBy: query.groupBy }),
    deps.usage.storageMetrics(),
  ]);

  return {
    tenantId: scope.tenantId,
    from: from.toISOString(),
    to: to.toISOString(),
    totalCostMicroUsd: summary.totalCostMicroUsd,
    totalEvents: summary.totalEvents,
    buckets: summary.buckets,
    storage,
  };
}
