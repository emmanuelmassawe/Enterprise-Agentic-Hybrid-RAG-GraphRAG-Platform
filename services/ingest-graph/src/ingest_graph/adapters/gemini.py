"""Gemini embedding adapter (agent.md §7.2 stage 5, §13.1, §5.2).

Mirrors `apps/api/src/adapters/gemini.ts` exactly: same endpoint path, same
`batchEmbedContents` body, same `x-goog-api-key` header, same
truncate-then-L2-normalize. One contract, two runtimes — if a live-docs check
shows drift, both files change together.

Rules honored here:
  * always through the **AI Gateway** base URL, so cache, spend limits and
    analytics live in one place (§5.2);
  * model id comes from config, never a constant (§3.5, ADR-0011);
  * an error response body is **never** logged or raised: it can echo prompt
    content (§12.4);
  * 429/5xx map to `llm_rate_limited`, which the retry policy treats as
    transient (§7.4).
"""

from __future__ import annotations

from collections.abc import AsyncGenerator, Sequence
from contextlib import asynccontextmanager
from typing import Any

import httpx

from ingest_graph.domain.coerce import as_float, as_list, as_mapping
from ingest_graph.domain.errors import IngestError, IngestErrorCode
from ingest_graph.domain.hashing import estimate_tokens
from ingest_graph.domain.ports import EmbeddingResult
from ingest_graph.domain.vectors import prepare

EMBED_PATH = "google-ai/generative-language/v1beta/models"


class GeminiEmbedder:
    """`Embedder` port over the Gemini REST API via Cloudflare AI Gateway."""

    def __init__(
        self,
        *,
        base_url: str,
        api_key: str,
        model: str,
        dims: int,
        batch_size: int = 64,
        truncate_dims: bool = True,
        normalize: bool = True,
        timeout_s: float = 60.0,
        client: httpx.AsyncClient | None = None,
    ) -> None:
        if not model:
            # §3.5: model ids rotate; a blank id must fail at boot, not at call.
            raise IngestError(
                IngestErrorCode.INTERNAL, "EMBED_MODEL is not configured", stage="embed"
            )
        self.model = model
        self.provider = "google"
        self._base = base_url.rstrip("/")
        self._api_key = api_key
        self._dims = dims
        self._batch_size = max(1, batch_size)
        self._truncate = truncate_dims
        self._normalize = normalize
        self._timeout = timeout_s
        self._external = client

    async def embed(self, texts: Sequence[str], task: str) -> EmbeddingResult:
        if not texts:
            return EmbeddingResult(
                vectors=[], provider=self.provider, model=self.model, input_tokens=0
            )

        vectors: list[list[float]] = []
        tokens = 0
        async with self._client() as client:
            for start in range(0, len(texts), self._batch_size):
                batch = list(texts[start : start + self._batch_size])
                tokens += sum(estimate_tokens(t) for t in batch)
                body: dict[str, Any] = {
                    "requests": [
                        {
                            "model": f"models/{self.model}",
                            "taskType": task,
                            "contents": [{"parts": [{"text": text}]}],
                            "outputDimensionality": self._dims,
                        }
                        for text in batch
                    ]
                }
                payload = await self._post(client, body)
                embeddings = as_list(payload.get("embeddings"))
                if len(embeddings) != len(batch):
                    raise IngestError(
                        IngestErrorCode.LLM_INVALID_OUTPUT,
                        f"embedder returned {len(embeddings)} vectors for {len(batch)} texts",
                        stage="embed",
                    )
                for item in embeddings:
                    entry = as_mapping(item)
                    if "values" not in entry:
                        raise IngestError(
                            IngestErrorCode.LLM_INVALID_OUTPUT,
                            "embedding entry has no values array",
                            stage="embed",
                        )
                    floats = [as_float(v) for v in as_list(entry.get("values"))]
                    vectors.append(
                        prepare(
                            floats,
                            dims=self._dims,
                            truncate_dims=self._truncate,
                            normalize=self._normalize,
                        )
                    )

        return EmbeddingResult(
            vectors=vectors, provider=self.provider, model=self.model, input_tokens=tokens
        )

    async def _post(self, client: httpx.AsyncClient, body: dict[str, Any]) -> dict[str, Any]:
        url = f"{self._base}/{EMBED_PATH}/{self.model}:batchEmbedContents"
        try:
            response = await client.post(
                url,
                json=body,
                headers={"content-type": "application/json", "x-goog-api-key": self._api_key},
            )
        except httpx.HTTPError as exc:
            raise IngestError(
                IngestErrorCode.LLM_RATE_LIMITED,
                f"embedding request could not complete: {type(exc).__name__}",
                stage="embed",
            ) from exc

        if response.status_code == 429 or response.status_code >= 500:
            raise IngestError(
                IngestErrorCode.LLM_RATE_LIMITED,
                f"embedding request returned HTTP {response.status_code}",
                stage="embed",
            )
        if response.status_code >= 400:
            # Status only: the body can echo submitted text (§12.4).
            raise IngestError(
                IngestErrorCode.LLM_INVALID_OUTPUT,
                f"embedding request returned HTTP {response.status_code}",
                stage="embed",
            )

        payload = as_mapping(response.json())
        if not payload:
            raise IngestError(
                IngestErrorCode.LLM_INVALID_OUTPUT,
                "embedding response is not an object",
                stage="embed",
            )
        return payload

    @asynccontextmanager
    async def _client(self) -> AsyncGenerator[httpx.AsyncClient, None]:
        """Own client normally; a test-injected one is borrowed, never closed."""
        if self._external is not None:
            yield self._external
            return
        async with httpx.AsyncClient(timeout=self._timeout) as client:
            yield client
