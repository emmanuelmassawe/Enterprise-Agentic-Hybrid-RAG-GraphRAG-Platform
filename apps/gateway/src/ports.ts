import type { Plan, PlansPolicy } from "@platform/config";

/**
 * Ports used by the gateway (hexagonal, agent.md §17 rule 1). Production
 * adapters wrap Cloudflare bindings; tests inject in-memory fakes.
 */

export interface RateLimiter {
  check(key: string): Promise<{ allowed: boolean; retryAfterS?: number }>;
}

export interface BudgetChecker {
  /** Pre-spend budget check (agent.md §14.4). Phase 0: in-memory stub;
   * the TenantBudget Durable Object lands in Phase 5. */
  check(tenantId: string): Promise<{ allowed: boolean; reason?: string }>;
}

export interface KillSwitch {
  isGloballyDisabled(): Promise<boolean>;
  isTenantDisabled(tenantId: string): Promise<boolean>;
  isFeatureDisabled(feature: string): Promise<boolean>;
}

export interface PlanResolver {
  resolve(tenantId: string, claimedPlan?: string): Promise<Plan>;
}

export function staticPlanResolver(policy: PlansPolicy): PlanResolver {
  return {
    async resolve(_tenantId: string, claimedPlan?: string): Promise<Plan> {
      const found =
        (claimedPlan && policy.plans.find((p) => p.name === claimedPlan)) ||
        policy.plans.find((p) => p.name === "free") ||
        policy.plans[0];
      if (!found) throw new Error("no plans configured");
      return found;
    },
  };
}

export function allowAllBudget(): BudgetChecker {
  return {
    async check() {
      return { allowed: true };
    },
  };
}

export function neverDisabled(): KillSwitch {
  return {
    async isGloballyDisabled() {
      return false;
    },
    async isTenantDisabled() {
      return false;
    },
    async isFeatureDisabled() {
      return false;
    },
  };
}

/** In-memory token-bucket limiter (dev/tests; prod uses the binding). */
export class InMemoryRateLimiter implements RateLimiter {
  private buckets = new Map<string, { tokens: number; updatedAt: number }>();

  constructor(
    private readonly capacity = 100,
    private readonly refillPerSecond = 10,
  ) {}

  async check(key: string): Promise<{ allowed: boolean; retryAfterS?: number }> {
    const now = Date.now();
    const b = this.buckets.get(key) ?? { tokens: this.capacity, updatedAt: now };
    const elapsed = (now - b.updatedAt) / 1000;
    b.tokens = Math.min(this.capacity, b.tokens + elapsed * this.refillPerSecond);
    b.updatedAt = now;
    if (b.tokens >= 1) {
      b.tokens -= 1;
      this.buckets.set(key, b);
      return { allowed: true };
    }
    this.buckets.set(key, b);
    return { allowed: false, retryAfterS: 1 };
  }
}

/** Wraps the Cloudflare Rate Limiting binding (agent.md §5.1 step 4). */
export class BindingRateLimiter implements RateLimiter {
  constructor(
    private readonly binding: {
      limit(opts: { key: string }): Promise<{ success: boolean }>;
    },
  ) {}

  async check(key: string): Promise<{ allowed: boolean; retryAfterS?: number }> {
    const res = await this.binding.limit({ key });
    return res.success ? { allowed: true } : { allowed: false, retryAfterS: 10 };
  }
}

/** KV-backed kill switch (agent.md §5.1 step 6). */
export class KvKillSwitch implements KillSwitch {
  constructor(private readonly kv: { get(key: string): Promise<string | null> }) {}

  private async flag(key: string): Promise<boolean> {
    return (await this.kv.get(key)) === "true";
  }

  async isGloballyDisabled(): Promise<boolean> {
    return this.flag("global_disabled");
  }

  async isTenantDisabled(tenantId: string): Promise<boolean> {
    return this.flag(`tenant_disabled:${tenantId}`);
  }

  async isFeatureDisabled(feature: string): Promise<boolean> {
    return this.flag(`feature_disabled:${feature}`);
  }
}
