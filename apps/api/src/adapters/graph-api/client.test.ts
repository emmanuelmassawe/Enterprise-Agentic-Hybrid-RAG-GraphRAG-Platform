import { describe, expect, it, vi } from "vitest";
import { verifyInternalJwt } from "@platform/auth";
import { scopeFor } from "../../testing/fakes.js";
import { GraphApiClient, createGraphApiFactory } from "./client.js";

/**
 * The graph channel's only path to Neo4j (§5.3, §5.4, §8.1).
 *
 * What is under test here is not "does it POST" — it is the three properties that
 * fail invisibly: the JWT must satisfy the REAL Python verifier (so it is checked
 * with `@platform/auth`'s verifier, which mirrors `api/auth.py`), the request must
 * carry ids only and never query or chunk text (§4.4 rule 5, §12.4), and a
 * failure must surface as a channel error the caller can degrade from rather than
 * as an empty result that looks like "the graph has nothing".
 */

const SECRET = "test-internal-jwt-secret-0123456789";
const TENANT_A = "11111111-2222-4333-8444-555555555555";
const TENANT_B = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const NOW = 1_700_000_000_000;

interface RecordedCall {
  url: string;
  init: RequestInit;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

function fakeFetch(response: { status: number; body: unknown }): {
  fetchImpl: typeof fetch;
  calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });
    calls.push({
      url,
      init,
      headers,
      body: JSON.parse(String(init.body)) as Record<string, unknown>,
    });
    return new Response(JSON.stringify(response.body), {
      status: response.status,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

function makeClient(
  fetchImpl: typeof fetch,
  overrides: Partial<ConstructorParameters<typeof GraphApiClient>[1]> = {},
  tenantId = TENANT_A,
): GraphApiClient {
  return new GraphApiClient(
    scopeFor({ tenantId }),
    {
      baseUrl: "https://graph.internal.test",
      jwtSecret: SECRET,
      accessClientId: "access-id",
      accessClientSecret: "access-secret",
      fetchImpl,
      now: () => NOW,
      ...overrides,
    },
  );
}

const OK_BODY = {
  chunk_ids: ["c1", "c2"],
  scores: { c1: 0.91, c2: 0.42 },
  evidence_ids: ["rel-1", "rel-2"],
};

describe("GraphApiClient — request shape", () => {
  it("POSTs to the internal retrieve route on the Tunnel hostname", async () => {
    const { fetchImpl, calls } = fakeFetch({ status: 200, body: OK_BODY });
    await makeClient(fetchImpl).retrieve({
      entityIds: ["e1"],
      template: "neighborhood",
      k: 20,
    });
    expect(calls[0]!.url).toBe("https://graph.internal.test/internal/graph/retrieve");
    expect(calls[0]!.init.method).toBe("POST");
  });

  it("tolerates a trailing slash on the base url", async () => {
    const { fetchImpl, calls } = fakeFetch({ status: 200, body: OK_BODY });
    await makeClient(fetchImpl, { baseUrl: "https://graph.internal.test/" }).retrieve({
      entityIds: ["e1"],
      template: "paths",
      k: 5,
    });
    expect(calls[0]!.url).toBe("https://graph.internal.test/internal/graph/retrieve");
  });

  it("sends the field names graph-api actually expects", async () => {
    const { fetchImpl, calls } = fakeFetch({ status: 200, body: OK_BODY });
    await makeClient(fetchImpl).retrieve({
      entityIds: ["e1", "e2"],
      template: "chunks_for_entities",
      hops: 3,
      k: 12,
    });
    expect(calls[0]!.body).toEqual({
      tenant_id: TENANT_A,
      entity_ids: ["e1", "e2"],
      strategy: "chunks_for_entities", // the Python contract calls it `strategy`
      hops: 3,
      limit: 12,
    });
  });

  it("clamps hops into the 1..4 range §8.1 allows", async () => {
    const { fetchImpl, calls } = fakeFetch({ status: 200, body: OK_BODY });
    const client = makeClient(fetchImpl);
    await client.retrieve({ entityIds: ["e"], template: "paths", hops: 9, k: 5 });
    await client.retrieve({ entityIds: ["e"], template: "paths", hops: 0, k: 5 });
    await client.retrieve({ entityIds: ["e"], template: "paths", k: 5 });
    // Clamped here so a mis-set policy cannot produce a 422 on the hot path.
    expect(calls.map((c) => c.body.hops)).toEqual([4, 1, 2]);
  });

  it("carries ids only — never the query or chunk text (§4.4 rule 5, §12.4)", async () => {
    const { fetchImpl, calls } = fakeFetch({ status: 200, body: OK_BODY });
    await makeClient(fetchImpl).retrieve({
      entityIds: ["e1"],
      template: "expand_context",
      k: 10,
      requestId: "req_secretive",
    });
    const serialized = JSON.stringify(calls[0]!.body);
    // The port deliberately has no `query` field; assert nothing text-like leaks.
    expect(serialized).not.toMatch(/notice period|severance|chunk text/i);
    expect(Object.keys(calls[0]!.body).sort()).toEqual([
      "entity_ids",
      "hops",
      "limit",
      "strategy",
      "tenant_id",
    ]);
  });
});

describe("GraphApiClient — the two §5.4 credentials", () => {
  it("sends the Access service token headers", async () => {
    const { fetchImpl, calls } = fakeFetch({ status: 200, body: OK_BODY });
    await makeClient(fetchImpl).retrieve({ entityIds: ["e"], template: "neighborhood", k: 5 });
    expect(calls[0]!.headers["cf-access-client-id"]).toBe("access-id");
    expect(calls[0]!.headers["cf-access-client-secret"]).toBe("access-secret");
  });

  it("mints a JWT the real verifier accepts, bound to this tenant and ≤ 60 s", async () => {
    const { fetchImpl, calls } = fakeFetch({ status: 200, body: OK_BODY });
    await makeClient(fetchImpl).retrieve({
      entityIds: ["e"],
      template: "neighborhood",
      k: 5,
      requestId: "req_1",
    });

    const auth = calls[0]!.headers.authorization!;
    expect(auth.startsWith("Bearer ")).toBe(true);
    const verified = await verifyInternalJwt(auth.slice("Bearer ".length), {
      secret: SECRET,
      audience: "graph-api",
      now: NOW,
      expectedTenantId: TENANT_A,
    });
    expect(verified.ok).toBe(true);
    if (verified.ok) {
      expect(verified.payload.tenant_id).toBe(TENANT_A);
      expect(verified.payload.sub).toBe("req_1");
      // §5.4: exp ≤ 60 s. A long-lived token would be replayable across tenants.
      expect(verified.payload.exp).toBeLessThanOrEqual(verified.payload.iat + 60);
    }
    // The header graph-api cross-checks the claim against (§12.3 defense in depth).
    expect(calls[0]!.headers["x-tenant-id"]).toBe(TENANT_A);
    expect(calls[0]!.headers["x-request-id"]).toBe("req_1");
  });

  it("binds each tenant's token to that tenant — no shared credential", async () => {
    const { fetchImpl, calls } = fakeFetch({ status: 200, body: OK_BODY });
    await makeClient(fetchImpl, {}, TENANT_A).retrieve({
      entityIds: ["e"],
      template: "neighborhood",
      k: 5,
    });
    await makeClient(fetchImpl, {}, TENANT_B).retrieve({
      entityIds: ["e"],
      template: "neighborhood",
      k: 5,
    });

    const [a, b] = calls as [RecordedCall, RecordedCall];
    expect(a.headers.authorization).not.toBe(b.headers.authorization);
    const verifiedB = await verifyInternalJwt(b.headers.authorization!.slice(7), {
      secret: SECRET,
      audience: "graph-api",
      now: NOW,
      expectedTenantId: TENANT_A, // deliberately the WRONG tenant
    });
    expect(verifiedB).toEqual({ ok: false, reason: "tenant mismatch" });
  });

  it("fails at construction without a base url or JWT secret", () => {
    const { fetchImpl } = fakeFetch({ status: 200, body: OK_BODY });
    expect(() => makeClient(fetchImpl, { baseUrl: "" })).toThrow(/baseUrl/);
    expect(() => makeClient(fetchImpl, { jwtSecret: "" })).toThrow(/INTERNAL_JWT_SECRET/);
  });
});

describe("GraphApiClient — response handling", () => {
  it("maps chunk ids and scores into fusion input, preserving order", async () => {
    const { fetchImpl } = fakeFetch({ status: 200, body: OK_BODY });
    const result = await makeClient(fetchImpl).retrieve({
      entityIds: ["e"],
      template: "neighborhood",
      k: 20,
    });
    expect(result.hits).toEqual([
      { id: "c1", score: 0.91 },
      { id: "c2", score: 0.42 },
    ]);
    expect(result.evidenceIds).toEqual(["rel-1", "rel-2"]);
  });

  it("scores a chunk with no entry as 0 rather than NaN", async () => {
    // NaN would poison RRF fusion: every comparison with NaN is false, so the
    // sort order becomes arbitrary and unreproducible (§16.3 gate).
    const { fetchImpl } = fakeFetch({
      status: 200,
      body: { chunk_ids: ["c1", "c2"], scores: { c2: "not-a-number" }, evidence_ids: [] },
    });
    const result = await makeClient(fetchImpl).retrieve({
      entityIds: ["e"],
      template: "neighborhood",
      k: 20,
    });
    expect(result.hits).toEqual([
      { id: "c1", score: 0 },
      { id: "c2", score: 0 },
    ]);
  });

  it("tolerates a missing or malformed response body", async () => {
    for (const body of [{}, { chunk_ids: null, scores: 5, evidence_ids: "x" }, { chunk_ids: [1, "c2"] }]) {
      const { fetchImpl } = fakeFetch({ status: 200, body });
      const result = await makeClient(fetchImpl).retrieve({
        entityIds: ["e"],
        template: "neighborhood",
        k: 20,
      });
      expect(result.evidenceIds).toEqual([]);
      expect(result.hits.every((h) => typeof h.id === "string")).toBe(true);
    }
  });

  it("throws on a non-2xx so the caller degrades instead of seeing an empty graph", async () => {
    for (const status of [401, 403, 422, 500, 503]) {
      const { fetchImpl } = fakeFetch({ status, body: { detail: "tenant-9 leaked secret" } });
      await expect(
        makeClient(fetchImpl).retrieve({ entityIds: ["e"], template: "neighborhood", k: 5 }),
      ).rejects.toThrow(`graph-api retrieve failed: HTTP ${status}`);
    }
  });

  it("does not echo the response body in the error (§12.4: no tenant data in logs)", async () => {
    const { fetchImpl } = fakeFetch({ status: 500, body: { detail: "tenant-9 leaked secret" } });
    const error = await makeClient(fetchImpl)
      .retrieve({ entityIds: ["e"], template: "neighborhood", k: 5 })
      .catch((e: unknown) => e as Error);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).not.toContain("leaked secret");
  });

  it("propagates a network failure as a rejection", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("tunnel unreachable");
    }) as unknown as typeof fetch;
    await expect(
      makeClient(fetchImpl).retrieve({ entityIds: ["e"], template: "neighborhood", k: 5 }),
    ).rejects.toThrow(/tunnel unreachable/);
  });

  it("does not call graph-api at all when entity linking found nothing", async () => {
    const { fetchImpl, calls } = fakeFetch({ status: 200, body: OK_BODY });
    const result = await makeClient(fetchImpl).retrieve({
      entityIds: [],
      template: "neighborhood",
      k: 20,
    });
    expect(calls).toEqual([]);
    expect(result).toEqual({ hits: [], evidenceIds: [] });
  });
});

describe("createGraphApiFactory", () => {
  it("scopes a fresh client per tenant", async () => {
    const { fetchImpl, calls } = fakeFetch({ status: 200, body: OK_BODY });
    const factory = createGraphApiFactory({
      baseUrl: "https://graph.internal.test",
      jwtSecret: SECRET,
      fetchImpl,
      now: () => NOW,
    });
    await factory.forTenant(scopeFor({ tenantId: TENANT_A })).retrieve({
      entityIds: ["e"],
      template: "neighborhood",
      k: 5,
    });
    await factory.forTenant(scopeFor({ tenantId: TENANT_B })).retrieve({
      entityIds: ["e"],
      template: "neighborhood",
      k: 5,
    });
    expect(calls.map((c) => c.body.tenant_id)).toEqual([TENANT_A, TENANT_B]);
  });
});
