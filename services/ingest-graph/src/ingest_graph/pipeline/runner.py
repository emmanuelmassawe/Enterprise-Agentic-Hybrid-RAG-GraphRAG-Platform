"""Ingestion job runner (agent.md §7.1, §7.2, §7.4).

One job = one document version. The runner:

* checkpoints `ingestion_jobs.stage` before each stage, so a restart resumes
  and the admin API shows real progress (§7.1);
* retries a stage on a **transient** typed error with exponential backoff and
  jitter, bounded by `policies/ingestion.yaml retry.maxAttempts` (§7.4);
* fails the job with a typed code otherwise — a poison job must not spin;
* marks the version **searchable** after stage 6 and **done** after finalize, so
  search works even if a later stage would fail (§7.2);
* signals the Workflow exactly once over the Events REST API (§4.5 A.4);
* meters embedding usage into `usage_events` (§14.3).

Every step is idempotent, because Cloudflare Queues is at-least-once (§3.3).
"""

from __future__ import annotations

import asyncio
import random
import time
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass, field, replace
from typing import TypeVar

import structlog

from ingest_graph.domain.errors import IngestError, IngestErrorCode
from ingest_graph.domain.policies import IngestionPolicy
from ingest_graph.domain.ports import (
    EventSender,
    GenerationResult,
    IngestJobRef,
    IngestRepository,
    IngestStats,
    StageTimings,
    StoredChunk,
    UsageEvent,
    VersionRecord,
)
from ingest_graph.domain.pricing import PriceBook
from ingest_graph.domain.scanning import ChunkScanner
from ingest_graph.graph.extraction import usage_for_generations
from ingest_graph.graph.ontology import ontology_from_settings
from ingest_graph.pipeline.graph_stages import (
    GraphStageDeps,
    stage_extract,
    stage_graph,
    stage_resolve,
)
from ingest_graph.pipeline.stages import (
    PipelineDeps,
    stage_chunk,
    stage_embed,
    stage_fetch,
    stage_finalize,
    stage_index,
    stage_parse,
    stage_scan,
)

T = TypeVar("T")

Sleep = Callable[[float], Awaitable[None]]

STAGE_ORDER: tuple[str, ...] = (
    "fetch",
    "parse",
    "chunk",
    "scan",
    "embed",
    "index",
    "extract",
    "resolve",
    "graph",
    "finalize",
)
_KNOWN_STAGES = frozenset(STAGE_ORDER) | {"failed"}


@dataclass(frozen=True)
class RunnerDeps:
    pipeline: PipelineDeps
    events: EventSender
    scanner: ChunkScanner
    prices: PriceBook
    logger: structlog.stdlib.BoundLogger
    sleep: Sleep = asyncio.sleep
    rng: Callable[[], float] = random.random
    # Stages 7-9 (§7.2). None means "do not build a graph at all" — the config
    # kill switch and the no-Neo4j dev path both use it. A job then finishes at
    # finalize with `graph_pending` left as `mark_searchable` set it, which is the
    # same state a Neo4j outage produces, so nothing downstream needs a second
    # notion of "this version has no graph".
    graph: GraphStageDeps | None = None


@dataclass(frozen=True)
class JobOutcome:
    """What the runner reports back to the Workflow (§4.5 A.4)."""

    status: str  # "done" | "searchable" | "failed"
    stage: str
    attempts: int
    error_code: str | None = None
    error_detail: str | None = None
    stats: dict[str, int] = field(default_factory=dict[str, int])
    # True when the document is searchable but its Neo4j projection is missing
    # (§7.2's `graph_pending`). Reported alongside a `done` status on purpose: the
    # ingest SUCCEEDED, and calling it failed would tell an operator the document
    # is not searchable, which is the one thing that is not true (§7.4).
    graph_pending: bool = False

    def event_payload(self, ref: IngestJobRef) -> dict[str, object]:
        """Ids and aggregate numbers only — never document text (§4.6)."""
        payload: dict[str, object] = {
            "type": "ingest-done",
            "versionId": ref.version_id,
            "tenantId": ref.tenant_id,
            "status": self.status,
            "stage": self.stage,
            "attempts": self.attempts,
            "stats": self.stats,
        }
        if self.error_code:
            payload["errorCode"] = self.error_code
        if self.graph_pending:
            payload["graphPending"] = True
        return payload


def backoff_ms(attempt: int, policy: IngestionPolicy, rng: Callable[[], float]) -> int:
    """Exponential backoff with jitter, capped at `backoffMaxMs` (§7.4)."""
    base = max(1, policy.retry.backoff_base_ms)
    cap = max(base, policy.retry.backoff_max_ms)
    exponential = min(cap, base * (2 ** max(0, attempt - 1)))
    return max(1, int(exponential * (0.5 + rng() / 2)))


