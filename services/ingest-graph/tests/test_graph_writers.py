# pyright: basic
"""Graph writers (agent.md §7.2 stage 9, §6.2).

`build_batch` is pure, so most of what matters — deterministic identity, ordinal
ordering, deduplication, what gets refused — is asserted here without a server.
The write ordering and the dropped-row detection need a store, and use the fake.
"""

from __future__ import annotations

from pathlib import Path

import pytest
from fakes import FakeGraphStore

from ingest_graph.graph.catalog import WriteTemplate, load_catalog
from ingest_graph.graph.ids import chunk_node_id, document_node_id, entity_id, relation_id
from ingest_graph.graph.models import (
    ChunkExtraction,
    DocumentExtraction,
    EntityMention,
    RelationMention,
)
from ingest_graph.graph.writers import (
    DEFAULT_WRITE_BATCH,
    DocumentNode,
    GraphWriteError,
    build_batch,
    dedupe_rows,
    write_batch,
)

REPO_GRAPH = Path(__file__).resolve().parents[3] / "graph"

TENANT = "11111111-2222-4333-8444-555555555555"
DOCUMENT = "aaaaaaaa-0000-4000-8000-000000000001"
VERSION = "aaaaaaaa-0000-4000-8000-0000000000a1"


def writes():
    return load_catalog(REPO_GRAPH / "writes", WriteTemplate, schema=REPO_GRAPH / "schema.cypher")


def document_node() -> DocumentNode:
    return DocumentNode(
        tenant_id=TENANT, document_id=DOCUMENT, version_id=VERSION, title="Refund policy"
    )


def mention(
    name: str, entity_type: str = "Concept", confidence: float = 0.9, aliases=()
) -> EntityMention:
    from ingest_graph.graph.ids import normalize_name

    name_norm = normalize_name(name)
    return EntityMention(
        id=entity_id(TENANT, entity_type, name_norm),
        type=entity_type,
        name=name,
        name_norm=name_norm,
        confidence=confidence,
        aliases=tuple(aliases),
    )


def extraction(chunks: list[ChunkExtraction]) -> DocumentExtraction:
    return DocumentExtraction(
        tenant_id=TENANT, document_id=DOCUMENT, version=1, chunks=tuple(chunks)
    )


# ---------------------------------------------------------------------------
# build_batch: identity and ordering
# ---------------------------------------------------------------------------


def test_ids_are_the_deterministic_uuid5_form() -> None:
    """§6.2: identity is a pure function of the natural key, so a rebuild lands on
    the same nodes instead of forking them."""
    chunk = ChunkExtraction(
        chunk_id="chunk-1",
        ordinal=0,
        entities=(mention("ACME Corp", "Organization", aliases=("ACME",)),),
    )
    batch = build_batch(document_node(), extraction([chunk]))

    entity = batch.entities[0]
    assert entity["id"] == entity_id(TENANT, "Organization", "acme corp")
    assert batch.chunks[0]["id"] == chunk_node_id(TENANT, "chunk-1")
    assert batch.document["id"] == document_node_id(TENANT, DOCUMENT)
    # Recomputing gives the same answer — that is the whole property.
    assert build_batch(document_node(), extraction([chunk])).entities == batch.entities


def test_document_metadata_is_taken_from_the_caller_not_the_artifact() -> None:
    chunk = ChunkExtraction(chunk_id="c1", ordinal=0)
    batch = build_batch(document_node(), extraction([chunk]))
    assert batch.document == {
        "id": document_node_id(TENANT, DOCUMENT),
        "document_id": DOCUMENT,
        "version_id": VERSION,
        "title": "Refund policy",
        "ordinal_count": 1,
    }


def test_chunks_are_ordered_by_ordinal_even_when_the_artifact_is_not() -> None:
    """merge_next builds the reading-order chain from row order, so this sort is
    load-bearing rather than cosmetic."""
    chunks = [
        ChunkExtraction(chunk_id="c3", ordinal=2),
        ChunkExtraction(chunk_id="c1", ordinal=0),
        ChunkExtraction(chunk_id="c2", ordinal=1),
    ]
    batch = build_batch(document_node(), extraction(chunks))
    assert [row["ordinal"] for row in batch.chunks] == [0, 1, 2]
    assert [row["id"] for row in batch.chunks] == [
        chunk_node_id(TENANT, "c1"),
        chunk_node_id(TENANT, "c2"),
        chunk_node_id(TENANT, "c3"),
    ]


