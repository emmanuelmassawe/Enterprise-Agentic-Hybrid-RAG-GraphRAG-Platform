# pyright: basic
# TestClient/httpx stubs are partially unknown; tests are checked in basic mode.
"""ingest-worker tests: pull/ack cycle with the fake queue client."""

from __future__ import annotations

import pytest

from ingest_graph.entrypoints.ingest_worker import run_once
from ingest_graph.queue import FakeQueueClient


@pytest.mark.asyncio
async def test_run_once_pulls_and_acks() -> None:
    fake = FakeQueueClient()
    fake.enqueue({"kind": "ingest", "version_id": "v1", "tenant_id": "t1"})
    handled = await run_once(fake)
    assert handled == 1
    assert len(fake.acked) == 1


@pytest.mark.asyncio
async def test_run_once_empty_pull() -> None:
    fake = FakeQueueClient()
    handled = await run_once(fake)
    assert handled == 0
    assert fake.acked == []
