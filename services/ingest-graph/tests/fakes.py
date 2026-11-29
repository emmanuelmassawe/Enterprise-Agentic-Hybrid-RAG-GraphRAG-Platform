# pyright: basic
"""Shared fakes for the ingestion pipeline (mirrors `apps/api/src/testing/fakes.ts`).

Every fake implements the port in `domain/ports.py` exactly, records what it was
asked to do, and can be told to fail. Nothing here touches a network, a disk
path outside the repo, or a vendor SDK — the pipeline tests must run in CI with
no credentials (§17 rule 9).
"""

from __future__ import annotations

from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from typing import Any

import structlog

from ingest_graph.domain.chunking import PageText, ParsedDocument
from ingest_graph.domain.errors import IngestError, IngestErrorCode
from ingest_graph.domain.policies import IngestionPolicy
from ingest_graph.domain.ports import (
    EmbeddingResult,
    IngestJobRef,
    IngestStats,
    StoredChunk,
    UsageEvent,
    VersionRecord,
)
from ingest_graph.domain.pricing import PriceBook, PriceRow
from ingest_graph.domain.scanning import ChunkScanner
from ingest_graph.domain.vectors import l2_normalize
from ingest_graph.pipeline.runner import RunnerDeps
from ingest_graph.pipeline.stages import PipelineDeps

TEST_MODEL = "test-embed-001"
TEST_SPACE = "space_default"
TENANT = "11111111-1111-4111-8111-111111111111"
DOCUMENT = "22222222-2222-4222-8222-222222222222"
VERSION = "33333333-3333-4333-8333-333333333333"
JOB = "44444444-4444-4444-8444-444444444444"


def ref(**overrides: Any) -> IngestJobRef:
    base: dict[str, Any] = {
        "tenant_id": TENANT,
        "document_id": DOCUMENT,
        "version_id": VERSION,
        "job_id": JOB,
        "request_id": "req_test",
        "attempt": 1,
    }
    base.update(overrides)
    return IngestJobRef(**base)


def document(*pages: str) -> ParsedDocument:
    """One page per markdown string, numbered from 1 like the parser does."""
    return ParsedDocument(
        pages=tuple(PageText(page=index + 1, markdown=text) for index, text in enumerate(pages))
    )


def version_record(**overrides: Any) -> VersionRecord:
    base: dict[str, Any] = {
        "document_id": DOCUMENT,
        "version_id": VERSION,
        "version": 1,
        "r2_key": f"tenants/{TENANT}/documents/{DOCUMENT}/v1/original.pdf",
        "sha256": "",  # empty means "do not verify" (§4.5 A.3)
        "size_bytes": 1024,
        "embedding_space_id": TEST_SPACE,
    }
    base.update(overrides)
    return VersionRecord(**base)


def fake_vector(text: str, dims: int = 8) -> list[float]:
    """Deterministic, L2-normalized — same contract as the api's `fakeVector`."""
    raw = [float((ord(char) * (index + 1)) % 97) - 48.0 for index, char in enumerate(text[:dims])]
    if not raw:
        raw = [1.0] * dims
    while len(raw) < dims:
        raw.append(float(len(raw) % 7) - 3.0)
    return l2_normalize(raw[:dims])


def price_book(rate: float = 0.15) -> PriceBook:
    """A book with exactly one row so costs are hand-checkable (§14.3)."""
    return PriceBook(
        [
            PriceRow(
                provider="google", model=TEST_MODEL, unit="input_tokens", micro_usd_per_unit=rate
            )
        ],
        reviewed_at="2026-11-29",
    )


