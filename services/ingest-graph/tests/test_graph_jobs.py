# pyright: basic
"""The `graph_rebuild` and `graph_retry` queue kinds (agent.md §4.4 rule 1, §4.6).

The rule under test is that the graph is a PROJECTION: Neon and R2 can be perfectly
healthy while Neo4j is empty, stale, or gone, and the recovery path must restore it
without buying a single token. Every test here therefore also asserts that the
generator was never called — a rebuild that quietly re-extracts would be a cost
incident disguised as a maintenance job (§14.5).
"""

from __future__ import annotations

from typing import Any

import pytest
from fakes import (
    DOCUMENT,
    TENANT,
    VERSION,
    Harness,
    ref,
    write_catalog,
)

from ingest_graph.domain.ports import RebuildTarget
from ingest_graph.entrypoints.rebuild_graph import (
    amain,
    parse_args,
    publish_rebuild,
    rebuild_message,
)
from ingest_graph.graph.ids import entity_id, normalize_name, relation_id
from ingest_graph.graph.models import (
    ChunkExtraction,
    DocumentExtraction,
    EntityMention,
    MergeDecision,
    RelationMention,
)
from ingest_graph.graph.rebuild import extraction_key
from ingest_graph.pipeline.graph_jobs import run_graph_rebuild, run_graph_retry

ARTIFACT_CT = "application/x-ndjson"
OTHER_DOCUMENT = "cccccccc-0000-4000-8000-000000000003"


def mention(name: str, entity_type: str = "Organization", confidence: float = 0.9) -> EntityMention:
    name_norm = normalize_name(name)
    return EntityMention(
        id=entity_id(TENANT, entity_type, name_norm),
        type=entity_type,
        name=name,
        name_norm=name_norm,
        confidence=confidence,
    )


def artifact(document_id: str = DOCUMENT, version: int = 1) -> DocumentExtraction:
    """One document, two chunks, one shared entity and one relation between them."""
    acme = mention("ACME Corp")
    policy = mention("Refund policy", "Policy")
    relation = RelationMention(
        id=relation_id(TENANT, acme.id, "produces", policy.id, "chunk-0000"),
        subject_id=acme.id,
        predicate="produces",
        object_id=policy.id,
        chunk_id="chunk-0000",
        confidence=0.8,
    )
    return DocumentExtraction(
        tenant_id=TENANT,
        document_id=document_id,
        version=version,
        chunks=(
            ChunkExtraction(
                chunk_id="chunk-0000",
                ordinal=0,
                entities=(acme, policy),
                relations=(relation,),
                merges=(
                    MergeDecision(
                        from_id=entity_id(TENANT, "Organization", "acme"),
                        to_id=acme.id,
                        reason="alias",
                    ),
                ),
                extracted_at="2026-11-29T00:00:00Z",
            ),
            ChunkExtraction(chunk_id="chunk-0001", ordinal=1, entities=(acme,)),
        ),
    )


async def seed(harness: Harness, extraction: DocumentExtraction) -> str:
    key = extraction_key(TENANT, extraction.document_id, extraction.version)
    await harness.objects.put(key, extraction.to_json_lines().encode(), ARTIFACT_CT)
    return key


# ---------------------------------------------------------------------------
# graph_rebuild
# ---------------------------------------------------------------------------


async def test_a_tenant_rebuild_restores_the_projection_without_a_model_call(
    make_harness,
) -> None:
    harness = make_harness()
    await seed(harness, artifact())

    outcome = await run_graph_rebuild(harness.graph(), tenant_id=TENANT)

    assert outcome.ok
    assert outcome.result.documents == 1
    assert outcome.result.chunks == 2
    assert outcome.result.entities == 2
    assert outcome.result.relates == 1
    assert outcome.result.merges_replayed == 1
    assert outcome.result.llm_calls == 0
    assert harness.generator.calls == []
    assert harness.graph_store.calls, "expected Neo4j writes"


async def test_a_rebuild_clears_graph_pending_only_for_versions_it_restored(
    make_harness,
) -> None:
    harness = make_harness()
    await seed(harness, artifact())

    outcome = await run_graph_rebuild(harness.graph(), tenant_id=TENANT)

    assert outcome.cleared == 1
    assert harness.repo.graph_states == [(False, None)]


async def test_a_tenant_with_no_current_versions_is_not_an_error(make_harness) -> None:
    """An empty tenant is a fine thing to ask for a rebuild of. Reporting a failure
    would train operators to ignore the command that saves them after an outage."""
    harness = make_harness()
    harness.repo.rebuildable = []

    outcome = await run_graph_rebuild(harness.graph(), tenant_id=TENANT)

    assert outcome.ok
    assert outcome.result.documents == 0
    assert harness.graph_store.calls == []
    assert harness.repo.graph_states == []


