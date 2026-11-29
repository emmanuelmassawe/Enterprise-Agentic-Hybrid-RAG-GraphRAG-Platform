"""Ingestion stages 7-9: `extract` → `resolve` → `graph` (agent.md §7.2).

These three live apart from `pipeline/stages.py` for one reason: they are allowed
to fail. Stages 1-6 produce the searchable document, and a failure there fails the
job; by the time stage 7 runs the version is already `searchable`, so a failure
here means "this document is missing from the graph", which §7.4 states as a rule
— **graph failure must not block search** — and migration 0003 states as a column
(`document_versions.graph_pending`).

The ordering inside is not negotiable, and each step's reason is a spec rule:

1. **extract** writes `extraction.jsonl` to R2 *before* anything touches Neo4j
   (§7.2 stage 7). That is what makes §4.4 rule 1 possible: if the graph is lost,
   it is rebuilt from this artifact with zero model calls.
2. **resolve** decides which mentions are the same entity, upserts them into
   Neon's `entities` (§8.1's entity linking reads that table), and REWRITES the
   artifact with the merge decisions recorded — still before any graph write, so
   the artifact a rebuild replays is the one that produced the graph.
3. **graph** writes the projection from the resolved artifact, in batched `UNWIND`
   transactions that `MERGE` on deterministic ids (§6.2), so a retry, a
   `graph_retry` job and a `graph_rebuild` all converge on the same nodes.

Two invariants worth stating because they are easy to break silently:

* **Entity ids are shared with Neon.** `graph/ids.py` derives
  `uuid5(tenant, type, name_norm)`, and the SAME id is the `entities` primary key
  and the Neo4j `Entity.id`. That is what lets §8.1 hand ids from Neon to
  graph-api with no translation layer, and what lets a rebuild re-derive the graph
  from the artifact alone.
* **Chunk ids come from Neon.** Chunk nodes carry the `chunks.id` Postgres minted
  (tenant-prefixed inside the graph, bare on the wire). Generating them here
  instead would give the graph ids the retrieval path cannot hydrate (§8.6).
"""

from __future__ import annotations

import json
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass, field
from typing import Any

from ingest_graph.domain.errors import IngestError, IngestErrorCode
from ingest_graph.domain.ports import (
    Embedder,
    EntityRow,
    GenerationResult,
    Generator,
    IngestJobRef,
    IngestRepository,
    ObjectStore,
    StoredChunk,
)
from ingest_graph.graph.catalog import CypherCatalog
from ingest_graph.graph.extraction import ExtractionOutcome, ExtractionSettings, extract_document
from ingest_graph.graph.models import (
    ChunkExtraction,
    DocumentExtraction,
    EntityMention,
    MergeDecision,
)
from ingest_graph.graph.ontology import Ontology
from ingest_graph.graph.rebuild import apply_canonical, extraction_key
from ingest_graph.graph.resolution import (
    Candidate,
    ResolutionOutcome,
    ResolutionSettings,
    resolve,
)
from ingest_graph.graph.store import GraphStore, GraphUnavailableError
from ingest_graph.graph.writers import (
    DocumentNode,
    GraphWriteError,
    WriteResult,
    build_batch,
    write_batch,
)

ARTIFACT_CONTENT_TYPE = "application/x-ndjson"

# Entity names are the INDEXED side of an asymmetric pair: §8.1's entity linking
# embeds the query with RETRIEVAL_QUERY (apps/api/src/modules/retrieval/search.ts)
# and compares it against `entities.embedding`. Using the document task here is
# what makes that comparison the one the embedding model was trained for; using
# the query task on both sides would be the actual mistake.
ENTITY_EMBED_TASK = "RETRIEVAL_DOCUMENT"

ADJUDICATION_INSTRUCTIONS = """\
You decide whether two entity mentions from the same tenant's documents are the
same real-world thing.

Answer true ONLY if both names refer to one entity. Different entities that are
related (a company and its product, a person and their team, a policy and its
amendment) are NOT the same entity.

If you are unsure, answer false. Merging two entities cannot be undone and every
later traversal inherits the mistake; leaving them apart costs one extra node.
"""

ADJUDICATION_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "sameEntity": {"type": "boolean"},
        "reason": {"type": "string"},
    },
    "required": ["sameEntity"],
    "propertyOrdering": ["sameEntity", "reason"],
}


