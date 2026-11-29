# pyright: basic
"""ingest-worker entrypoint tests (agent.md §4.6, §7.1, §7.3).

These cover the parts the runner does not: claiming a queue message, the
concurrency budget, ack/no-ack semantics, adaptive polling and boot-time config
validation. No Cloudflare, no Neon, no R2 — fakes only.
"""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from dataclasses import replace

import pytest
from fakes import (
    FakeEvents,
    FakeParser,
    FakeRepo,
    Harness,
    document,
    price_book,
    ref,
)

from ingest_graph.config import Settings
from ingest_graph.domain.chunking import ChunkDraft
from ingest_graph.domain.errors import IngestError, IngestErrorCode
from ingest_graph.domain.policies import IngestionPolicy
from ingest_graph.domain.ports import IngestJobRef, StoredChunk
from ingest_graph.entrypoints.ingest_worker import (
    INGEST_WORKFLOW_NAME,
    Worker,
    _require,
    build_client,
    build_worker,
    build_worker_for,
    serve,
)
from ingest_graph.pipeline.graph_stages import stage_extract, stage_resolve
from ingest_graph.queue import FakeQueueClient, PullResult, QueueMessage

PAGE = "# Report\n\nQuarterly revenue grew by twelve percent across every region."


async def seed_artifact(harness: Harness) -> str:
    """Run stages 7-8 only, leaving `extraction.jsonl` in R2 for a rebuild to replay.

    Written by the real pipeline rather than hand-authored, so these tests exercise
    the artifact the code actually produces (§17 rule 4).
    """
    deps = harness.graph()
    chunks = [
        StoredChunk(
            draft=ChunkDraft(
                ordinal=0,
                text="ACME Corp issues refunds within thirty days.",
                section_path="Refunds",
                page_start=1,
                page_end=1,
                token_count=8,
                content_hash="hash-0",
            ),
            flags=(),
            embedding=[0.1, 0.2],
            reused=False,
        )
    ]
    harness.repo.inserted.extend(chunks)
    run = await stage_extract(
        deps,
        ref(),
        chunks=chunks,
        chunk_ids=await harness.repo.version_chunk_ids(ref()),
        version=1,
        extracted_at="2026-11-29T00:00:00Z",
    )
    await stage_resolve(deps, ref(), run, version=1)
    harness.graph_store.calls.clear()
    harness.repo.graph_states.clear()
    harness.generator.calls.clear()
    return run.artifact_key


def message(body: dict[str, object], *, index: int = 0) -> QueueMessage:
    return QueueMessage(id=f"msg_{index}", body=body, receipt=f"rcpt_{index}")


def job_body(**overrides: object) -> dict[str, object]:
    base: dict[str, object] = {
        "kind": "ingest",
        "tenantId": ref().tenant_id,
        "documentId": ref().document_id,
        "versionId": ref().version_id,
        "workflowInstanceId": f"ingest:{ref().version_id}",
        "requestId": "req_test",
        "attempt": 1,
    }
    base.update(overrides)
    return base


def worker_for(harness: Harness, *, repo: object | None = None, graph: bool = False) -> Worker:
    return build_worker_for(
        pipeline=harness.pipeline(),
        events=harness.events,
        prices=price_book(),
        repo=repo if repo is not None else harness.repo,
        graph=harness.graph() if graph else None,
    )


# ---------------------------------------------------------------------------
# claiming + running one message
# ---------------------------------------------------------------------------
async def test_handle_claims_runs_and_reports_the_outcome(
    make_harness: Callable[..., Harness],
) -> None:
    harness = make_harness(pages=[PAGE])
    worker = worker_for(harness)

    outcome = await worker.handle(message(job_body()))

    assert outcome is not None and outcome.status == "done"
    assert harness.repo.claims == [
        {
            "tenant_id": ref().tenant_id,
            "document_id": ref().document_id,
            "version_id": ref().version_id,
            "attempt": 1,
            "request_id": "req_test",
        }
    ]
    assert len(harness.events.sent) == 1
    assert harness.events.sent[0][0] == f"ingest:{ref().version_id}"


