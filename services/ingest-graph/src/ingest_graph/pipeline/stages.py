"""Ingestion stages 1-6 and 10 (agent.md §7.2).

Phase 1 implements `fetch → parse → chunk → scan → embed → index → finalize`.
Stages 7-9 (`extract`, `resolve`, `graph`) are Phase 2 and deliberately absent:
search must work without the graph (§7.4: graph failure must not block search),
so nothing here touches Neo4j.

Each stage is **idempotent**: re-running a stage on the same version produces
the same rows (chunks upsert on `(version_id, ordinal)`, embeddings are reused
by `content_hash`), which is what makes a resumed job safe (§7.1).
"""

from __future__ import annotations

import asyncio
from collections.abc import Callable, Sequence
from dataclasses import dataclass

from ingest_graph.domain.chunking import ChunkDraft, ChunkingPolicy, ParsedDocument, chunk_document
from ingest_graph.domain.errors import IngestError, IngestErrorCode
from ingest_graph.domain.hashing import sha256_bytes
from ingest_graph.domain.policies import IngestionPolicy
from ingest_graph.domain.ports import (
    Embedder,
    IngestJobRef,
    IngestRepository,
    IngestStats,
    ObjectStore,
    PdfParser,
    StoredChunk,
    VersionRecord,
)
from ingest_graph.domain.scanning import ChunkScanner, ScanResult
from ingest_graph.domain.vectors import prepare

PDF_MAGIC = b"%PDF-"


@dataclass(frozen=True)
class PipelineDeps:
    """Everything a stage may touch. Injected, never constructed inside."""

    objects: ObjectStore
    parser: PdfParser
    embedder: Embedder
    repo: IngestRepository
    policy: IngestionPolicy
    now_ms: Callable[[], int]


# ---------------------------------------------------------------------------
# 1. fetch — R2 download + integrity (§7.2 stage 1, §4.5 A.3)
# ---------------------------------------------------------------------------
async def stage_fetch(deps: PipelineDeps, ref: IngestJobRef) -> tuple[VersionRecord, bytes]:
    record = await deps.repo.load_version(ref)

    if record.size_bytes > deps.policy.parse.max_bytes:
        raise IngestError(
            IngestErrorCode.TOO_LARGE,
            f"stored object is {record.size_bytes} bytes, cap is {deps.policy.parse.max_bytes}",
            stage="fetch",
        )

    data = await deps.objects.get(record.r2_key)

    if len(data) > deps.policy.parse.max_bytes:
        # Trust the bytes over the row: a mismatch means the upload was tampered
        # with or the row is stale, and either way we must not parse it.
        raise IngestError(
            IngestErrorCode.TOO_LARGE,
            f"downloaded {len(data)} bytes, cap is {deps.policy.parse.max_bytes}",
            stage="fetch",
        )
    if deps.policy.parse.require_pdf_magic and not data.startswith(PDF_MAGIC):
        raise IngestError(
            IngestErrorCode.CORRUPT_PDF,
            "object does not start with the %PDF- magic bytes",
            stage="fetch",
        )

    digest = sha256_bytes(data)
    if record.sha256 and digest != record.sha256:
        # Never log the digests' content, only that they differ (§12.4).
        raise IngestError(
            IngestErrorCode.CORRUPT_PDF,
            "sha256 of the stored object does not match document_versions.sha256",
            stage="fetch",
        )
    return record, data


# ---------------------------------------------------------------------------
# 2. parse — PDF → Markdown, scanned-PDF guard (§7.2 stage 2)
# ---------------------------------------------------------------------------
def sibling_key(original_key: str, artifact: str) -> str:
    """`…/v{n}/original.pdf` → `…/v{n}/{artifact}` (§6.3 object layout).

    Derived from the stored key rather than rebuilt, so the two sides can never
    disagree about the prefix even if `r2KeyFor` changes.
    """
    prefix, _, _found = original_key.rpartition("/")
    return f"{prefix}/{artifact}" if prefix else artifact


