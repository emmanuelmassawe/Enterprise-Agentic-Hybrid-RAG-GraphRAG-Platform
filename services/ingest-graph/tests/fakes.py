# pyright: basic
"""Shared fakes for the ingestion pipeline (mirrors `apps/api/src/testing/fakes.ts`).

Every fake implements the port in `domain/ports.py` exactly, records what it was
asked to do, and can be told to fail. Nothing here touches a network, a disk
path outside the repo, or a vendor SDK — the pipeline tests must run in CI with
no credentials (§17 rule 9).
"""

from __future__ import annotations

import re
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from functools import lru_cache
from pathlib import Path
from typing import Any

import structlog

from ingest_graph.domain.chunking import PageText, ParsedDocument
from ingest_graph.domain.errors import IngestError, IngestErrorCode
from ingest_graph.domain.policies import IngestionPolicy
from ingest_graph.domain.ports import (
    EmbeddingResult,
    EntityRow,
    GenerationResult,
    IngestJobRef,
    IngestStats,
    RebuildTarget,
    StoredChunk,
    UsageEvent,
    VersionRecord,
)
from ingest_graph.domain.pricing import PriceBook, PriceRow
from ingest_graph.domain.scanning import ChunkScanner
from ingest_graph.domain.vectors import l2_normalize
from ingest_graph.graph.catalog import WriteTemplate, load_catalog
from ingest_graph.graph.extraction import ExtractionSettings
from ingest_graph.graph.ontology import Ontology
from ingest_graph.graph.resolution import ResolutionSettings
from ingest_graph.graph.store import GraphUnavailableError
from ingest_graph.pipeline.graph_stages import GraphStageDeps
from ingest_graph.pipeline.runner import RunnerDeps
from ingest_graph.pipeline.stages import PipelineDeps

REPO_GRAPH = Path(__file__).resolve().parents[3] / "graph"
TEST_MODEL = "test-embed-001"
TEST_EXTRACT_MODEL = "gemini-test"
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
        "title": "Refund policy 2026",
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


@lru_cache(maxsize=1)
def write_catalog():
    """The real write templates, loaded once per test session.

    Loaded from the repository's `graph/writes` rather than a fixture copy: a
    pipeline test that wrote against fake Cypher would pass while the shipped
    statements were broken (§17 rule 4).
    """
    return load_catalog(REPO_GRAPH / "writes", WriteTemplate, schema=REPO_GRAPH / "schema.cypher")


CHUNK_HEADER = re.compile(
    r"=== CHUNK (\S+) \(ordinal (\d+)\) ===\n(.*?)(?=\n\n=== CHUNK |\Z)", re.S
)


def default_extraction_payload(text: str) -> dict[str, Any]:
    """One Concept entity per chunk in the prompt, named from the chunk's own text.

    Deterministic and derived from the input, so an end-to-end test can assert
    "the graph has one entity per chunk" without scripting every payload by hand.
    """
    chunks: list[dict[str, Any]] = []
    for match in CHUNK_HEADER.finditer(text):
        chunk_id, ordinal, body = match.group(1), match.group(2), match.group(3).strip()
        words = body.split()[:3]
        name = " ".join(words).strip(".") or f"chunk {ordinal}"
        chunks.append(
            {
                "chunkId": chunk_id,
                "entities": [{"name": name, "type": "Concept", "confidence": 0.9}],
                "relations": [],
            }
        )
    return {"chunks": chunks}