async def test_handle_accepts_snake_case_bodies(make_harness: Callable[..., Harness]) -> None:
    """The queue contract is camelCase; snake_case must not silently no-op."""
    harness = make_harness(pages=[PAGE])
    worker = worker_for(harness)
    outcome = await worker.handle(
        message(
            {
                "kind": "ingest",
                "tenant_id": ref().tenant_id,
                "document_id": ref().document_id,
                "version_id": ref().version_id,
                "workflow_instance_id": "ingest:x",
                "request_id": "req_alt",
                "attempt": 2,
            }
        )
    )
    assert outcome is not None and outcome.status == "done"
    assert harness.repo.claims[0]["attempt"] == 2


async def test_a_graph_kind_is_dropped_when_the_graph_is_disabled(
    make_harness: Callable[..., Harness],
) -> None:
    """No Neo4j means no rebuild. The message is acked rather than redelivered
    forever, and nothing touches Neon or the Workflow (§7.4)."""
    harness = make_harness(pages=[PAGE])
    worker = worker_for(harness)
    outcome = await worker.handle(message({"kind": "graph_rebuild", "versionId": "v"}))
    assert outcome is None
    assert harness.repo.claims == []
    assert harness.events.sent == []
    assert harness.graph_store.calls == []


async def test_graph_rebuild_walks_the_tenants_current_versions(
    make_harness: Callable[..., Harness],
) -> None:
    """`make rebuild-graph TENANT=...` arrives as this message (§4.4 rule 1)."""
    harness = make_harness(pages=[PAGE])
    await seed_artifact(harness)
    worker = worker_for(harness, graph=True)

    outcome = await worker.handle(message({"kind": "graph_rebuild", "tenantId": ref().tenant_id}))

    assert outcome is None  # maintenance, not an ingestion: no Workflow to signal
    assert harness.repo.claims == []  # and no job row to lease
    assert harness.graph_store.calls, "expected the projection to be rebuilt"
    assert harness.repo.graph_states == [(False, None)]
    assert harness.generator.calls == []  # zero model calls


async def test_graph_rebuild_without_a_tenant_is_dropped(
    make_harness: Callable[..., Harness],
) -> None:
    harness = make_harness(pages=[PAGE])
    worker = worker_for(harness, graph=True)
    assert await worker.handle(message({"kind": "graph_rebuild"})) is None
    assert harness.graph_store.calls == []


async def test_graph_retry_replays_the_artifact_when_there_is_one(
    make_harness: Callable[..., Harness],
) -> None:
    harness = make_harness(pages=[PAGE])
    await seed_artifact(harness)
    worker = worker_for(harness, graph=True)

    await worker.handle(message(job_body(kind="graph_retry")))

    assert harness.graph_store.calls
    assert harness.generator.calls == []
    assert harness.repo.graph_states == [(False, None)]


async def test_graph_retry_falls_back_to_a_full_ingest_when_no_artifact_exists(
    make_harness: Callable[..., Harness],
) -> None:
    """A version that failed BEFORE stage 7 has nothing to replay, so the only way
    to get it a graph is to ingest it — which is safe because every stage is
    idempotent and embeddings are reused by content hash (§7.1)."""
    harness = make_harness(pages=[PAGE])
    worker = worker_for(harness, graph=True)

    outcome = await worker.handle(message(job_body(kind="graph_retry")))

    assert outcome is not None and outcome.status == "done"
    assert harness.generator.calls, "the fallback must re-extract"
    assert "extract" in harness.repo.stages
    assert harness.events.sent, "the Workflow is still signalled exactly once"


async def test_a_message_without_ids_is_dropped_as_poison(
    make_harness: Callable[..., Harness],
) -> None:
    harness = make_harness(pages=[PAGE])
    worker = worker_for(harness)
    assert await worker.handle(message({"kind": "ingest"})) is None
    assert harness.repo.claims == []


