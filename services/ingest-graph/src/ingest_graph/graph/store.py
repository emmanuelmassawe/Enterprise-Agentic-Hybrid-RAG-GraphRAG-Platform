"""The Neo4j store port and query execution (agent.md §18, §4.4 rule 2).

One narrow port — `execute(cypher, params) -> rows` — sits between everything in
this package and the driver. That has three consequences the spec asks for:

* the domain (writers, retrieval, rebuild) is testable with an in-memory fake and
  no server (§17 rule 1);
* no module outside `adapters/neo4j_store.py` can reach the Bolt driver, so
  "Python services are the only Neo4j clients" stays a property of the code and
  not just of the network layout (§4.4 rule 2);
* Cypher text and its parameters travel separately all the way down, which is what
  makes injection structurally impossible rather than a review habit (§12.3 rule 3).
"""

from __future__ import annotations

from typing import Any, Protocol

from ingest_graph.domain.coerce import as_float, as_list, as_mapping, as_str
from ingest_graph.graph.catalog import CypherCatalog, GraphTemplate
from ingest_graph.graph.ids import neon_chunk_id


class GraphStore(Protocol):
    """A tenant-agnostic executor. Tenant scoping lives in the parameters."""

    async def execute(self, cypher: str, params: dict[str, Any]) -> list[dict[str, Any]]:
        """Run one statement and return its rows as plain dicts.

        Implementations must NOT interpolate `params` into `cypher`; they pass
        both to the driver, which binds them server-side.
        """
        ...

    async def close(self) -> None: ...


class GraphUnavailableError(RuntimeError):
    """Neo4j could not be reached or refused the query.

    Mapped to `graph_unavailable` (§7.4) by the caller. The message carries a
    driver-level reason only — never the Cypher text or its parameters, which are
    derived from document content (§12.4).
    """


class RetrievalResult:
    """What `graph-api` returns: chunk ids, scores, evidence ids. Never text."""

    __slots__ = ("chunk_ids", "evidence_ids", "scores")

    def __init__(
        self,
        chunk_ids: list[str],
        scores: dict[str, float],
        evidence_ids: list[str],
    ) -> None:
        self.chunk_ids = chunk_ids
        self.scores = scores
        self.evidence_ids = evidence_ids

    def as_response(self) -> dict[str, Any]:
        return {
            "chunk_ids": self.chunk_ids,
            "scores": self.scores,
            "evidence_ids": self.evidence_ids,
        }


async def retrieve(
    store: GraphStore,
    catalog: CypherCatalog,
    *,
    tenant_id: str,
    entity_ids: list[str],
    strategy: str,
    hops: int,
    limit: int,
) -> RetrievalResult:
    """Run one catalog template and shape its rows into the wire response.

    `strategy` is resolved through the catalog, so an unknown name raises
    `CatalogError` before any Cypher exists to run. There is no fallback to a
    default template: silently answering a different question than the one asked
    is worse than an error the caller can degrade around (§15.3 step 1).

    Rows are coerced defensively. A malformed row is skipped rather than raised:
    the graph channel is optional by design, and one bad row must not cost the
    whole channel — but the chunk ids that DO parse are still returned, so a
    partially corrupt projection degrades in quality, not in availability.
    """
    template = catalog.get(strategy)
    params: dict[str, Any] = {
        "tenant_id": tenant_id,
        "entity_ids": list(entity_ids),
        "hops": max(1, min(4, int(hops))),
        "limit": max(1, min(100, int(limit))),
    }
    rows = await store.execute(template.cypher, params)

    chunk_ids: list[str] = []
    scores: dict[str, float] = {}
    evidence: list[str] = []
    seen_evidence: set[str] = set()

    for row in rows:
        record = as_mapping(row)
        node_id = as_str(record.get("id"))
        if not node_id:
            continue
        # The wire contract is Neon's `chunks.id`, not the graph's tenant-prefixed
        # node id: the api Worker fuses these with vector/BM25 hits and hydrates
        # them from Neon, both of which key on the bare uuid (§8.3, §8.6).
        chunk_id = neon_chunk_id(tenant_id, node_id)
        if not chunk_id:
            continue
        chunk_ids.append(chunk_id)
        score = as_float(record.get("score"), default=0.0)
        # A NaN score would make RRF's ordering arbitrary rather than merely
        # wrong, so it is coerced to 0 — the same choice the api-side client
        # makes, so both ends agree on what "no signal" means (§8.3).
        scores[chunk_id] = score if score == score else 0.0
        for item in as_list(record.get("evidence")):
            evidence_id = as_str(item)
            if evidence_id and evidence_id not in seen_evidence:
                seen_evidence.add(evidence_id)
                evidence.append(evidence_id)

    return RetrievalResult(chunk_ids=chunk_ids, scores=scores, evidence_ids=evidence)


async def delete_document(
    store: GraphStore,
    catalog: CypherCatalog,
    *,
    tenant_id: str,
    document_id: str,
) -> dict[str, int]:
    """Remove a document's projection and GC the entities it orphaned (§6.2).

    Two statements, in order. The GC needs the set of entities the delete touched,
    which only this caller knows, so it is a separate template rather than a
    clause bolted onto the delete.
    """
    delete_rows = await store.execute(
        catalog.get("delete_document").cypher,
        {"tenant_id": tenant_id, "document_id": document_id},
    )
    counts = as_mapping(delete_rows[0] if delete_rows else {})

    # Scoped to the entities this delete actually touched. An empty list would
    # sweep the whole tenant — a maintenance job, not something a per-document
    # delete should trigger while searches are in flight (§21 Phase 2 acceptance:
    # concurrent ingestion keeps retrieval inside its latency budget).
    touched = [as_str(e) for e in as_list(counts.get("touched_entities")) if as_str(e)]
    gc_rows = await store.execute(
        catalog.get("gc_orphan_entities").cypher,
        {"tenant_id": tenant_id, "entity_ids": touched},
    )
    gc = as_mapping(gc_rows[0] if gc_rows else {})

    return {
        "chunks_deleted": int(as_float(counts.get("chunks_deleted"), default=0.0)),
        "relates_deleted": int(as_float(counts.get("relates_deleted"), default=0.0)),
        "mentions_deleted": int(as_float(counts.get("mentions_deleted"), default=0.0)),
        "entities_collected": int(as_float(gc.get("collected"), default=0.0)),
    }


def template_names(catalog: CypherCatalog) -> tuple[str, ...]:
    """The catalog's own view of what it can serve — used by /readyz and tests."""
    return tuple(t.value for t in GraphTemplate if t.value in catalog.names)
