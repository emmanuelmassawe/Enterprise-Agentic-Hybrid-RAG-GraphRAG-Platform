"""Graph extraction records (agent.md §6.2, §7.2 stages 7-9, §4.4 rule 1).

`extraction.jsonl` is the artifact that makes Neo4j a *projection*: one JSON
object per line, one line per chunk, holding everything needed to rebuild the
graph with **zero model calls**. That constraint shapes this module more than
anything else — every derived decision that needed inference (entity identity,
merges) is recorded here rather than recomputed on replay.

These are plain frozen dataclasses, not Pydantic models: they live in the domain
layer, which performs no I/O and imports no framework (§18). Serialization is
explicit (`to_json_line` / `from_json_object`) so the on-disk shape is pinned by
a test rather than implied by a library's defaults.
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from typing import Any

from ingest_graph.domain.coerce import (
    as_float,
    as_int,
    as_list,
    as_mapping,
    as_str,
    try_mapping,
)

# Bumped when the on-disk shape changes. A rebuild that meets an unknown version
# must fail loudly: silently misreading an old artifact would write a graph that
# looks fine and answers wrongly (§17 rule 5).
EXTRACTION_VERSION = 1


@dataclass(frozen=True)
class EntityMention:
    """One entity as extracted from one chunk, already resolved to an id.

    `id` is `uuid5(tenant, type, name_norm)` (see `graph.ids`). It is recorded
    even though it is recomputable, because a future change to normalization
    would otherwise fork an entity's identity during a rebuild — and the rebuild
    is supposed to reproduce the graph, not redesign it. `rebuild` recomputes and
    compares, so drift is caught instead of absorbed.
    """

    id: str
    type: str
    name: str
    name_norm: str
    confidence: float = 1.0
    aliases: tuple[str, ...] = ()

    def to_json(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "type": self.type,
            "name": self.name,
            "nameNorm": self.name_norm,
            "confidence": round(self.confidence, 4),
            "aliases": list(self.aliases),
        }


@dataclass(frozen=True)
class RelationMention:
    """One `RELATES` edge: subject → object, asserted by one chunk (§6.2).

    §6.2 stores ONE edge per supporting chunk, so `chunk_id` is part of the edge
    identity rather than a property of it. That is what lets `delete-document`
    remove exactly the assertions a document made, and what lets confidence
    accumulate across a corpus instead of being overwritten by the last writer.
    """

    id: str
    subject_id: str
    predicate: str
    object_id: str
    chunk_id: str
    confidence: float = 1.0

    def to_json(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "subjectId": self.subject_id,
            "predicate": self.predicate,
            "objectId": self.object_id,
            "chunkId": self.chunk_id,
            "confidence": round(self.confidence, 4),
        }


@dataclass(frozen=True)
class MergeDecision:
    """A recorded entity merge (§7.2 stage 8).

    Only the tiers that needed a model — embedding similarity and LLM
    adjudication — are recorded. Exact and alias merges are deterministic
    functions of `name_norm`, so replaying them needs no record.

    `reason` is a label, never extracted text: this ends up in logs (§12.4).
    """

    from_id: str
    to_id: str
    reason: str  # "embedding" | "adjudicated"
    score: float = 0.0

    def to_json(self) -> dict[str, Any]:
        return {
            "fromId": self.from_id,
            "toId": self.to_id,
            "reason": self.reason,
            "score": round(self.score, 4),
        }


@dataclass(frozen=True)
class ChunkExtraction:
    """One line of `extraction.jsonl`: everything one chunk contributed."""

    chunk_id: str
    ordinal: int
    entities: tuple[EntityMention, ...] = ()
    relations: tuple[RelationMention, ...] = ()
    merges: tuple[MergeDecision, ...] = ()
    model: str = ""
    extracted_at: str = ""
    # Counters, not content: what the extractor rejected and why. Kept so a
    # rebuild can report "this document produced 40 mentions, 12 dropped as
    # off-ontology" without re-reading the document (§15.5).
    dropped_off_ontology: int = 0
    dropped_unknown_predicate: int = 0

    def to_json(self) -> dict[str, Any]:
        return {
            "v": EXTRACTION_VERSION,
            "chunkId": self.chunk_id,
            "ordinal": self.ordinal,
            "entities": [e.to_json() for e in self.entities],
            "relations": [r.to_json() for r in self.relations],
            "merges": [m.to_json() for m in self.merges],
            "model": self.model,
            "extractedAt": self.extracted_at,
            "droppedOffOntology": self.dropped_off_ontology,
            "droppedUnknownPredicate": self.dropped_unknown_predicate,
        }


@dataclass(frozen=True)
class DocumentExtraction:
    """The whole artifact for one document version.

    `version` and `document_id` are not stored inside the file: they are in the
    R2 key (`tenants/{tenant}/documents/{doc}/v{n}/extraction.jsonl`, §4.4), and
    duplicating them would create two sources of truth that can disagree.
    """

    tenant_id: str
    document_id: str
    version: int
    chunks: tuple[ChunkExtraction, ...] = ()
    # Recorded so a rebuild can refuse to replay an artifact produced by a
    # different ontology than the tenant currently uses, rather than quietly
    # writing entities the tenant's schema no longer admits.
    ontology_types: tuple[str, ...] = ()
    ontology_predicates: tuple[str, ...] = ()

    @property
    def entity_count(self) -> int:
        return sum(len(c.entities) for c in self.chunks)

    @property
    def relation_count(self) -> int:
        return sum(len(c.relations) for c in self.chunks)

    def to_json_lines(self) -> str:
        """Serialize as JSON Lines — one object per line, newline-terminated."""
        return "".join(_dumps(chunk.to_json()) + "\n" for chunk in self.chunks)


def parse_extraction_lines(
    text: str,
    *,
    tenant_id: str,
    document_id: str,
    version: int,
    ontology_types: tuple[str, ...] = (),
    ontology_predicates: tuple[str, ...] = (),
) -> DocumentExtraction:
    """Parse `extraction.jsonl` back into a `DocumentExtraction`.

    Malformed lines are collected and raised together rather than skipped: a
    rebuild that quietly drops a line produces a graph missing entities, and the
    only symptom is worse retrieval months later (§17 rule 5: fail fast).
    """
    chunks: list[ChunkExtraction] = []
    problems: list[str] = []

    for lineno, raw in enumerate(text.splitlines(), start=1):
        line = raw.strip()
        if not line:
            # A trailing newline is normal; so is a blank line from a partial
            # write. Neither carries data.
            continue
        try:
            payload = _loads(line)
        except ValueError as exc:
            problems.append(f"line {lineno}: not JSON ({type(exc).__name__})")
            continue
        version_seen = as_int(payload.get("v"), default=0)
        if version_seen != EXTRACTION_VERSION:
            problems.append(f"line {lineno}: unsupported extraction version {version_seen}")
            continue
        try:
            chunks.append(_chunk_from(payload))
        except ValueError as exc:
            problems.append(f"line {lineno}: {exc}")

    if problems:
        # Line numbers and reasons only — never the line content, which is
        # derived from document text (§12.4).
        raise ExtractionArtifactError(
            f"{len(problems)} malformed line(s) in extraction.jsonl: "
            + "; ".join(problems[:5])
            + ("…" if len(problems) > 5 else "")
        )

    return DocumentExtraction(
        tenant_id=tenant_id,
        document_id=document_id,
        version=version,
        chunks=tuple(chunks),
        ontology_types=ontology_types,
        ontology_predicates=ontology_predicates,
    )


class ExtractionArtifactError(RuntimeError):
    """`extraction.jsonl` is missing, unreadable, or not what we wrote."""


def _chunk_from(payload: dict[str, Any]) -> ChunkExtraction:
    chunk_id = as_str(payload.get("chunkId"))
    if not chunk_id:
        raise ValueError("missing chunkId")
    entities = tuple(_entity_from(item) for item in as_list(payload.get("entities")))
    relations = tuple(_relation_from(item) for item in as_list(payload.get("relations")))
    merges = tuple(_merge_from(item) for item in as_list(payload.get("merges")))
    return ChunkExtraction(
        chunk_id=chunk_id,
        ordinal=as_int(payload.get("ordinal"), default=0),
        entities=entities,
        relations=relations,
        merges=merges,
        model=as_str(payload.get("model")),
        extracted_at=as_str(payload.get("extractedAt")),
        dropped_off_ontology=as_int(payload.get("droppedOffOntology"), default=0),
        dropped_unknown_predicate=as_int(payload.get("droppedUnknownPredicate"), default=0),
    )


def _entity_from(value: object) -> EntityMention:
    payload = as_mapping(value)
    entity_id = as_str(payload.get("id"))
    name_norm = as_str(payload.get("nameNorm"))
    if not entity_id or not name_norm:
        raise ValueError("entity missing id or nameNorm")
    return EntityMention(
        id=entity_id,
        type=as_str(payload.get("type")),
        name=as_str(payload.get("name")) or name_norm,
        name_norm=name_norm,
        confidence=as_float(payload.get("confidence"), default=1.0),
        aliases=tuple(as_str(a) for a in as_list(payload.get("aliases")) if as_str(a)),
    )


def _relation_from(value: object) -> RelationMention:
    payload = as_mapping(value)
    subject = as_str(payload.get("subjectId"))
    predicate = as_str(payload.get("predicate"))
    obj = as_str(payload.get("objectId"))
    if not subject or not predicate or not obj:
        raise ValueError("relation missing subjectId, predicate or objectId")
    return RelationMention(
        id=as_str(payload.get("id")),
        subject_id=subject,
        predicate=predicate,
        object_id=obj,
        chunk_id=as_str(payload.get("chunkId")),
        confidence=as_float(payload.get("confidence"), default=1.0),
    )


def _merge_from(value: object) -> MergeDecision:
    payload = as_mapping(value)
    from_id = as_str(payload.get("fromId"))
    to_id = as_str(payload.get("toId"))
    if not from_id or not to_id:
        raise ValueError("merge missing fromId or toId")
    return MergeDecision(
        from_id=from_id,
        to_id=to_id,
        reason=as_str(payload.get("reason")) or "embedding",
        score=as_float(payload.get("score"), default=0.0),
    )


def _dumps(value: dict[str, Any]) -> str:
    # sort_keys + fixed separators keep the artifact byte-stable, so a rebuild
    # writes identical bytes and an R2 checksum comparison can detect a REAL
    # change rather than a key-order change (§4.4).
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def _loads(line: str) -> dict[str, Any]:
    # `try_mapping` rather than `isinstance(value, dict)`: narrowing `Any` by hand
    # hands the caller a `dict[Unknown, Unknown]` and every downstream access
    # becomes unknown (§17 rule 1, and the reason domain/coerce.py exists).
    payload = try_mapping(json.loads(line))
    if payload is None:
        raise ValueError("line is not a JSON object")
    return payload


@dataclass
class ExtractionStats:
    """Aggregate counters for one extraction run — safe to log and queue (§4.6)."""

    chunks: int = 0
    entities: int = 0
    relations: int = 0
    merges: int = 0
    dropped_off_ontology: int = 0
    dropped_unknown_predicate: int = 0
    adjudications: int = 0
    llm_calls: int = 0

    def as_dict(self) -> dict[str, int]:
        return {
            "chunks": self.chunks,
            "entities": self.entities,
            "relations": self.relations,
            "merges": self.merges,
            "droppedOffOntology": self.dropped_off_ontology,
            "droppedUnknownPredicate": self.dropped_unknown_predicate,
            "adjudications": self.adjudications,
            "llmCalls": self.llm_calls,
        }


@dataclass
class WriteBatch:
    """The rows the Neo4j writers consume (§7.2 stage 9).

    Built from a `DocumentExtraction` by `graph.writers`; kept separate so the
    writer's Cypher can be tested against plain data with no artifact parsing.
    """

    document: dict[str, Any] = field(default_factory=dict[str, Any])
    chunks: list[dict[str, Any]] = field(default_factory=list[dict[str, Any]])
    entities: list[dict[str, Any]] = field(default_factory=list[dict[str, Any]])
    mentions: list[dict[str, Any]] = field(default_factory=list[dict[str, Any]])
    relates: list[dict[str, Any]] = field(default_factory=list[dict[str, Any]])
    # Rows deliberately NOT sent, counted so the decision is visible in §15.5
    # rather than invisible. A relation from an entity to itself carries no
    # information; one whose endpoint this document never mentioned cannot be
    # written at all (merge_relates MATCHes both, so it would be dropped silently
    # server-side — counting it here makes the gap a fact instead of a mystery).
    skipped_self_relations: int = 0
    skipped_dangling_relations: int = 0

    @property
    def is_empty(self) -> bool:
        return not (self.document or self.chunks or self.entities or self.mentions or self.relates)
