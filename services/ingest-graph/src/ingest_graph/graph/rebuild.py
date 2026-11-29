"""Rebuild the Neo4j projection from R2 (agent.md §4.4 rule 1, §7.2 stage 9).

`make rebuild-graph TENANT=<uuid>` enqueues a `graph_rebuild` job; this module is
what the worker runs. Its defining constraint is that it makes **zero model
calls**, and that constraint is enforced structurally rather than by discipline:

    async def rebuild_document(objects, store, catalog, *, ...) -> RebuildResult

There is no `Generator` and no `Embedder` parameter, so this function cannot call
a model even by accident. Everything it needs — entity ids, relation ids, and the
merge decisions that tiers 3 and 4 made during ingest — was recorded in
`extraction.jsonl` when the document was first ingested (§7.2 stage 7 writes the
artifact BEFORE the graph is touched, precisely so this path exists).

What it does verify, because a rebuild that silently forks the graph is worse than
one that fails:

* the artifact parses, and its version is one this code understands;
* every recorded entity id still equals `uuid5(tenant, type, name_norm)`. A
  mismatch means the normalization rules changed since the artifact was written,
  and replaying it would create duplicate entities alongside the originals.
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass, field

from ingest_graph.domain.ports import ObjectStore, RebuildTarget
from ingest_graph.graph.catalog import CypherCatalog
from ingest_graph.graph.ids import entity_id
from ingest_graph.graph.models import (
    ChunkExtraction,
    DocumentExtraction,
    EntityMention,
    ExtractionArtifactError,
    MergeDecision,
    RelationMention,
    parse_extraction_lines,
)
from ingest_graph.graph.resolution import carry_under_id, rebase_mention
from ingest_graph.graph.store import GraphStore
from ingest_graph.graph.writers import DocumentNode, WriteResult, build_batch, write_batch

ARTIFACT_NAME = "extraction.jsonl"


class RebuildError(RuntimeError):
    """The artifact is missing, unreadable, or inconsistent with this code.

    Carries the partial result when a MULTI-document rebuild raised it: the
    documents that did rebuild are still rebuilt, and an operator asking "how much
    of my tenant is back?" deserves the number rather than only the failure.
    """

    def __init__(self, message: str, *, partial: RebuildResult | None = None) -> None:
        super().__init__(message)
        self.partial = partial


class ArtifactMissingError(RebuildError):
    """There is no artifact to replay — as opposed to one that cannot be read.

    The distinction decides what a `graph_retry` does next. Missing means the
    version failed before stage 7 ever wrote anything, so re-ingesting it is the
    only way to get a graph. Corrupt means something wrote bytes we cannot parse,
    and re-extracting would overwrite the evidence while buying tokens to hide a
    bug (§17 rule 5), so that case is reported instead.
    """


def extraction_key(tenant_id: str, document_id: str, version: int) -> str:
    """`tenants/{tenant_id}/documents/{document_id}/v{n}/extraction.jsonl` (§4.4).

    Built here rather than passed in, so the ingest path and the rebuild path
    cannot drift apart about where the artifact lives — a rebuild that looked in
    the wrong place would report success after writing nothing.
    """
    return f"tenants/{tenant_id}/documents/{document_id}/v{version}/{ARTIFACT_NAME}"


@dataclass
class RebuildResult:
    """What one rebuild wrote. Counts only — safe to log and to queue (§12.4)."""

    tenant_id: str = ""
    documents: int = 0
    chunks: int = 0
    entities: int = 0
    mentions: int = 0
    relates: int = 0
    merges_replayed: int = 0
    # Always zero, and asserted so by a test. Present because "no LLM calls" is an
    # acceptance criterion (§21 Phase 2), and a number in the result is evidence
    # rather than a claim in a docstring.
    llm_calls: int = 0
    per_document: list[WriteResult] = field(default_factory=list[WriteResult])

    def absorb(self, result: WriteResult) -> None:
        self.documents += result.documents
        self.chunks += result.chunks
        self.entities += result.entities
        self.mentions += result.mentions
        self.relates += result.relates
        self.per_document.append(result)

    def as_dict(self) -> dict[str, int]:
        return {
            "documents": self.documents,
            "chunks": self.chunks,
            "entities": self.entities,
            "mentions": self.mentions,
            "relates": self.relates,
            "mergesReplayed": self.merges_replayed,
            "llmCalls": self.llm_calls,
        }


async def load_artifact(
    objects: ObjectStore,
    *,
    tenant_id: str,
    document_id: str,
    version: int,
) -> DocumentExtraction:
    """Read and parse one document's `extraction.jsonl`."""
    key = extraction_key(tenant_id, document_id, version)
    try:
        raw = await objects.get(key)
    except Exception as exc:
        # The key is echoed, not the underlying error: an S3 message can include
        # request details, and the key is already tenant-scoped and non-secret.
        raise ArtifactMissingError(f"extraction artifact is not readable: {key}") from exc
    if not raw:
        # A zero-byte object is a partial write, not a corrupt one: treat it as
        # absent so a retry re-ingests instead of reporting a parse failure.
        raise ArtifactMissingError(f"extraction artifact is empty: {key}")

    text = raw.decode("utf-8", errors="replace")
    try:
        return parse_extraction_lines(
            text, tenant_id=tenant_id, document_id=document_id, version=version
        )
    except (ExtractionArtifactError, ValueError) as exc:
        # Catching the parser's OWN error type is the point: an escaping
        # ExtractionArtifactError would fail the rebuild with line numbers and no
        # key, and `rebuild_documents`' "attempt them all, then report" contract
        # would never see it.
        raise RebuildError(f"extraction artifact is malformed: {key}") from exc


