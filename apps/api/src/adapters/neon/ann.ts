/**
 * pgvector GUCs for FILTERED approximate search (ADR-0016).
 *
 * Shared by every Neon ANN query in this app, because they all have the same
 * shape: an approximate index scan followed by a selective tenant/ACL filter that
 * pgvector applies AFTER the scan (§6.1, §8.1). That is true of `chunks.embedding`
 * for retrieval and of `entities.embedding` for entity linking alike.
 */

import { sql, type RawBuilder } from "kysely";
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
 * reachable candidates, but do not guarantee a filled LIMIT on a poorly
 * connected graph. Migration 0006 strengthens the chunk graph (ADR-0019);
 * the independent-build SQL gate still measures cardinality and recall.
 *
 * `scan_mem_multiplier` is headroom for scale, not a fix for the test corpus. An
 * iterative scan loads every element it visits into `work_mem x multiplier`
 * (~2 KB per 768-dim halfvec), so the default 1 x 4 MB caps a scan at roughly
 * two thousand tuples; 8 x lifts that to ~16k. At the test's 2000 rows the whole
 * index fits the default budget and 1x/8x measure identically — we set 8 because
 * a production corpus will not fit, and raising it never hurts recall.
 */
export const FILTERED_ANN_GUCS: ReadonlyArray<
  readonly [name: string, value: string]
> = [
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

/** Bound fan-out before I/O; the multiplier is supplied by retrieval policy. */
export function annCandidateLimit(k: number, multiplier: number): number {
  if (
    !Number.isSafeInteger(k) ||
    k < 1 ||
    k > 1000 ||
    !Number.isSafeInteger(multiplier) ||
    multiplier < 1 ||
    multiplier > 8
  )
    throw new Error("invalid_ann_candidate_budget");
  return k * multiplier;
}

/** pgvector relaxed_order does not supply globally sorted results. Force a
 * materialization barrier and a real outer sort before the final top-k cut.
 * `+ 0` is necessary on PostgreSQL 17+; all authorization stays inside candidates.
 */
export function orderedAnnCandidates<Row>(
  candidates: RawBuilder<Row>,
  k: number,
): RawBuilder<Row> {
  annCandidateLimit(k, 1);
  return sql<Row>`with relaxed_candidates as materialized (${candidates})
    select * from relaxed_candidates order by distance + 0, id limit ${k}`;
}