def test_an_entity_mentioned_by_several_chunks_is_written_once() -> None:
    """One node, many MENTIONS: deduping here saves the shared heap the work."""
    acme = mention("ACME Corp", "Organization")
    chunks = [
        ChunkExtraction(chunk_id="c1", ordinal=0, entities=(acme,)),
        ChunkExtraction(chunk_id="c2", ordinal=1, entities=(acme,)),
    ]
    batch = build_batch(document_node(), extraction(chunks))
    assert len(batch.entities) == 1
    # ...but each chunk still gets its own MENTIONS edge (§6.2: one edge per
    # supporting chunk is what makes a fact citable to a specific passage).
    assert len(batch.mentions) == 2
    assert {m["chunk_id"] for m in batch.mentions} == {
        chunk_node_id(TENANT, "c1"),
        chunk_node_id(TENANT, "c2"),
    }


def test_aliases_are_unioned_across_mentions() -> None:
    """An alias learned from chunk 1 survives chunk 2 (§8.1 reads aliases)."""
    first = mention("ACME Corp", "Organization", aliases=("ACME",))
    second = mention("ACME Corp", "Organization", aliases=("Acme Ltd", "ACME"))
    chunks = [
        ChunkExtraction(chunk_id="c1", ordinal=0, entities=(first,)),
        ChunkExtraction(chunk_id="c2", ordinal=1, entities=(second,)),
    ]
    batch = build_batch(document_node(), extraction(chunks))
    assert batch.entities[0]["aliases"] == ["ACME", "Acme Ltd"]


def test_canonical_name_keeps_the_model_own_wording() -> None:
    """Casefolded names would make every citation read like a search query."""
    chunk = ChunkExtraction(chunk_id="c1", ordinal=0, entities=(mention("ACME Corp"),))
    batch = build_batch(document_node(), extraction([chunk]))
    assert batch.entities[0]["canonical_name"] == "ACME Corp"
    assert batch.entities[0]["name_norm"] == "acme corp"


def test_relations_carry_the_asserting_chunk() -> None:
    """§6.2: one RELATES per supporting chunk, so `paths` can return evidence."""
    acme = mention("ACME Corp", "Organization")
    refund = mention("Refund policy", "Policy")
    relation = RelationMention(
        id=relation_id(TENANT, acme.id, "produces", refund.id, "c1"),
        subject_id=acme.id,
        predicate="produces",
        object_id=refund.id,
        chunk_id="c1",
        confidence=0.8,
    )
    chunk = ChunkExtraction(
        chunk_id="c1", ordinal=0, entities=(acme, refund), relations=(relation,)
    )
    batch = build_batch(document_node(), extraction([chunk]))

    assert len(batch.relates) == 1
    row = batch.relates[0]
    assert row["subject_id"] == acme.id
    assert row["object_id"] == refund.id
    assert row["document_id"] == DOCUMENT
    # The edge names the chunk that asserted it, in the graph NODE id form:
    # `queries/paths.cypher` matches `chunk.id = rel.chunk_id`, so a bare Neon id
    # here would match nothing and every path would come back without evidence.
    assert row["chunk_id"] == f"{TENANT}:c1"
    # Which is exactly the id the same batch gave the Chunk node. Asserting the
    # pair rather than the literal is what keeps the two from drifting apart.
    assert row["chunk_id"] in {c["id"] for c in batch.chunks}


def test_a_relation_from_an_entity_to_itself_is_refused_and_counted() -> None:
    acme = mention("ACME Corp", "Organization")
    relation = RelationMention(
        id="rel-1",
        subject_id=acme.id,
        predicate="part_of",
        object_id=acme.id,
        chunk_id="c1",
    )
    chunk = ChunkExtraction(chunk_id="c1", ordinal=0, entities=(acme,), relations=(relation,))
    batch = build_batch(document_node(), extraction([chunk]))
    assert batch.relates == []
    assert batch.skipped_self_relations == 1


