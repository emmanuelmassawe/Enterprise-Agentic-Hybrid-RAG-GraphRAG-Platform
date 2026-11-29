import { describe, expect, it } from "vitest";
import {
  INTERNAL_JWT_TTL_S,
  mintInternalJwt,
  verifyInternalJwt,
} from "./internal-jwt.js";

/**
 * The internal JWT is a CROSS-LANGUAGE contract: this package mints it, and
 * `services/ingest-graph/src/ingest_graph/api/auth.py::verify_internal_jwt`
 * verifies it in production. A drift in claim names, epoch units, key order or
 * base64url padding shows up only at runtime, as a 401 on every graph call —
 * which §15.3 would then silently report as `degraded: ["graph"]` forever.
 *
 * So the token below is a frozen vector, and the Python suite
 * (`tests/test_internal_jwt_contract.py`) verifies THE SAME LITERAL with the
 * real verifier. Change either side and one of the two tests fails.
 */
const SECRET = "test-internal-jwt-secret-0123456789";
const AUDIENCE = "graph-api";
const TENANT = "11111111-2222-4333-8444-555555555555";
const NOW_MS = 1_700_000_000_000; // iat 1700000000, exp 1700000060

/** The vector the Python contract test also verifies. */
const FROZEN_TOKEN =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9." +
  "eyJhdWQiOiJncmFwaC1hcGkiLCJpYXQiOjE3MDAwMDAwMDAsImV4cCI6MTcwMDAwMDA2MCwidGVuYW50X2lkIjoiMTExMTExMTEtMjIyMi00MzMzLTg0NDQtNTU1NTU1NTU1NTU1Iiwic3ViIjoicmVxX3Rlc3RfMSJ9." +
  "5G-MwEiBTqoYH2S_PPc45FS-nKHYuj-dbuoVCUQeGQc";

function mintParams(overrides: Partial<Parameters<typeof mintInternalJwt>[0]> = {}) {
  return {
    secret: SECRET,
    audience: AUDIENCE,
    tenantId: TENANT,
    subject: "req_test_1",
    ttlSeconds: 60,
    now: NOW_MS,
    ...overrides,
  };
}

