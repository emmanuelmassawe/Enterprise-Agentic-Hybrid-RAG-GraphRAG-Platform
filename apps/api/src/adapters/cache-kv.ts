import type { CacheStore } from "../ports/index.js";

/**
 * Workers KV cache adapter (agent.md §8.5).
 *
 * Safety by construction: only ids, scores and embeddings are ever stored —
 * never document text or answer text (§4.4 rule 5). Keys are built by
 * `@platform/core` cache-key builders, which always embed the tenant id.
 */
export class KvCacheStore implements CacheStore {
  constructor(private readonly kv: KVNamespace) {}

  async getJson<T>(key: string): Promise<T | null> {
    try {
      return await this.kv.get<T>(key, { type: "json" });
    } catch {
      // A cache outage must never fail a request (§17 rule 7): miss instead.
      return null;
    }
  }

  async putJson(key: string, value: unknown, ttlSeconds: number): Promise<void> {
    try {
      // KV rejects TTL < 60 s; keep the spec's 5-minute id cache honest.
      await this.kv.put(key, JSON.stringify(value), { expirationTtl: Math.max(60, ttlSeconds) });
    } catch {
      // Best-effort: writes are not part of the request's correctness.
    }
  }
}

/** In-memory cache for `wrangler dev` and unit tests (same semantics, no KV). */
export class MemoryCacheStore implements CacheStore {
  private readonly store = new Map<string, { value: unknown; expiresAt: number }>();

  constructor(private readonly now: () => number = Date.now) {}

  async getJson<T>(key: string): Promise<T | null> {
    const entry = this.store.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= this.now()) {
      this.store.delete(key);
      return null;
    }
    return entry.value as T;
  }

  async putJson(key: string, value: unknown, ttlSeconds: number): Promise<void> {
    this.store.set(key, { value, expiresAt: this.now() + Math.max(60, ttlSeconds) * 1000 });
  }

  keys(): string[] {
    return [...this.store.keys()];
  }
}
