/**
 * pgvector GUCs for FILTERED approximate search (ADR-0016).
 *
 * Shared by every Neon ANN query in this app, because they all have the same
 * shape: an approximate index scan followed by a selective tenant/ACL filter that
 * pgvector applies AFTER the scan (§6.1, §8.1). That is true of `chunks.embedding`
 * for retrieval and of `entities.embedding` for entity linking alike.
 */

import { sql } from "kysely";
import type { TenantDb } from "./tenant.js";

/**
 * The pgvector GUCs filtered ANN runs under (ADR-0016). Exported so a unit test
 * can pin them without a live database; `db/tests/filtered_ann_recall.sql`
 * proves the pair actually recovers recall against real pgvector 0.8.7.
 *
 * `relaxed_order` is the load-bearing one: pgvector applies the tenant/ACL
 * filter AFTER the index scan, so with the default `hnsw.ef_search = 40` a
 * predicate matching ~10% of the corpus hands the executor 40 candidates it
 * mostly rejects and `LIMIT 10` comes back empty. Iterative scans keep walking
 * the graph until the LIMIT is filled. Measured: recall@10 of 0.000 without it,
 * 1.000 with it.
 *
 * `scan_mem_multiplier` is headroom for scale, not a fix for the test corpus. An
 * iterative scan loads every element it visits into `work_mem x multiplier`
 * (~2 KB per 768-dim halfvec), so the default 1 x 4 MB caps a scan at roughly
 * two thousand tuples; 8 x lifts that to ~16k. At the test's 2000 rows the whole
 * index fits the default budget and 1x/8x measure identically — we set 8 because
 * a production corpus will not fit, and raising it never hurts recall.
 */
export const FILTERED_ANN_GUCS: ReadonlyArray<readonly [name: string, value: string]> = [
  ["hnsw.iterative_scan", "relaxed_order"],
  ["hnsw.scan_mem_multiplier", "8"],
];

/**
 * Render the per-transaction GUC block. Wrapped in a `do` block with an
 * `undefined_object` handler on purpose: older pgvector builds have neither GUC,
 * and an unknown parameter would otherwise abort the whole transaction. The
 * values come from the constant above, never from input, so `sql.raw` is safe.
 */
export function renderFilteredAnnGucSql(): string {
  const body = FILTERED_ANN_GUCS.map(
    ([name, value]) => `perform set_config('${name}', '${value}', true);`,
  ).join("\n      ");
  return `
    do $$
    begin
      ${body}
    exception when undefined_object then
      null;
    end $$
  `;
}

export async function enableIterativeScan(tx: TenantDb): Promise<void> {
  await sql.raw(renderFilteredAnnGucSql()).execute(tx);
}
