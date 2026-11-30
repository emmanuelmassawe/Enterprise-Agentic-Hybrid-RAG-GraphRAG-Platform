import { sql, type Kysely, type RawBuilder } from "kysely";
import type {
  ChunkHydrator,
  ChunkHydratorFactory,
  HydratedChunk,
  LexicalIndex,
  LexicalIndexFactory,
  ScoredId,
  TenantScope,
  VectorIndex,
  VectorIndexFactory,
} from "../../../ports/index.js";
import type { Database } from "../schema.js";
import { withTenant, withTenantReadOnly } from "../tenant.js";

/**
 * Retrieval channels over Neon (agent.md §8.1, §8.2, §8.6).
 *
 * Non-negotiables implemented here:
 *   * the tenant filter, ACL filter, `is_active` and quarantine filter are
 *     applied **inside** every channel query — never after fetching
 *   * filtered ANN sets `hnsw.iterative_scan = relaxed_order` AND a real
 *     `hnsw.scan_mem_multiplier`, so tenant/ACL filters do not destroy recall
 *     (§6.1, ADR-0016)
 *   * hydration re-applies the same ACL predicate: it is the single
 *     authorization enforcement point (§8.6)
 *   * no LLM-generated SQL anywhere; these are fixed parameterized templates
 */

/** pgvector literal: `[0.1,0.2,…]`. Values are numbers we produced ourselves. */
export function halfvecLiteral(embedding: readonly number[]): string {
  return `[${embedding.map((n) => (Number.isFinite(n) ? n : 0)).join(",")}]`;
}

/** Shared WHERE fragment for every channel (tenant + ACL + active + flags). */
function scopeFilter(params: {
  tenantId: string;
  principalKeys: readonly string[];
  includeQuarantined: boolean;
  documentIds?: readonly string[];
}) {
  const docIds =
    params.documentIds && params.documentIds.length > 0
      ? [...params.documentIds]
      : null;
  return sql`
      c.tenant_id = ${params.tenantId}
      and c.is_active
      and c.embedding is not null
      and d.deleted_at is null
      and (
        d.visibility = 'tenant'
        or exists (
          select 1 from document_acl a
          where a.document_id = d.id
            and a.tenant_id = c.tenant_id
            and (a.principal_type || ':' || a.principal_id) = any(${[...params.principalKeys]})
        )
      )
      and (${params.includeQuarantined}
           or not ('injection_suspected' = any(c.flags)))
      and (${docIds}::uuid[] is null or c.document_id = any(${docIds}::uuid[]))
  `;
}

// The filtered-ANN GUCs live in ../ann.js because the entity linker needs them
// too (§8.1 links entities with an ANN query over `entities.embedding`, which has
// exactly the same selective-filter problem). Re-exported here for callers that
// reached them through this module first.
export { FILTERED_ANN_GUCS, renderFilteredAnnGucSql } from "../ann.js";
import {
  enableIterativeScan,
  annCandidateLimit,
  orderedAnnCandidates,
} from "../ann.js";

/** Fixed inner index query; exported so offline SQL tests pin the actual adapter. */
export function vectorAnnQuery(
  vector: string,
  k: number,
  multiplier: number,
  filter: RawBuilder<unknown>,
) {
  return orderedAnnCandidates(
    sql<{ id: string; content_hash: string; distance: number }>`
    select c.id, c.content_hash, c.embedding <=> ${vector}::halfvec as distance
    from chunks c join documents d on d.id = c.document_id and d.tenant_id = c.tenant_id
    where ${filter}
    order by c.embedding <=> ${vector}::halfvec
    limit ${annCandidateLimit(k, multiplier)}`,
    k,
  );
}

class NeonVectorIndex implements VectorIndex {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly scope: TenantScope,
    private readonly candidateMultiplier: number,
  ) {}

  async search(params: {
    embedding: readonly number[];
    k: number;
    principalKeys: readonly string[];
    documentIds?: readonly string[];
    includeQuarantined: boolean;
  }): Promise<ScoredId[]> {
    const vector = halfvecLiteral(params.embedding);
    const filter = scopeFilter({ tenantId: this.scope.tenantId, ...params });
    const query = vectorAnnQuery(
      vector,
      params.k,
      this.candidateMultiplier,
      filter,
    );
    return withTenantReadOnly(this.db, this.scope.tenantId, async (tx) => {
      await enableIterativeScan(tx);
      const result = await query.execute(tx);
      return result.rows.map((r) => ({
        id: r.id,
        score: 1 - Number(r.distance),
        contentHash: r.content_hash,
      }));
    });
  }
}

/** Fallback lexical adapter (§8.2): GIN + `ts_rank_cd` (not true BM25). */
class NeonTsvectorIndex implements LexicalIndex {
  readonly adapter = "tsvector" as const;

  constructor(
    private readonly db: Kysely<Database>,
    private readonly scope: TenantScope,
  ) {}

  async search(params: {
    query: string;
    k: number;
    principalKeys: readonly string[];
    documentIds?: readonly string[];
    includeQuarantined: boolean;
  }): Promise<ScoredId[]> {
    return withTenantReadOnly(this.db, this.scope.tenantId, async (tx) => {
      const filter = scopeFilter({ tenantId: this.scope.tenantId, ...params });
      const result = await sql<{
        id: string;
        content_hash: string;
        score: number;
      }>`
        select c.id, c.content_hash,
               ts_rank_cd(c.tsv, websearch_to_tsquery('english', ${params.query})) as score
        from chunks c
        join documents d on d.id = c.document_id and d.tenant_id = c.tenant_id
        where ${filter}
          and c.tsv @@ websearch_to_tsquery('english', ${params.query})
        order by score desc, c.id
        limit ${params.k}
      `.execute(tx);
      return result.rows.map((r) => ({
        id: r.id,
        score: Number(r.score),
        contentHash: r.content_hash,
      }));
    });
  }
}

