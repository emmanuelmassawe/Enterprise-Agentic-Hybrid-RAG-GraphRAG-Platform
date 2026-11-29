"""The `graph_rebuild` and `graph_retry` queue kinds (agent.md §4.6, §4.4 rule 1).

Both exist because the graph is a PROJECTION: it can be missing, stale, or lost
entirely while Neon and R2 — the source of truth — are perfectly healthy. Neither
job kind is allowed to call a model:

* `graph_rebuild` walks a tenant's current versions and replays their
  `extraction.jsonl` artifacts. This is `make rebuild-graph TENANT=...`, and it is
  the documented recovery path for a lost Neo4j (§16.2: RTO ≈ 4 h, "re-provision
  with Terraform + rebuild-graph").
* `graph_retry` re-attempts ONE version whose projection failed to build
  (`graph_pending = true`). If the artifact is there, it replays it; if the failure
  happened before stage 7 ever wrote one, there is nothing to replay and the caller
  falls back to a full ingest run — which is idempotent, so falling back is safe.

Both clear `graph_pending` only for versions they actually rebuilt: a version whose
artifact is corrupt stays pending, and stays visible.
"""

from __future__ import annotations

from dataclasses import dataclass

import structlog

from ingest_graph.domain.ports import IngestJobRef, RebuildTarget
from ingest_graph.graph.rebuild import (
    ArtifactMissingError,
    RebuildError,
    RebuildResult,
    load_artifact,
    rebuild_document,
    rebuild_documents,
)
from ingest_graph.pipeline.graph_stages import GraphStageDeps

REBUILD_REQUEST_ID = "graph-rebuild"


@dataclass(frozen=True)
class GraphJobOutcome:
    """What a graph job did. Counts and a typed reason — never document text."""

    result: RebuildResult
    error: str | None = None
    cleared: int = 0

    @property
    def ok(self) -> bool:
        return self.error is None


def _ref_for(tenant_id: str, target: RebuildTarget, job_id: str) -> IngestJobRef:
    """A ref for a version that has no ingestion job of its own.

    `set_graph_state` is keyed on (tenant, version), so the job id is only a label
    here; naming the kind keeps it readable in logs and in `usage_events`-adjacent
    bookkeeping without inventing a second update path.
    """
    return IngestJobRef(
        tenant_id=tenant_id,
        document_id=target.document_id,
        version_id=target.version_id,
        job_id=job_id,
        request_id=REBUILD_REQUEST_ID,
    )


async def run_graph_rebuild(
    deps: GraphStageDeps,
    *,
    tenant_id: str,
    document_id: str | None = None,
    log: structlog.stdlib.BoundLogger | None = None,
) -> GraphJobOutcome:
    """Replay every current version of a tenant (or one document) from R2.

    A version that cannot be rebuilt does not stop the others, and does not clear
    its own `graph_pending`. The aggregated failure is returned rather than raised:
    the queue would otherwise redeliver a partly-successful rebuild forever, and
    redelivering it re-writes the versions that already succeeded (§4.6 at-least-once
    makes that safe but pointless).
    """
    targets = await deps.repo.rebuildable_versions(tenant_id=tenant_id, document_id=document_id)
    if not targets:
        return GraphJobOutcome(result=RebuildResult(tenant_id=tenant_id))

    error: str | None = None
    try:
        result = await rebuild_documents(
            deps.objects,
            deps.store,
            deps.writes,
            tenant_id=tenant_id,
            documents=targets,
            batch_size=deps.write_batch_size,
        )
    except RebuildError as exc:
        error = str(exc)
        result = exc.partial or RebuildResult(tenant_id=tenant_id)

    cleared = await _clear_pending(deps, tenant_id, targets, result, log)
    if log is not None:
        log.info(
            "graph rebuild finished",
            tenant_id=tenant_id,
            documents=result.documents,
            chunks=result.chunks,
            entities=result.entities,
            cleared=cleared,
            error=error,
        )
    return GraphJobOutcome(result=result, error=error, cleared=cleared)


async def _clear_pending(
    deps: GraphStageDeps,
    tenant_id: str,
    targets: list[RebuildTarget],
    result: RebuildResult,
    log: structlog.stdlib.BoundLogger | None,
) -> int:
    """Clear `graph_pending` for the versions that were actually rebuilt.

    Matched against the per-document results rather than the target list, so a
    version whose artifact was corrupt keeps its flag: clearing it would be the one
    way to make a missing projection invisible (§17 rule 5).
    """
    rebuilt = {write.document_id for write in result.per_document if write.document_id}
    cleared = 0
    for target in targets:
        if target.document_id not in rebuilt:
            continue
        try:
            await deps.repo.set_graph_state(
                _ref_for(tenant_id, target, job_id="graph_rebuild"), pending=False
            )
        except Exception as exc:  # one bad row must not abort the sweep
            if log is not None:
                log.warning(
                    "could not clear graph_pending",
                    version_id=target.version_id,
                    error_type=type(exc).__name__,
                )
            continue
        cleared += 1
    return cleared


async def run_graph_retry(
    deps: GraphStageDeps,
    ref: IngestJobRef,
    *,
    version: int,
    title: str = "",
    log: structlog.stdlib.BoundLogger | None = None,
) -> GraphJobOutcome | None:
    """Rebuild ONE version from its artifact.

    Returns None when there is no artifact at all — the worker's cue to fall back to
    a full ingest run, because a version that failed BEFORE stage 7 wrote anything
    has nothing to replay. Returns an errored outcome when the artifact exists but
    cannot be read: that is a bug or a version mismatch, and papering over it with
    a paid re-extraction is the wrong recovery (§17 rule 5).
    """
    try:
        await load_artifact(
            deps.objects,
            tenant_id=ref.tenant_id,
            document_id=ref.document_id,
            version=version,
        )
    except ArtifactMissingError:
        if log is not None:
            log.info("no extraction artifact to replay; falling back to a full ingest")
        return None
    except RebuildError as exc:
        # The artifact exists and cannot be read. Re-ingesting would overwrite the
        # evidence and pay for extraction again to hide a bug, so this is reported
        # and the version stays `graph_pending`.
        return GraphJobOutcome(result=RebuildResult(tenant_id=ref.tenant_id), error=str(exc))

    try:
        result = await rebuild_document(
            deps.objects,
            deps.store,
            deps.writes,
            tenant_id=ref.tenant_id,
            document_id=ref.document_id,
            version=version,
            version_id=ref.version_id,
            title=title,
            batch_size=deps.write_batch_size,
        )
    except RebuildError as exc:
        return GraphJobOutcome(result=RebuildResult(tenant_id=ref.tenant_id), error=str(exc))

    await deps.repo.set_graph_state(ref, pending=False)
    if log is not None:
        log.info(
            "graph retry rebuilt one version",
            version_id=ref.version_id,
            chunks=result.chunks,
            entities=result.entities,
        )
    return GraphJobOutcome(result=result, cleared=1)


__all__ = [
    "REBUILD_REQUEST_ID",
    "GraphJobOutcome",
    "run_graph_rebuild",
    "run_graph_retry",
]