async def _run_stage(
    deps: RunnerDeps,
    ref: IngestJobRef,
    stage: str,
    timings: StageTimings,
    work: Callable[[], Awaitable[T]],
) -> T:
    """Run one stage, retrying transient typed failures (§7.4)."""
    policy = deps.pipeline.policy
    attempt = 0
    while True:
        started = deps.pipeline.now_ms()
        try:
            result = await work()
        except IngestError as error:
            timings.record(stage, deps.pipeline.now_ms() - started)
            if not error.stage:
                error.stage = stage
            attempt += 1
            if not error.is_transient(policy.retry.transient_error_codes):
                raise
            if attempt >= policy.retry.max_attempts:
                raise
            delay_ms = backoff_ms(attempt, policy, deps.rng)
            deps.logger.warning(
                "stage retry",
                stage=stage,
                code=error.code.value,
                attempt=attempt,
                retry_in_ms=delay_ms,
            )
            await deps.sleep(delay_ms / 1000)
        else:
            timings.record(stage, deps.pipeline.now_ms() - started)
            return result


async def _meter_embedding(
    deps: RunnerDeps,
    ref: IngestJobRef,
    stats: IngestStats,
    chunks: list[StoredChunk],
    model: str,
) -> None:
    """One `usage_events` row for this job's embedding work (§14.3).

    Reused chunks cost nothing and are counted separately, so re-ingesting an
    unchanged document reads as cheap rather than invisible (§14.5).
    """
    embedded = sum(1 for c in chunks if not c.reused)
    stats.embedded_chunks = embedded
    stats.reused_chunks = len(chunks) - embedded
    if stats.tokens == 0 and embedded == 0:
        return

    breakdown = deps.prices.cost(
        kind="embedding", provider="google", model=model, input_tokens=stats.tokens
    )
    stats.cost_micro_usd += breakdown.cost_micro_usd
    await deps.pipeline.repo.record_usage(
        ref,
        [
            UsageEvent(
                # Deterministic id: a redelivered job cannot double-count (§4.6).
                event_id=f"ue_{ref.tenant_id}_embedding_{ref.job_id}_{ref.attempt}",
                ts=_iso_now(),
                kind="embedding",
                provider="google",
                model=model,
                input_tokens=stats.tokens,
                unit_price_snapshot=breakdown.unit_price_snapshot,
                cost_micro_usd=breakdown.cost_micro_usd,
                meta={
                    "requestId": ref.request_id,
                    "stage": "embed",
                    "jobId": ref.job_id,
                    "embeddedChunks": embedded,
                    "reusedChunks": stats.reused_chunks,
                    "priceMissing": breakdown.unit_price_snapshot.get("missing") is True,
                },
            )
        ],
    )


def _iso_now() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


