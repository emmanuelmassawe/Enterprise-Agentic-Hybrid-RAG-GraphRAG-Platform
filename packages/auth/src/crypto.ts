/**
 * Shared WebCrypto primitives for the service-to-service markers and tokens
 * (agent.md §5.1 step 8, §5.4, §12.2).
 *
 * Kept in one place because two different credentials are minted the same way
 * (HMAC-SHA256, base64url) and must not drift apart: the gateway marker
 * (`gateway-marker.ts`) and the internal JWT (`internal-jwt.ts`). They use
 * DIFFERENT secrets on purpose — the marker proves a request came through the
 * gateway service binding, the JWT proves it came from `api` and is bound to one
 * tenant for ≤ 60 s.
 */

const encoder = new TextEncoder();

export function toBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromBase64Url(s: string): Uint8Array {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function encodeBase64UrlText(text: string): string {
  return toBase64Url(encoder.encode(text));
}

export function decodeBase64UrlText(b64url: string): string {
  return new TextDecoder().decode(fromBase64Url(b64url));
}

export async function hmacSha256(secret: string, data: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(data)));
}

/** Constant-time string compare — never `===` on a signature (§12.4). */
export function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}