/**
 * Preferred lexical adapter (§8.2, ADR-0005) — Lakebase Search `lakebase_bm25`.
 * Lower distance = better, so the score is negated to keep the port contract
 * ("higher is better"). Requires `CREATE EXTENSION lakebase_text` and a
 * `lakebase_bm25` index created after bulk load; the Phase 1 spike decides
 * whether it is available on the target plan.
 */
class NeonLakebaseBm25Index implements LexicalIndex {
  readonly adapter = "lakebase_bm25" as const;

  constructor(
    private readonly db: Kysely<Database>,
    private readonly scope: TenantScope,
    private readonly indexName: string,
  ) {}

  async search(params: {
    query: string;
    k: number;
    principalKeys: readonly string[];
    documentIds?: readonly string[];
    includeQuarantined: boolean;
  }): Promise<ScoredId[]> {
    return withTenantReadOnly(this.db, this.scope.tenantId, async (tx) => {
      const filter = scopeFilter({ tenantId: this.scope.tenantId, ...params });
      const result = await sql<{
        id: string;
        content_hash: string;
        score: number;
      }>`
        select c.id, c.content_hash,
               -(c.tsv <@> to_bm25query(to_tsvector('english', ${params.query}), ${this.indexName})) as score
        from chunks c
        join documents d on d.id = c.document_id and d.tenant_id = c.tenant_id
        where ${filter}
        order by c.tsv <@> to_bm25query(to_tsvector('english', ${params.query}), ${this.indexName})
        limit ${params.k}
      `.execute(tx);
      return result.rows.map((r) => ({
        id: r.id,
        score: Number(r.score),
        contentHash: r.content_hash,
      }));
    });
  }
}

class NeonChunkHydrator implements ChunkHydrator {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly scope: TenantScope,
  ) {}

  async hydrate(params: {
    hits: ReadonlyArray<{ id: string; score: number; channels: string[] }>;
    principalKeys: readonly string[];
    includeQuarantined: boolean;
    snippetChars: number;
    textChars?: number;
  }): Promise<HydratedChunk[]> {
    if (params.hits.length === 0) return [];
    const ids = params.hits.map((h) => h.id);
    // Project the wider of the two: the response snippet is sliced from this in
    // the module, so one query serves both the rerank views and the reply.
    const projectChars = Math.max(params.snippetChars, params.textChars ?? 0);
    return withTenantReadOnly(this.db, this.scope.tenantId, async (tx) => {
      const rows = await sql<Record<string, unknown>>`
        select c.id, c.document_id, c.version_id, c.ordinal, c.section_path,
               c.page_start, c.page_end, c.content_hash, c.flags,
               left(c.text, ${projectChars}) as snippet,
               d.title as document_title
        from chunks c
        join documents d on d.id = c.document_id and d.tenant_id = c.tenant_id
        where c.id = any(${ids}::uuid[])
          and c.tenant_id = ${this.scope.tenantId}
          and c.is_active
          and d.deleted_at is null
          and (
            d.visibility = 'tenant'
            or exists (
              select 1 from document_acl a
              where a.document_id = d.id
                and a.tenant_id = c.tenant_id
                and (a.principal_type || ':' || a.principal_id) = any(${[...params.principalKeys]})
            )
          )
          and (${params.includeQuarantined}
               or not ('injection_suspected' = any(c.flags)))
      `.execute(tx);

      const byId = new Map(rows.rows.map((r) => [String(r.id), r]));
      // Preserve fused order: rows come back unordered (§8.3).
      const out: HydratedChunk[] = [];
      for (const hit of params.hits) {
        const row = byId.get(hit.id);
        if (!row) continue; // filtered out by ACL/quarantine/inactivity
        out.push({
          chunkId: String(row.id),
          documentId: String(row.document_id),
          documentTitle: String(row.document_title),
          versionId: String(row.version_id),
          ordinal: Number(row.ordinal),
          score: hit.score,
          channels: hit.channels,
          text: String(row.snippet ?? ""),
          sectionPath: (row.section_path as string | null) ?? null,
          pageStart: (row.page_start as number | null) ?? null,
          pageEnd: (row.page_end as number | null) ?? null,
          contentHash: String(row.content_hash),
          flags: (row.flags as string[]) ?? [],
        });
      }
      return out;
    });
  }
}

export interface RetrievalAdapterOptions {
  lexicalAdapter: "lakebase_bm25" | "tsvector";
  annCandidateMultiplier: number;
  /** Name of the lakebase_bm25 index (created by the Phase 1 spike). */
  bm25IndexName?: string;
}

export function createNeonRetrievalFactories(
  db: Kysely<Database>,
  opts: RetrievalAdapterOptions,
): {
  vector: VectorIndexFactory;
  lexical: LexicalIndexFactory;
  hydrator: ChunkHydratorFactory;
} {
  return {
    vector: {
      forTenant: (scope) =>
        new NeonVectorIndex(db, scope, opts.annCandidateMultiplier),
    },
    lexical: {
      forTenant: (scope) =>
        opts.lexicalAdapter === "lakebase_bm25"
          ? new NeonLakebaseBm25Index(
              db,
              scope,
              opts.bm25IndexName ?? "chunks_bm25",
            )
          : new NeonTsvectorIndex(db, scope),
    },
    hydrator: { forTenant: (scope) => new NeonChunkHydrator(db, scope) },
  };
}

/** Re-exported for the workflow/consumer paths that write outside a request. */
export { withTenant };
