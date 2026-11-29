"""ingest-worker entrypoint (agent.md §4.3, §7.1): queue consumer.

Phase 0 skeleton: pulls/acks a test queue message with adaptive polling
(short when busy, backing off to QUEUE_POLL_IDLE_MS when idle). The
staged ingestion pipeline (fetch → parse → … → finalize, §7.2) lands in
Phase 1. No inbound routes by design — outbound HTTPS only.

Backpressure: the worker pulls only when it has a free pool slot
(batch size = free slots), so a heavy PDF can never starve graph-api
(ADR-0006). Job state lives in Neon (ingestion_jobs); the queue is a
buffer, not a source of truth (§4.6).
"""

from __future__ import annotations

import asyncio
import time

from ingest_graph.config import load_settings
from ingest_graph.observability import configure_logging, get_logger
from ingest_graph.queue import FakeQueueClient, HttpQueueClient, QueueClient


async def run_once(client: QueueClient, max_parallel: int = 2) -> int:
    """Pull one batch and ack it. Returns messages handled (Phase 0: log only)."""
    log = get_logger()
    result = await client.pull(batch_size=max_parallel)
    receipts: list[str] = []
    for msg in result.messages:
        # Phase 1: dispatch to the staged pipeline by msg.body["kind"]
        # (ingest | graph_rebuild | graph_retry), checkpointing
        # ingestion_jobs.stage. Phase 0: acknowledge the test message.
        log.info("ingest job received (phase 0 stub)", job_id=msg.id, kind=msg.body.get("kind"))
        receipts.append(msg.receipt or msg.id)
    if receipts:
        await client.ack(receipts)
    return len(result.messages)


async def serve(client: QueueClient, idle_poll_ms: int = 15_000) -> None:
    """Adaptive polling loop (§4.6): short when busy, back off when idle."""
    log = get_logger()
    idle_ms = idle_poll_ms
    while True:
        handled = await run_once(client)
        if handled > 0:
            idle_ms = 500  # busy: poll again soon
        else:
            await asyncio.sleep(idle_ms / 1000)
            idle_ms = min(idle_ms * 2, idle_poll_ms)  # back off to idle cap
        log.debug("poll cycle", handled=handled, next_idle_ms=idle_ms)


def build_client() -> QueueClient:
    settings = load_settings()
    if settings.cf_account_id and settings.queue_ingest_id and settings.queue_api_token:
        return HttpQueueClient(
            account_id=settings.cf_account_id,
            queue_id=settings.queue_ingest_id,
            api_token=settings.queue_api_token,
        )
    # Local dev without Cloudflare: in-memory fake (seeded with a test job).
    fake = FakeQueueClient()
    fake.enqueue({"kind": "ingest", "version_id": "test-version", "tenant_id": "test-tenant"})
    return fake


def main() -> None:
    configure_logging("ingest-worker")
    settings = load_settings()
    client = build_client()
    started = time.time()
    asyncio.run(serve(client, idle_poll_ms=settings.queue_poll_idle_ms))
    get_logger().info("ingest-worker stopped", uptime_s=time.time() - started)


if __name__ == "__main__":
    main()
