/**
 * Reciprocal Rank Fusion (agent.md §8.3).
 *
 * Pure function over ranked id lists. Weights come from
 * `policies/retrieval.yaml` per route — never hard-coded here (§17 rule 8).
 * Deduplication is by `content_hash` when provided so the same passage
 * ingested in two versions cannot occupy two slots (§7.2 stage 3).
 */

export interface ScoredId {
  id: string;
  /** Higher is better. Adapters normalize (BM25 lower-is-better is negated). */
  score: number;
  /** Optional: chunk content hash for cross-channel dedupe. */
  contentHash?: string;
}

export type ChannelName = "vector" | "bm25" | "graph";

export interface FusedHit {
  id: string;
  score: number;
  channels: ChannelName[];
  contentHash?: string;
  /** Per-channel ranks, kept for evals/debugging (never returned raw to users). */
  ranks: Partial<Record<ChannelName, number>>;
}

export interface FusionOptions {
  /** RRF constant; 60 per §8.3. */
  k?: number;
  /** Per-channel weights from policies/retrieval.yaml for the active route. */
  weights?: Partial<Record<ChannelName, number>>;
  /** How many fused candidates to keep (§8.3: N = 40). */
  topN?: number;
}

/**
 * RRF: score(d) = Σ_channels weight_c / (k + rank_c(d)).
 *
 * A missing channel contributes nothing (that is how degradation works:
 * a dropped graph leg simply stops adding mass, §15.3).
 */
export function fuseRankings(
  channels: Partial<Record<ChannelName, ScoredId[]>>,
  opts: FusionOptions = {},
): FusedHit[] {
  const k = opts.k ?? 60;
  const topN = opts.topN ?? 40;
  const weights = opts.weights ?? {};

  const byId = new Map<string, FusedHit>();
  const seenHashes = new Map<string, string>();

  const names = Object.keys(channels) as ChannelName[];
  for (const name of names) {
    const list = channels[name];
    if (!list) continue;
    const weight = weights[name] ?? 1;
    if (weight === 0) continue; // route disabled this channel (§8.7)

    list.forEach((hit, index) => {
      // Dedupe by content hash: first (best-ranked) occurrence wins.
      let key = hit.id;
      if (hit.contentHash) {
        const existing = seenHashes.get(hit.contentHash);
        if (existing && existing !== hit.id) {
          // Merge channels into the surviving hit, do not add a new one.
          const survivor = byId.get(existing);
          if (survivor && !survivor.channels.includes(name)) survivor.channels.push(name);
          return;
        }
        seenHashes.set(hit.contentHash, hit.id);
        key = hit.id;
      }

      const contribution = weight / (k + index + 1);
      const found = byId.get(key);
      if (found) {
        found.score += contribution;
        if (!found.channels.includes(name)) found.channels.push(name);
        found.ranks[name] = index + 1;
      } else {
        byId.set(key, {
          id: key,
          score: contribution,
          channels: [name],
          contentHash: hit.contentHash,
          ranks: { [name]: index + 1 },
        });
      }
    });
  }

  return [...byId.values()]
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
    .slice(0, topN);
}