def test_a_relation_to_an_unmentioned_entity_is_refused_and_counted() -> None:
    """merge_relates MATCHes both endpoints, so such a row would be dropped
    server-side with no error anywhere. Counting it here makes the gap visible."""
    acme = mention("ACME Corp", "Organization")
    relation = RelationMention(
        id="rel-1",
        subject_id=acme.id,
        predicate="part_of",
        object_id=entity_id(TENANT, "Organization", "some other company"),
        chunk_id="c1",
    )
    chunk = ChunkExtraction(chunk_id="c1", ordinal=0, entities=(acme,), relations=(relation,))
    batch = build_batch(document_node(), extraction([chunk]))
    assert batch.relates == []
    assert batch.skipped_dangling_relations == 1


def test_an_artifact_from_another_tenant_is_refused() -> None:
    """§12.3 rule 1: the caller's authenticated tenant wins, and a disagreement is
    an error rather than a silent preference."""
    other = DocumentExtraction(
        tenant_id="bbbbbbbb-0000-4000-8000-000000000002",
        document_id=DOCUMENT,
        version=1,
        chunks=(ChunkExtraction(chunk_id="c1", ordinal=0),),
    )
    with pytest.raises(GraphWriteError, match="different tenant"):
        build_batch(document_node(), other)


def test_an_artifact_for_another_document_is_refused() -> None:
    other = DocumentExtraction(
        tenant_id=TENANT,
        document_id="cccccccc-0000-4000-8000-000000000003",
        version=1,
        chunks=(ChunkExtraction(chunk_id="c1", ordinal=0),),
    )
    with pytest.raises(GraphWriteError, match="different document"):
        build_batch(document_node(), other)


def test_an_empty_extraction_still_writes_the_document_and_its_chunks() -> None:
    """A document with no entities is still in the graph, so delete-document can
    find it and a later re-extraction has somewhere to attach."""
    chunk = ChunkExtraction(chunk_id="c1", ordinal=0)
    batch = build_batch(document_node(), extraction([chunk]))
    assert batch.entities == []
    assert batch.mentions == []
    assert len(batch.chunks) == 1
    assert not batch.is_empty


# ---------------------------------------------------------------------------
# write_batch: ordering, batching, and the dropped-row check
# ---------------------------------------------------------------------------


def sample_batch():
    acme = mention("ACME Corp", "Organization")
    refund = mention("Refund policy", "Policy")
    relation = RelationMention(
        id=relation_id(TENANT, acme.id, "produces", refund.id, "c1"),
        subject_id=acme.id,
        predicate="produces",
        object_id=refund.id,
        chunk_id="c1",
    )
    chunks = [
        ChunkExtraction(chunk_id="c1", ordinal=0, entities=(acme, refund), relations=(relation,)),
        ChunkExtraction(chunk_id="c2", ordinal=1, entities=(acme,)),
    ]
    return build_batch(document_node(), extraction(chunks))


async def test_statements_run_in_dependency_order() -> None:
    store = FakeGraphStore()
    result = await write_batch(store, writes(), sample_batch(), tenant_id=TENANT)

    order = []
    for cypher, _params in store.calls:
        for template in WriteTemplate:
            if cypher == writes().get(template.value).cypher:
                order.append(template.value)
                break
    # Documents before chunks (merge_chunks MATCHes the Document), entities
    # before mentions (which MATCH both), and the NEXT chain last because it walks
    # chunk nodes that must already exist.
    assert order == [
        "merge_document",
        "merge_chunks",
        "merge_entities",
        "merge_mentions",
        "merge_relates",
        "merge_next",
    ]
    assert result.as_dict()["chunks"] == 2
    assert result.as_dict()["entities"] == 2
    assert result.as_dict()["mentions"] == 3
    assert result.as_dict()["relates"] == 1


