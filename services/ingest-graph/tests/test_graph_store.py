# pyright: basic
"""The graph store seam (agent.md §8.1, §6.2, §12.4).

`graph/store.py` is where a Cypher row becomes a wire response, so this is where
the two contracts that are easy to break silently get pinned:

* the ids that leave the service are Neon's `chunks.id`, not the graph's
  tenant-prefixed node ids — the api Worker fuses graph hits with vector and BM25
  hits BY CHUNK ID (§8.3) and hydrates them from Neon (§8.6);
* nothing that leaves carries document text or Cypher (§12.4).
"""

from __future__ import annotations

from pathlib import Path
from typing import Any, cast

import pytest
from fakes import FakeGraphStore

from ingest_graph.graph.catalog import CatalogError, GraphTemplate, WriteTemplate, load_catalog
from ingest_graph.graph.store import (
    GraphUnavailableError,
    delete_document,
    retrieve,
    template_names,
)

REPO_GRAPH = Path(__file__).resolve().parents[3] / "graph"
TENANT = "11111111-2222-4333-8444-555555555555"
OTHER = "22222222-3333-4444-8555-666666666666"
DOCUMENT = "aaaaaaaa-0000-4000-8000-000000000001"
CHUNK = "bbbbbbbb-0000-4000-8000-000000000002"


def reads():
    return load_catalog(REPO_GRAPH / "queries", GraphTemplate, schema=REPO_GRAPH / "schema.cypher")


def writes():
    return load_catalog(REPO_GRAPH / "writes", WriteTemplate, schema=REPO_GRAPH / "schema.cypher")


async def retrieve_rows(rows: list[dict[str, Any]], **kwargs: Any):
    store = FakeGraphStore(rows=rows)
    result = await retrieve(
        store,
        reads(),
        tenant_id=kwargs.pop("tenant_id", TENANT),
        entity_ids=kwargs.pop("entity_ids", ["e1"]),
        strategy=kwargs.pop("strategy", "neighborhood"),
        hops=kwargs.pop("hops", 2),
        limit=kwargs.pop("limit", 20),
    )
    return store, result


# ---------------------------------------------------------------------------
# The id contract
# ---------------------------------------------------------------------------


async def test_chunk_ids_leave_as_bare_neon_ids() -> None:
    """The graph stores `{tenant}:{chunk}` so a node id is unique on its own; the
    api Worker speaks `chunks.id`. Handing it the composite would not error — the
    fusion step would just see ids that match nothing, and the graph channel would
    contribute zero results while reporting success."""
    _store, result = await retrieve_rows([{"id": f"{TENANT}:{CHUNK}", "score": 0.5}])
    assert result.chunk_ids == [CHUNK]
    assert result.scores == {CHUNK: 0.5}


async def test_an_unprefixed_id_passes_through() -> None:
    """Defensive: a projection written before the prefix convention, or a template
    that returns the bare id, must still be usable rather than mangled."""
    _store, result = await retrieve_rows([{"id": CHUNK, "score": 0.25}])
    assert result.chunk_ids == [CHUNK]


async def test_another_tenants_prefix_is_not_stripped() -> None:
    """Stripping only OUR prefix is the point: if a foreign node id ever reached
    this code, mangling it into something that looks like one of our chunk ids
    would be worse than returning an id that hydrates to nothing."""
    _store, result = await retrieve_rows([{"id": f"{OTHER}:{CHUNK}", "score": 0.5}])
    assert result.chunk_ids == [f"{OTHER}:{CHUNK}"]


async def test_the_tenant_predicate_is_always_bound() -> None:
    store, _result = await retrieve_rows([{"id": CHUNK, "score": 1.0}])
    assert store.params_of(0)["tenant_id"] == TENANT
    # Parameters, never interpolation: the statement text is the catalog's, and it
    # contains no tenant value at all (§12.3 rule 3).
    assert TENANT not in store.statements[0]


# ---------------------------------------------------------------------------
# Shaping and clamping
# ---------------------------------------------------------------------------


async def test_hops_and_limit_are_clamped_before_they_reach_cypher() -> None:
    """A caller cannot ask for an unbounded traversal. `hops` is a literal bound in
    the templates because Cypher rejects parameters there, so the parameter is a
    `WHERE length(path) <= $hops` guard instead — and a guard only works if the
    value is sane."""
    store, _ = await retrieve_rows([{"id": CHUNK, "score": 1.0}], hops=99, limit=10_000)
    params = store.params_of(0)
    assert params["hops"] == 4
    assert params["limit"] == 100

    store, _ = await retrieve_rows([{"id": CHUNK, "score": 1.0}], hops=0, limit=0)
    params = store.params_of(0)
    assert params["hops"] == 1
    assert params["limit"] == 1


@pytest.mark.parametrize(
    "strategy", ["neighborhood", "paths", "chunks_for_entities", "expand_context"]
)
async def test_every_catalogued_strategy_is_servable(strategy: str) -> None:
    store, result = await retrieve_rows([{"id": CHUNK, "score": 1.0}], strategy=strategy)
    assert result.chunk_ids == [CHUNK]
    assert store.statements, f"{strategy} produced no statement"