async def test_an_unclaimable_job_is_acked_as_poison(make_harness: Callable[..., Harness]) -> None:
    """A job Neon will not lease must not be redelivered forever (§4.6)."""

    class Denies(FakeRepo):
        async def claim_job(self, **_kwargs: object) -> IngestJobRef:
            raise IngestError(IngestErrorCode.INTERNAL, "no visible job row", stage="fetch")

    harness = make_harness(pages=[PAGE])
    repo = Denies()
    worker = worker_for(harness, repo=repo)
    queue = FakeQueueClient()
    queue.enqueue(job_body())

    assert await worker.run_batch(queue) == 1
    assert queue.acked == ["msg_0"]
    assert harness.events.sent == []


# ---------------------------------------------------------------------------
# ack / no-ack semantics
# ---------------------------------------------------------------------------
async def test_run_batch_acks_a_successful_job(make_harness: Callable[..., Harness]) -> None:
    harness = make_harness(pages=[PAGE])
    worker = worker_for(harness)
    queue = FakeQueueClient()
    queue.enqueue(job_body())

    assert await worker.run_batch(queue) == 1
    assert queue.acked == ["msg_0"]


async def test_run_batch_acks_a_deterministically_failing_job(
    make_harness: Callable[..., Harness],
) -> None:
    """Neon holds the failure; redelivering a scanned PDF cannot help (§7.4)."""
    harness = make_harness(
        parser=FakeParser(error=IngestError(IngestErrorCode.NEEDS_OCR, "scanned", stage="parse"))
    )
    worker = worker_for(harness)
    queue = FakeQueueClient()
    queue.enqueue(job_body())

    assert await worker.run_batch(queue) == 1
    assert queue.acked == ["msg_0"]
    assert harness.repo.failures[0][0] == "needs_ocr"


async def test_a_lost_workflow_event_leaves_the_message_for_redelivery(
    make_harness: Callable[..., Harness],
) -> None:
    harness = make_harness(pages=[PAGE], events=FakeEvents(fail=True))
    worker = worker_for(harness)
    queue = FakeQueueClient()
    queue.enqueue(job_body())

    assert await worker.run_batch(queue) == 1
    assert queue.acked == []  # visibility timeout redelivers it (§4.6)


async def test_an_unexpected_claim_crash_leaves_the_message_for_redelivery(
    make_harness: Callable[..., Harness],
) -> None:
    class Explodes(FakeRepo):
        async def claim_job(self, **_kwargs: object) -> IngestJobRef:
            raise RuntimeError("connection reset")

    harness = make_harness(pages=[PAGE])
    worker = worker_for(harness, repo=Explodes())
    queue = FakeQueueClient()
    queue.enqueue(job_body())

    assert await worker.run_batch(queue) == 1
    assert queue.acked == []


async def test_an_empty_pull_acks_nothing(make_harness: Callable[..., Harness]) -> None:
    harness = make_harness(pages=[PAGE])
    worker = worker_for(harness)
    queue = FakeQueueClient()
    assert await worker.run_batch(queue) == 0
    assert queue.acked == []


# ---------------------------------------------------------------------------
# concurrency budget (§7.1, §7.3)
# ---------------------------------------------------------------------------
async def test_a_batch_is_never_larger_than_the_free_slots(
    make_harness: Callable[..., Harness],
) -> None:
    harness = make_harness(pages=[PAGE])
    worker = worker_for(harness)
    assert worker.free_slots == harness.policy.worker.max_concurrent_documents == 2

    queue = FakeQueueClient()
    for _ in range(5):
        queue.enqueue(job_body())

    assert await worker.run_batch(queue) == 2
    assert len(queue.acked) == 2


