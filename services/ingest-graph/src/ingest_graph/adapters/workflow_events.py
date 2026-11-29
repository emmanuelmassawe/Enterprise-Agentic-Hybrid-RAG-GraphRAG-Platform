"""Workflow Events sender (agent.md §3.3, §4.5 A.4).

The worker has no inbound route, so it signals completion **outbound** over the
Cloudflare REST API:

    POST /accounts/{account}/workflows/{name}/instances/{instance}/events/{event_type}

verified against developers.cloudflare.com on 2026-11-29. Constraints that
shape this code:

* `event_type` is ≤ 100 chars and allows letters, digits, `-` and `_` only —
  **no dots**, which is why the contract uses `ingest-done`;
* an event sent before the instance reaches `waitForEvent` is **buffered**, so
  signalling early is safe and we never poll for readiness;
* the instance id is the deterministic `ingest:{versionId}` the api Worker
  created, so a redelivered job signals the same instance (§17 rule 3).

A failed signal is raised as `internal`, which the retry policy treats as
transient: the Workflow's own timeout is the outer safety net (§4.5 A.4), so a
lost event degrades to one Neon check, not to a stuck document.
"""

from __future__ import annotations

import httpx

from ingest_graph.domain.errors import IngestError, IngestErrorCode


class WorkflowEventSender:
    """`EventSender` port over the Cloudflare Workflows Events REST API."""

    def __init__(
        self,
        *,
        account_id: str,
        workflow_name: str,
        api_token: str,
        event_type: str = "ingest-done",
        base_url: str = "https://api.cloudflare.com/client/v4",
        timeout_s: float = 30.0,
        client: httpx.AsyncClient | None = None,
    ) -> None:
        if not _valid_event_type(event_type):
            raise IngestError(
                IngestErrorCode.INTERNAL,
                "event type must be 1-100 chars of letters, digits, '-' or '_'",
                stage="finalize",
            )
        self._url = (
            f"{base_url.rstrip('/')}/accounts/{account_id}/workflows/{workflow_name}/instances"
        )
        self._token = api_token
        self._event_type = event_type
        self._timeout = timeout_s
        self._client = client

    async def send_ingest_done(self, instance_id: str, payload: dict[str, object]) -> None:
        if not instance_id:
            raise IngestError(
                IngestErrorCode.INTERNAL, "workflow instance id is empty", stage="finalize"
            )
        url = f"{self._url}/{instance_id}/events/{self._event_type}"
        client = self._client or httpx.AsyncClient(timeout=self._timeout)
        try:
            response = await client.post(
                url,
                json=payload,
                headers={
                    "content-type": "application/json",
                    "authorization": f"Bearer {self._token}",
                },
            )
        except httpx.HTTPError as exc:
            raise IngestError(
                IngestErrorCode.INTERNAL,
                f"could not signal the workflow: {type(exc).__name__}",
                stage="finalize",
            ) from exc
        finally:
            if self._client is None:
                await client.aclose()

        if response.status_code >= 400:
            # Status only: the response body can echo the payload (§12.4).
            raise IngestError(
                IngestErrorCode.INTERNAL,
                f"workflow event rejected with HTTP {response.status_code}",
                stage="finalize",
            )


def _valid_event_type(value: str) -> bool:
    if not 1 <= len(value) <= 100:
        return False
    return all(c.isalnum() or c in "-_" for c in value)
