"""Entity resolution (agent.md §7.2 stage 8).

Four tiers, cheapest and most certain first:

1. **normalize** — fold onto `name_norm`. This tier is free and already happened:
   `entity_id` is a uuid5 over `(tenant, type, name_norm)`, so two mentions that
   normalize identically ARE the same node. Exact resolution needs no code.
2. **alias** — a mention whose name matches another entity's recorded alias,
   within the same type. Deterministic, no model.
3. **embedding similarity** — cosine within a type above a conservative
   threshold. Needs vectors, so it runs during ingest and its decisions are
   RECORDED in `extraction.jsonl`.
4. **LLM adjudication** — only for the borderline band, only up to a budget.

Two rules dominate the design:

* **Prefer under-merging** (§7.2). A merge is irreversible in practice: once two
  entities share an id, every traversal conflates them and no query can separate
  them again. A missed merge costs one extra node and a slightly thinner
  neighbourhood. Those costs are not symmetric, so every uncertain case resolves
  to "keep separate" — including when the adjudication budget runs out.
* **Decisions are recorded, not recomputed.** Tiers 3 and 4 need a model, and
  `rebuild-graph` must run with zero LLM calls (§4.4). So a `MergeDecision` is
  written to the artifact and replayed verbatim; only tiers 1 and 2, which are
  pure functions of the data, are recomputed on rebuild.
"""

from __future__ import annotations

import math
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass, field

from ingest_graph.graph.ids import entity_id, normalize_name
from ingest_graph.graph.models import EntityMention, MergeDecision

# Tier 3: merge without asking. Deliberately high — 0.93 cosine on a 768-dim
# embedding is "same words, same order", not "plausibly related". A lower
# threshold trades a few duplicate nodes for conflated entities, and §7.2 says
# which of those to prefer.
DEFAULT_SIMILARITY_THRESHOLD = 0.93

# Tier 4: the band worth spending an LLM call on. Below this the answer is
# "keep separate" and no adjudication is requested at all, which is what keeps
# the budget from being consumed by pairs that were never close.
DEFAULT_ADJUDICATE_FLOOR = 0.86

# A hard cap per document. Extraction already costs one call per batch of chunks;
# an unbounded adjudication loop would make stage 8 the most expensive stage in
# the pipeline for the least certain gain (§14.5, §20.2).
DEFAULT_ADJUDICATION_BUDGET = 12


@dataclass(frozen=True)
class ResolutionSettings:
    similarity_threshold: float = DEFAULT_SIMILARITY_THRESHOLD
    adjudicate_floor: float = DEFAULT_ADJUDICATE_FLOOR
    adjudication_budget: int = DEFAULT_ADJUDICATION_BUDGET

    def __post_init__(self) -> None:
        # A floor above the threshold would make the borderline band empty and
        # silently disable adjudication; a threshold above 1.0 would disable
        # tier 3. Both are configuration errors, not tunable extremes.
        if not 0.0 <= self.adjudicate_floor <= self.similarity_threshold <= 1.0:
            raise ValueError(
                "resolution thresholds must satisfy 0 <= adjudicate_floor <= "
                "similarity_threshold <= 1"
            )
        if self.adjudication_budget < 0:
            raise ValueError("adjudication_budget cannot be negative")


@dataclass(frozen=True)
class Candidate:
    """An entity offered to resolution, with the vector tier 3 needs."""

    mention: EntityMention
    embedding: Sequence[float] | None = None


@dataclass(frozen=True)
class ResolutionOutcome:
    """What resolution decided, and what it cost.

    `canonical` maps every merged id to the id that survives. `deferred` counts
    pairs that WOULD have been adjudicated but were not, because the budget ran
    out — reported rather than hidden, since under-merging is a choice with a
    visible cost (§15.5).
    """

    merges: tuple[MergeDecision, ...] = ()
    canonical: dict[str, str] = field(default_factory=dict[str, str])
    adjudications: int = 0
    deferred: int = 0
    alias_merges: int = 0
    similarity_merges: int = 0

    def canonical_of(self, entity: str) -> str:
        """Follow the merge chain to the surviving id.

        Chains are walked rather than flattened at insert time so that a merge
        recorded as a→b and a later one as b→c still resolve a to c. A cycle
        would loop forever, so the walk is bounded by the number of merges.
        """
        seen = 0
        current = entity
        while current in self.canonical and seen <= len(self.canonical):
            current = self.canonical[current]
            seen += 1
        return current


