# pyright: basic
"""A 50-page document through the real pipeline (agent.md §21 Phase 1 accept).

The acceptance criterion is "a 50-page PDF ingests end to end" against real R2 +
Neon + Gemini, which needs credentials this repo cannot hold. What CAN be proven
here — and what actually breaks when a document gets big — is the whole pipeline
over the REAL PyMuPDF parser and the SHIPPED `policies/ingestion.yaml`: 50
generated pages → Markdown → heading-aware chunks inside the 400-800 token
window → injection/secret/PII scan → 768-dim embeddings in batches of 64 →
index → `mark_searchable` → finalize, with exactly one metered usage event and
peak memory inside §7.3's 2.25 GB worker ceiling.

Only the three network boundaries are faked (object store, embedder, Neon). Every
byte of parsing, chunking, scanning and normalization is the production path, and
the knobs are the production ones — the `policy` fixture's shrunken chunk sizes
are deliberately NOT used here.
"""

from __future__ import annotations

import math
import resource
from collections.abc import Callable, Sequence

import pymupdf
import pytest
from fakes import (
    JOB,
    TENANT,
    TEST_MODEL,
    VERSION,
    FakeEmbedder,
    Harness,
    ref,
    runner_deps,
)

from ingest_graph.adapters.pdf import PyMuPdfParser
from ingest_graph.domain.policies import IngestionPolicy
from ingest_graph.pipeline.runner import run_ingest_job
from ingest_graph.pipeline.stages import sibling_key

PAGES = 50
# ~3.6k chars/page ≈ 900 tokens, so a page yields more than one chunk and the
# 64-text embedding batches are actually exercised (§7.2 stage 5).
SENTENCES_PER_PAGE = 58
MARKER = "consignment"  # a corpus word that must never leave the worker (§4.6)
INSTANCE = f"ingest:{VERSION}"
STAGES = ["fetch", "parse", "chunk", "scan", "embed", "index", "finalize"]
# §7.3: ingest-worker must stay under 2.25 GB with 2 documents in flight.
WORKER_CEILING_MB = 2304


def page_markdown(page: int) -> str:
    """One page of plausible prose, unique per page so chunks never collide."""
    heading = f"# Chapter {page}" if page % 10 == 1 else f"## Section {page}"
    body = " ".join(
        f"Depot {page} moved {index} {MARKER} units by rail from the lake zone."
        for index in range(SENTENCES_PER_PAGE)
    )
    return f"{heading}\n\n{body}\n"


def build_pdf(pages: Sequence[str]) -> bytes:
    """A real PDF, in memory — no fixture binaries in the repo (§20.3)."""
    doc = pymupdf.open()
    for text in pages:
        page = doc.new_page()
        if text:
            unused = page.insert_textbox(pymupdf.Rect(56, 56, 556, 786), text, fontsize=9)
            # Negative means it did not fit and PyMuPDF silently dropped the
            # overflow, which would quietly change every count below.
            assert unused >= 0, f"page text did not fit: {unused}"
    data: bytes = doc.tobytes()
    doc.close()
    return data


@pytest.fixture(scope="module")
def fifty_page_pdf() -> bytes:
    return build_pdf([page_markdown(n) for n in range(1, PAGES + 1)])


def peak_rss_mb() -> float:
    """Process high-water RSS in MB. Linux reports `ru_maxrss` in KB."""
    return resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024


def test_real_parser_reads_every_page(
    fifty_page_pdf: bytes, shipped_policy: IngestionPolicy
) -> None:
    """§7.2 stage 2: 50 pages in, 50 pages of Markdown out, and not 'scanned'."""
    assert len(fifty_page_pdf) <= shipped_policy.parse.max_bytes
    assert fifty_page_pdf.startswith(b"%PDF-")  # the §4.5 A.3 magic peek

    parsed = PyMuPdfParser().parse(fifty_page_pdf)

    assert parsed.page_count == PAGES
    assert [page.page for page in parsed.pages] == list(range(1, PAGES + 1))
    assert parsed.min_chars_per_page() >= shipped_policy.parse.min_text_chars_per_page
    assert MARKER in parsed.pages[0].markdown
    assert "Chapter 1" in parsed.pages[0].markdown
    assert "Section 2" in parsed.pages[1].markdown