async def test_no_free_slots_means_no_pull_at_all(make_harness: Callable[..., Harness]) -> None:
    harness = make_harness(pages=[PAGE])
    worker = worker_for(harness)
    await worker._semaphore.acquire()
    await worker._semaphore.acquire()

    pulled: list[int] = []

    class Watching(FakeQueueClient):
        async def pull(self, batch_size: int) -> PullResult:
            pulled.append(batch_size)
            return PullResult(messages=[])

    assert worker.free_slots == 0
    assert await worker.run_batch(Watching()) == 0
    assert pulled == []


async def test_documents_run_concurrently_up_to_the_budget(
    make_harness: Callable[..., Harness],
) -> None:
    harness = make_harness(pages=[PAGE])
    worker = worker_for(harness)
    live = 0
    peak = 0

    class Blocking(FakeRepo):
        async def load_version(self, job_ref: IngestJobRef) -> object:
            nonlocal live, peak
            live += 1
            peak = max(peak, live)
            await asyncio.sleep(0.01)
            live -= 1
            return await super().load_version(job_ref)

    worker = worker_for(harness, repo=Blocking())
    queue = FakeQueueClient()
    for _ in range(4):
        queue.enqueue(job_body())

    # Two rounds of two: the semaphore bounds in-flight documents.
    assert await worker.run_batch(queue) == 2
    assert peak <= 2
    assert await worker.run_batch(queue) == 2
    assert len(queue.acked) == 4


# ---------------------------------------------------------------------------
# adaptive polling (§4.6)
# ---------------------------------------------------------------------------
async def test_serve_stops_when_signalled(
    make_harness: Callable[..., Harness], policy: IngestionPolicy
) -> None:
    fast = replace(policy, worker=replace(policy.worker, poll_busy_ms=1, poll_idle_ms=2))
    harness = make_harness(pages=[PAGE], policy_override=fast)
    worker = worker_for(harness)
    queue = FakeQueueClient()
    queue.enqueue(job_body())
    stop = asyncio.Event()

    class Stopping(FakeQueueClient):
        async def pull(self, batch_size: int) -> PullResult:
            result = await queue.pull(batch_size)
            if not result.messages:
                stop.set()
            return result

        async def ack(self, receipts: list[str]) -> None:
            await queue.ack(receipts)

    await asyncio.wait_for(serve(worker, Stopping(), stop=stop), timeout=5)
    assert len(queue.acked) == 1


async def test_serve_returns_immediately_when_already_stopped(
    make_harness: Callable[..., Harness],
) -> None:
    harness = make_harness(pages=[PAGE])
    worker = worker_for(harness)
    stop = asyncio.Event()
    stop.set()
    await asyncio.wait_for(serve(worker, FakeQueueClient(), stop=stop), timeout=1)


async def test_serve_without_a_stop_event_runs_one_pull_when_told_to(
    make_harness: Callable[..., Harness], policy: IngestionPolicy
) -> None:
    fast = replace(policy, worker=replace(policy.worker, poll_busy_ms=1, poll_idle_ms=2))
    harness = make_harness(pages=[PAGE], policy_override=fast)
    worker = worker_for(harness)
    queue = FakeQueueClient()
    queue.enqueue(job_body())
    stop = asyncio.Event()

    class OneShot(FakeQueueClient):
        async def pull(self, batch_size: int) -> PullResult:
            result = await queue.pull(batch_size)
            if not result.messages:
                stop.set()
            return result

        async def ack(self, receipts: list[str]) -> None:
            await queue.ack(receipts)

    task = asyncio.create_task(serve(worker, OneShot()))
    await asyncio.wait_for(_wait_for(stop), timeout=5)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert len(queue.acked) == 1


async def _wait_for(event: asyncio.Event) -> None:
    await event.wait()


# ---------------------------------------------------------------------------
# boot-time config (§17 rule 5) and wiring
# ---------------------------------------------------------------------------
def test_require_names_missing_data_plane_keys() -> None:
    from ingest_graph.adapters.policy_files import load_ingestion_policy

    with pytest.raises(RuntimeError) as info:
        _require(Settings(), load_ingestion_policy())
    message_text = str(info.value)
    assert "database_url" in message_text
    assert "r2_bucket" in message_text
    # Names only: never a value (§0.1 rule 7).
    assert "postgres" not in message_text


