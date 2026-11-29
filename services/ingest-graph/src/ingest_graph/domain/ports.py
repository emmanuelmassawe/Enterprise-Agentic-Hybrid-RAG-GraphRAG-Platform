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
    # `documents.title`, for the graph's Document node (§6.2 stores it; the graph
    # is the one place a title is useful, since a traversal result is a shape
    # rather than a row). Defaulted so a caller that has not loaded it yet is
    # explicit about the gap instead of failing to construct the record.
    title: str = ""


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
    # Stages 7-9 (§7.2). Kept in the same accumulator rather than a second object
    # because they are the same job's numbers, and because a job that never
    # reached stage 7 reports zeros instead of missing keys: an admin reading
    # `stats.entities == 0` should not have to wonder whether that means "no
    # entities" or "the stage did not run".
    entities: int = 0
    relations: int = 0
    entity_merges: int = 0
    adjudications: int = 0
    llm_calls: int = 0
    dropped_off_ontology: int = 0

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
            "entities": self.entities,
            "relations": self.relations,
            "entityMerges": self.entity_merges,
            "adjudications": self.adjudications,
            "llmCalls": self.llm_calls,
            "droppedOffOntology": self.dropped_off_ontology,
        }


@dataclass(frozen=True)
class RebuildTarget:
    """One document version whose projection can be rebuilt from R2 (§4.4 rule 1).

    Carried as a value rather than reconstructed inside the rebuild code because
    the authority for "which versions are current" is Neon, and the rebuild must
    not have an opinion of its own about that.
    """

    document_id: str
    version: int
    version_id: str
    title: str = ""


@dataclass(frozen=True)
class EntityRow:
    """One `entities` row as stage 8 writes it (§6.1, §7.2 stage 8).

    `id` is the SAME deterministic uuid the Neo4j node carries — that is the whole
    point of `graph/ids.py`. Two stores that agree on identity by construction is
    what lets §8.1 hand entity ids from Neon to graph-api without a lookup table,
    and what lets a rebuild re-derive the graph from the artifact alone (§4.4).

    `embedding` is None when the entity already had one in Neon: resolution reuses
    stored vectors rather than paying to embed an entity again (§14.4).
    """

    id: str
    type: str
    canonical_name: str
    name_norm: str
    aliases: tuple[str, ...] = ()
    embedding: list[float] | None = None
    embedding_space_id: str | None = None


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


@dataclass(frozen=True)
class GenerationResult:
    """One structured-output LLM call (§7.2 stage 7, §14.3).

    The payload is already parsed JSON. Token counts travel with it so the caller
    can meter the call without a second look at the provider (§14.3), and
    `cached` is reported because a gateway cache hit still counts as a call but
    costs nothing (§14.3).
    """

    payload: dict[str, Any]
    provider: str
    model: str
    input_tokens: int = 0
    output_tokens: int = 0
    cached: bool = False


class Generator(Protocol):
    """Schema-constrained JSON generation through AI Gateway (§5.2, §13.1).

    The schema is passed by the caller rather than baked into the adapter, because
    what a valid extraction looks like is domain knowledge (the ontology) and the
    adapter's job is transport.
    """

    async def generate_json(
        self,
        *,
        instructions: str,
        text: str,
        schema: dict[str, Any],
        temperature: float = 0.0,
        cache_key: str | None = None,
    ) -> GenerationResult: ...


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

    async def rebuildable_versions(
        self, *, tenant_id: str, document_id: str | None = None
    ) -> list[RebuildTarget]:
        """The CURRENT version of every document in a tenant (§4.4 rule 1).

        What `make rebuild-graph TENANT=...` walks. Current versions only: an
        older version's chunks are inactive in Neon, so rebuilding its projection
        would put nodes back into the graph that retrieval can no longer hydrate.
        """
        ...

    async def tenant_settings(self, ref: IngestJobRef) -> dict[str, Any]:
        """`tenants.settings` for this job's tenant (§7.2 stage 7).

        Read per job rather than cached at boot because the ontology is
        tenant-scoped: a tenant that adds `Contract` to its entity types must get
        it on the NEXT document, not after a worker restart. An empty mapping means
        "use the base ontology".
        """
        ...

    async def version_chunk_ids(self, ref: IngestJobRef) -> dict[int, str]:
        """`ordinal -> chunks.id` for this version, as Neon assigned them.

        Read rather than generated: `chunks.id` is Postgres's to mint, and the
        graph's Chunk nodes must carry the SAME ids the retrieval path hydrates
        (§8.6). Reading them back also makes stages 7-9 re-runnable on their own —
        a `graph_retry` job starts with nothing in memory but the version id.
        """
        ...

    async def mark_searchable(self, ref: IngestJobRef, stats: IngestStats) -> None:
        """Version becomes searchable: chunks active, job status `searchable`."""
        ...

    async def entity_embeddings(
        self, ref: IngestJobRef, ids: Sequence[str]
    ) -> dict[str, list[float]]:
        """Vectors Neon already holds for these entity ids (§14.4 reuse).

        Read BEFORE embedding anything: re-ingesting a document must not re-embed
        entities the tenant has already paid for, and resolution needs the stored
        vectors anyway to compare a new mention against the tenant's existing
        entities rather than only against its own document.
        """
        ...

    async def upsert_entities(
        self, ref: IngestJobRef, space_id: str, rows: Sequence[EntityRow]
    ) -> int:
        """Insert or update `entities`; returns how many rows were written.

        Idempotent on the natural key `(tenant_id, type, name_norm)`: aliases are
        UNIONed and the embedding is only overwritten when a new one is supplied,
        so a redelivered job neither duplicates an entity nor erases a vector.
        """
        ...

    async def set_graph_state(
        self, ref: IngestJobRef, *, pending: bool, error_code: str | None = None
    ) -> None:
        """Set `document_versions.graph_pending` / `graph_error_code` (0003).

        Called with pending=True when the version becomes searchable but the
        projection is not written yet, and with pending=False once stage 9
        succeeds. A graph failure leaves the version searchable (§7.4) — this flag
        is the only record that its graph is missing.
        """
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
