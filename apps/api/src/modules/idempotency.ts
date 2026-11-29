import { sha256Hex } from "@platform/core";
import type { CacheStore } from "../ports/index.js";

/**
 * Idempotency-Key handling (agent.md §11, §17 rule 3).
 *
 * A replayed mutating POST returns the original response instead of performing
 * the side effect twice. Storage is the cache (KV) with a 24 h TTL; the key is
 * always tenant-scoped, so one tenant's key can never collide with another's.
 *
 * Known limit (accepted for v1): two *concurrent* identical requests can both
 * miss and both execute. Correctness-critical dedupe (usage events, jobs,
 * workflow instances) is enforced by unique constraints and deterministic ids,
 * not by this cache.
 */

export interface IdempotencyRecord<T> {
  status: number;
  body: T;
}

export interface IdempotencyOutcome<T> {
  body: T;
  status: number;
  replayed: boolean;
}

const TTL_SECONDS = 86_400;

export function idempotencyKeyFor(params: {
  tenantId: string;
  route: string;
  key: string;
}): Promise<string> {
  return sha256Hex(`idem|${params.tenantId}|${params.route}|${params.key}`).then(
    (digest) => `idem|${params.tenantId}|${params.route}|${digest}`,
  );
}

export async function withIdempotency<T>(
  cache: CacheStore,
  params: { tenantId: string; route: string; key?: string },
  fn: () => Promise<{ status: number; body: T }>,
): Promise<IdempotencyOutcome<T>> {
  if (!params.key) {
    const fresh = await fn();
    return { ...fresh, replayed: false };
  }
  const cacheKey = await idempotencyKeyFor({
    tenantId: params.tenantId,
    route: params.route,
    key: params.key,
  });
  const existing = await cache.getJson<IdempotencyRecord<T>>(cacheKey);
  if (existing) return { body: existing.body, status: existing.status, replayed: true };

  const fresh = await fn();
  await cache.putJson(cacheKey, { status: fresh.status, body: fresh.body }, TTL_SECONDS);
  return { ...fresh, replayed: false };
}
