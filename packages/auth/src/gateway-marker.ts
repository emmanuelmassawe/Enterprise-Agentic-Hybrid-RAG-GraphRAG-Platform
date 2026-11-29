/**
 * Gateway-signed marker (agent.md §5.1 step 8): `api` rejects requests
 * without a valid marker, proving they came through the gateway service
 * binding (api has no public route). HMAC-SHA256 over
 * `requestId.tenantId.timestamp` with a shared secret; api checks
 * freshness (≤ 60 s) and request-id match.
 *
 * The secret is a Wrangler secret shared by gateway + api only. It is
 * distinct from INTERNAL_JWT_SECRET (used for api → graph-api JWTs).
 */

import { constantTimeEqual, hmacSha256, toBase64Url } from "./crypto.js";

export interface GatewayMarker {
  requestId: string;
  tenantId: string;
  timestamp: number;
}

export async function signGatewayMarker(
  secret: string,
  marker: GatewayMarker,
): Promise<string> {
  const data = `${marker.requestId}.${marker.tenantId}.${marker.timestamp}`;
  const sig = toBase64Url(await hmacSha256(secret, data));
  return `${sig}.${marker.timestamp}`;
}

export async function verifyGatewayMarker(
  secret: string,
  headerValue: string,
  expected: { requestId: string; tenantId: string },
  now = Date.now(),
  maxAgeMs = 60_000,
): Promise<boolean> {
  const parts = headerValue.split(".");
  if (parts.length !== 2) return false;
  const [sig, tsRaw] = parts as [string, string];
  const timestamp = Number(tsRaw);
  if (!Number.isFinite(timestamp)) return false;
  if (Math.abs(now - timestamp) > maxAgeMs) return false;
  const data = `${expected.requestId}.${expected.tenantId}.${timestamp}`;
  const expectedSig = toBase64Url(await hmacSha256(secret, data));
  return constantTimeEqual(sig, expectedSig);
}

export { fromBase64Url } from "./crypto.js";