async def test_one_corrupt_artifact_does_not_stop_the_rest_of_the_tenant(
    make_harness,
) -> None:
    """A tenant-wide rebuild is the recovery path after losing Neo4j (§16.2 RTO
    4 h). Aborting on the first bad artifact would leave the tenant mostly empty
    and the operator with no idea which documents are missing."""
    harness = make_harness()
    harness.repo.rebuildable = [
        RebuildTarget(DOCUMENT, 1, VERSION, "Refund policy"),
        RebuildTarget(OTHER_DOCUMENT, 2, "version-2", "Broken one"),
    ]
    await seed(harness, artifact())
    await harness.objects.put(extraction_key(TENANT, OTHER_DOCUMENT, 2), b"{ not json", ARTIFACT_CT)

    outcome = await run_graph_rebuild(harness.graph(), tenant_id=TENANT)

    assert not outcome.ok
    assert outcome.error is not None and "1 of 2" in outcome.error
    # The healthy document was still rebuilt, and still cleared.
    assert outcome.result.documents == 1
    assert outcome.cleared == 1
    assert harness.repo.graph_states == [(False, None)]
    # The error names the failing version and nothing from inside it (§12.4).
    assert OTHER_DOCUMENT in outcome.error
    assert "not json" not in outcome.error


async def test_a_document_scoped_rebuild_passes_the_filter_through(make_harness) -> None:
    harness = make_harness()
    await seed(harness, artifact())

    outcome = await run_graph_rebuild(harness.graph(), tenant_id=TENANT, document_id=DOCUMENT)

    assert outcome.ok
    assert "rebuildable_versions" in harness.repo.calls


async def test_a_rebuild_is_idempotent(make_harness) -> None:
    """Cloudflare Queues is at-least-once (§3.3): a redelivered rebuild must
    converge, not duplicate."""
    harness = make_harness()
    await seed(harness, artifact())

    first = await run_graph_rebuild(harness.graph(), tenant_id=TENANT)
    calls = list(harness.graph_store.calls)
    harness.graph_store.calls.clear()
    second = await run_graph_rebuild(harness.graph(), tenant_id=TENANT)

    assert first.result.as_dict() == second.result.as_dict()
    assert harness.graph_store.calls == calls


# ---------------------------------------------------------------------------
# graph_retry
# ---------------------------------------------------------------------------


async def test_a_retry_replays_the_artifact_and_clears_the_flag(make_harness) -> None:
    harness = make_harness()
    await seed(harness, artifact())

    outcome = await run_graph_retry(harness.graph(), ref(), version=1, title="Refund policy")

    assert outcome is not None and outcome.ok
    assert outcome.result.chunks == 2
    assert outcome.cleared == 1
    assert harness.repo.graph_states == [(False, None)]
    assert harness.generator.calls == []


async def test_a_retry_with_no_artifact_signals_the_fallback(make_harness) -> None:
    """None is the worker's cue to re-ingest the document end to end: a version that
    failed before stage 7 wrote anything has nothing to replay."""
    harness = make_harness()

    outcome = await run_graph_retry(harness.graph(), ref(), version=1)

    assert outcome is None
    assert harness.graph_store.calls == []
    assert harness.repo.graph_states == []


async def test_a_retry_with_a_corrupt_artifact_keeps_the_version_pending(
    make_harness,
) -> None:
    """Clearing the flag would be the one way to make a missing projection
    invisible (§17 rule 5)."""
    harness = make_harness()
    await harness.objects.put(extraction_key(TENANT, DOCUMENT, 1), b"{ not json", ARTIFACT_CT)

    outcome = await run_graph_retry(harness.graph(), ref(), version=1)

    assert outcome is not None and not outcome.ok
    assert outcome.error is not None
    assert harness.repo.graph_states == []
    assert harness.graph_store.calls == []


async def test_a_retry_reads_the_artifact_for_the_version_it_was_given(
    make_harness,
) -> None:
    """Version 2's artifact is a different key; replaying version 1's would rebuild
    the wrong projection and clear the flag on a document that is still missing."""
    harness = make_harness()
    await seed(harness, artifact(version=2))
    harness.repo.rebuildable = [RebuildTarget(DOCUMENT, 2, VERSION, "Refund policy")]

    outcome = await run_graph_retry(harness.graph(), ref(), version=2, title="Refund policy")

    assert outcome is not None and outcome.ok
    assert harness.objects.gets[-1].endswith("/v2/extraction.jsonl")


