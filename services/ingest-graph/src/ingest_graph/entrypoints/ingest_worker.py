"""ingest-worker entrypoint (agent.md §4.3, §4.6, §7.1).

No inbound routes: the worker **pulls** from the `ingest-jobs` queue over
outbound HTTPS and signals completion back to the Ingestion Workflow via the
Events REST API (§4.5 A.4). Neon holds job state; the queue is only a buffer.

Backpressure (§7.1, §7.3): a batch is only as large as the number of free slots
in the bounded worker pool (`worker.maxConcurrentDocuments`, default 2 for the
2.25 GB budget), so one heavy PDF can never starve `graph-api`.

Polling is adaptive (§4.6): busy → `pollBusyMs`, idle → exponential backoff to
`pollIdleMs`. A low-frequency Cron re-enqueues stale `queued` jobs; this loop
never polls Neon looking for work, because a Cron every few minutes would stop
Neon scaling to zero and burn CU-hours (§7.1).
"""

from __future__ import annotations

import asyncio
import contextlib
import signal
import time
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import structlog

from ingest_graph.adapters.gemini import GeminiEmbedder, GeminiGenerator
from ingest_graph.adapters.neo4j_store import Neo4jGraphStore
from ingest_graph.adapters.neon_repo import NeonIngestRepository
from ingest_graph.adapters.pdf import PyMuPdfParser
from ingest_graph.adapters.policy_files import load_ingestion_policy, load_price_book
from ingest_graph.adapters.r2 import R2ObjectStore
from ingest_graph.adapters.workflow_events import WorkflowEventSender
from ingest_graph.config import Settings, load_settings
from ingest_graph.domain.errors import IngestError, IngestErrorCode
from ingest_graph.domain.policies import IngestionPolicy
from ingest_graph.domain.ports import IngestJobRef
from ingest_graph.domain.scanning import ChunkScanner
from ingest_graph.graph.catalog import WriteTemplate, graph_dir, load_catalog
from ingest_graph.graph.extraction import ExtractionSettings
from ingest_graph.graph.ontology import Ontology
from ingest_graph.graph.resolution import ResolutionSettings
from ingest_graph.observability import configure_logging, get_logger
from ingest_graph.pipeline.graph_jobs import run_graph_rebuild, run_graph_retry
from ingest_graph.pipeline.graph_stages import GraphStageDeps
from ingest_graph.pipeline.runner import JobOutcome, RunnerDeps, run_ingest_job
from ingest_graph.pipeline.stages import PipelineDeps
from ingest_graph.queue import FakeQueueClient, HttpQueueClient, QueueClient, QueueMessage

INGEST_WORKFLOW_NAME = "ingestion"


