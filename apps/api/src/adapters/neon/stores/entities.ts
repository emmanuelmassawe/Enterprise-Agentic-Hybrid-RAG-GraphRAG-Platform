import { sql, type Kysely } from "kysely";
import type {
  EntityLinker,
  LinkedEntity,
  TenantScope,
} from "../../../ports/index.js";
import {
  enableIterativeScan,
  annCandidateLimit,
  orderedAnnCandidates,
} from "../ann.js";
import type { Database } from "../schema.js";
import { withTenantReadOnly } from "../tenant.js";
import { halfvecLiteral } from "./retrieval.js";

/**
 * Entity linking in Neon (§8.1).
 *
 * Deliberately NOT in Neo4j, for two reasons the spec states outright: the graph
 * is a rebuildable projection while Neon is a source of truth (§4.4 rule 1), and
 * this runs on the search hot path, where a rebuild in progress must not cost
 * recall. `entities` already carries both signals §8.1 asks for — an `embedding
 * halfvec(768)` with an HNSW index and a `canonical_name` with `gin_trgm_ops`
 * (migration 0001).
 *
 * Two matchers, one round trip, unioned in SQL rather than issued in parallel:
 *
 *   * lexical — exact `name_norm` equality, then trigram similarity over the
 *     canonical name and every alias. This is what catches "ACME" for "Acme Corp"
 *     without spending an embedding.
 *   * semantic — ANN over the query embedding the vector channel already produced
 *     (reused, never re-embedded), for paraphrase: "the company that sold us the
 *     printer" → `Organization:acme`.
 *
 * An entity both matchers found independently is the strongest link and sorts
 * first; `matchedBy` records which evidence exists so the caller can damp weak
 * links (§8.1's hub damping) and so §15.5 can tell a name hit from a vector guess.
 *
 * ACL: linking is tenant-scoped but not document-scoped, and that is safe because
 * it cannot widen what a caller reads. Entity names are already visible to anyone
 * who can search the tenant, and the chunks the graph leg returns are re-checked
 * in `ChunkHydrator.hydrate` — the single enforcement point (§8.6). The worst a
 * link can do is propose ids whose chunks are then filtered out.
 */

/**
 * Trigram floor. `pg_trgm`'s default 0.3 is tuned for typo correction on short
 * strings; entity names arriving from a question are compared against a whole
 * query, so the ratio is lower for genuine matches. Set per transaction so the
 * `%` operator — and therefore the `gin_trgm_ops` index — uses this value.
 */
const TRIGRAM_THRESHOLD = 0.2;

