/**
 * graph-api client (agent.md §5.3, §5.4, §8.1).
 *
 * The only path from a Worker to Neo4j: `api` → Cloudflare Tunnel hostname →
 * cloudflared → nginx → graph-api. Workers cannot use the Bolt driver (§3.3),
 * and §4.4 rule 2 makes the Python processes the only Neo4j clients, so this
 * adapter speaks the internal HTTP contract and nothing else.
 *
 * Every call carries BOTH credentials from §5.4's trust row:
 *   * the Cloudflare Access service token (`CF-Access-Client-Id/Secret`), and
 *   * a signed JWT with `aud=graph-api`, `exp ≤ 60 s`, bound to ONE tenant.
 * graph-api verifies both (`api/auth.py::require_service_auth`) and rejects a
 * token whose `tenant_id` disagrees with the `x-tenant-id` header. Minting a
 * fresh short-lived token per call — rather than caching one — is what makes a
 * leaked credential useless within a minute and non-replayable across tenants.
 *
 * What this adapter does NOT do: apply the 400 ms hard timeout or the circuit
 * breaker. §8.1 says a slow graph channel is dropped and recorded, and only the
 * search module knows how much of the request budget is left, so the timeout and
 * breaker live there (`core.guardedCall`). This adapter's job is to be correct
 * and to fail loudly.
 */

import { mintInternalJwt } from "@platform/auth";
import type {
  GraphIndex,
  GraphIndexFactory,
  GraphRetrievalResult,
  GraphTemplate,
  ScoredId,
  TenantScope,
} from "../../ports/index.js";

export interface GraphApiClientOptions {
  /** Tunnel hostname for graph-api, e.g. https://graph.internal.example.com. */
  baseUrl: string;
  /** INTERNAL_JWT_SECRET — distinct from GATEWAY_SIGNING_SECRET (§5.1 vs §5.4). */
  jwtSecret: string;
  /** Access service token id/secret. Optional only in dev (§5.4 fails closed). */
  accessClientId?: string;
  accessClientSecret?: string;
  audience?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

/** §5.4: exp ≤ 60 s. Minted per call, never reused. */
const JWT_TTL_S = 60;

export class GraphApiClient implements GraphIndex {
  private readonly fetchImpl: typeof fetch;

  constructor(
    private readonly scope: TenantScope,
    private readonly options: GraphApiClientOptions,
  ) {
    if (!options.baseUrl) {
      throw new Error("GraphApiClient: baseUrl is required (the Tunnel hostname, §5.3)");
    }
    if (!options.jwtSecret) {
      // Fail at composition time: without a secret every call would 401 and the
      // search would report a permanently degraded graph channel (§17 rule 5).
      throw new Error("GraphApiClient: INTERNAL_JWT_SECRET is required (§5.4)");
    }
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async retrieve(params: {
    entityIds: readonly string[];
    template: GraphTemplate;
    hops?: number;
    k: number;
    requestId?: string;
  }): Promise<GraphRetrievalResult> {
    if (params.entityIds.length === 0) {
      // Nothing to ask about. Skipping the call keeps the 400 ms budget for the
      // channels that do have work, and avoids a graph-api round trip that could
      // only return an empty set (§15.2 rule 8).
      return { hits: [], evidenceIds: [] };
    }

    const token = await mintInternalJwt({
      secret: this.options.jwtSecret,
      audience: this.options.audience ?? "graph-api",
      tenantId: this.scope.tenantId,
      ...(params.requestId ? { subject: params.requestId } : {}),
      ttlSeconds: JWT_TTL_S,
      ...(this.options.now ? { now: this.options.now() } : {}),
    });

    const url = `${trimTrailingSlash(this.options.baseUrl)}/internal/graph/retrieve`;
    const response = await this.fetchImpl(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
        // Bound to the JWT claim; graph-api rejects a mismatch (§12.3).
        "x-tenant-id": this.scope.tenantId,
        ...(params.requestId ? { "x-request-id": params.requestId } : {}),
        ...(this.options.accessClientId
          ? { "CF-Access-Client-Id": this.options.accessClientId }
          : {}),
        ...(this.options.accessClientSecret
          ? { "CF-Access-Client-Secret": this.options.accessClientSecret }
          : {}),
      },
      // The body carries ids and a template name only: never query text, never
      // chunk text (§4.4 rule 5, §12.4 — no document text in transit or logs).
      body: JSON.stringify({
        tenant_id: this.scope.tenantId,
        entity_ids: [...params.entityIds],
        strategy: params.template,
        // §8.1: `paths` ≤ 4. graph-api clamps to 1..4 as well; clamping here too
        // means a mis-set policy cannot produce a 422 on the hot path.
        hops: Math.min(4, Math.max(1, params.hops ?? 2)),
        limit: params.k,
      }),
    });

    if (!response.ok) {
      // Non-2xx is a channel failure, not a partial result: the caller drops the
      // graph leg and records `degraded: ["graph"]` (§15.3 step 1). The body is
      // NOT included in the message — it could echo tenant data (§12.4).
      throw new Error(`graph-api retrieve failed: HTTP ${response.status}`);
    }

    const body = (await response.json()) as {
      chunk_ids?: unknown;
      scores?: unknown;
      evidence_ids?: unknown;
    };

    const chunkIds = Array.isArray(body.chunk_ids)
      ? body.chunk_ids.filter((id): id is string => typeof id === "string")
      : [];
    const scores =
      typeof body.scores === "object" && body.scores !== null
        ? (body.scores as Record<string, unknown>)
        : {};
    const evidenceIds = Array.isArray(body.evidence_ids)
      ? body.evidence_ids.filter((id): id is string => typeof id === "string")
      : [];

    const hits: ScoredId[] = chunkIds.map((id) => {
      const raw = scores[id];
      // A missing or malformed score must not become NaN and poison RRF fusion
      // (NaN comparisons sort unpredictably), so it degrades to 0 — the chunk
      // still competes on the other channels' mass.
      const score = typeof raw === "number" && Number.isFinite(raw) ? raw : 0;
      return { id, score };
    });

    return { hits, evidenceIds };
  }
}

export function createGraphApiFactory(
  options: GraphApiClientOptions,
): GraphIndexFactory {
  return {
    forTenant(scope: TenantScope): GraphIndex {
      return new GraphApiClient(scope, options);
    },
  };
}

function trimTrailingSlash(url: string): string {
  return url.endsWith("/") ? url.slice(0, -1) : url;
}
