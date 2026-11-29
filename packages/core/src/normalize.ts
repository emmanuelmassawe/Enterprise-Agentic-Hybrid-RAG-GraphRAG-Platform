/**
 * Query normalization (agent.md §8.5 cache keys).
 *
 * Pure: no I/O, no vendor SDK. Cache keys hash the *normalized* query so
 * trivially different phrasings share a cache entry, while semantically
 * different queries never collide.
 */

/** Collapse whitespace, trim, lowercase, strip control characters. */
export function normalizeQuery(raw: string): string {
  return raw
    // Control characters are exactly what this strips: they break tsquery
    // parsing and can smuggle instructions into a prompt (§10.5).
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/** Cap query length before it reaches an embedder/LLM (§10.5 max prompt length). */
export function clampQuery(raw: string, maxChars = 4000): string {
  const n = normalizeQuery(raw);
  return n.length > maxChars ? n.slice(0, maxChars) : n;
}

/** SHA-256 hex of a string, using the runtime's WebCrypto (Workers + Node ≥20). */
export async function sha256Hex(input: string): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error("WebCrypto unavailable");
  const bytes = new TextEncoder().encode(input);
  const digest = await subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}
