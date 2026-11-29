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
from typing import Any

import structlog

from ingest_graph.adapters.gemini import GeminiEmbedder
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
from ingest_graph.observability import configure_logging, get_logger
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
        kind = str(body.get("kind", ""))
        if kind != "ingest":
            # graph_rebuild / graph_retry are Phase 2 (§7.2 stages 7-9).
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
    )
    worker = Worker(
        runner=runner,
        repo=repo,
        policy=policy,
        log=get_logger(),
        _semaphore=asyncio.Semaphore(policy.worker.max_concurrent_documents),
    )
    return worker, repo


def build_worker_for(
    *,
    pipeline: PipelineDeps,
    events: Any,
    prices: Any,
    repo: Any,
    log: structlog.stdlib.BoundLogger | None = None,
) -> Worker:
    """Assemble a Worker from fakes (tests and `wrangler dev`-style local runs)."""
    policy = pipeline.policy
    runner = RunnerDeps(
        pipeline=pipeline,
        events=events,
        scanner=ChunkScanner(policy.scan),
        prices=prices,
        logger=log or get_logger(),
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
        await repo.close()
        get_logger().info("ingest-worker stopped", uptime_s=round(time.time() - started, 3))


def main() -> None:
    asyncio.run(amain())


__all__: Sequence[str] = (
    "INGEST_WORKFLOW_NAME",
    "Worker",
    "amain",
    "build_client",
    "build_worker",
    "build_worker_for",
    "main",
    "serve",
)


if __name__ == "__main__":
    main()
