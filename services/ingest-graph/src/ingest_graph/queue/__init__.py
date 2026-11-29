"""Cloudflare Queues pull client (agent.md §4.6, ADR-0007).

ingest-worker pulls `ingest-jobs` over outbound HTTPS (no inbound route).
Messages carry ids/metadata only — never document text, prompts or PII.
Delivery is at-least-once: consumers must be idempotent.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Protocol


@dataclass
class QueueMessage:
    id: str
    body: dict[str, object]
    receipt: str = ""
    attempts: int = 0


@dataclass
class PullResult:
    messages: list[QueueMessage]


class QueueClient(Protocol):
    """Port: pull/ack/publish against a Cloudflare Queue (or a local fake)."""

    async def pull(self, batch_size: int) -> PullResult: ...

    async def ack(self, receipts: list[str]) -> None: ...

    async def publish(self, bodies: list[dict[str, object]]) -> int:
        """Enqueue messages. Ids only — never document text (§4.6)."""
        ...


class FakeQueueClient:
    """In-memory fake for tests and local dev (no Cloudflare needed)."""

    def __init__(self, messages: list[QueueMessage] | None = None) -> None:
        self._messages: list[QueueMessage] = list(messages or [])
        self.acked: list[str] = []
        self.published: list[dict[str, object]] = []

    def enqueue(self, body: dict[str, object]) -> None:
        self._messages.append(QueueMessage(id=f"msg_{len(self._messages)}", body=body))

    async def publish(self, bodies: list[dict[str, object]]) -> int:
        for body in bodies:
            self.published.append(body)
            self.enqueue(body)
        return len(bodies)

    async def pull(self, batch_size: int) -> PullResult:
        batch = self._messages[:batch_size]
        self._messages = self._messages[batch_size:]
        return PullResult(messages=batch)

    async def ack(self, receipts: list[str]) -> None:
        self.acked.extend(receipts)


class HttpQueueClient:
    """Cloudflare Queues HTTP pull consumer (agent.md §3.3).

    POST /accounts/{id}/queues/{queue_id}/messages/pull and .../ack with
    an API token holding queues_read + queues_write. Short polling: an
    empty pull returns immediately. Visibility timeout is set on the
    queue (default 30 min ≥ max job time, §4.6).
    """

    def __init__(
        self,
        account_id: str,
        queue_id: str,
        api_token: str,
        base_url: str = "https://api.cloudflare.com/client/v4",
    ) -> None:
        self._base = f"{base_url}/accounts/{account_id}/queues/{queue_id}/messages"
        self._token = api_token

    async def pull(self, batch_size: int) -> PullResult:
        import httpx

        async with httpx.AsyncClient(timeout=30) as client:
            res = await client.post(
                f"{self._base}/pull",
                json={"batch_size": batch_size},
                headers={"Authorization": f"Bearer {self._token}"},
            )
            res.raise_for_status()
            data = res.json()
        messages = [
            QueueMessage(
                id=str(m.get("id", "")),
                body=m.get("body", {}),
                receipt=str(m.get("receipt", "")),
            )
            for m in data.get("result", {}).get("messages", [])
        ]
        return PullResult(messages=messages)

    async def ack(self, receipts: list[str]) -> None:
        if not receipts:
            return
        import httpx

        async with httpx.AsyncClient(timeout=30) as client:
            res = await client.post(
                f"{self._base}/ack",
                json={"receipts": receipts},
                headers={"Authorization": f"Bearer {self._token}"},
            )
            res.raise_for_status()

    async def publish(self, bodies: list[dict[str, object]]) -> int:
        """Bulk-publish over the Cloudflare Queues REST API (§3.3, §4.6).

        `POST …/messages/bulk` with `{"messages": [{"body": …}]}`. The token needs
        `queues_write` in addition to the `queues_read` the pull consumer uses.
        """
        if not bodies:
            return 0
        import httpx

        async with httpx.AsyncClient(timeout=30) as client:
            res = await client.post(
                f"{self._base}/bulk",
                json={"messages": [{"body": body} for body in bodies]},
                headers={"Authorization": f"Bearer {self._token}"},
            )
            res.raise_for_status()
        return len(bodies)