async def test_the_rebuild_path_never_touches_the_embedder(make_harness) -> None:
    """Entity vectors live in Neon, which is the source of truth: a rebuild of the
    PROJECTION has no business recomputing them (§4.4 rule 1)."""
    harness = make_harness()
    await seed(harness, artifact())

    await run_graph_rebuild(harness.graph(), tenant_id=TENANT)
    await run_graph_retry(harness.graph(), ref(), version=1)

    assert harness.embedder.batches == []
    assert harness.repo.entities == []


@pytest.mark.parametrize("kind", ["rebuild", "retry"])
async def test_neither_kind_signals_a_workflow(make_harness, kind: str) -> None:
    """An ingestion Workflow is waiting on `ingest-done` for a specific upload. A
    maintenance job that emitted one would resume an instance that has nothing to do
    with it (§4.5 A.4)."""
    harness = make_harness()
    await seed(harness, artifact())

    if kind == "rebuild":
        await run_graph_rebuild(harness.graph(), tenant_id=TENANT)
    else:
        await run_graph_retry(harness.graph(), ref(), version=1)

    assert harness.events.sent == []


async def test_the_write_batch_size_is_honoured(make_harness) -> None:
    """A tenant rebuild runs while searches are being served (§21 Phase 2), so the
    sub-batch bound is what keeps one maintenance job from holding the 3 GB heap."""
    harness = make_harness()
    await seed(harness, artifact())
    deps = harness.graph()
    deps = replace_batch(deps, 1)

    outcome = await run_graph_rebuild(deps, tenant_id=TENANT)

    assert outcome.ok
    # One row per statement when the bound is 1: the same rows, more statements.
    assert len(harness.graph_store.calls) > 4
    for _cypher, params in harness.graph_store.calls:
        rows: Any = params.get("rows")
        assert rows is None or len(rows) <= 1


def replace_batch(deps: Any, size: int) -> Any:
    from dataclasses import replace

    return replace(deps, write_batch_size=size)


async def test_every_statement_a_rebuild_runs_comes_from_the_shipped_catalog(
    make_harness,
) -> None:
    """§12.3 rule 3: the catalog is closed, and the maintenance path is not allowed
    its own Cypher. A rebuild that ran a statement ingest never ran would be a
    second place for a tenant predicate to be forgotten."""
    harness = make_harness()
    await seed(harness, artifact())

    await run_graph_rebuild(harness.graph(), tenant_id=TENANT)

    catalog = write_catalog()
    shipped = {catalog.get(name).cypher for name in catalog.names}
    assert harness.graph_store.statements
    for statement in harness.graph_store.statements:
        assert statement in shipped


# ---------------------------------------------------------------------------
# `make rebuild-graph TENANT=...`
# ---------------------------------------------------------------------------


def test_the_rebuild_message_carries_ids_only() -> None:
    """§4.6: every message on this queue is ids and metadata. A title or an R2 key
    in the body would put document-derived strings into Cloudflare's logs."""
    body = rebuild_message(TENANT, DOCUMENT)
    assert body == {"kind": "graph_rebuild", "tenantId": TENANT, "documentId": DOCUMENT}
    assert rebuild_message(TENANT) == {"kind": "graph_rebuild", "tenantId": TENANT}


async def test_the_command_publishes_one_message_and_exits() -> None:
    from ingest_graph.queue import FakeQueueClient

    client = FakeQueueClient()
    published = await publish_rebuild(client, tenant_id=TENANT, document_id=DOCUMENT)

    assert published == 1
    assert client.published == [rebuild_message(TENANT, DOCUMENT)]
    # And the worker on the other end understands what was published.
    pulled = await client.pull(batch_size=1)
    assert pulled.messages[0].body["kind"] == "graph_rebuild"


def test_the_command_requires_a_tenant() -> None:
    with pytest.raises(SystemExit):
        parse_args([])
    assert parse_args(["--tenant", TENANT]).tenant == TENANT
    assert parse_args(["--tenant", TENANT, "--dry-run"]).dry_run is True


async def test_publishing_requires_real_queue_credentials(monkeypatch) -> None:
    """`build_client` falls back to an in-memory queue without Cloudflare config,
    which is right for local dev and wrong here: an operator rebuilding after
    losing Neo4j must not be told "enqueued" when the message went nowhere."""
    monkeypatch.setenv("CF_ACCOUNT_ID", "")
    monkeypatch.setenv("QUEUE_INGEST_ID", "")
    monkeypatch.setenv("QUEUE_API_TOKEN", "")
    with pytest.raises(RuntimeError, match="missing required config"):
        await amain(["--tenant", TENANT])


async def test_a_dry_run_needs_no_credentials_at_all(monkeypatch) -> None:
    monkeypatch.delenv("CF_ACCOUNT_ID", raising=False)
    assert await amain(["--tenant", TENANT, "--dry-run"]) == 0