describe("mintInternalJwt — the frozen cross-language vector", () => {
  it("produces byte-identical output for fixed inputs", async () => {
    expect(await mintInternalJwt(mintParams())).toBe(FROZEN_TOKEN);
  });

  it("emits exp in epoch SECONDS, 60 s out (§5.4: exp ≤ 60 s)", async () => {
    const token = await mintInternalJwt(mintParams());
    const payload = JSON.parse(
      Buffer.from(token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString(),
    ) as Record<string, unknown>;
    expect(payload).toEqual({
      aud: "graph-api",
      iat: 1_700_000_000,
      exp: 1_700_000_060,
      // snake_case on purpose: the Python verifier reads payload["tenant_id"].
      tenant_id: TENANT,
      sub: "req_test_1",
    });
    expect(payload.exp).toBeLessThanOrEqual((payload.iat as number) + INTERNAL_JWT_TTL_S);
  });

  it("refuses to mint a token the verifier would reject as too long-lived", async () => {
    await expect(mintInternalJwt(mintParams({ ttlSeconds: 61 }))).rejects.toThrow(/ttlSeconds/);
    await expect(mintInternalJwt(mintParams({ ttlSeconds: 3600 }))).rejects.toThrow(/ttlSeconds/);
    await expect(mintInternalJwt(mintParams({ ttlSeconds: 0 }))).rejects.toThrow(/ttlSeconds/);
    await expect(mintInternalJwt(mintParams({ ttlSeconds: -5 }))).rejects.toThrow(/ttlSeconds/);
  });

  it("refuses to mint without a secret or audience (fail closed, §17 rule 5)", async () => {
    await expect(mintInternalJwt(mintParams({ secret: "" }))).rejects.toThrow(/secret/);
    await expect(mintInternalJwt(mintParams({ audience: "" }))).rejects.toThrow(/audience/);
  });

  it("omits optional claims rather than emitting nulls", async () => {
    const token = await mintInternalJwt(mintParams({ tenantId: undefined, subject: undefined }));
    const verified = await verifyInternalJwt(token, {
      secret: SECRET,
      audience: AUDIENCE,
      now: NOW_MS,
    });
    expect(verified.ok).toBe(true);
    if (verified.ok) {
      expect(verified.payload.tenant_id).toBeUndefined();
      expect(verified.payload.sub).toBeUndefined();
    }
  });

  it("is deterministic — no random jti, so a retry reuses an identical token", async () => {
    const a = await mintInternalJwt(mintParams());
    const b = await mintInternalJwt(mintParams());
    expect(a).toBe(b);
  });
});

describe("verifyInternalJwt — same checks, same reasons as the Python verifier", () => {
  it("accepts the frozen vector", async () => {
    const result = await verifyInternalJwt(FROZEN_TOKEN, {
      secret: SECRET,
      audience: AUDIENCE,
      now: NOW_MS,
      expectedTenantId: TENANT,
    });
    expect(result).toEqual({
      ok: true,
      payload: {
        aud: AUDIENCE,
        iat: 1_700_000_000,
        exp: 1_700_000_060,
        tenant_id: TENANT,
        sub: "req_test_1",
      },
    });
  });

  it("rejects a malformed token", async () => {
    const result = await verifyInternalJwt("only.two", {
      secret: SECRET,
      audience: AUDIENCE,
      now: NOW_MS,
    });
    expect(result).toEqual({ ok: false, reason: "malformed token" });
  });

  it("rejects a tampered signature and a wrong secret", async () => {
    const [h, p, s] = FROZEN_TOKEN.split(".") as [string, string, string];
    const tampered = `${h}.${p}.${s.slice(0, -2)}AA`;
    expect(
      await verifyInternalJwt(tampered, { secret: SECRET, audience: AUDIENCE, now: NOW_MS }),
    ).toEqual({ ok: false, reason: "invalid token signature" });
    expect(
      await verifyInternalJwt(FROZEN_TOKEN, {
        secret: "a-different-secret",
        audience: AUDIENCE,
        now: NOW_MS,
      }),
    ).toEqual({ ok: false, reason: "invalid token signature" });
  });

  it("rejects a tampered PAYLOAD even though it re-encodes cleanly", async () => {
    // Swap the tenant in the payload without re-signing: the signature check must
    // catch it, or one tenant's token would read another tenant's graph (§12.3).
    const [h, , s] = FROZEN_TOKEN.split(".") as [string, string, string];
    const forgedPayload = Buffer.from(
      JSON.stringify({ aud: AUDIENCE, iat: 1_700_000_000, exp: 1_700_000_060, tenant_id: "other" }),
    ).toString("base64url");
    expect(
      await verifyInternalJwt(`${h}.${forgedPayload}.${s}`, {
        secret: SECRET,
        audience: AUDIENCE,
        now: NOW_MS,
      }),
    ).toEqual({ ok: false, reason: "invalid token signature" });
  });

  it("rejects an expired token", async () => {
    const result = await verifyInternalJwt(FROZEN_TOKEN, {
      secret: SECRET,
      audience: AUDIENCE,
      now: NOW_MS + 61_000, // one second past exp
    });
    expect(result).toEqual({ ok: false, reason: "token expired" });
  });

  it("rejects a lifetime longer than ttl + the 5 s slack the verifier allows", async () => {
    const longLived = await mintInternalJwt(mintParams({ ttlSeconds: 60 }));
    const result = await verifyInternalJwt(longLived, {
      secret: SECRET,
      audience: AUDIENCE,
      now: NOW_MS,
      ttlSeconds: 30, // verifier configured stricter than the minter
    });
    expect(result).toEqual({ ok: false, reason: "token lifetime too long" });
  });

  it("rejects the wrong audience", async () => {
    const result = await verifyInternalJwt(FROZEN_TOKEN, {
      secret: SECRET,
      audience: "ingest-worker",
      now: NOW_MS,
    });
    expect(result).toEqual({ ok: false, reason: "wrong audience" });
  });

  it("rejects a tenant mismatch — the §12.3 defense in depth", async () => {
    const result = await verifyInternalJwt(FROZEN_TOKEN, {
      secret: SECRET,
      audience: AUDIENCE,
      now: NOW_MS,
      expectedTenantId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
    });
    expect(result).toEqual({ ok: false, reason: "tenant mismatch" });
  });

  it("rejects when no secret is configured rather than accepting anything", async () => {
    const result = await verifyInternalJwt(FROZEN_TOKEN, {
      secret: "",
      audience: AUDIENCE,
      now: NOW_MS,
    });
    expect(result).toEqual({ ok: false, reason: "internal JWT not configured" });
  });
});