class FakeObjectStore:
    """R2 stand-in. `fail_gets` makes the next N reads raise (retry tests)."""

    def __init__(self, objects: dict[str, bytes] | None = None, *, fail_gets: int = 0) -> None:
        self.objects: dict[str, bytes] = dict(objects or {})
        self.puts: list[tuple[str, str, int]] = []
        self.gets: list[str] = []
        self.fail_gets = fail_gets

    async def get(self, key: str) -> bytes:
        self.gets.append(key)
        if self.fail_gets > 0:
            self.fail_gets -= 1
            raise IngestError(
                IngestErrorCode.INTERNAL, "transient object store failure", stage="fetch"
            )
        if key not in self.objects:
            raise IngestError(IngestErrorCode.CORRUPT_PDF, f"missing object {key}", stage="fetch")
        return self.objects[key]

    async def put(self, key: str, data: bytes, content_type: str) -> None:
        self.objects[key] = data
        self.puts.append((key, content_type, len(data)))


class FakeParser:
    """PDF parser stand-in: canned pages, or a typed failure."""

    def __init__(self, result: ParsedDocument | None = None, *, error: Exception | None = None):
        self.result = result or document("# Title\n\nSome text.")
        self.error = error
        self.calls: list[int] = []
        self.model = "not-used"

    def parse(self, pdf_bytes: bytes) -> ParsedDocument:
        self.calls.append(len(pdf_bytes))
        if self.error is not None:
            raise self.error
        return self.result


