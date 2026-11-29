"""Gemini adapters: embeddings (stage 5) and structured generation (stage 7).

agent.md §7.2 stages 5 and 7, §13.1, §5.2.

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

import json
from collections.abc import AsyncGenerator, Sequence
from contextlib import asynccontextmanager
from typing import Any

import httpx

from ingest_graph.domain.coerce import as_float, as_list, as_mapping, as_str
from ingest_graph.domain.errors import IngestError, IngestErrorCode
from ingest_graph.domain.hashing import estimate_tokens
from ingest_graph.domain.ports import EmbeddingResult, GenerationResult
from ingest_graph.domain.vectors import prepare

EMBED_PATH = "google-ai/generative-language/v1beta/models"

# §3.4: "Use a custom cache key that includes `tenant_id` (verify the header
# name)." The name is config rather than a constant because it is the one part of
# this contract the spec itself marks unverified — ADR-0017 records that, and a
# live-docs check changes one default instead of one code path.
DEFAULT_CACHE_KEY_HEADER = "cf-aig-cache-key"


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


class GeminiGenerator:
    """`Generator` port: schema-constrained JSON over `:generateContent`.

    Mirrors `GeminiLlmProvider.generate` in `apps/api/src/adapters/gemini.ts` —
    same path, same headers, same `candidates[0].content.parts[*].text` join, same
    `usageMetadata` fallback to an estimate — with two additions the extraction
    path needs and the answer path does not:

    * `generationConfig.responseSchema` + `responseMimeType: application/json`, so
      the ontology is enforced by the model's own decoding rather than only asked
      for in the prompt (§7.2 stage 7);
    * a tenant-scoped AI Gateway cache key (§3.4, §13.1), sent only when the
      caller supplies one, because caching a synthesis call that carries document
      text across tenants would be a data leak (§13.1: "never … unless the cache
      key includes tenant_id").

    A truncated generation is an ERROR, not a partial answer: `finishReason =
    MAX_TOKENS` means the JSON was cut off mid-array, and the entities after the
    cut would be missing from the graph with nothing anywhere to say so (§17
    rule 5). Failing the stage lets the retry policy handle it and, if it keeps
    happening, leaves the version `searchable` with `graph_pending = true`.
    """

    def __init__(
        self,
        *,
        base_url: str,
        api_key: str,
        model: str,
        timeout_s: float = 60.0,
        max_output_tokens: int = 0,
        cache_key_header: str = DEFAULT_CACHE_KEY_HEADER,
        cache_ttl_s: int = 0,
        client: httpx.AsyncClient | None = None,
    ) -> None:
        if not model:
            raise IngestError(
                IngestErrorCode.INTERNAL, "MODEL_EXTRACT is not configured", stage="extract"
            )
        self.model = model
        # "google", not "gemini": this string is the pricing lookup key, and
        # policies/prices.yaml rows for Gemini are `provider: google`. A provider
        # name that does not match the price book prices every call at zero and
        # reports `priceMissing` instead (§14.3).
        self.provider = "google"
        self._base = base_url.rstrip("/")
        self._api_key = api_key
        self._timeout = timeout_s
        self._max_output_tokens = max(0, max_output_tokens)
        self._cache_key_header = cache_key_header
        self._cache_ttl_s = max(0, cache_ttl_s)
        self._external = client

    async def generate_json(
        self,
        *,
        instructions: str,
        text: str,
        schema: dict[str, Any],
        temperature: float = 0.0,
        cache_key: str | None = None,
    ) -> GenerationResult:
        generation: dict[str, Any] = {
            "temperature": temperature,
            "responseMimeType": "application/json",
        }
        if schema:
            generation["responseSchema"] = schema
        if self._max_output_tokens:
            generation["maxOutputTokens"] = self._max_output_tokens

        body: dict[str, Any] = {
            "contents": [{"role": "user", "parts": [{"text": text}]}],
            "generationConfig": generation,
        }
        if instructions:
            body["systemInstruction"] = {"parts": [{"text": instructions}]}

        headers = {"content-type": "application/json", "x-goog-api-key": self._api_key}
        if cache_key and self._cache_key_header:
            # §3.4 asks for a tenant-scoped custom cache key and flags the header
            # name as needing verification against the live docs; it is therefore
            # config, not a constant, and ADR-0017 records the open question.
            headers[self._cache_key_header] = cache_key
            if self._cache_ttl_s:
                headers["cf-aig-cache-ttl"] = str(self._cache_ttl_s)

        payload = await self._post(body, headers)

        candidates = as_list(payload.get("candidates"))
        candidate = as_mapping(candidates[0]) if candidates else {}
        content = as_mapping(candidate.get("content"))
        parts = [as_mapping(p).get("text", "") for p in as_list(content.get("parts"))]
        raw = "".join(as_str(p) for p in parts)

        finish = as_str(candidate.get("finishReason"))
        if finish.upper() == "MAX_TOKENS":
            raise IngestError(
                IngestErrorCode.LLM_INVALID_OUTPUT,
                "generation was truncated (finishReason=MAX_TOKENS); the JSON is incomplete",
                stage="extract",
            )

        try:
            parsed = json.loads(raw)
        except ValueError as exc:
            # Type name only: `raw` is model output about document text (§12.4).
            raise IngestError(
                IngestErrorCode.LLM_INVALID_OUTPUT,
                f"model returned unparseable JSON ({type(exc).__name__}, {len(raw)} chars)",
                stage="extract",
            ) from exc

        mapping = as_mapping(parsed)
        if not mapping:
            raise IngestError(
                IngestErrorCode.LLM_INVALID_OUTPUT,
                "model returned JSON that is not an object",
                stage="extract",
            )

        usage = as_mapping(payload.get("usageMetadata"))
        input_tokens = int(as_float(usage.get("promptTokenCount")))
        output_tokens = int(as_float(usage.get("candidatesTokenCount")))
        return GenerationResult(
            payload=mapping,
            provider=self.provider,
            model=self.model,
            # Fall back to an estimate exactly as the TS provider does, so a
            # gateway that omits usageMetadata still meters something rather than
            # reporting a free call (§14.3).
            input_tokens=input_tokens or estimate_tokens(text),
            output_tokens=output_tokens or estimate_tokens(raw),
            # Always False: AI Gateway does not report a cache hit in the response
            # body. Guessing True would under-report spend, and a budget that
            # under-reports is the unsafe direction (§14.3).
            cached=False,
        )

    async def _post(self, body: dict[str, Any], headers: dict[str, str]) -> dict[str, Any]:
        url = f"{self._base}/{EMBED_PATH}/{self.model}:generateContent"
        try:
            async with self._client() as client:
                response = await client.post(url, json=body, headers=headers)
        except httpx.HTTPError as exc:
            raise IngestError(
                IngestErrorCode.LLM_RATE_LIMITED,
                f"extraction request could not complete: {type(exc).__name__}",
                stage="extract",
            ) from exc

        if response.status_code == 429 or response.status_code >= 500:
            raise IngestError(
                IngestErrorCode.LLM_RATE_LIMITED,
                f"extraction request returned HTTP {response.status_code}",
                stage="extract",
            )
        if response.status_code >= 400:
            raise IngestError(
                IngestErrorCode.LLM_INVALID_OUTPUT,
                f"extraction request returned HTTP {response.status_code}",
                stage="extract",
            )
        try:
            parsed = response.json()
        except ValueError as exc:
            raise IngestError(
                IngestErrorCode.LLM_INVALID_OUTPUT,
                f"extraction response is not JSON ({type(exc).__name__})",
                stage="extract",
            ) from exc
        payload = as_mapping(parsed)
        if not payload:
            raise IngestError(
                IngestErrorCode.LLM_INVALID_OUTPUT,
                "extraction response is not an object",
                stage="extract",
            )
        return payload

    @asynccontextmanager
    async def _client(self) -> AsyncGenerator[httpx.AsyncClient, None]:
        if self._external is not None:
            yield self._external
            return
        async with httpx.AsyncClient(timeout=self._timeout) as client:
            yield client