async def run_ingest_job(deps: RunnerDeps, ref: IngestJobRef, instance_id: str) -> JobOutcome:
    """Execute stages 1-6 and 10 for one version, then signal the Workflow."""
    pipeline = deps.pipeline
    policy = pipeline.policy
    log = deps.logger.bind(request_id=ref.request_id, version_id=ref.version_id)
    timings = StageTimings()
    stats = IngestStats()
    started = pipeline.now_ms()
    stage = "fetch"
    outcome: JobOutcome

    try:
        # 1. fetch — R2 download, size cap, %PDF- magic, sha256 (§7.2)
        stage = "fetch"
        await pipeline.repo.set_stage(ref, stage)
        record, pdf = await _run_stage(
            deps, ref, stage, timings, lambda: stage_fetch(pipeline, ref)
        )

        # 2. parse — PDF → Markdown, scanned-PDF guard (§7.2)
        stage = "parse"
        await pipeline.repo.set_stage(ref, stage)
        document = await _run_stage(
            deps, ref, stage, timings, lambda: stage_parse(pipeline, ref, record, pdf)
        )
        stats.pages = document.page_count

        # 3. chunk — pure, structure-aware (§7.2)
        stage = "chunk"
        await pipeline.repo.set_stage(ref, stage)
        drafts = stage_chunk(policy.chunking, document)
        stats.chunks = len(drafts)
        if not drafts:
            raise IngestError(
                IngestErrorCode.CORRUPT_PDF, "chunking produced no chunks", stage="chunk"
            )

        # 4. scan — ingestion-time guardrail; flags quarantine chunks (§10.4)
        stage = "scan"
        await pipeline.repo.set_stage(ref, stage)
        scanned = stage_scan(deps.scanner, drafts)
        flagged = sum(1 for _, result in scanned if result.flags)
        stats.flagged_chunks = flagged
        log.info("scan complete", chunks=len(scanned), flagged=flagged)

        # 5. embed — batch, truncate, L2-normalize, reuse by content_hash
        stage = "embed"
        await pipeline.repo.set_stage(ref, stage)
        space_id = record.embedding_space_id
        if not space_id:
            raise IngestError(
                IngestErrorCode.INTERNAL,
                "document_versions.embedding_space_id is null; the api Worker must set it",
                stage="embed",
            )
        model = getattr(pipeline.embedder, "model", "unknown")
        chunks = await _run_stage(
            deps,
            ref,
            stage,
            timings,
            lambda: stage_embed(pipeline, ref, space_id, scanned, stats),
        )
        await _meter_embedding(deps, ref, stats, chunks, str(model))

        # 6. index — write chunks; `tsv` is generated in Postgres (§8.2)
        stage = "index"
        await pipeline.repo.set_stage(ref, stage)
        await _run_stage(
            deps, ref, stage, timings, lambda: stage_index(pipeline, ref, space_id, chunks)
        )
        stats.duration_ms = pipeline.now_ms() - started
        await pipeline.repo.mark_searchable(ref, stats)
        log.info("version searchable", chunks=stats.chunks, tokens=stats.tokens)

        # 7-9. extract → resolve → graph (§7.2). Everything below this line is
        # allowed to fail without failing the job: the version is searchable
        # already, so the worst outcome here is a missing projection, recorded as
        # `graph_pending` rather than as a failed document (§7.4).
        graph_error: str | None = None
        if deps.graph is not None:
            graph_error = await _run_graph_stages(deps, ref, record, chunks, stats, timings, log)

        # 10. finalize — flip is_current, deactivate old chunks, bump corpus
        stage = "finalize"
        await pipeline.repo.set_stage(ref, stage)
        corpus_version = await _run_stage(
            deps, ref, stage, timings, lambda: stage_finalize(pipeline, ref, stats)
        )
        stats.duration_ms = pipeline.now_ms() - started
        log.info(
            "ingest complete",
            chunks=stats.chunks,
            corpus_version=corpus_version,
            stage_ms=timings.stages,
        )
        outcome = JobOutcome(
            status="done",
            stage="finalize",
            attempts=ref.attempt,
            error_code=graph_error,
            stats=stats.as_dict(),
            graph_pending=graph_error is not None,
        )

    except IngestError as error:
        stage = error.stage or stage
        log.error("ingest failed", stage=stage, code=error.code.value)
        await _record_failure(pipeline.repo, ref, error.code.value, error.detail, stage, log)
        outcome = JobOutcome(
            status="failed",
            stage=stage if stage in _KNOWN_STAGES else "failed",
            attempts=ref.attempt,
            error_code=error.code.value,
            error_detail=error.detail,
            stats=stats.as_dict(),
        )
    except Exception as error:  # anything unexpected is `internal`
        # Log the type, never the message: it can carry document text (§12.4).
        log.error("ingest crashed", stage=stage, error_type=type(error).__name__)
        await _record_failure(
            pipeline.repo, ref, IngestErrorCode.INTERNAL.value, "unexpected error", stage, log
        )
        outcome = JobOutcome(
            status="failed",
            stage=stage if stage in _KNOWN_STAGES else "failed",
            attempts=ref.attempt,
            error_code=IngestErrorCode.INTERNAL.value,
            stats=stats.as_dict(),
        )

    # The Workflow is signalled exactly once, success or failure (§4.5 A.4).
    await deps.events.send_ingest_done(instance_id, outcome.event_payload(ref))
    return outcome