def verify_identity(extraction: DocumentExtraction) -> int:
    """Recompute every entity id and refuse to continue on drift.

    Returns the number of mentions checked. Raises `RebuildError` naming how many
    ids disagree — never the names themselves, which came from document text
    (§12.4).
    """
    checked = 0
    drifted = 0
    for chunk in extraction.chunks:
        for mention in chunk.entities:
            checked += 1
            expected = entity_id(extraction.tenant_id, mention.type, mention.name_norm)
            if expected != mention.id:
                drifted += 1
    if drifted:
        raise RebuildError(
            f"{drifted} of {checked} recorded entity ids no longer match "
            "uuid5(tenant, type, name_norm); normalization changed since this "
            "artifact was written, so rebuilding would fork those entities"
        )
    return checked


def replay_merges(extraction: DocumentExtraction) -> dict[str, str]:
    """Rebuild the canonical-id map from the RECORDED decisions.

    No similarity computation and no adjudication: those needed a model at ingest
    time, which is why their outcomes were written down. Replaying them is a
    dictionary walk.
    """
    canonical: dict[str, str] = {}
    for chunk in extraction.chunks:
        for merge in chunk.merges:
            canonical[merge.from_id] = merge.to_id
    return canonical


def apply_canonical(
    extraction: DocumentExtraction, canonical: dict[str, str]
) -> DocumentExtraction:
    """Rewrite every entity and relation endpoint onto its surviving id.

    Relations are remapped too, and a relation whose endpoints collapse onto the
    SAME surviving entity is dropped: it was a self-loop the moment the merge was
    decided, and writing it would add an edge that says an entity relates to
    itself.
    """
    if not canonical:
        return extraction

    def resolve(value: str) -> str:
        current = value
        seen = 0
        while current in canonical and seen <= len(canonical):
            current = canonical[current]
            seen += 1
        return current

    # The survivor's name has to come from the mention that owns the surviving id:
    # a chunk that mentions ONLY the loser would otherwise record the loser's
    # name_norm under the survivor's id, and `verify_identity` would (correctly)
    # refuse the artifact as drifted on the next rebuild.
    owners: dict[str, EntityMention] = {}
    for chunk in extraction.chunks:
        for mention in chunk.entities:
            owners.setdefault(mention.id, mention)

    chunks: list[ChunkExtraction] = []
    for chunk in extraction.chunks:
        entities: dict[str, EntityMention] = {}
        for mention in chunk.entities:
            target = resolve(mention.id)
            if target == mention.id:
                rebased = mention
            elif target in owners:
                rebased = rebase_mention(mention, owners[target])
            else:
                rebased = carry_under_id(mention, target)
            existing = entities.get(target)
            entities[target] = rebased if existing is None else rebase_mention(rebased, existing)

        relations: list[RelationMention] = []
        for relation in chunk.relations:
            subject = resolve(relation.subject_id)
            obj = resolve(relation.object_id)
            if subject == obj:
                # The merge turned this into a self-loop: it was a fact about two
                # entities and is now a fact about one, which says nothing.
                continue
            relations.append(
                RelationMention(
                    id=relation.id,
                    subject_id=subject,
                    predicate=relation.predicate,
                    object_id=obj,
                    chunk_id=relation.chunk_id,
                    confidence=relation.confidence,
                )
            )

        chunks.append(
            ChunkExtraction(
                chunk_id=chunk.chunk_id,
                ordinal=chunk.ordinal,
                entities=tuple(entities.values()),
                relations=tuple(relations),
                merges=chunk.merges,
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


async def rebuild_document(
    objects: ObjectStore,
    store: GraphStore,
    catalog: CypherCatalog,
    *,
    tenant_id: str,
    document_id: str,
    version: int,
    version_id: str,
    title: str = "",
    batch_size: int = 500,
) -> RebuildResult:
    """Rebuild one document version's projection. Zero model calls."""
    extraction = await load_artifact(
        objects, tenant_id=tenant_id, document_id=document_id, version=version
    )
    verify_identity(extraction)
    canonical = replay_merges(extraction)
    resolved = apply_canonical(extraction, canonical)

    batch = build_batch(
        DocumentNode(
            tenant_id=tenant_id,
            document_id=document_id,
            version_id=version_id,
            title=title,
        ),
        resolved,
    )
    written = await write_batch(store, catalog, batch, tenant_id=tenant_id, batch_size=batch_size)

    result = RebuildResult(tenant_id=tenant_id, merges_replayed=len(canonical))
    result.absorb(written)
    return result


async def rebuild_documents(
    objects: ObjectStore,
    store: GraphStore,
    catalog: CypherCatalog,
    *,
    tenant_id: str,
    documents: Sequence[RebuildTarget],
    batch_size: int = 500,
) -> RebuildResult:
    """Rebuild several document versions.

    Sequential rather than concurrent: a rebuild is a maintenance job that runs
    while searches are being served (§21 Phase 2 acceptance), and N parallel
    writers would compete for the same 3 GB heap (§7.3) for no benefit — the job
    is not on anyone's latency budget.

    One document failing does not abort the rest. Each failure is re-raised only
    after the remainder have been attempted, so a single corrupt artifact cannot
    leave a tenant's projection half-rebuilt with no report of which half.
    """
    result = RebuildResult(tenant_id=tenant_id)
    failures: list[str] = []

    for target in documents:
        try:
            one = await rebuild_document(
                objects,
                store,
                catalog,
                tenant_id=tenant_id,
                document_id=target.document_id,
                version=target.version,
                version_id=target.version_id,
                title=target.title,
                batch_size=batch_size,
            )
        except RebuildError as exc:
            # The message is already free of document text (§12.4).
            failures.append(f"{target.document_id}@v{target.version}: {exc}")
            continue
        result.absorb(one.per_document[0] if one.per_document else _empty_write())
        result.merges_replayed += one.merges_replayed

    if failures:
        raise RebuildError(
            f"{len(failures)} of {len(documents)} document(s) could not be rebuilt: "
            + "; ".join(failures[:5])
            + ("…" if len(failures) > 5 else ""),
            partial=result,
        )
    return result


def _empty_write() -> WriteResult:
    return WriteResult()


def recorded_merge_count(extraction: DocumentExtraction) -> int:
    """How many tier-3/tier-4 decisions the artifact carries (§15.5)."""
    return sum(len(chunk.merges) for chunk in extraction.chunks)


def all_merges(extraction: DocumentExtraction) -> tuple[MergeDecision, ...]:
    return tuple(merge for chunk in extraction.chunks for merge in chunk.merges)