async def test_an_uncatalogued_strategy_is_refused_before_any_cypher_runs() -> None:
    """§15.3 step 1: no fallback to a default template. Silently answering a
    different question than the one asked is worse than an error the caller can
    degrade around."""
    store = FakeGraphStore()
    with pytest.raises(CatalogError):
        await retrieve(
            store,
            reads(),
            tenant_id=TENANT,
            entity_ids=["e1"],
            strategy="everything",
            hops=2,
            limit=20,
        )
    assert store.calls == []


async def test_a_nan_score_reads_as_no_signal() -> None:
    """NaN would make RRF's ordering arbitrary rather than merely wrong; both ends
    coerce it the same way so they agree on what "no signal" means (§8.3)."""
    _store, result = await retrieve_rows([{"id": CHUNK, "score": float("nan")}])
    assert result.scores == {CHUNK: 0.0}


async def test_a_malformed_row_is_skipped_and_the_good_ones_survive() -> None:
    """The graph channel is optional by design: one bad row must not cost the whole
    channel, and a partially corrupt projection should degrade in quality, not in
    availability (§15.3)."""
    # `cast` rather than a widening of `retrieve_rows`: the declared row type is what
    # the driver actually returns, and this test deliberately violates it to prove the
    # runtime guard. Widening the helper to `list[Any]` to accommodate one bad row
    # would quietly stop checking the shape of every other test's rows.
    malformed = cast(
        "list[dict[str, Any]]",
        [
            {"score": 0.9},  # no id at all
            {"id": "", "score": 0.9},
            "not a mapping",
            {"id": f"{TENANT}:{CHUNK}", "score": "0.4"},  # score as a string
        ],
    )
    _store, result = await retrieve_rows(malformed)
    assert result.chunk_ids == [CHUNK]
    assert result.scores == {CHUNK: 0.4}


async def test_evidence_is_deduplicated_in_first_seen_order() -> None:
    _store, result = await retrieve_rows(
        [
            {"id": f"{TENANT}:{CHUNK}", "score": 0.5, "evidence": ["e1", "e2"]},
            {"id": f"{TENANT}:c2", "score": 0.4, "evidence": ["e2", "", "e3"]},
        ]
    )
    assert result.evidence_ids == ["e1", "e2", "e3"]


async def test_a_row_order_is_preserved() -> None:
    """The templates ORDER BY score; re-sorting here would second-guess the Cypher
    and hide a template regression behind a Python one."""
    _store, result = await retrieve_rows(
        [
            {"id": f"{TENANT}:c1", "score": 0.1},
            {"id": f"{TENANT}:c2", "score": 0.9},
        ]
    )
    assert result.chunk_ids == ["c1", "c2"]


async def test_an_unavailable_graph_raises_and_leaks_neither_cypher_nor_params() -> None:
    store = FakeGraphStore(fail=True)
    with pytest.raises(GraphUnavailableError) as excinfo:
        await retrieve(
            store,
            reads(),
            tenant_id=TENANT,
            entity_ids=["e1"],
            strategy="neighborhood",
            hops=2,
            limit=20,
        )
    message = str(excinfo.value)
    assert "MERGE" not in message and "MATCH" not in message
    assert TENANT not in message


# ---------------------------------------------------------------------------
# delete_document
# ---------------------------------------------------------------------------


async def test_delete_runs_before_the_gc_and_hands_it_the_touched_entities() -> None:
    store = FakeGraphStore(
        rows_per_call=[
            [
                {
                    "chunks_deleted": 3,
                    "relates_deleted": 2,
                    "mentions_deleted": 4,
                    "touched_entities": ["e1", "e2"],
                }
            ],
            [{"collected": 1}],
        ]
    )
    counts = await delete_document(store, writes(), tenant_id=TENANT, document_id=DOCUMENT)
    assert counts == {
        "chunks_deleted": 3,
        "relates_deleted": 2,
        "mentions_deleted": 4,
        "entities_collected": 1,
    }
    assert len(store.calls) == 2
    assert "DELETE" in store.statements[0]
    # The GC is SCOPED to what this delete touched. An empty list would be a
    # tenant-wide sweep holding locks while searches are in flight.
    assert store.params_of(1)["entity_ids"] == ["e1", "e2"]
    assert store.params_of(1)["tenant_id"] == TENANT


async def test_a_delete_that_touched_nothing_still_scopes_the_gc_to_nothing() -> None:
    store = FakeGraphStore(rows_per_call=[[{"touched_entities": []}], [{"collected": 0}]])
    counts = await delete_document(store, writes(), tenant_id=TENANT, document_id=DOCUMENT)
    assert counts["entities_collected"] == 0
    assert store.params_of(1)["entity_ids"] == []


async def test_missing_counters_read_as_zero() -> None:
    """A template that returns fewer counters than expected must not turn a
    successful delete into a 500 (§15.5 counts are observability, not control)."""
    store = FakeGraphStore(rows_per_call=[[{}], [{}]])
    counts = await delete_document(store, writes(), tenant_id=TENANT, document_id=DOCUMENT)
    assert counts == {
        "chunks_deleted": 0,
        "relates_deleted": 0,
        "mentions_deleted": 0,
        "entities_collected": 0,
    }


def test_template_names_report_only_what_the_catalog_can_serve() -> None:
    names = template_names(reads())
    assert set(names) == {
        "neighborhood",
        "paths",
        "chunks_for_entities",
        "expand_context",
    }
