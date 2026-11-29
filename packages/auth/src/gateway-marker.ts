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

const encoder = new TextEncoder();

function toBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(s: string): Uint8Array {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function hmac(secret: string, data: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(data)));
}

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
  const sig = toBase64Url(await hmac(secret, data));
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
  const expectedSig = toBase64Url(await hmac(secret, data));
  // Constant-time compare.
  if (sig.length !== expectedSig.length) return false;
  let diff = 0;
  for (let i = 0; i < sig.length; i++) {
    diff |= sig.charCodeAt(i) ^ expectedSig.charCodeAt(i);
  }
  return diff === 0;
}

export { fromBase64Url };
