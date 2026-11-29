/**
 * Internal JWT for `api` → `graph-api` (agent.md §5.4, §12.2).
 *
 * The trust row in §5.4 is: "api → Oracle | Tunnel → nginx → graph-api | Access
 * service token **+** JWT (aud=`graph-api`, exp ≤ 60 s)". So every graph call
 * carries TWO credentials — the Cloudflare Access service token proves the
 * caller is inside the organization, this JWT proves it is the `api` Worker and
 * binds the call to one tenant for at most a minute.
 *
 * The verifier already exists and is the source of truth:
 * `services/ingest-graph/src/ingest_graph/api/auth.py::verify_internal_jwt`.
 * This minter matches it exactly — HS256 over `header.payload`, `exp` in epoch
 * SECONDS, `aud` checked, `tenant_id` cross-checked against the `x-tenant-id`
 * header — and `packages/auth/src/internal-jwt.test.ts` pins the byte-level
 * output against a vector the Python test suite verifies independently. Change
 * one side and the other's contract test fails.
 *
 * Why 60 s and not a long-lived token: graph-api sits behind a Tunnel with no
 * RBAC of its own (Neo4j Community, §4.4 rule 2), so a leaked credential must be
 * useless almost immediately, and must never be replayable against a different
 * tenant.
 */

import {
  constantTimeEqual,
  decodeBase64UrlText,
  encodeBase64UrlText,
  hmacSha256,
  toBase64Url,
} from "./crypto.js";

const HEADER = `{"alg":"HS256","typ":"JWT"}`;

/** §5.4: exp ≤ 60 s. The Python verifier allows ttl + 5 s of clock slack. */
export const INTERNAL_JWT_TTL_S = 60;

export interface InternalJwtPayload {
  aud: string;
  /** Epoch SECONDS (JWT convention) — the Python side compares against int(time.time()). */
  exp: number;
  iat: number;
  /** Bound to the tenant; graph-api cross-checks it against `x-tenant-id`. */
  tenant_id?: string;
  /** Request id, so a graph call can be traced back to one search (§16.2). */
  sub?: string;
}

export async function mintInternalJwt(params: {
  secret: string;
  audience: string;
  tenantId?: string;
  subject?: string;
  ttlSeconds?: number;
  /** Epoch ms; injected so a minted token is a stable test vector. */
  now?: number;
}): Promise<string> {
  if (!params.secret) throw new Error("mintInternalJwt: secret is required");
  if (!params.audience) throw new Error("mintInternalJwt: audience is required");
  const ttl = params.ttlSeconds ?? INTERNAL_JWT_TTL_S;
  if (!Number.isFinite(ttl) || ttl <= 0 || ttl > INTERNAL_JWT_TTL_S) {
    // Refuse to mint a token the verifier would reject for "lifetime too long",
    // and refuse anything longer than §5.4 allows even if the verifier is lax.
    throw new Error(`mintInternalJwt: ttlSeconds must be in (0, ${INTERNAL_JWT_TTL_S}]`);
  }

  const nowMs = params.now ?? Date.now();
  const iat = Math.floor(nowMs / 1000);
  const payload: InternalJwtPayload = {
    aud: params.audience,
    iat,
    exp: iat + ttl,
    ...(params.tenantId ? { tenant_id: params.tenantId } : {}),
    ...(params.subject ? { sub: params.subject } : {}),
  };

  // Key order is fixed by the literal above so the encoded payload — and
  // therefore the signature — is reproducible for the cross-language vector.
  const encodedHeader = encodeBase64UrlText(HEADER);
  const encodedPayload = encodeBase64UrlText(JSON.stringify(payload));
  const signingInput = `${encodedHeader}.${encodedPayload}`;
  const signature = toBase64Url(await hmacSha256(params.secret, signingInput));
  return `${signingInput}.${signature}`;
}

export type InternalJwtVerification =
  | { ok: true; payload: InternalJwtPayload }
  | { ok: false; reason: string };

/**
 * Verify a token. Mirrors the Python verifier's checks in the same order so a
 * rejection reason means the same thing on both sides; `api` uses it in tests
 * and the dev harness, production graph-api uses the Python one.
 */
export async function verifyInternalJwt(
  token: string,
  params: {
    secret: string;
    audience: string;
    /** Epoch ms. */
    now?: number;
    ttlSeconds?: number;
    /** When set, the token's tenant_id must match it (§12.3 rule 4). */
    expectedTenantId?: string;
  },
): Promise<InternalJwtVerification> {
  if (!params.secret) return { ok: false, reason: "internal JWT not configured" };
  const parts = token.split(".");
  if (parts.length !== 3) return { ok: false, reason: "malformed token" };
  const [headerB64, payloadB64, sigB64] = parts as [string, string, string];

  const expectedSig = toBase64Url(await hmacSha256(params.secret, `${headerB64}.${payloadB64}`));
  if (!constantTimeEqual(expectedSig, sigB64)) {
    return { ok: false, reason: "invalid token signature" };
  }

  let payload: InternalJwtPayload;
  try {
    payload = JSON.parse(decodeBase64UrlText(payloadB64)) as InternalJwtPayload;
  } catch {
    return { ok: false, reason: "invalid token payload" };
  }

  const nowS = Math.floor((params.now ?? Date.now()) / 1000);
  const ttl = params.ttlSeconds ?? INTERNAL_JWT_TTL_S;
  if (typeof payload.exp !== "number" || payload.exp < nowS) {
    return { ok: false, reason: "token expired" };
  }
  if (payload.exp - nowS > ttl + 5) {
    return { ok: false, reason: "token lifetime too long" };
  }
  if (payload.aud !== params.audience) {
    return { ok: false, reason: "wrong audience" };
  }
  if (
    params.expectedTenantId !== undefined &&
    payload.tenant_id !== undefined &&
    payload.tenant_id !== params.expectedTenantId
  ) {
    return { ok: false, reason: "tenant mismatch" };
  }
  return { ok: true, payload };
}