export class NeonEntityLinker implements EntityLinker {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly scope: TenantScope,
    private readonly candidateMultiplier: number,
  ) {}

  async link(params: {
    query: string;
    embedding?: readonly number[];
    k: number;
  }): Promise<LinkedEntity[]> {
    const query = params.query.trim();
    // An empty query has no name to match and no direction to search in; asking
    // Postgres for `similarity(x, '')` would return rows ordered by noise.
    if (query.length === 0) return [];
    const k = Math.max(1, Math.floor(params.k));
    const candidateLimit = annCandidateLimit(k, this.candidateMultiplier);

    const embedding = params.embedding;
    // A zero vector is "no embedding" for this purpose: cosine against it is
    // defined but meaningless, and would rank every entity identically.
    const usable =
      embedding !== undefined &&
      embedding.length > 0 &&
      embedding.some((n) => Number.isFinite(n) && n !== 0);
    const vector = usable ? halfvecLiteral(embedding!) : null;

    return withTenantReadOnly(this.db, this.scope.tenantId, async (tx) => {
      // Same filtered-ANN situation as chunk retrieval (ADR-0016): the tenant
      // predicate is applied after the index scan, so a small tenant gets
      // nothing back unless the iterative scan is on. Only worth paying for when
      // the semantic matcher will actually run.
      if (vector !== null) {
        await enableIterativeScan(tx);
      }
      // LOCAL: dies with this read-only transaction, so a pooled connection can
      // never carry a loosened threshold into the next tenant's query (§12.3).
      await tx.executeQuery(
        sql`select set_config('pg_trgm.similarity_threshold', ${String(TRIGRAM_THRESHOLD)}, true)`.compile(
          tx,
        ),
      );

      const tenantId = this.scope.tenantId;
      const nameNorm = normalizeEntityName(query);

      const result = await sql<{
        id: string;
        type: string;
        canonical_name: string;
        matched_exact: boolean;
        matched_lexical: boolean;
        matched_semantic: boolean;
        score: number;
      }>`
        with lexical as (
          select e.id,
                 e.type,
                 e.canonical_name,
                 (e.name_norm = ${nameNorm}) as matched_exact,
                 greatest(
                   case when e.name_norm = ${nameNorm} then 1.0 else 0.0 end,
                   similarity(e.canonical_name, ${query}),
                   (select coalesce(max(similarity(a, ${query})), 0.0)
                    from unnest(e.aliases) as a)
                 ) as score
          from entities e
          where e.tenant_id = ${tenantId}
            and (
              e.name_norm = ${nameNorm}
              or e.canonical_name % ${query}
              or exists (select 1 from unnest(e.aliases) as a where a % ${query})
            )
          order by score desc, e.id
          limit ${k}
        ),
        semantic as (${orderedAnnCandidates(
          sql`
          select e.id, e.type, e.canonical_name, false as matched_exact,
                 e.embedding <=> ${vector}::halfvec as distance
          from entities e
          where ${vector}::halfvec is not null and e.tenant_id = ${tenantId} and e.embedding is not null
          order by e.embedding <=> ${vector}::halfvec
          limit ${candidateLimit}`,
          k,
        )}),
        combined as (
          select id, type, canonical_name, matched_exact, score,
                 true as matched_lexical, false as matched_semantic
          from lexical
          union all
          select id, type, canonical_name, matched_exact, 1 - distance as score,
                 false as matched_lexical, true as matched_semantic
          from semantic
        )
        select c.id,
               min(c.type) as type,
               min(c.canonical_name) as canonical_name,
               bool_or(c.matched_exact) as matched_exact,
               bool_or(c.matched_lexical) as matched_lexical,
               bool_or(c.matched_semantic) as matched_semantic,
               max(c.score) as score
        from combined c
        group by c.id
        order by (bool_or(c.matched_lexical) and bool_or(c.matched_semantic)) desc,
                 max(c.score) desc,
                 c.id
        limit ${k}
      `.execute(tx);

      return result.rows.map((row) => ({
        id: row.id,
        type: row.type,
        name: row.canonical_name,
        matchedBy: matchedBy(row),
        // Both scales are already [0,1] and higher-is-better, so `max` merges
        // them without a second calibration constant. This number only ORDERS
        // the ids handed to graph-api — it is never fused with chunk scores, so
        // mixing a similarity ratio with a cosine here cannot distort a ranking
        // the user sees (§8.3 fusion happens on chunk channels only).
        score: Number(row.score),
      }));
    });
  }
}

function matchedBy(row: {
  matched_exact: boolean;
  matched_lexical: boolean;
  matched_semantic: boolean;
}): LinkedEntity["matchedBy"] {
  if (row.matched_lexical && row.matched_semantic) return "both";
  if (row.matched_exact) return "exact";
  if (row.matched_semantic) return "embedding";
  return "trigram";
}

/**
 * Fold a query fragment onto the `name_norm` key the ingest pipeline's resolve
 * stage writes (§7.2): NFKC, case-fold, collapse runs of whitespace, trim
 * surrounding punctuation. Mirrors `ingest_graph.domain.hashing` — the two must
 * agree or an exact match silently becomes a trigram match.
 */
export function normalizeEntityName(name: string): string {
  return name
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/^[\p{P}\p{S}\s]+|[\p{P}\p{S}\s]+$/gu, "")
    .trim();
}

export function createNeonEntityLinkerFactory(
  db: Kysely<Database>,
  candidateMultiplier: number,
) {
  return {
    forTenant: (scope: TenantScope): EntityLinker =>
      new NeonEntityLinker(db, scope, candidateMultiplier),
  };
}