class FakeGenerator:
    """`Generator` stand-in: scripted payloads, or one derived from the prompt.

    Records every call — including the schema and the cache key — because both are
    contract: the schema is how the ontology reaches the model (§7.2 stage 7) and
    the cache key is how tenant isolation reaches the gateway (§13.1).
    """

    def __init__(
        self,
        *,
        payloads: Sequence[dict[str, Any]] | None = None,
        payload_for: Callable[[str], dict[str, Any]] = default_extraction_payload,
        model: str = TEST_EXTRACT_MODEL,
        fail_calls: int = 0,
        error: Exception | None = None,
    ) -> None:
        self.payloads = list(payloads or [])
        self.payload_for = payload_for
        self.model = model
        self.fail_calls = fail_calls
        self.error = error
        self.calls: list[dict[str, Any]] = []

    async def generate_json(
        self,
        *,
        instructions: str,
        text: str,
        schema: dict[str, Any],
        temperature: float = 0.0,
        cache_key: str | None = None,
    ) -> GenerationResult:
        self.calls.append(
            {
                "instructions": instructions,
                "text": text,
                "schema": schema,
                "temperature": temperature,
                "cache_key": cache_key,
            }
        )
        if self.error is not None:
            raise self.error
        if self.fail_calls > 0:
            self.fail_calls -= 1
            raise IngestError(
                IngestErrorCode.LLM_RATE_LIMITED, "transient provider throttle", stage="extract"
            )
        index = len(self.calls) - 1
        payload = self.payloads[index] if index < len(self.payloads) else self.payload_for(text)
        return GenerationResult(
            payload=payload,
            provider="google",
            model=self.model,
            input_tokens=max(1, len(text) // 4),
            output_tokens=max(1, len(str(payload)) // 8),
        )

    @property
    def cache_keys(self) -> list[str | None]:
        return [call["cache_key"] for call in self.calls]


class FakeRepo:
    """In-memory `IngestRepository`. Records every call for assertions."""

    def __init__(
        self,
        record: VersionRecord | None = None,
        *,
        reusable: dict[str, list[float]] | None = None,
        corpus_version: int = 7,
        version_error: Exception | None = None,
        entity_vectors: dict[str, list[float]] | None = None,
        settings: dict[str, Any] | None = None,
        rebuildable: Sequence[RebuildTarget] | None = None,
    ) -> None:
        self.record = record or version_record()
        self.reusable = dict(reusable or {})
        self.corpus_version = corpus_version
        self.version_error = version_error
        # Vectors Neon already holds for entity ids (§14.4 reuse). Seeding this is
        # how a test makes an entity "already known" without a database.
        self.entity_vectors = dict(entity_vectors or {})
        # `tenants.settings`: the ontology override lives here (§7.2 stage 7).
        self.settings = dict(settings or {})
        # The current versions a `graph_rebuild` would walk (§4.4 rule 1). Defaults
        # to this harness's own version, which is what a single-document test wants.
        self.rebuildable = list(
            rebuildable
            if rebuildable is not None
            else [
                RebuildTarget(
                    self.record.document_id, self.record.version, VERSION, "Refund policy 2026"
                )
            ]
        )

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
        self.chunk_id_queries = 0
        self.entities: list[EntityRow] = []
        self.entity_space_ids: list[str] = []
        self.graph_states: list[tuple[bool, str | None]] = []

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

    async def rebuildable_versions(
        self, *, tenant_id: str, document_id: str | None = None
    ) -> list[RebuildTarget]:
        self.calls.append("rebuildable_versions")
        assert tenant_id, "rebuildable_versions called without a tenant id"
        return [
            target
            for target in self.rebuildable
            if document_id is None or target.document_id == document_id
        ]

    async def tenant_settings(self, ref: IngestJobRef) -> dict[str, Any]:
        self.calls.append("tenant_settings")
        return dict(self.settings)

    async def version_chunk_ids(self, ref: IngestJobRef) -> dict[int, str]:
        """Deterministic ids for whatever `insert_chunks` was given, by ordinal.

        Synthesized from the ordinals rather than stored from a real insert: the
        property a test needs is that the graph's Chunk nodes carry the SAME ids
        Neon would hand back, and a stable `chunk-{ordinal}` is enough to assert
        that without pretending to be Postgres.
        """
        self.calls.append("version_chunk_ids")
        self.chunk_id_queries += 1
        return {chunk.draft.ordinal: f"chunk-{chunk.draft.ordinal:04d}" for chunk in self.inserted}

    async def entity_embeddings(
        self, ref: IngestJobRef, ids: Sequence[str]
    ) -> dict[str, list[float]]:
        self.calls.append("entity_embeddings")
        return {i: self.entity_vectors[i] for i in ids if i in self.entity_vectors}

    async def upsert_entities(
        self, ref: IngestJobRef, space_id: str, rows: Sequence[EntityRow]
    ) -> int:
        self.calls.append("upsert_entities")
        self.entity_space_ids.append(space_id)
        self.entities.extend(rows)
        # A fake that remembers what it stored, so a second pass reuses vectors
        # exactly as Neon would.
        for row in rows:
            if row.embedding is not None:
                self.entity_vectors[row.id] = row.embedding
        return len(rows)

    async def set_graph_state(
        self, ref: IngestJobRef, *, pending: bool, error_code: str | None = None
    ) -> None:
        self.calls.append(f"set_graph_state:{'pending' if pending else 'built'}")
        self.graph_states.append((pending, error_code))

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


class FakeGraphStore:
    """A `GraphStore` that records every statement and replays canned rows.

    The default response emulates the write templates' contract — one aggregate
    row carrying `written` — so the writers' "did Neo4j accept every row?" check
    is exercised against a realistic shape rather than a hand-made one. Override
    `written` to simulate a dropped row.
    """

    def __init__(
        self,
        *,
        rows: list[dict[str, Any]] | None = None,
        rows_per_call: list[list[dict[str, Any]]] | None = None,
        written: int | None = None,
        fail: bool = False,
    ) -> None:
        self.calls: list[tuple[str, dict[str, Any]]] = []
        self.rows = rows if rows is not None else []
        # One canned row set per call, consumed in order: needed by any code path
        # that issues SEVERAL statements and reads a different shape from each
        # (`delete_document` then `gc_orphan_entities`).
        self.rows_per_call = list(rows_per_call) if rows_per_call is not None else []
        self.written = written
        self.fail = fail
        self.closed = False

    async def execute(self, cypher: str, params: dict[str, Any]) -> list[dict[str, Any]]:
        self.calls.append((cypher, params))
        if self.fail:
            raise GraphUnavailableError("neo4j query failed (FakeFailure)")
        if self.rows_per_call:
            return list(self.rows_per_call.pop(0))
        if self.rows:
            return list(self.rows)
        sent = params.get("rows")
        if isinstance(sent, list):
            count = len(sent) if self.written is None else self.written
            return [{"written": count}]
        return [{"written": 0 if self.written is None else self.written}]

    async def execute_write(self, cypher: str, params: dict[str, Any]) -> list[dict[str, Any]]:
        return await self.execute(cypher, params)

    async def close(self) -> None:
        self.closed = True

    @property
    def statements(self) -> list[str]:
        """The Cypher text of each call, in order — no parameters."""
        return [cypher for cypher, _ in self.calls]

    def params_of(self, index: int) -> dict[str, Any]:
        return self.calls[index][1]


@dataclass
class Harness:
    """A fully wired pipeline + runner over fakes."""

    objects: FakeObjectStore
    parser: FakeParser
    embedder: FakeEmbedder
    repo: FakeRepo
    events: FakeEvents
    policy: IngestionPolicy
    generator: FakeGenerator = field(default_factory=FakeGenerator)
    graph_store: FakeGraphStore = field(default_factory=FakeGraphStore)
    clock: list[int] = field(default_factory=lambda: [1_000])

    def now_ms(self) -> int:
        self.clock[0] += 5
        return self.clock[0]

    def graph(
        self,
        *,
        ontology: Ontology | None = None,
        extraction: ExtractionSettings | None = None,
        resolution: ResolutionSettings | None = None,
        store: FakeGraphStore | None = None,
        adjudicate: bool = True,
    ) -> GraphStageDeps:
        """Stages 7-9 wired over the SAME fakes the rest of the pipeline uses.

        Sharing `objects` and `repo` is the point: the artifact stage 7 writes is
        the one stage 8 rewrites and a later rebuild reads, so a test can follow it
        across all three without a second fixture.
        """
        return GraphStageDeps(
            objects=self.objects,
            repo=self.repo,
            embedder=self.embedder,
            generator=self.generator,
            store=store or self.graph_store,
            writes=write_catalog(),
            ontology=ontology or Ontology(),
            extraction=extraction or ExtractionSettings(batch_size=4),
            resolution=resolution or ResolutionSettings(),
            space_id=TEST_SPACE,
            adjudicate=adjudicate,
        )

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
    graph: bool = False,
    graph_deps: GraphStageDeps | None = None,
) -> RunnerDeps:
    """A `RunnerDeps` over the harness fakes with a fixed jitter source.

    `graph=False` is the default so the Phase-1 runner tests keep asserting the
    pipeline they were written for; `graph=True` turns on stages 7-9.
    """
    return RunnerDeps(
        pipeline=harness.pipeline(),
        events=harness.events,
        scanner=ChunkScanner(harness.policy.scan),
        prices=prices or price_book(),
        logger=logger if logger is not None else quiet_logger(),
        sleep=sleep or no_sleep,
        rng=rng or (lambda: 0.5),
        graph=graph_deps if graph_deps is not None else (harness.graph() if graph else None),
    )