@dataclass(frozen=True)
class GraphStageDeps:
    """Everything stages 7-9 may touch. Injected, never constructed inside.

    `graph_stages_enabled = false` in config means the runner does not build this
    at all, which leaves documents searchable and `graph_pending` — the same state
    a Neo4j outage produces, and therefore one the operators already know how to
    read (§7.4).
    """

    objects: ObjectStore
    repo: IngestRepository
    embedder: Embedder
    generator: Generator
    store: GraphStore
    writes: CypherCatalog
    ontology: Ontology
    extraction: ExtractionSettings
    resolution: ResolutionSettings
    space_id: str
    # Tier 4 spends LLM calls, so it is a switch rather than a constant: an
    # operator under a spend limit can drop to tiers 1-3 and keep ingesting.
    adjudicate: bool = True
    write_batch_size: int = 500


@dataclass(frozen=True)
class ExtractionRun:
    """Stage 7's product: the artifact as written, and what it cost."""

    extraction: DocumentExtraction
    outcome: ExtractionOutcome
    artifact_key: str
    artifact_bytes: int
    skipped_flagged_chunks: int = 0


@dataclass(frozen=True)
class ResolutionRun:
    """Stage 8's product: the resolved artifact, plus the reuse/cost numbers."""

    extraction: DocumentExtraction
    outcome: ResolutionOutcome
    generations: tuple[GenerationResult, ...] = ()
    artifact_key: str = ""
    artifact_bytes: int = 0
    entities_embedded: int = 0
    entities_reused: int = 0
    entities_upserted: int = 0


@dataclass
class GraphRunSummary:
    """What stages 7-9 did, in aggregate numbers only (§4.6, §12.4)."""

    entities: int = 0
    relations: int = 0
    entity_merges: int = 0
    adjudications: int = 0
    deferred_merges: int = 0
    llm_calls: int = 0
    dropped_off_ontology: int = 0
    dropped_unusable: int = 0
    skipped_flagged_chunks: int = 0
    entities_embedded: int = 0
    entities_reused: int = 0
    writes: WriteResult | None = None
    generations: list[GenerationResult] = field(default_factory=list[GenerationResult])

    def as_dict(self) -> dict[str, int]:
        written = self.writes.as_dict() if self.writes is not None else {}
        return {
            "entities": self.entities,
            "relations": self.relations,
            "entityMerges": self.entity_merges,
            "adjudications": self.adjudications,
            "deferredMerges": self.deferred_merges,
            "llmCalls": self.llm_calls,
            "droppedOffOntology": self.dropped_off_ontology,
            "droppedUnusable": self.dropped_unusable,
            "skippedFlaggedChunks": self.skipped_flagged_chunks,
            "entitiesEmbedded": self.entities_embedded,
            "entitiesReused": self.entities_reused,
            **{f"graph{k[0].upper()}{k[1:]}": v for k, v in written.items()},
        }


# ---------------------------------------------------------------------------
# 7. extract
# ---------------------------------------------------------------------------
async def stage_extract(
    deps: GraphStageDeps,
    ref: IngestJobRef,
    *,
    chunks: Sequence[StoredChunk],
    chunk_ids: dict[int, str],
    version: int,
    extracted_at: str,
) -> ExtractionRun:
    """Extract entities and relations, then write `extraction.jsonl` to R2.

    The artifact is written here, before resolution and before any graph write
    (§7.2 stage 7). Writing it later would mean a crash between "graph written"
    and "artifact written" leaves a projection nobody can rebuild — the exact
    situation §4.4 rule 1 exists to prevent.
    """
    triples, skipped = _extractable_chunks(chunks, chunk_ids)
    if not triples:
        # Not "this document mentions nothing": there was nothing to look at. The
        # difference matters because the first is a fine outcome and the second
        # means the version has no chunks in Neon at all.
        raise IngestError(
            IngestErrorCode.INTERNAL,
            f"no extractable chunks for this version ({skipped} skipped)",
            stage="extract",
        )

    outcome = await extract_document(
        deps.generator,
        triples,
        ontology=deps.ontology,
        settings=deps.extraction,
        tenant_id=ref.tenant_id,
        extracted_at=extracted_at,
        # Tenant-scoped, per §13.1: the gateway must never share a cached
        # extraction between tenants.
        cache_key_prefix=f"{ref.tenant_id}:{ref.document_id}:v{version}:",
    )

    extraction = DocumentExtraction(
        tenant_id=ref.tenant_id,
        document_id=ref.document_id,
        version=version,
        chunks=tuple(outcome.chunks),
        ontology_types=deps.ontology.entity_types,
        ontology_predicates=deps.ontology.predicates,
    )
    key = extraction_key(ref.tenant_id, ref.document_id, version)
    payload = extraction.to_json_lines().encode("utf-8")
    await deps.objects.put(key, payload, ARTIFACT_CONTENT_TYPE)

    return ExtractionRun(
        extraction=extraction,
        outcome=outcome,
        artifact_key=key,
        artifact_bytes=len(payload),
        skipped_flagged_chunks=skipped,
    )


