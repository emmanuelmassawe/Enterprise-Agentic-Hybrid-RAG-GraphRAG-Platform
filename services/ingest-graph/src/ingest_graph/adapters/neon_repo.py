"""Neon repository for ingestion (agent.md §6.1, §7.2, §12.3).

Every statement runs inside a transaction that first executes
`SET LOCAL app.tenant_id = $1`, so Postgres RLS enforces tenant isolation on
the worker exactly as it does on the api Worker (§12.3 rule 1). The worker
connects as `app_user`, which is **NOBYPASSRLS** — it cannot see another
tenant's rows even with a bug.

Types with no Python analogue are handled explicitly:
  * `halfvec` is read as text (`[0.1,0.2,…]`) and written as a text cast, so no
    pgvector Python package is needed;
  * `bigint`/`numeric` come back as Python ints/Decimals and are narrowed here.
"""

from __future__ import annotations

from collections.abc import AsyncGenerator, Sequence
from contextlib import asynccontextmanager
from typing import Any

from psycopg import AsyncConnection, AsyncCursor
from psycopg.rows import DictRow, dict_row
from psycopg.types.json import Jsonb
from psycopg_pool import AsyncConnectionPool

from ingest_graph.domain.coerce import as_float, as_list, as_mapping
from ingest_graph.domain.errors import IngestError, IngestErrorCode
from ingest_graph.domain.ports import (
    EntityRow,
    IngestJobRef,
    IngestStats,
    RebuildTarget,
    StoredChunk,
    UsageEvent,
    VersionRecord,
)


def halfvec_literal(vector: Sequence[float]) -> str:
    """`[0.1,0.2]` — the text form Postgres casts to `halfvec`."""
    return "[" + ",".join(f"{float(v):.8g}" for v in vector) + "]"


def parse_halfvec(raw: object) -> list[float]:
    """Parse the text form pgvector returns for a halfvec column."""
    if raw is None:
        return []
    items = as_list(raw)
    if items:
        return [as_float(v) for v in items]
    text = str(raw).strip().lstrip("[").rstrip("]")
    if not text:
        return []
    return [float(part) for part in text.split(",") if part.strip()]


