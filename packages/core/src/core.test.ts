import type { DegradedStep } from "@platform/contracts";
import { describe, expect, it } from "vitest";
import {
  DEGRADATION_LADDER,
  aclFingerprint,
  backoffDelayMs,
  canReadDocument,
  emptyBucket,
  filterReadable,
  fuseRankings,
  llmStepKey,
  nextDegradation,
  normalizeQuery,
  principalKeys,
  queryEmbeddingKey,
  recordDegraded,
  filtersFingerprint,
  retrievalIdsKey,
  retryAfterMs,
  splitQuota,
  tryConsume,
  type ScoredId,
} from "./index.js";

const TENANT_A = "11111111-1111-4111-8111-111111111111";
const TENANT_B = "22222222-2222-4222-8222-222222222222";

function ids(prefix: string, n: number): ScoredId[] {
  return Array.from({ length: n }, (_, i) => ({ id: `${prefix}${i + 1}`, score: n - i }));
}

describe("fusion (RRF, §8.3)", () => {
  it("scores by reciprocal rank with k=60 (rank-based, not score-based)", () => {
    // Same ids in both channels: the shared top item gets 1/(k+1) from each.
    const fused = fuseRankings({ vector: ids("d", 3), bm25: ids("d", 3) });
    const first = fused[0]!;
    expect(first.id).toBe("d1");
    expect(first.score).toBeCloseTo(1 / 61 + 1 / 61, 10);
    expect(first.channels).toEqual(["vector", "bm25"]);
    expect(first.ranks).toEqual({ vector: 1, bm25: 1 });
    // Second place: 1/62 from each channel.
    expect(fused[1]!.score).toBeCloseTo(1 / 62 + 1 / 62, 10);
    // A raw score is ignored: only the rank contributes.
    const reordered = fuseRankings({
      vector: [{ id: "low", score: 0.01 }, { id: "high", score: 99 }],
    });
    expect(reordered[0]!.id).toBe("low");
  });

  it("an item ranked by both channels beats a top-ranked single channel", () => {
    const fused = fuseRankings({
      vector: [{ id: "v1", score: 1 }, { id: "shared", score: 0.9 }],
      bm25: [{ id: "shared", score: 5 }, { id: "b1", score: 4 }],
    });
    expect(fused[0]!.id).toBe("shared");
  });

  it("applies per-route weights and skips zero-weight channels", () => {
    const weighted = fuseRankings(
      { vector: ids("v", 2), graph: ids("g", 2) },
      { weights: { vector: 1, graph: 1.5 } },
    );
    expect(weighted[0]!.id).toBe("g1");

    const lookup = fuseRankings(
      { vector: ids("v", 2), bm25: ids("b", 2), graph: ids("g", 2) },
      { weights: { vector: 1, bm25: 1, graph: 0 } },
    );
    expect(lookup.some((h) => h.id.startsWith("g"))).toBe(false);
  });

  it("dedupes by content hash, merging channels into the survivor", () => {
    const fused = fuseRankings({
      vector: [{ id: "c1", score: 1, contentHash: "h1" }, { id: "c2", score: 0.5, contentHash: "h2" }],
      bm25: [{ id: "c9", score: 9, contentHash: "h1" }],
    });
    const survivor = fused.find((h) => h.contentHash === "h1");
    expect(survivor?.id).toBe("c1");
    expect(survivor?.channels.sort()).toEqual(["bm25", "vector"]);
    expect(fused.filter((h) => h.contentHash === "h1")).toHaveLength(1);
  });

  it("caps output at topN", () => {
    expect(fuseRankings({ vector: ids("v", 100) }, { topN: 40 })).toHaveLength(40);
  });

  it("breaks fused-score ties deterministically regardless of channel order", () => {
    const a = fuseRankings({ vector: [{ id: "z", score: 1 }], bm25: [{ id: "a", score: 1 }] });
    const b = fuseRankings({ bm25: [{ id: "a", score: 1 }], vector: [{ id: "z", score: 1 }] });
    expect(a.map((h) => h.id)).toEqual(["a", "z"]);
    expect(a.map((h) => h.id)).toEqual(b.map((h) => h.id));
  });
});

