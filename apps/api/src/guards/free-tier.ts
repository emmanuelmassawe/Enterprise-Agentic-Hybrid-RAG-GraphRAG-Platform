import type { ApiEnv } from "../env.js";
import { bool } from "../env.js";

/**
 * Free-tier data guard (agent.md §13.3) — enforced in code, not in a runbook.
 *
 * Gemini's free tier may use submitted data for training, so production tenant
 * data must never reach it while `LLM_TIER=free`. The only escape hatch is an
 * explicit, owner-set, logged flag.
 */

export class FreeTierDataBlockedError extends Error {
  readonly code = "free_tier_data_blocked" as const;
  constructor() {
    super("tenant data blocked on the free LLM tier in production");
    this.name = "FreeTierDataBlockedError";
  }
}

export interface FreeTierCheck {
  environment: ApiEnv["ENVIRONMENT"];
  llmTier: ApiEnv["LLM_TIER"];
  allowFreeTierRealData: boolean;
  /** True when the call carries tenant documents/queries (vs. synthetic evals). */
  containsTenantData: boolean;
}

export function isFreeTierDataAllowed(check: FreeTierCheck): boolean {
  if (!check.containsTenantData) return true;
  if (check.environment !== "prod") return true;
  if (check.llmTier === "paid") return true;
  return check.allowFreeTierRealData;
}

export function assertFreeTierDataAllowed(check: FreeTierCheck): void {
  if (!isFreeTierDataAllowed(check)) throw new FreeTierDataBlockedError();
}

export function freeTierCheckFromEnv(
  env: Pick<ApiEnv, "ENVIRONMENT" | "LLM_TIER" | "ALLOW_FREE_TIER_REAL_DATA">,
  containsTenantData: boolean,
): FreeTierCheck {
  return {
    environment: env.ENVIRONMENT,
    llmTier: env.LLM_TIER,
    allowFreeTierRealData: bool(env.ALLOW_FREE_TIER_REAL_DATA),
    containsTenantData,
  };
}