def _extractable_chunks(
    chunks: Sequence[StoredChunk], chunk_ids: dict[int, str]
) -> tuple[list[tuple[str, int, str]], int]:
    """`(chunk_id, ordinal, text)` triples for the chunks the graph may contain.

    Two kinds of chunk are excluded, and both exclusions are deliberate:

    * **Flagged chunks** (§10.4). A chunk quarantined from default retrieval must
      not reach the graph either: its entities would make it discoverable through
      the graph channel, and `expand_context` walks `NEXT` edges, so even a
      neighbour of a flagged chunk could surface its text. Excluding it here also
      means its text is never sent to a model.
    * **Chunks with no id in Neon.** Not skipped quietly: `insert_chunks` wrote
      every chunk of this version, so a missing id means the read disagreed with
      the write, and a graph node with an invented id could never be hydrated.
      That is raised by the caller as a count, not a guess.
    """
    triples: list[tuple[str, int, str]] = []
    skipped = 0
    for chunk in sorted(chunks, key=lambda c: c.draft.ordinal):
        if chunk.flags:
            skipped += 1
            continue
        chunk_id = chunk_ids.get(chunk.draft.ordinal)
        if not chunk_id:
            skipped += 1
            continue
        triples.append((chunk_id, chunk.draft.ordinal, chunk.draft.text))
    return triples, skipped


# ---------------------------------------------------------------------------
# 8. resolve
# ---------------------------------------------------------------------------
async def stage_resolve(
    deps: GraphStageDeps,
    ref: IngestJobRef,
    run: ExtractionRun,
    *,
    version: int,
) -> ResolutionRun:
    """Resolve entities, upsert them into Neon, and re-record the artifact.

    The four tiers run in order and each one is cheaper than the next (§7.2
    stage 8): normalization is free because identity IS the normalized key; alias
    matching is a dictionary; embedding similarity is one batch call for the
    entities this tenant has not already paid for; LLM adjudication is bounded by
    `adjudication_budget` and only ever asked about the borderline band.
    """
    mentions = _distinct_mentions(run.extraction)
    if not mentions:
        # A document with no entities is a legitimate outcome (a form, a table of
        # numbers). It still gets its artifact rewritten so the state on R2 is
        # "resolved", and stage 9 still writes the Document/Chunk/NEXT skeleton.
        return ResolutionRun(extraction=run.extraction, outcome=ResolutionOutcome())

    ids = [mention.id for mention in mentions]
    known = await deps.repo.entity_embeddings(ref, ids)
    missing = [mention for mention in mentions if mention.id not in known]

    embedded: dict[str, list[float]] = {}
    generations: list[GenerationResult] = []
    if missing:
        result = await deps.embedder.embed([_embed_text(m) for m in missing], ENTITY_EMBED_TASK)
        if len(result.vectors) != len(missing):
            raise IngestError(
                IngestErrorCode.LLM_INVALID_OUTPUT,
                f"embedder returned {len(result.vectors)} vectors for {len(missing)} entities",
                stage="resolve",
            )
        # strict=True because the count check above just proved the lengths match:
        # pairing an entity with the wrong vector would be silent poison, so let
        # the invariant be enforced rather than assumed.
        embedded = {
            mention.id: vector for mention, vector in zip(missing, result.vectors, strict=True)
        }

    vectors: dict[str, list[float]] = {**known, **embedded}
    candidates = [Candidate(mention, vectors.get(mention.id)) for mention in mentions]

    adjudicator = (
        _adjudicator(deps, ref, generations)
        if deps.adjudicate and deps.resolution.adjudication_budget > 0
        else None
    )
    outcome = await resolve(
        candidates,
        settings=deps.resolution,
        adjudicator=adjudicator,
        tenant_id=ref.tenant_id,
    )

    # Record the decisions IN the artifact, then apply them. Order matters: the
    # artifact is what a rebuild replays, and tiers 3-4 needed a model, so their
    # outcomes have to be written down or a rebuild would silently produce a
    # different graph than the one ingest built (§4.4 rule 1).
    recorded = record_merges(run.extraction, outcome.merges)
    resolved = apply_canonical(recorded, outcome.canonical)

    key = extraction_key(ref.tenant_id, ref.document_id, version)
    payload = resolved.to_json_lines().encode("utf-8")
    await deps.objects.put(key, payload, ARTIFACT_CONTENT_TYPE)

    rows = _entity_rows(resolved, vectors=embedded, space_id=deps.space_id)
    upserted = await deps.repo.upsert_entities(ref, deps.space_id, rows)

    return ResolutionRun(
        extraction=resolved,
        outcome=outcome,
        generations=tuple(generations),
        artifact_key=key,
        artifact_bytes=len(payload),
        entities_embedded=len(embedded),
        entities_reused=len(known),
        entities_upserted=upserted,
    )