describe("ACL (§6.1, §8.6)", () => {
  const principal = { userId: "u1", roles: ["admin", "member"] as const };

  it("tenant-visible documents are readable by any tenant member", () => {
    expect(canReadDocument({ visibility: "tenant", entries: [] }, principal)).toBe(true);
  });

  it("restricted documents need a matching user or role entry", () => {
    expect(canReadDocument({ visibility: "restricted", entries: [] }, principal)).toBe(false);
    expect(
      canReadDocument({ visibility: "restricted", entries: [{ principalType: "user", principalId: "u1" }] }, principal),
    ).toBe(true);
    expect(
      canReadDocument({ visibility: "restricted", entries: [{ principalType: "role", principalId: "admin" }] }, principal),
    ).toBe(true);
    expect(
      canReadDocument({ visibility: "restricted", entries: [{ principalType: "role", principalId: "reviewer" }] }, principal),
    ).toBe(false);
  });

  it("fails closed on an unknown visibility value", () => {
    const bad = { visibility: "public", entries: [] } as unknown as {
      visibility: "tenant";
      entries: never[];
    };
    expect(canReadDocument(bad, principal)).toBe(false);
  });

  it("filters a candidate list preserving order", () => {
    const items = [
      { id: 1, acl: { visibility: "tenant" as const, entries: [] } },
      { id: 2, acl: { visibility: "restricted" as const, entries: [] } },
      { id: 3, acl: { visibility: "restricted" as const, entries: [{ principalType: "user" as const, principalId: "u1" }] } },
    ];
    expect(filterReadable(items, (i) => i.acl, principal).map((i) => i.id)).toEqual([1, 3]);
  });

  it("builds SQL principal keys for = ANY() filters", () => {
    expect(principalKeys(principal).sort()).toEqual(["role:admin", "role:member", "user:u1"]);
  });
});

describe("cache keys (§8.5, §12.3 rule 5)", () => {
  it("namespaces every key by tenant", async () => {
    const a = await queryEmbeddingKey({ tenantId: TENANT_A, embeddingSpace: "s1", normalizedQuery: "q" });
    const b = await queryEmbeddingKey({ tenantId: TENANT_B, embeddingSpace: "s1", normalizedQuery: "q" });
    expect(a).not.toBe(b);
    expect(a.startsWith(`emb|${TENANT_A}|`)).toBe(true);
  });

  it("retrieval keys change with acl fingerprint, corpus_version and route", async () => {
    const base = {
      tenantId: TENANT_A,
      aclFingerprint: "fp1",
      corpusVersion: 7,
      route: "lookup" as const,
      filtersFingerprint: filtersFingerprint({}),
      normalizedQuery: "q",
    };
    const k1 = await retrievalIdsKey(base);
    expect(await retrievalIdsKey({ ...base, aclFingerprint: "fp2" })).not.toBe(k1);
    expect(await retrievalIdsKey({ ...base, corpusVersion: 8 })).not.toBe(k1);
    expect(await retrievalIdsKey({ ...base, route: "relational" })).not.toBe(k1);
    expect(await retrievalIdsKey(base)).toBe(k1);
    // Filters change the candidate set, so they must change the key too.
    expect(
      await retrievalIdsKey({ ...base, filtersFingerprint: filtersFingerprint({ includeQuarantined: true }) }),
    ).not.toBe(k1);
    expect(
      await retrievalIdsKey({ ...base, filtersFingerprint: filtersFingerprint({ documentIds: ["b", "a"] }) }),
    ).toBe(
      await retrievalIdsKey({ ...base, filtersFingerprint: filtersFingerprint({ documentIds: ["a", "b"] }) }),
    );
  });

  it("acl fingerprint differs per user and is role-order independent", async () => {
    const u1 = await aclFingerprint({ userId: "u1", roles: ["admin", "member"] });
    const u2 = await aclFingerprint({ userId: "u2", roles: ["admin", "member"] });
    const u1b = await aclFingerprint({ userId: "u1", roles: ["member", "admin"] });
    expect(u1).not.toBe(u2);
    expect(u1).toBe(u1b);
  });

  it("llm step keys include model and prompt version", async () => {
    const base = { tenantId: TENANT_A, model: "m", promptVersion: "v1", normalizedInput: "x" };
    const k = await llmStepKey(base);
    expect(await llmStepKey({ ...base, promptVersion: "v2" })).not.toBe(k);
    expect(await llmStepKey({ ...base, tenantId: TENANT_B })).not.toBe(k);
  });
});