def cosine(a: Sequence[float], b: Sequence[float]) -> float:
    """Cosine similarity, 0.0 when either vector is unusable.

    Zero rather than an exception: a missing embedding means tier 3 has no
    opinion, and "no opinion" must not abort resolution for the whole document.
    Embeddings arrive L2-normalized from the provider (`domain/vectors.prepare`),
    but the denominator is computed anyway so a non-normalized vector cannot
    produce a similarity above 1.
    """
    if len(a) == 0 or len(a) != len(b):
        return 0.0
    dot = 0.0
    norm_a = 0.0
    norm_b = 0.0
    for x, y in zip(a, b, strict=False):
        if not (math.isfinite(x) and math.isfinite(y)):
            return 0.0
        dot += x * y
        norm_a += x * x
        norm_b += y * y
    if norm_a <= 0.0 or norm_b <= 0.0:
        return 0.0
    return dot / math.sqrt(norm_a * norm_b)


def alias_merges(candidates: Sequence[Candidate]) -> list[MergeDecision]:
    """Tier 2: fold a mention onto an entity whose alias it matches.

    Same type only. "ACME" as an alias of `Organization:ACME Corp` says nothing
    about a `Product:ACME`, and merging across types would put a product's chunks
    under an organization's identity.

    Deterministic and cheap, so this tier is recomputed on rebuild rather than
    recorded — replaying a recorded decision here would be redundant.
    """
    # alias (type, name_norm) -> the entity id that owns it
    owners: dict[tuple[str, str], str] = {}
    for candidate in candidates:
        mention = candidate.mention
        for alias in mention.aliases:
            folded = normalize_name(alias)
            if len(folded) < 2:
                continue
            owners.setdefault((mention.type, folded), mention.id)

    decisions: list[MergeDecision] = []
    for candidate in candidates:
        mention = candidate.mention
        owner = owners.get((mention.type, mention.name_norm))
        if owner is None or owner == mention.id:
            continue
        # The owner is the entity that recorded this name as an alias; the mention
        # becomes the loser. Both directions are recorded so `canonical_of` can
        # walk whichever way the pair was discovered.
        decisions.append(MergeDecision(from_id=mention.id, to_id=owner, reason="alias", score=1.0))
    return decisions


def similarity_pairs(
    candidates: Sequence[Candidate], settings: ResolutionSettings
) -> list[tuple[Candidate, Candidate, float]]:
    """Tier 3 candidates: same type, both embedded, inside the interesting band.

    Blocked by type before any comparison, so the cost is the sum of
    per-type pairs rather than all pairs — an entity is never compared against a
    different type, which is both cheaper and correct (§7.2: "within type").
    """
    by_type: dict[str, list[Candidate]] = {}
    for candidate in candidates:
        if candidate.embedding is None:
            continue
        by_type.setdefault(candidate.mention.type, []).append(candidate)

    pairs: list[tuple[Candidate, Candidate, float]] = []
    for group in by_type.values():
        for i, left in enumerate(group):
            for right in group[i + 1 :]:
                if left.mention.id == right.mention.id:
                    continue
                score = cosine(left.embedding or (), right.embedding or ())
                if score >= settings.adjudicate_floor:
                    pairs.append((left, right, score))
    # Closest pairs first, so a limited adjudication budget is spent on the pairs
    # most likely to be genuine merges.
    pairs.sort(key=lambda item: (-item[2], item[0].mention.id, item[1].mention.id))
    return pairs


async def resolve(
    candidates: Sequence[Candidate],
    *,
    settings: ResolutionSettings = ResolutionSettings(),
    adjudicator: Callable[[EntityMention, EntityMention], Awaitable[bool]] | None = None,
    tenant_id: str = "",
) -> ResolutionOutcome:
    """Run every tier and return the decisions to record.

    `adjudicator` is optional: without it the borderline band simply stays
    unmerged, which is the under-merge default. That also makes the function
    usable on the rebuild path with no model available at all.
    """
    canonical: dict[str, str] = {}
    merges: list[MergeDecision] = []
    alias_count = 0
    similarity_count = 0
    adjudications = 0
    deferred = 0

    def record(decision: MergeDecision) -> None:
        merges.append(decision)
        canonical[decision.from_id] = decision.to_id

    for decision in alias_merges(candidates):
        record(decision)
        alias_count += 1

    budget = settings.adjudication_budget
    for left, right, score in similarity_pairs(candidates, settings):
        # Already unified through an earlier decision: nothing left to do.
        if _find(canonical, left.mention.id) == _find(canonical, right.mention.id):
            continue

        if score >= settings.similarity_threshold:
            # Tier 3 accepted it outright; no model call.
            record(
                MergeDecision(
                    from_id=right.mention.id,
                    to_id=left.mention.id,
                    reason="embedding",
                    score=score,
                )
            )
            similarity_count += 1
            continue

        # Borderline: only worth a call if there is budget and an adjudicator.
        if adjudicator is None or adjudications >= budget:
            deferred += 1
            continue
        adjudications += 1
        same = await adjudicator(left.mention, right.mention)
        if same:
            record(
                MergeDecision(
                    from_id=right.mention.id,
                    to_id=left.mention.id,
                    reason="adjudicated",
                    score=score,
                )
            )
        # A "no" records nothing: keeping two entities separate is the default
        # state, and writing a decision for it would bloat the artifact with
        # non-events.

    return ResolutionOutcome(
        merges=tuple(merges),
        canonical=canonical,
        adjudications=adjudications,
        deferred=deferred,
        alias_merges=alias_count,
        similarity_merges=similarity_count,
    )