@dataclass(frozen=True)
class Worker:
    """Holds the wired pipeline and the concurrency budget."""

    runner: RunnerDeps
    repo: NeonIngestRepository
    policy: IngestionPolicy
    log: structlog.stdlib.BoundLogger
    _semaphore: asyncio.Semaphore

    @property
    def free_slots(self) -> int:
        """How many more documents this worker may start right now (§7.1)."""
        # `_value` is the documented-enough internal counter on asyncio.Semaphore;
        # reading it avoids a second, drifting source of truth.
        return max(0, self._semaphore._value)

    async def handle(self, message: QueueMessage) -> JobOutcome | None:
        """Run one queue message. Returns None when the message is not a job."""
        body: dict[str, Any] = {str(k): v for k, v in message.body.items()}
        kind = str(body.get("kind") or "ingest")
        if kind == "graph_rebuild":
            # §4.4 rule 1: replay a tenant's artifacts. No model calls, no Workflow
            # to signal — this is maintenance, not an ingestion.
            await self._handle_graph_rebuild(body)
            return None
        if kind == "graph_retry":
            return await self._handle_graph_retry(body)
        if kind != "ingest":
            self.log.info("skipping unsupported job kind", kind=kind)
            return None

        ref, instance_id = await self._claim(body)
        if ref is None:
            return None

        async with self._semaphore:
            started = time.monotonic()
            outcome = await run_ingest_job(self.runner, ref, instance_id)
            self.log.info(
                "ingest job finished",
                job_id=ref.job_id,
                status=outcome.status,
                stage=outcome.stage,
                code=outcome.error_code,
                duration_ms=int((time.monotonic() - started) * 1000),
            )
            return outcome

    async def _handle_graph_rebuild(self, body: dict[str, Any]) -> None:
        graph = self.runner.graph
        if graph is None:
            self.log.warning("dropping graph_rebuild: the graph stages are disabled")
            return
        tenant_id = str(body.get("tenantId") or body.get("tenant_id") or "")
        if not tenant_id:
            # Acked by the caller: a rebuild with no tenant cannot be redelivered
            # into meaning anything.
            self.log.warning("dropping graph_rebuild without a tenant id")
            return
        document_id = str(body.get("documentId") or body.get("document_id") or "") or None
        async with self._semaphore:
            outcome = await run_graph_rebuild(
                graph, tenant_id=tenant_id, document_id=document_id, log=self.log
            )
        if outcome.error is not None:
            # Logged, not raised: the queue would redeliver a partly-successful
            # rebuild forever, re-writing the versions that already succeeded.
            self.log.error(
                "graph rebuild incomplete",
                documents=outcome.result.documents,
                cleared=outcome.cleared,
                reason=outcome.error,
            )

    async def _handle_graph_retry(self, body: dict[str, Any]) -> JobOutcome | None:
        """Re-attempt one version's projection (§7.4's `graph_pending` backlog)."""
        graph = self.runner.graph
        if graph is None:
            self.log.warning("dropping graph_retry: the graph stages are disabled")
            return None
        ref, instance_id = await self._claim(body)
        if ref is None:
            return None
        async with self._semaphore:
            record = await graph.repo.load_version(ref)
            outcome = await run_graph_retry(
                graph, ref, version=record.version, title=record.title, log=self.log
            )
            if outcome is None:
                # The version failed BEFORE stage 7 wrote an artifact, so there is
                # nothing to replay. A full ingest run is the fallback and is safe:
                # every stage is idempotent and embeddings are reused by hash.
                return await run_ingest_job(self.runner, ref, instance_id)
        if outcome.error is not None:
            self.log.error("graph retry failed", version_id=ref.version_id, reason=outcome.error)
        return None

    async def _claim(self, body: dict[str, Any]) -> tuple[IngestJobRef | None, str]:
        """Resolve the queue message into a claimed job row (§7.1 idempotency)."""
        tenant_id = str(body.get("tenantId") or body.get("tenant_id") or "")
        document_id = str(body.get("documentId") or body.get("document_id") or "")
        version_id = str(body.get("versionId") or body.get("version_id") or "")
        instance_id = str(body.get("workflowInstanceId") or body.get("workflow_instance_id") or "")
        request_id = str(body.get("requestId") or body.get("request_id") or "")
        attempt_raw = body.get("attempt", 0)
        attempt = int(attempt_raw) if isinstance(attempt_raw, int) else 0

        if not tenant_id or not version_id:
            self.log.warning("dropping ingest message without tenant/version ids")
            return None, instance_id
        try:
            ref = await self.repo.claim_job(
                tenant_id=tenant_id,
                document_id=document_id,
                version_id=version_id,
                attempt=attempt,
                request_id=request_id,
            )
        except IngestError as error:
            # A message we cannot claim is poison: ack it so the queue does not
            # redeliver forever. Neon already records the failure (§7.4).
            self.log.error("could not claim ingest job", code=error.code.value)
            return None, instance_id
        return ref, instance_id

    async def run_batch(self, client: QueueClient) -> int:
        """Pull up to `free_slots` messages and process them concurrently."""
        slots = self.free_slots
        if slots == 0:
            return 0
        result = await client.pull(batch_size=slots)
        if not result.messages:
            return 0
        await asyncio.gather(*(self._handle_and_ack(client, m) for m in result.messages))
        return len(result.messages)

    async def _handle_and_ack(self, client: QueueClient, message: QueueMessage) -> None:
        try:
            await self.handle(message)
        except Exception as error:  # one bad job must not kill the loop
            # Do NOT ack: the visibility timeout redelivers it (§4.6). The type
            # is logged, never the message, which can carry content (§12.4).
            self.log.error(
                "ingest job crashed; leaving it for redelivery",
                error_type=type(error).__name__,
            )
            return
        await client.ack([message.receipt or message.id])


