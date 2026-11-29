import type { UsageKind } from "@platform/contracts";
import type { PriceBook } from "../ports/index.js";
import policies from "../policies.json" with { type: "json" };

/**
 * Price book over `policies/prices.yaml` (agent.md §14.1 rule 4: prices are
 * data). Costs are integer micro-dollars end to end.
 *
 * If a model has no price row, the cost is 0 and the snapshot records
 * `missing: true` so metering dashboards can surface unmetered spend instead
 * of silently reporting $0 (§14.2: Gemini prices are added only after they are
 * verified against the live pricing page — see ADR-0011).
 */

interface PriceRow {
  provider: string;
  model: string;
  unit: string;
  microUsdPerUnit: number;
}

export interface PricesPolicy {
  version: number;
  currency: string;
  reviewedAt: string;
  prices: PriceRow[];
}

export class PolicyPriceBook implements PriceBook {
  private readonly rows: PriceRow[];
  readonly reviewedAt: string;

  constructor(policy?: PricesPolicy) {
    // The generated bundle nests the policy under `prices` (§17 rule 4).
    const bundle = policies as unknown as { prices: PricesPolicy };
    const doc = policy ?? bundle.prices;
    this.rows = doc.prices;
    this.reviewedAt = doc.reviewedAt;
  }

  microUsdPerUnit(provider: string, model: string, unit: string): number | undefined {
    return this.rows.find((r) => r.provider === provider && r.model === model && r.unit === unit)
      ?.microUsdPerUnit;
  }

  costMicroUsd(params: {
    kind: UsageKind;
    provider?: string;
    model?: string;
    inputTokens?: number;
    outputTokens?: number;
    units?: number;
  }): { costMicroUsd: number; unitPriceSnapshot: Record<string, unknown> } {
    const provider = params.provider ?? "";
    const model = params.model ?? "";
    const snapshot: Record<string, unknown> = {
      reviewedAt: this.reviewedAt,
      currency: "USD",
      kind: params.kind,
    };
    let micro = 0;
    let priced = false;

    const add = (unit: string, quantity: number) => {
      if (quantity <= 0) return;
      const rate = this.microUsdPerUnit(provider, model, unit);
      if (rate === undefined) return;
      priced = true;
      micro += quantity * rate;
      snapshot[unit] = { rate, quantity };
    };

    add("input_tokens", params.inputTokens ?? 0);
    add("output_tokens", params.outputTokens ?? 0);
    add("units", params.units ?? 0);
    add("request", 1);

    if (!priced) snapshot.missing = true;
    // Integer micro-dollars: round once, at the end (§6.1).
    return { costMicroUsd: Math.max(0, Math.round(micro)), unitPriceSnapshot: snapshot };
  }
}