async def stage_parse(
    deps: PipelineDeps, ref: IngestJobRef, record: VersionRecord, pdf: bytes
) -> ParsedDocument:
    # PyMuPDF is CPU-bound and releases the GIL only partly: run it off the
    # event loop so the heartbeat and other documents keep moving (§7.3).
    try:
        document = await asyncio.to_thread(deps.parser.parse, pdf)
    except IngestError:
        raise
    except Exception as exc:  # parser errors are typed below
        raise IngestError(
            IngestErrorCode.CORRUPT_PDF,
            f"parser failed: {type(exc).__name__}",
            stage="parse",
        ) from exc

    if document.page_count == 0:
        raise IngestError(IngestErrorCode.CORRUPT_PDF, "parser produced no pages", stage="parse")
    if document.page_count > deps.policy.parse.max_pages:
        raise IngestError(
            IngestErrorCode.TOO_LARGE,
            f"{document.page_count} pages exceeds maxPages={deps.policy.parse.max_pages}",
            stage="parse",
        )

    # Scanned PDF: almost no extractable text per page. Fail typed, do not OCR
    # (v1 has no OCR path, §22).
    threshold = deps.policy.parse.min_text_chars_per_page
    if document.min_chars_per_page() < threshold:
        raise IngestError(
            IngestErrorCode.NEEDS_OCR,
            f"lowest page has < {threshold} extracted chars; document is probably scanned",
            stage="parse",
        )

    # Keep the parsed markdown so re-chunking never needs a re-parse (§7.2).
    await deps.objects.put(
        sibling_key(record.r2_key, "parsed.md"),
        document.markdown.encode("utf-8"),
        "text/markdown",
    )
    return document


# ---------------------------------------------------------------------------
# 3. chunk — structure-aware, token-bounded (§7.2 stage 3)
# ---------------------------------------------------------------------------
def stage_chunk(policy: ChunkingPolicy, document: ParsedDocument) -> list[ChunkDraft]:
    return chunk_document(document, policy)


# ---------------------------------------------------------------------------
# 4. scan — ingestion-time guardrail (§7.2 stage 4, §10.4)
# ---------------------------------------------------------------------------
def stage_scan(
    scanner: ChunkScanner, drafts: Sequence[ChunkDraft]
) -> list[tuple[ChunkDraft, ScanResult]]:
    return [(draft, scanner.scan(draft.text)) for draft in drafts]


# ---------------------------------------------------------------------------
# 5. embed — batch, truncate, normalize, reuse by content_hash (§7.2 stage 5)
# ---------------------------------------------------------------------------
async def stage_embed(
    deps: PipelineDeps,
    ref: IngestJobRef,
    space_id: str,
    scanned: Sequence[tuple[ChunkDraft, ScanResult]],
    stats: IngestStats,
) -> list[StoredChunk]:
    policy = deps.policy.embedding
    reusable: dict[str, list[float]] = {}
    if policy.reuse_by_content_hash:
        hashes = sorted({draft.content_hash for draft, _ in scanned})
        reusable = await deps.repo.reusable_embeddings(ref, space_id, hashes)

    pending = [(draft, result) for draft, result in scanned if draft.content_hash not in reusable]

    vectors: dict[str, list[float]] = dict(reusable)
    batch_size = max(1, policy.batch_size)
    for start in range(0, len(pending), batch_size):
        batch = pending[start : start + batch_size]
        # Quarantined chunks are still embedded: an admin may un-quarantine
        # them later, and re-embedding then would cost twice (§10.4).
        result = await deps.embedder.embed([draft.text for draft, _ in batch], policy.task)
        if len(result.vectors) != len(batch):
            raise IngestError(
                IngestErrorCode.LLM_INVALID_OUTPUT,
                f"embedder returned {len(result.vectors)} vectors for {len(batch)} texts",
                stage="embed",
            )
        for (draft, _), vector in zip(batch, result.vectors, strict=True):
            vectors[draft.content_hash] = prepare(
                vector,
                dims=policy.dims,
                truncate_dims=policy.truncate_dims,
                normalize=policy.normalize,
            )
        stats.tokens += result.input_tokens
        await deps.repo.heartbeat(ref)

    chunks: list[StoredChunk] = []
    for draft, result in scanned:
        embedding = vectors.get(draft.content_hash)
        chunks.append(
            StoredChunk(
                draft=draft,
                flags=result.flags,
                embedding=embedding,
                reused=draft.content_hash in reusable,
            )
        )
    return chunks


# ---------------------------------------------------------------------------
# 6. index — write chunks; the lexical leg is generated in Postgres (§7.2)
# ---------------------------------------------------------------------------
async def stage_index(
    deps: PipelineDeps, ref: IngestJobRef, space_id: str, chunks: Sequence[StoredChunk]
) -> int:
    """Insert chunks. `tsv` is a GENERATED column, so BM25/tsvector indexing
    cannot drift from `text` (§8.2); no Python-side index work is needed."""
    return await deps.repo.insert_chunks(ref, space_id, chunks)


# ---------------------------------------------------------------------------
# 10. finalize — flip is_current, deactivate old chunks, bump corpus_version
# ---------------------------------------------------------------------------
async def stage_finalize(deps: PipelineDeps, ref: IngestJobRef, stats: IngestStats) -> int:
    return await deps.repo.finalize(ref, stats)


__all__ = [
    "PDF_MAGIC",
    "PipelineDeps",
    "sibling_key",
    "stage_chunk",
    "stage_embed",
    "stage_fetch",
    "stage_finalize",
    "stage_index",
    "stage_parse",
    "stage_scan",
]