async def serve(worker: Worker, client: QueueClient, *, stop: asyncio.Event | None = None) -> None:
    """Adaptive polling loop (§4.6)."""
    policy = worker.policy.worker
    idle_ms = policy.poll_idle_ms
    busy_ms = max(1, policy.poll_busy_ms)
    while stop is None or not stop.is_set():
        handled = await worker.run_batch(client)
        if handled > 0:
            idle_ms = busy_ms
        else:
            await asyncio.sleep(idle_ms / 1000)
            idle_ms = min(idle_ms * 2, policy.poll_idle_ms)


def _require(settings: Settings, policy: IngestionPolicy) -> None:
    """Fail fast on missing config, naming the keys only (§17 rule 5)."""
    settings.require(
        "database_url", "r2_account_id", "r2_access_key_id", "r2_secret_access_key", "r2_bucket"
    )
    if not settings.embed_model:
        raise IngestError(
            IngestErrorCode.INTERNAL, "EMBED_MODEL is not configured (§3.5)", stage="embed"
        )
    if not settings.ai_gateway_base_url or not settings.gemini_api_key:
        raise IngestError(
            IngestErrorCode.INTERNAL,
            "AI_GATEWAY_BASE_URL and GEMINI_API_KEY are required (§5.2)",
            stage="embed",
        )
    if not settings.cf_account_id or not settings.queue_ingest_id or not settings.queue_api_token:
        raise IngestError(
            IngestErrorCode.INTERNAL,
            "CF_ACCOUNT_ID, QUEUE_INGEST_ID and QUEUE_API_TOKEN are required (§4.6)",
            stage="fetch",
        )
    del policy


def build_worker(settings: Settings | None = None) -> tuple[Worker, NeonIngestRepository]:
    """Wire real adapters. Tests call `build_worker_for` with fakes instead."""
    config = settings or load_settings()
    policy = load_ingestion_policy()
    prices = load_price_book()
    _require(config, policy)

    assert config.r2_account_id and config.r2_access_key_id and config.r2_secret_access_key
    assert config.r2_bucket and config.database_url
    assert config.ai_gateway_base_url and config.gemini_api_key and config.embed_model

    repo = NeonIngestRepository(config.database_url, heartbeat_seconds=policy.worker.heartbeat_s)
    pipeline = PipelineDeps(
        objects=R2ObjectStore(
            account_id=config.r2_account_id,
            access_key_id=config.r2_access_key_id,
            secret_access_key=config.r2_secret_access_key,
            bucket=config.r2_bucket,
        ),
        parser=PyMuPdfParser(),
        embedder=GeminiEmbedder(
            base_url=config.ai_gateway_base_url,
            api_key=config.gemini_api_key,
            model=config.embed_model,
            dims=policy.embedding.dims,
            batch_size=policy.embedding.batch_size,
            truncate_dims=policy.embedding.truncate_dims,
            normalize=policy.embedding.normalize,
        ),
        repo=repo,
        policy=policy,
        now_ms=lambda: int(time.time() * 1000),
    )
    runner = RunnerDeps(
        pipeline=pipeline,
        events=WorkflowEventSender(
            account_id=str(config.cf_account_id),
            workflow_name=INGEST_WORKFLOW_NAME,
            api_token=str(config.queue_api_token),
        ),
        scanner=ChunkScanner(policy.scan),
        prices=prices,
        logger=get_logger(),
        graph=build_graph_stages(config, pipeline, repo),
    )
    worker = Worker(
        runner=runner,
        repo=repo,
        policy=policy,
        log=get_logger(),
        _semaphore=asyncio.Semaphore(policy.worker.max_concurrent_documents),
    )
    return worker, repo