async def test_fifty_page_document_ingests_end_to_end(
    make_harness: Callable[..., Harness],
    shipped_policy: IngestionPolicy,
    fifty_page_pdf: bytes,
) -> None:
    harness = make_harness(
        pdf=fifty_page_pdf,
        parser=PyMuPdfParser(),  # the real parser, not FakeParser
        policy_override=shipped_policy,  # production knobs: 400-800 tokens, 768 dims
        embedder=FakeEmbedder(dims=shipped_policy.embedding.dims),
    )
    record = harness.repo.record

    outcome = await run_ingest_job(runner_deps(harness), ref(), INSTANCE)

    # 1. It finished, and it went through every stage in order (§7.2).
    assert outcome.status == "done"
    assert outcome.stage == "finalize"
    assert outcome.error_code is None
    assert outcome.attempts == 1
    assert harness.repo.stages == STAGES

    # 2. Page and chunk counts are sane for 50 dense pages.
    stats = outcome.stats
    assert stats["pages"] == PAGES
    chunks = harness.repo.inserted
    assert stats["chunks"] == len(chunks)
    assert PAGES <= stats["chunks"] <= PAGES * 6, stats
    assert stats["reusedChunks"] == 0  # nothing to reuse on a first ingest
    assert stats["flaggedChunks"] == 0  # the corpus trips no guard pattern (§10.4)
    assert stats["embeddedChunks"] == len(chunks)

    # 3. Every chunk respects the shipped chunking window and keeps its citation
    #    data (§7.2 stage 3: section_path + page numbers survive to the row).
    window = shipped_policy.chunking
    ceiling = window.target_tokens_max + window.overlap_tokens()  # overlap rides along
    assert [chunk.draft.ordinal for chunk in chunks] == list(range(len(chunks)))
    for chunk in chunks:
        assert 1 <= chunk.draft.token_count <= ceiling
        assert chunk.draft.section_path  # heading path kept for citations (§11)
        assert 1 <= chunk.draft.page_start <= chunk.draft.page_end <= PAGES
        assert chunk.draft.content_hash
        assert MARKER in chunk.draft.text

    # 4. Embeddings: normalized 768-dim vectors, batched at the policy size,
    #    all tagged with the RETRIEVAL_DOCUMENT task (§7.2 stage 5, §6.1).
    assert all(chunk.embedding is not None for chunk in chunks)
    assert all(len(chunk.embedding or []) == shipped_policy.embedding.dims for chunk in chunks)
    for chunk in chunks:
        norm = math.sqrt(sum(value * value for value in chunk.embedding or []))
        assert norm == pytest.approx(1.0, abs=1e-6)
    sizes = [len(texts) for texts in harness.embedder.batches]
    assert all(size <= shipped_policy.embedding.batch_size for size in sizes)
    assert sum(sizes) == len(chunks)
    assert len(sizes) == math.ceil(len(chunks) / shipped_policy.embedding.batch_size)
    assert len(sizes) >= 2  # the 64-text batching is really exercised
    assert harness.embedder.tasks == [shipped_policy.embedding.task] * len(harness.embedder.batches)
    assert harness.embedder.texts_embedded == len(chunks)

    # 5. The parsed Markdown is kept next to the original so re-chunking never
    #    needs a re-parse (§7.2 stage 2).
    assert sibling_key(record.r2_key, "parsed.md") in [key for key, _, _ in harness.objects.puts]

    # 6. Searchable BEFORE finalize (§7.2: search must not wait on the graph).
    calls = harness.repo.calls
    assert calls.index("mark_searchable") < calls.index("finalize")
    assert harness.repo.searchable is not None
    assert harness.repo.finalized is not None
    assert harness.repo.finalized.pages == PAGES

    # 7. Exactly one metered event for the whole document (§14.3), with a real
    #    price snapshot and a deterministic id so a redelivery cannot double-charge.
    assert len(harness.repo.usage) == 1
    usage = harness.repo.usage[0]
    assert usage is not None
    assert usage.kind == "embedding"
    assert usage.provider == "google"
    assert usage.model == TEST_MODEL
    assert usage.event_id == f"ue_{TENANT}_embedding_{JOB}_1"
    # Embedding spend is priced from `input_tokens`; `units` is the separate
    # per-unit dimension (queue messages, storage) and stays 0 here.
    assert usage.input_tokens == stats["tokens"] > 0
    assert usage.units == 0.0
    assert usage.cost_micro_usd == stats["costMicroUsd"] > 0
    assert usage.unit_price_snapshot  # frozen at call time, never re-read later
    assert usage.meta["priceMissing"] is False
    assert usage.meta["jobId"] == JOB
    assert usage.meta["embeddedChunks"] == len(chunks)

    # 8. The Workflow signal carries ids and aggregates only — never text (§4.6).
    assert len(harness.events.sent) == 1
    instance_id, payload = harness.events.sent[0]
    assert instance_id == INSTANCE
    assert payload["status"] == "done"
    assert payload["versionId"] == VERSION
    assert payload["tenantId"] == TENANT
    assert MARKER not in str(payload)
    assert not any(MARKER in str(event) for event in harness.repo.usage)

    # 9. §7.3 memory ceiling for the worker process.
    peak = peak_rss_mb()
    assert peak < WORKER_CEILING_MB, f"peak RSS {peak:.0f} MB exceeds the §7.3 ceiling"


