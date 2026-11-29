"""Batched, idempotent Neo4j writers (agent.md §7.2 stage 9, §6.2).

Split in two on purpose:

* `build_batch` is PURE — a `DocumentExtraction` plus the document's Neon identity
  in, a `WriteBatch` of plain dicts out. Every rule about identity, ordering and
  what gets written is testable without a server (§17 rule 1).
* `write_batch` is the only function here that performs I/O. It sends the batch
  through the catalog templates in dependency order, in bounded sub-batches.

Order matters and is not incidental: documents before chunks (`merge_chunks`
MATCHes the Document node), chunks and entities before mentions (which MATCHes
both), both before relates, and the NEXT chain last (it walks nodes that must
already exist). A row whose endpoint does not exist yet is dropped silently by a
MATCH — so every statement's returned count is compared against the rows sent,
and a drop raises instead of leaving a graph that looks complete and is not
(§17 rule 5).

Idempotency comes from MERGE on deterministic ids (`graph/ids.py`), so a retried
job, a `graph_retry` and a `graph_rebuild` all converge on the same projection
instead of duplicating it.
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass, field
from typing import Any

from ingest_graph.domain.coerce import as_float, as_mapping
from ingest_graph.graph.catalog import CypherCatalog, WriteTemplate
from ingest_graph.graph.ids import chunk_node_id, document_node_id
from ingest_graph.graph.models import DocumentExtraction, WriteBatch
from ingest_graph.graph.store import GraphStore

# Bounded so one document cannot produce a single multi-megabyte statement: a
# 50-page PDF yields ~150 chunks and potentially thousands of mentions (§7.2),
# and Neo4j's heap is budgeted at 3 GB shared with every other tenant's writes
# and with concurrent retrieval (§7.3, §21 Phase 2 acceptance).
DEFAULT_WRITE_BATCH = 500


class GraphWriteError(RuntimeError):
    """A write statement accepted fewer rows than it was given."""


@dataclass(frozen=True)
class DocumentNode:
    """The document's identity as Neon knows it.

    Kept out of `extraction.jsonl` on purpose: the artifact lives under a key that
    already encodes tenant/document/version (§4.4), so duplicating that identity
    inside the file would give two sources of truth something to disagree about.
    """

    tenant_id: str
    document_id: str
    version_id: str
    title: str = ""


@dataclass
class WriteResult:
    """Row counts actually written, per statement (§15.5).

    `document_id` is the one non-count field, and it is here because a multi-document
    job (a tenant rebuild) has to know WHICH of its targets succeeded before it
    clears their `graph_pending`. Deliberately not in `as_dict()`, which stays
    counts-only so it can be logged and queued without a second look (§4.6).
    """

    document_id: str = ""
    documents: int = 0
    chunks: int = 0
    next_edges: int = 0
    entities: int = 0
    mentions: int = 0
    relates: int = 0
    skipped_self_relations: int = 0
    per_statement: dict[str, int] = field(default_factory=dict[str, int])

    def as_dict(self) -> dict[str, int]:
        return {
            "documents": self.documents,
            "chunks": self.chunks,
            "nextEdges": self.next_edges,
            "entities": self.entities,
            "mentions": self.mentions,
            "relates": self.relates,
            "skippedSelfRelations": self.skipped_self_relations,
        }


def build_batch(document: DocumentNode, extraction: DocumentExtraction) -> WriteBatch:
    """Turn one document's extraction into Neo4j write rows.

    Entities are deduplicated across chunks here rather than in Cypher: one entity
    is usually mentioned by many chunks of a document, and sending N copies of a
    row to MERGE the same node is wasted work on a shared heap. Aliases from every
    mention are unioned, so an entity's alias set grows with the corpus (§8.1's
    entity linking reads it).

    Self-relations are dropped here rather than in Cypher. `merge_relates` also
    guards against them, but doing it in the pure function keeps the writer's
    "rows sent == rows written" invariant exact, so that check can still catch the
    failure it exists for: a missing endpoint.
    """
    if document.tenant_id != extraction.tenant_id:
        # The caller's authenticated tenant and the artifact's tenant must agree.
        # Silently preferring one would write another tenant's entities into this
        # tenant's projection (§12.3 rule 1).
        raise GraphWriteError("extraction artifact belongs to a different tenant")
    if document.document_id != extraction.document_id:
        raise GraphWriteError("extraction artifact belongs to a different document")

    tenant_id = document.tenant_id
    doc_node = document_node_id(tenant_id, document.document_id)

    batch = WriteBatch(
        document={
            "id": doc_node,
            "document_id": document.document_id,
            "version_id": document.version_id,
            "title": document.title,
            "ordinal_count": len(extraction.chunks),
        }
    )

    # Chunks in ordinal order. `merge_next` sorts again in Cypher, but keeping the
    # rows ordered here means the batch is readable in a test failure and the
    # `ordinal` sequence can be asserted without a server.
    ordered = sorted(extraction.chunks, key=lambda c: (c.ordinal, c.chunk_id))
    entities: dict[str, dict[str, Any]] = {}
    entity_ids: set[str] = set()

    for chunk in ordered:
        chunk_node = chunk_node_id(tenant_id, chunk.chunk_id)
        batch.chunks.append(
            {
                "id": chunk_node,
                "document_node_id": doc_node,
                "document_id": document.document_id,
                "ordinal": chunk.ordinal,
            }
        )

        for entity in chunk.entities:
            entity_ids.add(entity.id)
            existing = entities.get(entity.id)
            if existing is None:
                entities[entity.id] = {
                    "id": entity.id,
                    "type": entity.type,
                    "canonical_name": entity.name,
                    "name_norm": entity.name_norm,
                    "aliases": list(entity.aliases),
                    "description": None,
                }
            else:
                merged = list(existing["aliases"])
                merged.extend(a for a in entity.aliases if a not in merged)
                existing["aliases"] = merged
                if not existing.get("canonical_name"):
                    existing["canonical_name"] = entity.name

            batch.mentions.append(
                {
                    "chunk_id": chunk_node,
                    "entity_id": entity.id,
                    "confidence": entity.confidence,
                }
            )

        for relation in chunk.relations:
            if relation.subject_id == relation.object_id:
                batch.skipped_self_relations += 1
                continue
            # An edge whose endpoint this artifact never mentioned cannot be
            # written: merge_relates MATCHes both entities, and a missing one
            # would drop the row silently. Rejecting it here turns a quiet gap
            # into a countable, loggable fact (§15.5).
            if relation.subject_id not in entity_ids or relation.object_id not in entity_ids:
                batch.skipped_dangling_relations += 1
                continue
            batch.relates.append(
                {
                    "id": relation.id,
                    "subject_id": relation.subject_id,
                    "object_id": relation.object_id,
                    "predicate": relation.predicate,
                    # The chunk that asserted this relation: §6.2 stores one edge
                    # per supporting chunk, so `paths` can return the evidence
                    # rather than an uncitable shape in the graph.
                    #
                    # This is the Chunk NODE id (tenant-prefixed), not the bare
                    # Neon id the artifact records: `queries/paths.cypher` matches
                    # `chunk.id = rel.chunk_id`, and a bare id there would match
                    # nothing — every path would come back with no evidence chunk
                    # and the WHERE would drop it, silently.
                    "chunk_id": (
                        chunk_node_id(tenant_id, relation.chunk_id)
                        if relation.chunk_id
                        else chunk_node
                    ),
                    "document_id": document.document_id,
                    "confidence": relation.confidence,
                }
            )

    batch.entities = list(entities.values())
    return batch


async def write_batch(
    store: GraphStore,
    catalog: CypherCatalog,
    batch: WriteBatch,
    *,
    tenant_id: str,
    batch_size: int = DEFAULT_WRITE_BATCH,
) -> WriteResult:
    """Execute one `WriteBatch` in dependency order, in bounded sub-batches."""
    if batch.is_empty:
        return WriteResult()

    size = max(1, batch_size)
    result = WriteResult(
        document_id=str(batch.document.get("document_id", "")),
        skipped_self_relations=batch.skipped_self_relations,
    )

    result.documents = await _write(
        store, catalog, WriteTemplate.MERGE_DOCUMENT, [batch.document], tenant_id, size
    )
    result.chunks = await _write(
        store, catalog, WriteTemplate.MERGE_CHUNKS, batch.chunks, tenant_id, size
    )
    # Entities before mentions: merge_mentions MATCHes both endpoints.
    result.entities = await _write(
        store, catalog, WriteTemplate.MERGE_ENTITIES, batch.entities, tenant_id, size
    )
    result.mentions = await _write(
        store, catalog, WriteTemplate.MERGE_MENTIONS, batch.mentions, tenant_id, size
    )
    result.relates = await _write(
        store, catalog, WriteTemplate.MERGE_RELATES, batch.relates, tenant_id, size
    )
    # Last: the chain walks chunk nodes that must already exist.
    result.next_edges = await _write(
        store,
        catalog,
        WriteTemplate.MERGE_NEXT,
        [{"id": row["id"], "ordinal": row["ordinal"]} for row in batch.chunks],
        tenant_id,
        size,
        expect_rows=False,
    )
    return result


async def _write(
    store: GraphStore,
    catalog: CypherCatalog,
    template: WriteTemplate,
    rows: Sequence[dict[str, Any]],
    tenant_id: str,
    batch_size: int,
    *,
    expect_rows: bool = True,
) -> int:
    """Send `rows` through one template and verify nothing was dropped.

    `expect_rows=False` is for `merge_next`, whose return value counts EDGES
    (n-1 for n chunks) rather than rows; comparing it to the row count would be a
    false alarm on every document.
    """
    if not rows:
        return 0

    cypher = catalog.get(template.value).cypher
    written = 0
    for start in range(0, len(rows), batch_size):
        part = list(rows[start : start + batch_size])
        result = await store.execute(cypher, {"tenant_id": tenant_id, "rows": part})
        written += _rows_written(result)
        if expect_rows and written < len(part):
            # The statement's own count disagrees with what we sent: an endpoint
            # did not exist, so a MATCH dropped the row. Continuing would leave a
            # graph missing edges with no error anywhere (§17 rule 5).
            raise GraphWriteError(
                f"{template.value}: wrote {written} of {len(part)} rows "
                "(an endpoint node was missing)"
            )
    return written


def _rows_written(result: Sequence[dict[str, Any]]) -> int:
    """Read the `written` count a template returns."""
    if not result:
        return 0
    return int(as_float(as_mapping(result[0]).get("written"), default=0.0))


def dedupe_rows(rows: Sequence[dict[str, Any]], key: str) -> list[dict[str, Any]]:
    """Drop duplicate rows by one field, keeping the first.

    Used by the rebuild path, where several documents' artifacts can assert the
    same entity or the same relation id. MERGE would make the duplicates harmless,
    but sending them costs heap on a 3 GB budget (§7.3) for no benefit — and a
    rebuild is the one operation that touches every document at once.
    """
    seen: set[Any] = set()
    out: list[dict[str, Any]] = []
    for row in rows:
        value = row.get(key)
        if value in seen:
            continue
        seen.add(value)
        out.append(row)
    return out