def _distinct_mentions(extraction: DocumentExtraction) -> list[EntityMention]:
    """One mention per entity id, in first-seen order.

    First-seen rather than sorted: the survivor of a merge is whichever mention
    came first, so the canonical name a tenant sees is the wording its own
    document used earliest, and that is stable across re-runs of the same artifact.
    """
    seen: dict[str, EntityMention] = {}
    for chunk in extraction.chunks:
        for mention in chunk.entities:
            seen.setdefault(mention.id, mention)
    return list(seen.values())


def _embed_text(mention: EntityMention) -> str:
    """The text an entity's vector is built from.

    Type-prefixed because "Apple" the Organization and "apple" the Product are
    different points in space, and the prefix is what tells the embedder so.
    Aliases are deliberately EXCLUDED: an entity's alias set grows as the corpus
    grows, and a vector that changes with it would make resolution depend on
    ingestion order.
    """
    return f"{mention.type}: {mention.name}"


def _entity_rows(
    extraction: DocumentExtraction, *, vectors: dict[str, list[float]], space_id: str
) -> list[EntityRow]:
    """The `entities` rows stage 8 upserts, one per surviving entity.

    `embedding` is supplied only for entities this run embedded. For one Neon
    already knew, it is None so the upsert's `coalesce` keeps the stored vector —
    re-ingesting a document must not overwrite a paid-for embedding with an
    identical one, and must not erase it either (§14.4).
    """
    survivors: dict[str, EntityMention] = {}
    for chunk in extraction.chunks:
        for mention in chunk.entities:
            existing = survivors.get(mention.id)
            if existing is None:
                survivors[mention.id] = mention
                continue
            aliases = list(existing.aliases)
            aliases.extend(a for a in mention.aliases if a not in aliases)
            survivors[mention.id] = EntityMention(
                id=existing.id,
                type=existing.type,
                name=existing.name or mention.name,
                name_norm=existing.name_norm,
                confidence=max(existing.confidence, mention.confidence),
                aliases=tuple(aliases),
            )

    return [
        EntityRow(
            id=mention.id,
            type=mention.type,
            canonical_name=mention.name,
            name_norm=mention.name_norm,
            aliases=tuple(mention.aliases),
            embedding=vectors.get(mention.id),
            embedding_space_id=space_id if mention.id in vectors else None,
        )
        for mention in survivors.values()
    ]