async def test_every_statement_is_scoped_to_one_tenant() -> None:
    store = FakeGraphStore()
    await write_batch(store, writes(), sample_batch(), tenant_id=TENANT)
    assert store.calls, "expected writes"
    for _cypher, params in store.calls:
        assert params["tenant_id"] == TENANT


async def test_rows_never_become_cypher_text() -> None:
    """§12.3 rule 3, checked from the writer's side: the statement sent is the
    catalog's text, byte for byte, and the data travels in params."""
    store = FakeGraphStore()
    batch = sample_batch()
    await write_batch(store, writes(), batch, tenant_id=TENANT)
    catalog = writes()
    for cypher, params in store.calls:
        assert cypher in {catalog.get(t.value).cypher for t in WriteTemplate}
        for row in params.get("rows", []):
            for value in row.values():
                if isinstance(value, str) and len(value) > 8:
                    assert value not in cypher


async def test_an_empty_batch_sends_nothing() -> None:
    from ingest_graph.graph.models import WriteBatch

    store = FakeGraphStore()
    result = await write_batch(store, writes(), WriteBatch(), tenant_id=TENANT)
    assert store.calls == []
    assert result.as_dict() == {
        "documents": 0,
        "chunks": 0,
        "nextEdges": 0,
        "entities": 0,
        "mentions": 0,
        "relates": 0,
        "skippedSelfRelations": 0,
    }


async def test_large_batches_are_split() -> None:
    """One document must not become a single multi-megabyte statement (§7.3)."""
    chunks = [
        ChunkExtraction(chunk_id=f"c{i}", ordinal=i, entities=(mention(f"Entity {i}"),))
        for i in range(DEFAULT_WRITE_BATCH + 5)
    ]
    batch = build_batch(document_node(), extraction(chunks))
    store = FakeGraphStore()
    result = await write_batch(store, writes(), batch, tenant_id=TENANT, batch_size=100)

    mention_calls = [
        params["rows"]
        for cypher, params in store.calls
        if cypher == writes().get("merge_mentions").cypher
    ]
    assert len(mention_calls) > 1
    assert all(len(part) <= 100 for part in mention_calls)
    assert result.mentions == len(chunks)


async def test_a_dropped_row_is_an_error_not_a_quiet_gap() -> None:
    """Neo4j's MATCH silently skips a row whose endpoint is missing; the writer
    compares the returned count and refuses to continue (§17 rule 5)."""
    batch = sample_batch()
    # Everything accepts its rows except merge_mentions, which drops one.
    store = FakeGraphStore()
    original = store.execute

    async def flaky(cypher: str, params: dict):
        await original(cypher, params)
        if cypher == writes().get("merge_mentions").cypher:
            sent = params["rows"]
            return [{"written": len(sent) - 1}]
        return [{"written": len(params.get("rows", []))}]

    store.execute = flaky  # type: ignore[method-assign]
    with pytest.raises(GraphWriteError, match="merge_mentions"):
        await write_batch(store, writes(), batch, tenant_id=TENANT)


async def test_merge_next_is_not_held_to_the_row_count() -> None:
    """n chunks produce n-1 NEXT edges, so this statement's count is edges, not
    rows; treating it like the others would fail on every document."""
    chunks = [ChunkExtraction(chunk_id=f"c{i}", ordinal=i) for i in range(3)]
    batch = build_batch(document_node(), extraction(chunks))
    store = FakeGraphStore()

    async def realistic(cypher: str, params: dict):
        if cypher == writes().get("merge_next").cypher:
            return [{"written": max(0, len(params["rows"]) - 1)}]
        return [{"written": len(params.get("rows", []))}]

    store.execute = realistic  # type: ignore[method-assign]
    result = await write_batch(store, writes(), batch, tenant_id=TENANT)
    assert result.next_edges == 2
    assert result.chunks == 3


def test_dedupe_rows_keeps_the_first_occurrence() -> None:
    rows = [{"id": "a", "n": 1}, {"id": "b", "n": 2}, {"id": "a", "n": 3}]
    assert dedupe_rows(rows, "id") == [{"id": "a", "n": 1}, {"id": "b", "n": 2}]
