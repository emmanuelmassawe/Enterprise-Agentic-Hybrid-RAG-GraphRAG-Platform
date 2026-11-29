import { describe, expect, it } from "vitest";
import {
  FILTERED_ANN_GUCS,
  halfvecLiteral,
  renderFilteredAnnGucSql,
} from "./retrieval.js";

/**
 * The filtered-ANN GUCs are a production correctness decision (ADR-0016), proved
 * end-to-end by `db/tests/filtered_ann_recall.sql` against real pgvector 0.8.7.
 * These unit tests pin the *adapter side* of that contract without a database,
 * so a refactor cannot silently drop one of the two settings the SQL test relies
 * on. They assert the rendered SQL, not just the constant, because the constant
 * is what reaches Neon.
 */
describe("filtered ANN GUCs", () => {
  it("sets iterative_scan = relaxed_order, the load-bearing setting", () => {
    expect(FILTERED_ANN_GUCS).toContainEqual(["hnsw.iterative_scan", "relaxed_order"]);
  });

  it("sets a scan_mem_multiplier with headroom above the default of 1", () => {
    const pair = FILTERED_ANN_GUCS.find(([name]) => name === "hnsw.scan_mem_multiplier");
    expect(pair, "scan_mem_multiplier must be set").toBeDefined();
    // Default is 1; we raise it so a large corpus does not cap the iterative
    // scan at ~2000 visited tuples. Anything <= 1 would be a no-op.
    expect(Number(pair?.[1])).toBeGreaterThan(1);
  });

  it("renders both set_config calls inside the undefined_object guard", () => {
    const rendered = renderFilteredAnnGucSql();
    expect(rendered).toContain("set_config('hnsw.iterative_scan', 'relaxed_order', true)");
    expect(rendered).toContain("set_config('hnsw.scan_mem_multiplier', '8', true)");
    // The guard is what lets an older pgvector without these GUCs no-op instead
    // of aborting the transaction — it must survive any change to the list.
    expect(rendered).toContain("exception when undefined_object");
    expect(rendered).toContain("do $$");
  });

  it("renders exactly one set_config per configured GUC", () => {
    const rendered = renderFilteredAnnGucSql();
    const count = rendered.match(/set_config\(/g)?.length ?? 0;
    expect(count).toBe(FILTERED_ANN_GUCS.length);
  });

  it("scopes every setting to the transaction (set_config local = true)", () => {
    // The third argument `true` makes the GUC local to the transaction, so it
    // cannot leak across queries on a pooled connection.
    const rendered = renderFilteredAnnGucSql();
    const calls = rendered.match(/set_config\([^)]*\)/g) ?? [];
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      expect(call.trim().endsWith(", true)")).toBe(true);
    }
  });
});

describe("halfvecLiteral", () => {
  it("renders a pgvector array literal", () => {
    expect(halfvecLiteral([0.1, -0.2, 0])).toBe("[0.1,-0.2,0]");
  });

  it("coerces non-finite components to 0 rather than emitting NaN", () => {
    expect(halfvecLiteral([0.5, Number.NaN, Infinity])).toBe("[0.5,0,0]");
  });
});