async def _run_graph_stages(
    deps: RunnerDeps,
    ref: IngestJobRef,
    record: VersionRecord,
    chunks: list[StoredChunk],
    stats: IngestStats,
    timings: StageTimings,
    log: structlog.stdlib.BoundLogger,
) -> str | None:
    """Run stages 7-9. Returns the typed error code, or None when the graph is built.

    Each stage is retried on its own by `_run_stage`, so a transient Neo4j blip
    retries the GRAPH write rather than re-buying the extraction that preceded it.
    Nothing here raises: the caller has already published a searchable document,
    and turning that into a failed job would violate §7.4.
    """
    graph = deps.graph
    if graph is None:  # pragma: no cover - the caller checks, this keeps pyright honest
        return None

    stage = "extract"
    try:
        # The ontology is TENANT-scoped (§7.2 stage 7: "tenant override in
        # tenants.settings"), so it is resolved per job rather than baked into the
        # worker at boot: a tenant that adds an entity type must get it on the next
        # document, not after a restart. `ontology_from_settings({})` is the base
        # ontology, so a tenant with no override changes nothing.
        settings = await graph.repo.tenant_settings(ref)
        # The embedding space is the VERSION's, not a boot-time default: entity
        # vectors must live in the same space as the chunks they point at, or §8.1's
        # entity linking compares vectors that mean different things (§6.1). Stage 5
        # already refused to run without one, so this is set by the time we get here.
        space_id = record.embedding_space_id or graph.space_id
        graph = replace(graph, ontology=ontology_from_settings(settings), space_id=space_id)

        await deps.pipeline.repo.set_stage(ref, stage)
        # Chunk ids are READ from Neon, not generated: the graph's Chunk nodes must
        # carry the ids the retrieval path hydrates (§8.6), and reading them makes
        # stages 7-9 re-runnable from nothing but a version id.
        chunk_ids = await graph.repo.version_chunk_ids(ref)
        extracted = await _run_stage(
            deps,
            ref,
            stage,
            timings,
            lambda: stage_extract(
                graph,
                ref,
                chunks=chunks,
                chunk_ids=chunk_ids,
                version=record.version,
                extracted_at=_iso_now(),
            ),
        )
        await _meter_generations(deps, ref, extracted.outcome.generations, stage, stats)

        stage = "resolve"
        await deps.pipeline.repo.set_stage(ref, stage)
        resolved = await _run_stage(
            deps,
            ref,
            stage,
            timings,
            lambda: stage_resolve(graph, ref, extracted, version=record.version),
        )
        await _meter_generations(deps, ref, resolved.generations, stage, stats)

        stage = "graph"
        await deps.pipeline.repo.set_stage(ref, stage)
        written = await _run_stage(
            deps,
            ref,
            stage,
            timings,
            lambda: stage_graph(
                graph, ref, resolved, version_id=ref.version_id, title=record.title
            ),
        )

        stats.entities = resolved.entities_upserted
        stats.relations = written.relates
        stats.entity_merges = len(resolved.outcome.merges)
        stats.adjudications = resolved.outcome.adjudications
        stats.dropped_off_ontology = extracted.outcome.dropped_off_ontology
        await deps.pipeline.repo.set_graph_state(ref, pending=False)
        log.info(
            "graph projection built",
            entities=stats.entities,
            relations=written.relates,
            mentions=written.mentions,
            merges=stats.entity_merges,
            adjudications=stats.adjudications,
            deferred=resolved.outcome.deferred,
            reused_embeddings=resolved.entities_reused,
        )
        return None

    except IngestError as error:
        stage = error.stage or stage
        # A warning, not an error: search is unaffected, and the document is not
        # lost. The typed code goes to `graph_error_code` where an operator (or a
        # `graph_retry` enqueue) can find it.
        log.warning("graph projection not built", stage=stage, code=error.code.value)
        await _set_graph_pending(deps.pipeline.repo, ref, error.code.value, log)
        return error.code.value


async def _set_graph_pending(
    repo: IngestRepository,
    ref: IngestJobRef,
    code: str,
    log: structlog.stdlib.BoundLogger,
) -> None:
    """Record the gap. A failure to RECORD it must not mask the original one."""
    try:
        await repo.set_graph_state(ref, pending=True, error_code=code)
    except Exception as error:  # logged, never raised over the cause
        log.error("could not record graph_pending", error_type=type(error).__name__)


async def _meter_generations(
    deps: RunnerDeps,
    ref: IngestJobRef,
    generations: Sequence[GenerationResult],
    stage: str,
    stats: IngestStats,
) -> None:
    """Meter stages 7-8's LLM calls (§14.3).

    Separate from `_meter_embedding` because the event id includes the stage: two
    kinds of call in one job must not collide on `event_id`, or the second would be
    dropped as a duplicate and never billed.
    """
    if not generations:
        return
    events = usage_for_generations(
        generations,
        stage=stage,
        job_id=ref.job_id,
        attempt=ref.attempt,
        request_id=ref.request_id,
        ts=_iso_now(),
        price_book=deps.prices,
    )
    stats.cost_micro_usd += sum(event.cost_micro_usd for event in events)
    stats.llm_calls += len(events)
    await deps.pipeline.repo.record_usage(ref, events)


async def _record_failure(
    repo: IngestRepository,
    ref: IngestJobRef,
    code: str,
    detail: str,
    stage: str,
    log: structlog.stdlib.BoundLogger,
) -> None:
    """Persist the failure; a DB error here must not mask the original one."""
    try:
        await repo.fail(ref, code, detail, stage)
    except Exception as error:  # logged, never raised over the cause
        log.error("could not persist job failure", error_type=type(error).__name__)