def build_graph_stages(
    config: Settings, pipeline: PipelineDeps, repo: NeonIngestRepository
) -> GraphStageDeps | None:
    """Stages 7-9, or None when the graph is not configured.

    Missing Neo4j credentials or a missing extraction model produce None and a
    warning rather than a boot failure, because a worker that cannot build a graph
    must still ingest: the document is searchable without it (§7.4). What it must
    not do is pretend — `mark_searchable` leaves `graph_pending = true`, so the gap
    is visible in the admin API instead of silent.

    The write catalog is loaded at boot and fails hard: a missing or malformed
    `graph/` directory is a broken image, not a runtime condition (§12.3 rule 3 —
    the catalog is closed, and discovering that per job would be too late).
    """
    log = get_logger()
    if not config.graph_stages_enabled:
        log.warning("graph stages disabled by config; documents stay graph_pending")
        return None
    if not config.neo4j_password:
        log.warning("NEO4J_PASSWORD is not set; ingest will skip stages 7-9")
        return None
    if not config.model_extract:
        log.warning("MODEL_EXTRACT is not set; ingest will skip stages 7-9")
        return None

    root = Path(config.graph_dir) if config.graph_dir else graph_dir()
    writes = load_catalog(root / "writes", WriteTemplate, schema=root / "schema.cypher")

    return GraphStageDeps(
        objects=pipeline.objects,
        repo=repo,
        embedder=pipeline.embedder,
        generator=GeminiGenerator(
            base_url=str(config.ai_gateway_base_url),
            api_key=str(config.gemini_api_key),
            model=str(config.model_extract),
            max_output_tokens=config.extract_max_output_tokens,
            cache_key_header=config.gateway_cache_key_header,
            cache_ttl_s=config.gateway_cache_ttl_s,
        ),
        store=Neo4jGraphStore.from_settings(config),
        writes=writes,
        # Replaced per job from `tenants.settings` (§7.2 stage 7): the base
        # ontology is only the starting point.
        ontology=Ontology(),
        extraction=ExtractionSettings(
            batch_size=config.extract_batch_size,
            max_entities_per_chunk=config.extract_max_entities,
            max_relations_per_chunk=config.extract_max_relations,
            min_confidence=config.extract_min_confidence,
            model=str(config.model_extract),
        ),
        resolution=ResolutionSettings(
            similarity_threshold=config.resolve_similarity_threshold,
            adjudicate_floor=config.resolve_adjudicate_floor,
            adjudication_budget=config.resolve_adjudication_budget,
        ),
        # Replaced per job with the version's own space (§6.1): entity vectors must
        # live in the same space as the chunks they point at.
        space_id="",
    )


def build_worker_for(
    *,
    pipeline: PipelineDeps,
    events: Any,
    prices: Any,
    repo: Any,
    log: structlog.stdlib.BoundLogger | None = None,
    graph: GraphStageDeps | None = None,
) -> Worker:
    """Assemble a Worker from fakes (tests and `wrangler dev`-style local runs).

    `graph=None` is the Phase-1 shape and still a supported production shape: a
    worker with no Neo4j ingests and leaves `graph_pending` set (§7.4).
    """
    policy = pipeline.policy
    runner = RunnerDeps(
        pipeline=pipeline,
        events=events,
        scanner=ChunkScanner(policy.scan),
        prices=prices,
        logger=log or get_logger(),
        graph=graph,
    )
    return Worker(
        runner=runner,
        repo=repo,
        policy=policy,
        log=log or get_logger(),
        _semaphore=asyncio.Semaphore(policy.worker.max_concurrent_documents),
    )


def build_client(settings: Settings | None = None) -> QueueClient:
    config = settings or load_settings()
    if config.cf_account_id and config.queue_ingest_id and config.queue_api_token:
        return HttpQueueClient(
            account_id=config.cf_account_id,
            queue_id=config.queue_ingest_id,
            api_token=config.queue_api_token,
        )
    # Local dev without Cloudflare: an in-memory queue seeded with one job.
    fake = FakeQueueClient()
    fake.enqueue({"kind": "ingest", "versionId": "local-dev", "tenantId": "local-dev"})
    return fake


async def amain() -> None:
    configure_logging("ingest-worker")
    settings = load_settings()
    worker, repo = build_worker(settings)
    await repo.start()
    client = build_client(settings)
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        # Windows/CI may not support loop signals; the process still exits.
        with contextlib.suppress(NotImplementedError, RuntimeError):
            loop.add_signal_handler(sig, stop.set)
    started = time.time()
    try:
        await serve(worker, client, stop=stop)
    finally:
        graph = worker.runner.graph
        if graph is not None:
            # A leaked Neo4j connection pool keeps the server's 3 GB heap busy after
            # the worker is gone (§7.3), so closing it is part of stopping.
            with contextlib.suppress(Exception):
                await graph.store.close()
        await repo.close()
        get_logger().info("ingest-worker stopped", uptime_s=round(time.time() - started, 3))


def main() -> None:
    asyncio.run(amain())


__all__: Sequence[str] = (
    "INGEST_WORKFLOW_NAME",
    "Worker",
    "amain",
    "build_client",
    "build_graph_stages",
    "build_worker",
    "build_worker_for",
    "main",
    "serve",
)


if __name__ == "__main__":
    main()