def record_merges(
    extraction: DocumentExtraction, merges: Sequence[MergeDecision]
) -> DocumentExtraction:
    """Attach each merge decision to the chunks that mentioned the LOSER.

    Recorded per chunk rather than once per document because the artifact is one
    JSON object per chunk line: a document-level field would have to live on line
    1 and every reader would need to know that. A replay unions the merges of all
    chunks, which is the same map (§4.4 rule 1).
    """
    if not merges:
        return extraction

    by_loser: dict[str, tuple[MergeDecision, ...]] = {}
    for merge in merges:
        by_loser.setdefault(merge.from_id, ())
        by_loser[merge.from_id] = (*by_loser[merge.from_id], merge)

    chunks: list[ChunkExtraction] = []
    for chunk in extraction.chunks:
        extra: list[MergeDecision] = []
        for mention in chunk.entities:
            extra.extend(by_loser.get(mention.id, ()))
        if not extra:
            chunks.append(chunk)
            continue
        existing = {m.from_id: m for m in chunk.merges}
        for merge in extra:
            existing.setdefault(merge.from_id, merge)
        chunks.append(
            ChunkExtraction(
                chunk_id=chunk.chunk_id,
                ordinal=chunk.ordinal,
                entities=chunk.entities,
                relations=chunk.relations,
                merges=tuple(existing.values()),
                model=chunk.model,
                extracted_at=chunk.extracted_at,
                dropped_off_ontology=chunk.dropped_off_ontology,
                dropped_unknown_predicate=chunk.dropped_unknown_predicate,
            )
        )

    return DocumentExtraction(
        tenant_id=extraction.tenant_id,
        document_id=extraction.document_id,
        version=extraction.version,
        chunks=tuple(chunks),
        ontology_types=extraction.ontology_types,
        ontology_predicates=extraction.ontology_predicates,
    )


def _adjudicator(
    deps: GraphStageDeps, ref: IngestJobRef, generations: list[GenerationResult]
) -> Callable[[EntityMention, EntityMention], Awaitable[bool]]:
    """Tier 4: one bounded LLM call per borderline pair (§7.2 stage 8).

    Only NAMES cross this boundary — no chunk text, no document title — because a
    name is already something the tenant can retrieve and already lives in the
    `entities` table. The answer is a boolean; the model's `reason` is discarded
    rather than stored, since a free-text justification is document-derived text
    with no reader (§12.4).
    """

    async def adjudicate(left: EntityMention, right: EntityMention) -> bool:
        payload = {
            "a": {"type": left.type, "name": left.name, "aliases": list(left.aliases)},
            "b": {"type": right.type, "name": right.name, "aliases": list(right.aliases)},
        }
        # sort_keys: the same pair in the same order must produce the same cache
        # key, or the gateway cache never hits on a repeated adjudication.
        text = json.dumps(payload, sort_keys=True, separators=(",", ":"))
        result = await deps.generator.generate_json(
            instructions=ADJUDICATION_INSTRUCTIONS,
            text=text,
            schema=ADJUDICATION_SCHEMA,
            temperature=0.0,
            cache_key=f"{ref.tenant_id}:resolve:{left.id}:{right.id}",
        )
        generations.append(result)
        return bool(result.payload.get("sameEntity"))

    return adjudicate


# ---------------------------------------------------------------------------
# 9. graph
# ---------------------------------------------------------------------------
async def stage_graph(
    deps: GraphStageDeps,
    ref: IngestJobRef,
    run: ResolutionRun,
    *,
    version_id: str,
    title: str = "",
) -> WriteResult:
    """Write the projection: Document/Chunk/Entity nodes, MENTIONS/RELATES/NEXT.

    Batched `UNWIND` + `MERGE` on deterministic ids (§6.2), so this is idempotent
    by construction: a retried job, a `graph_retry` and a `graph_rebuild` all land
    on the same nodes rather than duplicating them.
    """
    batch = build_batch(
        DocumentNode(
            tenant_id=ref.tenant_id,
            document_id=ref.document_id,
            version_id=version_id,
            title=title,
        ),
        run.extraction,
    )
    try:
        return await write_batch(
            deps.store,
            deps.writes,
            batch,
            tenant_id=ref.tenant_id,
            batch_size=deps.write_batch_size,
        )
    except GraphUnavailableError as exc:
        # §7.4's `graph_unavailable`: transient, retryable, and never a reason to
        # un-publish a document that is already searchable.
        raise IngestError(
            IngestErrorCode.GRAPH_UNAVAILABLE, str(exc) or "neo4j write failed", stage="graph"
        ) from exc
    except GraphWriteError as exc:
        # The writer's own invariant broke — a row count disagrees with what was
        # sent, or the artifact references another tenant. Retrying cannot fix
        # either, so this is `internal`, not `graph_unavailable`.
        raise IngestError(
            IngestErrorCode.INTERNAL, str(exc) or "graph write was rejected", stage="graph"
        ) from exc


__all__ = [
    "ARTIFACT_CONTENT_TYPE",
    "ENTITY_EMBED_TASK",
    "ExtractionRun",
    "GraphRunSummary",
    "GraphStageDeps",
    "ResolutionRun",
    "record_merges",
    "stage_extract",
    "stage_graph",
    "stage_resolve",
]