async def test_fifty_scanned_pages_fail_before_any_paid_call(
    make_harness: Callable[..., Harness],
    shipped_policy: IngestionPolicy,
) -> None:
    """§7.2 stage 2 / §7.4: a 50-page scanned PDF must not reach the embedder.

    Same document size, no extractable text: the guard has to stop the job at
    `parse` with `needs_ocr`, which is NOT a transient code, so it must not burn
    four retries (§7.4) or a single embedding call on a document that cannot be
    chunked meaningfully.
    """
    scanned = build_pdf([""] * PAGES)
    harness = make_harness(
        pdf=scanned,
        parser=PyMuPdfParser(),
        policy_override=shipped_policy,
        embedder=FakeEmbedder(dims=shipped_policy.embedding.dims),
    )

    outcome = await run_ingest_job(runner_deps(harness), ref(), INSTANCE)

    assert outcome.status == "failed"
    assert outcome.error_code == "needs_ocr"
    assert outcome.stage == "parse"
    assert outcome.attempts == 1
    assert harness.repo.stages == ["fetch", "parse"]
    assert harness.embedder.batches == []  # never paid for a vector
    assert harness.repo.usage == []
    assert harness.repo.inserted == []
    # A terminal failure still signals the Workflow (§4.5 A.4) — otherwise it
    # would sit in waitForEvent for the full two-hour timeout.
    assert len(harness.events.sent) == 1
    instance_id, payload = harness.events.sent[0]
    assert instance_id == INSTANCE
    assert payload["status"] == "failed"
    assert payload["stage"] == "parse"
    assert len(harness.repo.failures) == 1
    code, _detail, stage = harness.repo.failures[0]
    assert (code, stage) == ("needs_ocr", "parse")


async def test_a_second_version_reuses_unchanged_chunks(
    make_harness: Callable[..., Harness],
    shipped_policy: IngestionPolicy,
) -> None:
    """§7.2 stage 3 / §14.5: re-ingesting the same bytes must not re-embed them.

    Reuse is the difference between paying once and paying for every version of a
    large document. Ten pages are enough to prove it (multi-chunk, multi-section)
    without running the 50-page corpus a second time.
    """
    pdf = build_pdf([page_markdown(n) for n in range(1, 11)])
    first = make_harness(
        pdf=pdf,
        parser=PyMuPdfParser(),
        policy_override=shipped_policy,
        embedder=FakeEmbedder(dims=shipped_policy.embedding.dims),
    )
    await run_ingest_job(runner_deps(first), ref(), INSTANCE)
    by_hash = {chunk.draft.content_hash: chunk.embedding for chunk in first.repo.inserted}
    assert by_hash

    # Same content hashes come back from the repository, so nothing is re-embedded.
    second = make_harness(
        pdf=pdf,
        parser=PyMuPdfParser(),
        policy_override=shipped_policy,
        embedder=FakeEmbedder(dims=shipped_policy.embedding.dims),
        reusable={key: value for key, value in by_hash.items() if value is not None},
    )
    outcome = await run_ingest_job(runner_deps(second), ref(attempt=2), INSTANCE)

    assert outcome.status == "done"
    assert second.embedder.batches == []  # every chunk was reusable
    assert outcome.stats["reusedChunks"] == outcome.stats["chunks"]
    assert outcome.stats["embeddedChunks"] == 0
    # Reuse is not free of accounting: the run still reports what it did, and it
    # must not invent spend for calls that never happened.
    assert outcome.stats["costMicroUsd"] == 0
    assert all(chunk.reused for chunk in second.repo.inserted)