class NeonIngestRepository:
    """`IngestRepository` port over psycopg (async)."""

    def __init__(self, conninfo: str, *, heartbeat_seconds: int = 60) -> None:
        self._conninfo = conninfo
        self._heartbeat_seconds = max(1, heartbeat_seconds)
        self._pool: AsyncConnectionPool[AsyncConnection] | None = None

    async def start(self) -> None:
        if self._pool is None:
            self._pool = AsyncConnectionPool[AsyncConnection](
                self._conninfo,
                min_size=1,
                max_size=3,  # ≤ 2 concurrent documents + headroom (§7.3)
                open=False,
            )
            await self._pool.open(wait=True)

    async def close(self) -> None:
        if self._pool is not None:
            await self._pool.close()
            self._pool = None

    @asynccontextmanager
    async def _tenant(self, ref: IngestJobRef) -> AsyncGenerator[AsyncCursor[DictRow], None]:
        """One transaction with `app.tenant_id` set — the RLS entry point."""
        async with self._tenant_id(ref.tenant_id) as cursor:
            yield cursor

    @asynccontextmanager
    async def _tenant_id(self, tenant_id: str) -> AsyncGenerator[AsyncCursor[DictRow], None]:
        """Same as `_tenant`, for the calls that have a tenant but no job yet.

        `graph_rebuild` is enqueued per TENANT (§4.4 rule 1), so it must set the
        RLS context before it has claimed any version's job row.
        """
        if self._pool is None:
            raise IngestError(IngestErrorCode.INTERNAL, "repository is not started", stage="fetch")
        async with self._pool.connection() as conn, conn.transaction():
            # dict_row at the cursor level keeps `row["col"]` typed as Any, which
            # is what the narrowing helpers below expect.
            cursor = conn.cursor(row_factory=dict_row)
            await cursor.execute("SELECT set_config('app.tenant_id', %s, true)", (tenant_id,))
            yield cursor

    # -- claims ------------------------------------------------------------
    async def claim_job(
        self,
        *,
        tenant_id: str,
        document_id: str,
        version_id: str,
        attempt: int,
        request_id: str,
    ) -> IngestJobRef:
        """Take the lease on this version's job row, creating it if absent.

        The queue message carries ids only (§4.6), so the job id is resolved
        here. Re-claiming an already-finished job is a no-op that returns the
        same id, which is what makes redelivery safe (§7.1).
        """
        ref = IngestJobRef(
            tenant_id=tenant_id,
            document_id=document_id,
            version_id=version_id,
            job_id="",
            request_id=request_id or f"ingest_{version_id}",
            attempt=max(0, attempt),
        )
        async with self._tenant(ref) as cur:
            await cur.execute(
                """
                INSERT INTO ingestion_jobs (tenant_id, version_id, kind, stage, status, attempts)
                SELECT %s, %s, 'ingest', 'fetch', 'queued', %s
                 WHERE NOT EXISTS (
                    SELECT 1 FROM ingestion_jobs
                     WHERE tenant_id = %s AND version_id = %s
                 )
                """,
                (tenant_id, version_id, ref.attempt, tenant_id, version_id),
            )
            await cur.execute(
                """
                UPDATE ingestion_jobs
                   SET status = CASE
                            WHEN status IN ('queued', 'running') THEN 'running'
                            ELSE status
                        END,
                       locked_until = now() + make_interval(secs => %s),
                       updated_at = now()
                 WHERE tenant_id = %s AND version_id = %s
                """,
                (self._heartbeat_seconds, tenant_id, version_id),
            )
            # The job row has no document_id, so take it from the version row.
            await cur.execute(
                """
                SELECT j.id, v.document_id
                  FROM ingestion_jobs j
                  JOIN document_versions v ON v.id = j.version_id AND v.tenant_id = j.tenant_id
                 WHERE j.tenant_id = %s AND j.version_id = %s
                 ORDER BY j.created_at DESC
                 LIMIT 1
                """,
                (tenant_id, version_id),
            )
            row = await cur.fetchone()
        if row is None:
            raise IngestError(
                IngestErrorCode.INTERNAL,
                "no ingestion_jobs row is visible for this tenant and version",
                stage="fetch",
            )
        resolved_document = document_id or str(row["document_id"])
        return IngestJobRef(
            tenant_id=tenant_id,
            document_id=resolved_document,
            version_id=version_id,
            job_id=str(row["id"]),
            request_id=ref.request_id,
            attempt=ref.attempt,
        )

    # -- reads -------------------------------------------------------------
    async def load_version(self, ref: IngestJobRef) -> VersionRecord:
        async with self._tenant(ref) as cur:
            await cur.execute(
                """
                SELECT v.document_id, v.id AS version_id, v.version, v.r2_key, v.sha256,
                       v.size_bytes, v.embedding_space_id, d.title
                  FROM document_versions v
                  LEFT JOIN documents d
                    ON d.id = v.document_id AND d.tenant_id = v.tenant_id
                 WHERE v.id = %s AND v.tenant_id = %s
                """,
                (ref.version_id, ref.tenant_id),
            )
            row = await cur.fetchone()
        if row is None:
            raise IngestError(
                IngestErrorCode.INTERNAL,
                "document_versions row is not visible for this tenant",
                stage="fetch",
            )
        return VersionRecord(
            document_id=str(row["document_id"]),
            version_id=str(row["version_id"]),
            version=int(row["version"]),
            r2_key=str(row["r2_key"]),
            sha256=str(row["sha256"]),
            size_bytes=int(row["size_bytes"]),
            embedding_space_id=(
                str(row["embedding_space_id"]) if row["embedding_space_id"] is not None else None
            ),
            # LEFT JOIN: a document row the worker cannot see (it should not
            # happen — same tenant, same RLS predicate) must not fail the ingest.
            # A missing title costs a graph label, not a document.
            title=str(row["title"]) if row.get("title") is not None else "",
        )

    async def rebuildable_versions(
        self, *, tenant_id: str, document_id: str | None = None
    ) -> list[RebuildTarget]:
        async with self._tenant_id(tenant_id) as cur:
            await cur.execute(
                """
                SELECT v.document_id::text AS document_id, v.id::text AS version_id,
                       v.version, d.title
                  FROM document_versions v
                  LEFT JOIN documents d
                    ON d.id = v.document_id AND d.tenant_id = v.tenant_id
                 WHERE v.tenant_id = %s
                   AND v.is_current
                   AND v.status IN ('ready', 'searchable')
                   AND (%s::uuid IS NULL OR v.document_id = %s::uuid)
                 ORDER BY v.document_id, v.version
                """,
                (tenant_id, document_id, document_id),
            )
            rows = await cur.fetchall()
        return [
            RebuildTarget(
                document_id=str(r["document_id"]),
                version=int(r["version"]),
                version_id=str(r["version_id"]),
                title=str(r["title"]) if r["title"] is not None else "",
            )
            for r in rows
        ]

    async def tenant_settings(self, ref: IngestJobRef) -> dict[str, Any]:
        async with self._tenant(ref) as cur:
            # `tenants` is readable by every tenant session (§6.1 global_read +
            # tenant_isolation), so this cannot return another tenant's settings.
            await cur.execute("SELECT settings FROM tenants WHERE id = %s", (ref.tenant_id,))
            row = await cur.fetchone()
        if row is None:
            return {}
        return as_mapping(row["settings"])

    async def version_chunk_ids(self, ref: IngestJobRef) -> dict[int, str]:
        async with self._tenant(ref) as cur:
            await cur.execute(
                "SELECT ordinal, id::text AS id FROM chunks "
                "WHERE version_id = %s AND tenant_id = %s ORDER BY ordinal",
                (ref.version_id, ref.tenant_id),
            )
            rows = await cur.fetchall()
        return {int(r["ordinal"]): str(r["id"]) for r in rows}

    async def reusable_embeddings(
        self, ref: IngestJobRef, space_id: str, hashes: Sequence[str]
    ) -> dict[str, list[float]]:
        if not hashes:
            return {}
        async with self._tenant(ref) as cur:
            # Reuse across versions of the SAME tenant and embedding space only
            # (§7.2 stage 5); a different space is a different vector meaning.
            await cur.execute(
                """
                SELECT DISTINCT ON (content_hash) content_hash, embedding::text AS embedding
                  FROM chunks
                 WHERE tenant_id = %s
                   AND embedding_space_id = %s
                   AND embedding IS NOT NULL
                   AND content_hash = ANY(%s)
                """,
                (ref.tenant_id, space_id, list(hashes)),
            )
            rows = await cur.fetchall()
        return {str(r["content_hash"]): parse_halfvec(r["embedding"]) for r in rows}

    # -- entities (§7.2 stage 8) --------------------------------------------
    async def entity_embeddings(
        self, ref: IngestJobRef, ids: Sequence[str]
    ) -> dict[str, list[float]]:
        """Vectors Neon already holds for these entity ids (§14.4 reuse).

        One round trip for the whole document's entity set. Reading them first is
        what makes re-ingesting a document free of embedding cost for entities the
        tenant has already paid for, and what lets resolution compare a new
        mention against the tenant's EXISTING entities instead of only against the
        mentions inside this one document (§7.2 stage 8).
        """
        if not ids:
            return {}
        async with self._tenant(ref) as cur:
            await cur.execute(
                """
                SELECT id::text AS id, embedding::text AS embedding
                  FROM entities
                 WHERE tenant_id = %s
                   AND embedding IS NOT NULL
                   AND id = ANY(%s::uuid[])
                """,
                (ref.tenant_id, list(ids)),
            )
            rows = await cur.fetchall()
        return {str(r["id"]): parse_halfvec(r["embedding"]) for r in rows}

    async def upsert_entities(
        self, ref: IngestJobRef, space_id: str, rows: Sequence[EntityRow]
    ) -> int:
        """Upsert `entities`; returns how many rows the statement reported.

        ONE statement (unnest + INSERT … SELECT) rather than `executemany`, for
        two reasons: the count comes back from `RETURNING` instead of being
        assumed, and a 500-entity document costs one round trip to Neon instead of
        five hundred.

        Conflict target is the natural key `(tenant_id, type, name_norm)`, which is
        what the deterministic id is derived from, so the two cannot disagree. On
        conflict: aliases are UNIONed (an entity's alias set grows with the
        corpus, and §8.1's entity linking matches on it) and the embedding is only
        replaced when this call supplies one — a reuse pass must not erase a
        vector that was paid for earlier (§14.4).
        """
        if not rows:
            return 0
        async with self._tenant(ref) as cur:
            await cur.execute(
                """
                WITH incoming AS (
                    SELECT * FROM unnest(
                        %s::uuid[], %s::text[], %s::text[], %s::text[],
                        %s::text[][], %s::text[]
                    ) AS t(id, type, canonical_name, name_norm, aliases, embedding)
                )
                INSERT INTO entities (
                    id, tenant_id, type, canonical_name, name_norm, aliases,
                    embedding, embedding_space_id
                )
                SELECT
                    i.id, %s, i.type, i.canonical_name, i.name_norm,
                    coalesce(i.aliases, '{}'),
                    CASE WHEN i.embedding IS NULL THEN NULL ELSE i.embedding::halfvec END,
                    CASE WHEN i.embedding IS NULL THEN NULL ELSE %s::uuid END
                FROM incoming i
                ON CONFLICT (tenant_id, type, name_norm) DO UPDATE SET
                    canonical_name = EXCLUDED.canonical_name,
                    aliases = coalesce(
                        (SELECT array_agg(DISTINCT a ORDER BY a)
                           FROM unnest(entities.aliases || EXCLUDED.aliases) AS a
                          WHERE a <> ''),
                        '{}'
                    ),
                    embedding = coalesce(EXCLUDED.embedding, entities.embedding),
                    embedding_space_id = coalesce(
                        EXCLUDED.embedding_space_id, entities.embedding_space_id
                    )
                RETURNING id
                """,
                (
                    [row.id for row in rows],
                    [row.type for row in rows],
                    [row.canonical_name for row in rows],
                    [row.name_norm for row in rows],
                    [list(row.aliases) for row in rows],
                    [
                        halfvec_literal(row.embedding) if row.embedding is not None else None
                        for row in rows
                    ],
                    ref.tenant_id,
                    space_id,
                ),
            )
            written = await cur.fetchall()
        return len(written)

    async def set_graph_state(
        self, ref: IngestJobRef, *, pending: bool, error_code: str | None = None
    ) -> None:
        """Set `graph_pending` / `graph_error_code` (migration 0003)."""
        async with self._tenant(ref) as cur:
            await cur.execute(
                "UPDATE document_versions SET graph_pending = %s, graph_error_code = %s "
                "WHERE id = %s AND tenant_id = %s",
                (pending, error_code, ref.version_id, ref.tenant_id),
            )

    # -- job bookkeeping ---------------------------------------------------
    async def set_stage(self, ref: IngestJobRef, stage: str) -> None:
        async with self._tenant(ref) as cur:
            await cur.execute(
                """
                UPDATE ingestion_jobs
                   SET stage = %s,
                       status = CASE WHEN status = 'queued' THEN 'running' ELSE status END,
                       attempts = %s,
                       started_at = COALESCE(started_at, now()),
                       locked_until = now() + make_interval(secs => %s),
                       updated_at = now()
                 WHERE id = %s AND tenant_id = %s
                """,
                (stage, ref.attempt, self._heartbeat_seconds, ref.job_id, ref.tenant_id),
            )

    async def heartbeat(self, ref: IngestJobRef) -> None:
        """Extend the lease so a long embed stage is not redelivered (§7.1)."""
        async with self._tenant(ref) as cur:
            await cur.execute(
                """
                UPDATE ingestion_jobs
                   SET locked_until = now() + make_interval(secs => %s),
                       updated_at = now()
                 WHERE id = %s AND tenant_id = %s
                """,
                (self._heartbeat_seconds, ref.job_id, ref.tenant_id),
            )

    async def fail(self, ref: IngestJobRef, code: str, detail: str, stage: str) -> None:
        async with self._tenant(ref) as cur:
            await cur.execute(
                """
                UPDATE ingestion_jobs
                   SET status = 'failed',
                       stage = 'failed',
                       error_code = %s,
                       error_detail = %s,
                       attempts = %s,
                       finished_at = now(),
                       locked_until = NULL,
                       updated_at = now()
                 WHERE id = %s AND tenant_id = %s
                """,
                (code, detail[:512], ref.attempt, ref.job_id, ref.tenant_id),
            )
            await cur.execute(
                """
                UPDATE document_versions SET status = 'failed' WHERE id = %s AND tenant_id = %s
                """,
                (ref.version_id, ref.tenant_id),
            )
            await cur.execute(
                """
                UPDATE documents SET status = 'failed', updated_at = now()
                 WHERE id = %s AND tenant_id = %s
                """,
                (ref.document_id, ref.tenant_id),
            )

    # -- writes ------------------------------------------------------------
    async def insert_chunks(
        self, ref: IngestJobRef, space_id: str, chunks: Sequence[StoredChunk]
    ) -> int:
        if not chunks:
            return 0
        async with self._tenant(ref) as cur:
            # Idempotent by (version_id, ordinal): a resumed job rewrites the
            # same rows instead of duplicating them (§7.1).
            await cur.executemany(
                """
                INSERT INTO chunks (
                    tenant_id, document_id, version_id, ordinal, page_start, page_end,
                    section_path, text, token_count, content_hash, embedding,
                    embedding_space_id, is_active, flags
                ) VALUES (
                    %s, %s, %s, %s, %s, %s, %s, %s, %s, %s,
                    CASE WHEN %s::text IS NULL THEN NULL ELSE %s::text::halfvec END,
                    %s, true, %s
                )
                ON CONFLICT (version_id, ordinal) DO UPDATE SET
                    page_start = EXCLUDED.page_start,
                    page_end = EXCLUDED.page_end,
                    section_path = EXCLUDED.section_path,
                    text = EXCLUDED.text,
                    token_count = EXCLUDED.token_count,
                    content_hash = EXCLUDED.content_hash,
                    embedding = EXCLUDED.embedding,
                    embedding_space_id = EXCLUDED.embedding_space_id,
                    is_active = true,
                    flags = EXCLUDED.flags
                """,
                [
                    (
                        ref.tenant_id,
                        ref.document_id,
                        ref.version_id,
                        chunk.draft.ordinal,
                        chunk.draft.page_start,
                        chunk.draft.page_end,
                        chunk.draft.section_path or None,
                        chunk.draft.text,
                        chunk.draft.token_count,
                        chunk.draft.content_hash,
                        halfvec_literal(chunk.embedding) if chunk.embedding is not None else None,
                        halfvec_literal(chunk.embedding) if chunk.embedding is not None else None,
                        space_id,
                        list(chunk.flags),
                    )
                    for chunk in chunks
                ],
            )
        return len(chunks)

    async def mark_searchable(self, ref: IngestJobRef, stats: IngestStats) -> None:
        """Stage 6 done: searchable by vector + BM25 (§7.2)."""
        async with self._tenant(ref) as cur:
            await cur.execute(
                # graph_pending = true in the SAME statement that makes the
                # version searchable, because that is precisely the moment the
                # invariant "findable by vector + BM25, absent from the graph"
                # becomes true (§7.2). Setting it from the stage-7 code instead
                # would leave a window — and a crash inside that window — in which
                # a version is searchable with no record that its graph is missing.
                "UPDATE document_versions SET status = 'searchable', page_count = %s, "
                "graph_pending = true "
                "WHERE id = %s AND tenant_id = %s",
                (stats.pages, ref.version_id, ref.tenant_id),
            )
            await cur.execute(
                "UPDATE documents SET status = 'searchable', updated_at = now() "
                "WHERE id = %s AND tenant_id = %s",
                (ref.document_id, ref.tenant_id),
            )
            await cur.execute(
                "UPDATE ingestion_jobs SET status = 'searchable', stats = %s, updated_at = now() "
                "WHERE id = %s AND tenant_id = %s",
                (Jsonb(stats.as_dict()), ref.job_id, ref.tenant_id),
            )

    async def finalize(self, ref: IngestJobRef, stats: IngestStats) -> int:
        """Flip `is_current`, deactivate superseded chunks, bump corpus_version.

        All of it in ONE transaction: a half-applied flip would serve chunks
        from two versions at once (§7.2 stage 10).
        """
        async with self._tenant(ref) as cur:
            await cur.execute(
                "UPDATE document_versions SET is_current = false "
                "WHERE document_id = %s AND tenant_id = %s AND id <> %s",
                (ref.document_id, ref.tenant_id, ref.version_id),
            )
            await cur.execute(
                "UPDATE document_versions SET is_current = true, status = 'ready' "
                "WHERE id = %s AND tenant_id = %s",
                (ref.version_id, ref.tenant_id),
            )
            # Previous versions' chunks leave retrieval immediately (§4.5 D).
            await cur.execute(
                """
                UPDATE chunks SET is_active = false
                 WHERE tenant_id = %s AND document_id = %s AND version_id <> %s
                """,
                (ref.tenant_id, ref.document_id, ref.version_id),
            )
            await cur.execute(
                "UPDATE documents SET current_version_id = %s, "
                "status = 'ready', updated_at = now() "
                "WHERE id = %s AND tenant_id = %s",
                (ref.version_id, ref.document_id, ref.tenant_id),
            )
            await cur.execute(
                "UPDATE tenants SET corpus_version = corpus_version + 1 WHERE id = %s",
                (ref.tenant_id,),
            )
            await cur.execute("SELECT corpus_version FROM tenants WHERE id = %s", (ref.tenant_id,))
            row = await cur.fetchone()
            corpus_version = int(row["corpus_version"]) if row is not None else 0
            await cur.execute(
                "UPDATE ingestion_jobs SET status = 'done', stage = 'finalize', stats = %s, "
                "finished_at = now(), locked_until = NULL, updated_at = now() "
                "WHERE id = %s AND tenant_id = %s",
                (Jsonb(stats.as_dict()), ref.job_id, ref.tenant_id),
            )
            # Audit is written synchronously, never through a queue (§4.6).
            await cur.execute(
                "INSERT INTO audit_log (tenant_id, actor, action, target_type, target_id, meta) "
                "VALUES (%s, %s, %s, %s, %s, %s)",
                (
                    ref.tenant_id,
                    "system:ingest-worker",
                    "document.version_ready",
                    "document_version",
                    ref.version_id,
                    Jsonb({"requestId": ref.request_id, "stats": stats.as_dict()}),
                ),
            )
        return corpus_version

    async def record_usage(self, ref: IngestJobRef, events: Sequence[UsageEvent]) -> int:
        if not events:
            return 0
        inserted = 0
        async with self._tenant(ref) as cur:
            for event in events:
                # ON CONFLICT DO NOTHING: at-least-once delivery must not
                # double-count cost (§4.6, §14.3).
                # `usage_events` has no job_id column: the job id rides in
                # `meta`, exactly like the api Worker's store does (§14.3).
                meta: dict[str, Any] = dict(event.meta)
                meta["jobId"] = ref.job_id
                await cur.execute(
                    """
                    INSERT INTO usage_events (
                        event_id, tenant_id, ts, kind, provider, model,
                        input_tokens, output_tokens, units, unit_price_snapshot,
                        cost_micro_usd, cached, meta
                    ) VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)
                    ON CONFLICT (event_id) DO NOTHING
                    """,
                    (
                        event.event_id,
                        ref.tenant_id,
                        event.ts,
                        event.kind,
                        event.provider or None,
                        event.model or None,
                        event.input_tokens,
                        event.output_tokens,
                        event.units,
                        Jsonb(event.unit_price_snapshot),
                        event.cost_micro_usd,
                        event.cached,
                        Jsonb(meta),
                    ),
                )
                inserted += max(0, cur.rowcount)
        return inserted


__all__ = ["NeonIngestRepository", "halfvec_literal", "parse_halfvec"]
