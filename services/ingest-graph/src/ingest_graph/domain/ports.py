"""Domain ports for ingestion (agent.md §18: entrypoints → pipeline → domain →
ports → adapters).

Every port is a `Protocol`, so the pipeline is testable with in-memory fakes
and no adapter can be reached by accident. Nothing here imports a vendor SDK.

Tenant scoping is structural: `IngestJobRef` carries the tenant id taken from
the queue message, and every repository call takes it explicitly. There is no
"current tenant" global to forget (§12.3).
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass, field
from typing import Any, Protocol

from ingest_graph.domain.chunking import ChunkDraft, ParsedDocument


@dataclass(frozen=True)
class IngestJobRef:
    """Identity of one ingestion job, straight off the queue message (§4.6).

    The message carries ids only — never document text — so this is everything
    the worker knows before it talks to Neon and R2.
    """

    tenant_id: str
    document_id: str
    version_id: str
    job_id: str
    request_id: str
    attempt: int = 0


@dataclass(frozen=True)
class VersionRecord:
    """The row the worker needs from `document_versions` (+ its document)."""

    document_id: str
    version_id: str
    version: int
    r2_key: str
    sha256: str
    size_bytes: int
    embedding_space_id: str | None


@dataclass(frozen=True)
class EmbeddingResult:
    vectors: list[list[float]]
    provider: str
    model: str
    input_tokens: int


@dataclass(frozen=True)
class StoredChunk:
    """A chunk ready for `INSERT INTO chunks` — embedding already normalized."""

    draft: ChunkDraft
    flags: tuple[str, ...]
    embedding: list[float] | None
    reused: bool


@dataclass
class IngestStats:
    """Aggregate numbers only (§4.6): safe to queue, log and store.

    Mutable on purpose — it is the job's accumulator, passed through the stages
    and read once at the end. Nothing outside the runner holds a reference.
    """

    pages: int = 0
    chunks: int = 0
    reused_chunks: int = 0
    flagged_chunks: int = 0
    embedded_chunks: int = 0
    tokens: int = 0
    cost_micro_usd: int = 0
    duration_ms: int = 0

    def as_dict(self) -> dict[str, int]:
        return {
            "pages": self.pages,
            "chunks": self.chunks,
            "reusedChunks": self.reused_chunks,
            "flaggedChunks": self.flagged_chunks,
            "embeddedChunks": self.embedded_chunks,
            "tokens": self.tokens,
            "costMicroUsd": self.cost_micro_usd,
            "durationMs": self.duration_ms,
        }


@dataclass(frozen=True)
class UsageEvent:
    """One metered provider call (§14.3), shaped like `usage_events`.

    Typed rather than a `dict[str, object]` so the price snapshot, token counts
    and cost cannot drift between the runner and the repository. `event_id` is
    deterministic per (job, attempt, call) so a redelivered message cannot
    double-count spend.
    """

    event_id: str
    ts: str  # RFC 3339, UTC
    kind: str  # "embedding" | "llm" | …
    provider: str
    model: str
    input_tokens: int = 0
    output_tokens: int = 0
    units: float = 0.0
    unit_price_snapshot: dict[str, Any] = field(default_factory=dict[str, Any])
    cost_micro_usd: int = 0
    cached: bool = False
    meta: dict[str, Any] = field(default_factory=dict[str, Any])


@dataclass
class StageTimings:
    """Per-stage latency (§15.5): stored on the job, never on the hot path."""

    stages: dict[str, int] = field(default_factory=dict[str, int])

    def record(self, stage: str, ms: int) -> None:
        self.stages[stage] = self.stages.get(stage, 0) + max(0, ms)


class ObjectStore(Protocol):
    """R2 over the S3 API (§3.6, §6.3)."""

    async def get(self, key: str) -> bytes: ...

    async def put(self, key: str, data: bytes, content_type: str) -> None: ...


class PdfParser(Protocol):
    """CPU-bound, synchronous: the runner calls it inside a thread (§7.3)."""

    def parse(self, pdf_bytes: bytes) -> ParsedDocument: ...


class Embedder(Protocol):
    """Batch embedding through AI Gateway (§5.2, §13.1)."""

    async def embed(self, texts: Sequence[str], task: str) -> EmbeddingResult: ...


class IngestRepository(Protocol):
    """Neon reads/writes for one job. All calls are tenant-scoped (§12.3)."""

    async def claim_job(
        self,
        *,
        tenant_id: str,
        document_id: str,
        version_id: str,
        attempt: int,
        request_id: str,
    ) -> IngestJobRef:
        """Resolve a queue message to a job row and take the lease.

        Idempotent by `version_id` (§7.1): a redelivered message claims the
        same row instead of creating a second job.
        """
        ...

    async def load_version(self, ref: IngestJobRef) -> VersionRecord: ...

    async def set_stage(self, ref: IngestJobRef, stage: str) -> None: ...

    async def heartbeat(self, ref: IngestJobRef) -> None: ...

    # Vectors already stored for these content hashes (§7.2 stage 5 reuse).
    async def reusable_embeddings(
        self, ref: IngestJobRef, space_id: str, hashes: Sequence[str]
    ) -> dict[str, list[float]]: ...

    async def insert_chunks(
        self, ref: IngestJobRef, space_id: str, chunks: Sequence[StoredChunk]
    ) -> int: ...

    async def mark_searchable(self, ref: IngestJobRef, stats: IngestStats) -> None:
        """Version becomes searchable: chunks active, job status `searchable`."""
        ...

    async def finalize(self, ref: IngestJobRef, stats: IngestStats) -> int:
        """Flip is_current, deactivate old chunks, bump corpus_version, audit."""
        ...

    async def fail(self, ref: IngestJobRef, code: str, detail: str, stage: str) -> None: ...

    async def record_usage(self, ref: IngestJobRef, events: Sequence[UsageEvent]) -> int:
        """Insert metered provider calls; returns how many rows were new.

        Implementations must be idempotent on `event_id` (§4.6, §14.3).
        """
        ...


class EventSender(Protocol):
    """Signals the Workflow over the Events REST API (§3.3, §4.5 A.4)."""

    async def send_ingest_done(
        self,
        instance_id: str,
        payload: dict[str, object],
    ) -> None: ...