describe("query normalization", () => {
  it("collapses whitespace, strips control chars, lowercases", () => {
    expect(normalizeQuery("  What   is\tthe PLAN?\u0000 ")).toBe("what is the plan?");
  });
});

describe("quota governor (§13.2)", () => {
  const limits = { rpm: 3, tpm: 1000, rpd: 5 };
  const t0 = Date.parse("2026-11-29T10:00:00Z");

  it("allows calls until rpm is exhausted, then reports retry-after", () => {
    let state = emptyBucket(t0);
    for (let i = 0; i < 3; i++) {
      const r = tryConsume(state, limits, { tokens: 10 }, t0 + i);
      expect(r.ok).toBe(true);
      if (r.ok) state = r.state;
    }
    const blocked = tryConsume(state, limits, { tokens: 10 }, t0 + 10);
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.reason).toBe("rpm");
      expect(blocked.retryAfterMs).toBeGreaterThan(0);
    }
  });

  it("resets the minute window", () => {
    let state = emptyBucket(t0);
    for (let i = 0; i < 3; i++) {
      const r = tryConsume(state, limits, { tokens: 10 }, t0);
      if (r.ok) state = r.state;
    }
    const later = tryConsume(state, limits, { tokens: 10 }, t0 + 60_000);
    expect(later.ok).toBe(true);
  });

  it("enforces tpm independently of rpm", () => {
    const state = emptyBucket(t0);
    const r = tryConsume(state, limits, { tokens: 1500 }, t0);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("tpm");
  });

  it("enforces rpd across minute resets", () => {
    let state = emptyBucket(t0);
    const perMinute = { rpm: 3, tpm: 100_000, rpd: 5 };
    for (let minute = 0; minute < 5; minute++) {
      const r = tryConsume(state, perMinute, { tokens: 1 }, t0 + minute * 60_000);
      expect(r.ok).toBe(true);
      if (r.ok) state = r.state;
    }
    const blocked = tryConsume(state, perMinute, { tokens: 1 }, t0 + 5 * 60_000);
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.reason).toBe("rpd");
  });

  it("splits a shared project quota statically", () => {
    const ingest = splitQuota({ rpm: 100, tpm: 1000, rpd: 500 }, 0.4);
    expect(ingest).toEqual({ rpm: 40, tpm: 400, rpd: 200 });
    expect(splitQuota({ rpm: 100, tpm: 1000, rpd: 500 }, 1.5).rpm).toBe(100);
  });

  it("backoff is exponential, capped, and jittered", () => {
    expect(backoffDelayMs(0, { random: () => 1 })).toBe(500);
    expect(backoffDelayMs(3, { random: () => 1 })).toBe(4000);
    expect(backoffDelayMs(20, { random: () => 1, maxMs: 30_000 })).toBe(30_000);
    expect(backoffDelayMs(2, { random: () => 0 })).toBe(0);
  });

  it("parses Retry-After in seconds and as an HTTP date", () => {
    expect(retryAfterMs("2")).toBe(2000);
    expect(retryAfterMs("Wed, 21 Oct 2026 07:28:00 GMT", Date.parse("2026-10-21T07:27:00Z"))).toBe(60_000);
    expect(retryAfterMs(null)).toBeNull();
    expect(retryAfterMs("garbage")).toBeNull();
  });
});

describe("degradation ladder (§15.3)", () => {
  it("walks the ladder in spec order", () => {
    expect(DEGRADATION_LADDER).toEqual(["graph", "rerank", "grade_verify", "reduced_context", "retrieval_only"]);
    let taken: DegradedStep[] = [];
    for (let i = 0; i < DEGRADATION_LADDER.length; i += 1) {
      const next = nextDegradation(taken);
      expect(next.kind).toBe("step");
      if (next.kind === "step") taken = recordDegraded(taken, next.step);
    }
    const rejected = nextDegradation(taken);
    expect(rejected.kind).toBe("reject");
  });

  it("recordDegraded is idempotent and keeps ladder order", () => {
    const once = recordDegraded([], "rerank");
    expect(recordDegraded(once, "rerank")).toEqual(once);
    expect(recordDegraded(["retrieval_only"], "graph")).toEqual(["graph", "retrieval_only"]);
  });
});