def _find(canonical: dict[str, str], entity: str) -> str:
    """Resolve through the recorded chain (bounded, so a cycle cannot hang)."""
    current = entity
    seen = 0
    while current in canonical and seen <= len(canonical):
        current = canonical[current]
        seen += 1
    return current


def apply_merges(
    mentions: Sequence[EntityMention], outcome: ResolutionOutcome
) -> list[EntityMention]:
    """Rewrite mentions onto their surviving ids.

    A merged mention keeps its own surface form as an ALIAS of the survivor rather
    than disappearing: the name it was extracted from is still a way a query might
    refer to the entity, and §8.1's entity linking matches aliases. Confidence is
    max'd, because "we are sure this is the entity" is not weakened by learning
    that two names meant it.

    The surviving id is the recorded canonical target. That is safe without
    re-deriving it here because an entity id is never model-supplied: `ids.py`
    computed it from `uuid5(tenant, type, name_norm)` at extraction time, and
    `rebuild.verify_identity` re-checks exactly that on replay (§4.4 rule 1).
    """
    # Every mention by id, first-seen: the survivor's NAME has to come from the
    # mention that owns the surviving id, not from the loser being folded into it.
    by_id: dict[str, EntityMention] = {}
    for mention in mentions:
        by_id.setdefault(mention.id, mention)

    survivors: dict[str, EntityMention] = {}
    for mention in mentions:
        target = outcome.canonical_of(mention.id)
        if target == mention.id:
            rebased = mention
        elif target in by_id:
            rebased = rebase_mention(mention, by_id[target])
        else:
            rebased = carry_under_id(mention, target)
        existing = survivors.get(target)
        # Folding a second mention onto the same survivor is the same operation:
        # keep the identity already there, union the aliases, max the confidence.
        survivors[target] = rebased if existing is None else rebase_mention(rebased, existing)
    return list(survivors.values())


def rebase_mention(mention: EntityMention, survivor: EntityMention) -> EntityMention:
    """Carry `mention` under `survivor`'s identity.

    The survivor's `name` and `name_norm` travel with its id, and the loser's folded
    name becomes an ALIAS. Taking the id alone would leave an entity whose id is not
    `uuid5(tenant, type, name_norm)` — the invariant §8.1's entity linking reads
    and `rebuild.verify_identity` re-checks — so a merged chunk would produce an
    artifact a rebuild refuses as drifted.

    Confidence is max'd: learning that two names meant one entity does not make us
    less sure of it.
    """
    aliases = list(survivor.aliases)
    for alias in (mention.name_norm, *mention.aliases):
        if alias and alias != survivor.name_norm and alias not in aliases:
            aliases.append(alias)
    return EntityMention(
        id=survivor.id,
        type=survivor.type,
        name=survivor.name,
        name_norm=survivor.name_norm,
        confidence=max(survivor.confidence, mention.confidence),
        aliases=tuple(aliases),
    )


def carry_under_id(mention: EntityMention, target_id: str) -> EntityMention:
    """A mention whose id was merged away, carried under an id we have no name for.

    Only reachable when the survivor is not among the mentions being merged — which
    the ingest path cannot produce, because every candidate comes from this
    document. Kept explicit rather than raising so that a hand-edited artifact
    degrades into a drift `verify_identity` reports, instead of a crash mid-write.
    """
    return EntityMention(
        id=target_id,
        type=mention.type,
        name=mention.name,
        name_norm=mention.name_norm,
        confidence=mention.confidence,
        aliases=mention.aliases,
    )


def recompute_ids(mentions: Sequence[EntityMention], tenant_id: str) -> list[str]:
    """Ids that SHOULD exist for these mentions, for rebuild drift detection.

    Compared against the recorded ids in `graph/rebuild.py`: a mismatch means the
    normalization rules changed since the artifact was written, and rebuilding
    would silently fork every affected entity (§4.4 rule 1).
    """
    return [entity_id(tenant_id, m.type, m.name_norm) for m in mentions]