class FakeEmbedder:
    """Embedder stand-in with deterministic vectors and call accounting."""

    def __init__(
        self,
        *,
        model: str = TEST_MODEL,
        dims: int = 8,
        fail_calls: int = 0,
        error: Exception | None = None,
        wrong_length: bool = False,
    ) -> None:
        self.model = model
        self.dims = dims
        self.fail_calls = fail_calls
        self.error = error
        self.wrong_length = wrong_length
        self.batches: list[list[str]] = []
        self.tasks: list[str] = []
        self.texts_embedded = 0

    async def embed(self, texts: Sequence[str], task: str) -> EmbeddingResult:
        self.batches.append(list(texts))
        self.tasks.append(task)
        if self.error is not None:
            raise self.error
        if self.fail_calls > 0:
            self.fail_calls -= 1
            raise IngestError(
                IngestErrorCode.LLM_RATE_LIMITED, "transient provider throttle", stage="embed"
            )
        self.texts_embedded += len(texts)
        returned = list(texts[:-1]) if self.wrong_length else list(texts)
        return EmbeddingResult(
            vectors=[fake_vector(text, self.dims) for text in returned],
            provider="google",
            model=self.model,
            input_tokens=sum(max(1, len(text) // 4) for text in texts),
        )


class FakeRepo:
    """In-memory `IngestRepository`. Records every call for assertions."""

    def __init__(
        self,
        record: VersionRecord | None = None,
        *,
        reusable: dict[str, list[float]] | None = None,
        corpus_version: int = 7,
        version_error: Exception | None = None,
    ) -> None:
        self.record = record or version_record()
        self.reusable = dict(reusable or {})
        self.corpus_version = corpus_version
        self.version_error = version_error

        self.calls: list[str] = []
        self.claims: list[dict[str, Any]] = []
        self.stages: list[str] = []
        self.heartbeats = 0
        self.reuse_queries: list[list[str]] = []
        self.inserted: list[StoredChunk] = []
        self.space_ids: list[str] = []
        self.searchable: IngestStats | None = None
        self.finalized: IngestStats | None = None
        self.failures: list[tuple[str, str, str]] = []
        self.usage: list[UsageEvent] = []

    async def claim_job(
        self, *, tenant_id: str, document_id: str, version_id: str, attempt: int, request_id: str
    ) -> IngestJobRef:
        self.calls.append("claim_job")
        self.claims.append(
            {
                "tenant_id": tenant_id,
                "document_id": document_id,
                "version_id": version_id,
                "attempt": attempt,
                "request_id": request_id,
            }
        )
        return ref(
            tenant_id=tenant_id,
            document_id=document_id,
            version_id=version_id,
            attempt=attempt,
            request_id=request_id,
        )

    async def load_version(self, ref: IngestJobRef) -> VersionRecord:
        self.calls.append("load_version")
        if self.version_error is not None:
            raise self.version_error
        return self.record

    async def set_stage(self, ref: IngestJobRef, stage: str) -> None:
        # Every call is tenant-scoped (§12.3): the fake refuses to guess.
        assert ref.tenant_id, "set_stage called without a tenant id"
        self.calls.append(f"set_stage:{stage}")
        self.stages.append(stage)

    async def heartbeat(self, ref: IngestJobRef) -> None:
        self.calls.append("heartbeat")
        self.heartbeats += 1

    async def reusable_embeddings(
        self, ref: IngestJobRef, space_id: str, hashes: Sequence[str]
    ) -> dict[str, list[float]]:
        self.calls.append("reusable_embeddings")
        self.reuse_queries.append(list(hashes))
        self.space_ids.append(space_id)
        return {h: self.reusable[h] for h in hashes if h in self.reusable}

    async def insert_chunks(
        self, ref: IngestJobRef, space_id: str, chunks: Sequence[StoredChunk]
    ) -> int:
        self.calls.append("insert_chunks")
        self.space_ids.append(space_id)
        self.inserted.extend(chunks)
        return len(chunks)

    async def mark_searchable(self, ref: IngestJobRef, stats: IngestStats) -> None:
        self.calls.append("mark_searchable")
        self.searchable = stats

    async def finalize(self, ref: IngestJobRef, stats: IngestStats) -> int:
        self.calls.append("finalize")
        self.finalized = stats
        return self.corpus_version

    async def fail(self, ref: IngestJobRef, code: str, detail: str, stage: str) -> None:
        self.calls.append("fail")
        self.failures.append((code, detail, stage))

    async def record_usage(self, ref: IngestJobRef, events: Sequence[UsageEvent]) -> int:
        self.calls.append("record_usage")
        self.usage.extend(events)
        return len(events)


class FakeEvents:
    """Workflow Events API stand-in (§4.5 A.4)."""

    def __init__(self, *, fail: bool = False) -> None:
        self.sent: list[tuple[str, dict[str, object]]] = []
        self.fail = fail

    async def send_ingest_done(self, instance_id: str, payload: dict[str, object]) -> None:
        if self.fail:
            raise IngestError(IngestErrorCode.INTERNAL, "events api unreachable", stage="finalize")
        self.sent.append((instance_id, payload))


@dataclass
class Harness:
    """A fully wired pipeline + runner over fakes."""

    objects: FakeObjectStore
    parser: FakeParser
    embedder: FakeEmbedder
    repo: FakeRepo
    events: FakeEvents
    policy: IngestionPolicy
    clock: list[int] = field(default_factory=lambda: [1_000])

    def now_ms(self) -> int:
        self.clock[0] += 5
        return self.clock[0]

    def pipeline(self) -> PipelineDeps:
        return PipelineDeps(
            objects=self.objects,
            parser=self.parser,
            embedder=self.embedder,
            repo=self.repo,
            policy=self.policy,
            now_ms=self.now_ms,
        )


def quiet_logger() -> Any:
    """The configured structlog logger; `tests/conftest.py` captures its events."""
    return structlog.get_logger()


async def no_sleep(_seconds: float) -> None:
    """Backoff without waiting: tests assert the delay, never spend it."""
    return None


def runner_deps(
    harness: Harness,
    *,
    prices: PriceBook | None = None,
    logger: Any = None,
    sleep: Callable[[float], Any] | None = None,
    rng: Callable[[], float] | None = None,
) -> RunnerDeps:
    """A `RunnerDeps` over the harness fakes with a fixed jitter source."""
    return RunnerDeps(
        pipeline=harness.pipeline(),
        events=harness.events,
        scanner=ChunkScanner(harness.policy.scan),
        prices=prices or price_book(),
        logger=logger if logger is not None else quiet_logger(),
        sleep=sleep or no_sleep,
        rng=rng or (lambda: 0.5),
    )