def test_require_names_the_missing_model_and_gateway() -> None:
    from ingest_graph.adapters.policy_files import load_ingestion_policy

    policy = load_ingestion_policy()
    settings = Settings(
        database_url="postgres://user@host/db",
        r2_account_id="acct",
        r2_access_key_id="key",
        r2_secret_access_key="secret",
        r2_bucket="bucket",
    )
    with pytest.raises(IngestError) as info:
        _require(settings, policy)
    assert "EMBED_MODEL" in info.value.detail
    assert info.value.stage == "embed"

    with_model = Settings(**{**settings.model_dump(), "embed_model": "gemini-embedding-001"})
    with pytest.raises(IngestError) as info:
        _require(with_model, policy)
    assert "AI_GATEWAY_BASE_URL" in info.value.detail


def test_require_names_the_missing_queue_credentials() -> None:
    from ingest_graph.adapters.policy_files import load_ingestion_policy

    settings = Settings(
        database_url="postgres://user@host/db",
        r2_account_id="acct",
        r2_access_key_id="key",
        r2_secret_access_key="secret",
        r2_bucket="bucket",
        embed_model="gemini-embedding-001",
        ai_gateway_base_url="https://gateway.example/v1",
        gemini_api_key="key",
    )
    with pytest.raises(IngestError) as info:
        _require(settings, load_ingestion_policy())
    assert "QUEUE_INGEST_ID" in info.value.detail
    assert info.value.stage == "fetch"


def test_build_worker_wires_the_real_adapters(monkeypatch: pytest.MonkeyPatch) -> None:
    """A smoke test that the production wiring constructs (no I/O at boot)."""
    monkeypatch.setenv("DATABASE_URL", "postgres://user@host/db")
    monkeypatch.setenv("R2_ACCOUNT_ID", "acct")
    monkeypatch.setenv("R2_ACCESS_KEY_ID", "key")
    monkeypatch.setenv("R2_SECRET_ACCESS_KEY", "secret")
    monkeypatch.setenv("R2_BUCKET", "bucket")
    monkeypatch.setenv("EMBED_MODEL", "gemini-embedding-001")
    monkeypatch.setenv("AI_GATEWAY_BASE_URL", "https://gateway.example/v1")
    monkeypatch.setenv("GEMINI_API_KEY", "key")
    monkeypatch.setenv("CF_ACCOUNT_ID", "cf-acct")
    monkeypatch.setenv("QUEUE_INGEST_ID", "ingest-jobs")
    monkeypatch.setenv("QUEUE_API_TOKEN", "token")

    worker, repo = build_worker()
    assert worker.free_slots == worker.policy.worker.max_concurrent_documents
    assert worker.runner.prices.reviewed_at
    assert worker.runner.scanner is not None
    assert repo is worker.repo
    assert worker.policy.embedding.dims == 768


def test_build_client_falls_back_to_a_local_fake(monkeypatch: pytest.MonkeyPatch) -> None:
    for name in ("CF_ACCOUNT_ID", "QUEUE_INGEST_ID", "QUEUE_API_TOKEN"):
        monkeypatch.delenv(name, raising=False)
    client = build_client(Settings())
    assert isinstance(client, FakeQueueClient)


def test_workflow_name_matches_the_worker_binding() -> None:
    assert INGEST_WORKFLOW_NAME == "ingestion"


async def test_worker_uses_the_harness_policy_budget(make_harness: Callable[..., Harness]) -> None:
    harness = make_harness(pages=[PAGE], parser=FakeParser(document(PAGE)))
    worker = worker_for(harness)
    assert isinstance(worker, Worker)
    outcome = await worker.handle(message(job_body()))
    assert outcome is not None
    assert outcome.stats["pages"] == 1
