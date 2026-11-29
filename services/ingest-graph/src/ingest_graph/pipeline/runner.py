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
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import TypeVar

import structlog

from ingest_graph.domain.errors import IngestError, IngestErrorCode
from ingest_graph.domain.policies import IngestionPolicy
from ingest_graph.domain.ports import (
    EventSender,
    IngestJobRef,
    IngestRepository,
    IngestStats,
    StageTimings,
    StoredChunk,
    UsageEvent,
)
from ingest_graph.domain.pricing import PriceBook
from ingest_graph.domain.scanning import ChunkScanner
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


@dataclass(frozen=True)
class JobOutcome:
    """What the runner reports back to the Workflow (§4.5 A.4)."""

    status: str  # "done" | "searchable" | "failed"
    stage: str
    attempts: int
    error_code: str | None = None
    error_detail: str | None = None
    stats: dict[str, int] = field(default_factory=dict[str, int])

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
            status="done", stage="finalize", attempts=ref.attempt, stats=stats.as_dict()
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
