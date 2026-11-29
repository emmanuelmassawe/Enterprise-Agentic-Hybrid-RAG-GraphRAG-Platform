# pyright: basic
"""Chunking tests (agent.md §7.2 stage 3).

The policy knobs are explicit here rather than loaded from YAML, so a policy
edit cannot silently change what "correct chunking" means in these tests.
`tests/test_policy_files.py` asserts the shipped YAML separately.
"""

from __future__ import annotations

import pytest
from fakes import document

from ingest_graph.domain.chunking import ChunkingPolicy, chunk_document
from ingest_graph.domain.errors import IngestError
from ingest_graph.domain.hashing import content_hash, estimate_tokens

SMALL = ChunkingPolicy(
    split_on_headings=True, target_tokens_min=8, target_tokens_max=24, overlap_fraction=0.125
)
SPEC = ChunkingPolicy()  # shipped defaults: 400..800 tokens, 12% overlap


def test_defaults_match_the_spec_window() -> None:
    assert (SPEC.target_tokens_min, SPEC.target_tokens_max) == (400, 800)
    # 12% of 800 = 96 tokens, inside the 10-15% band §7.2 asks for.
    assert 80 <= SPEC.overlap_tokens() <= 120


def test_heading_change_closes_a_chunk_and_records_section_path() -> None:
    chunks = chunk_document(
        document("# Intro\n\nAlpha beta gamma delta.\n\n# Details\n\nEpsilon zeta eta theta."),
        SMALL,
    )
    assert [c.section_path for c in chunks] == ["Intro", "Details"]
    assert "Alpha" in chunks[0].text
    assert "Epsilon" in chunks[1].text
    # Sections are never mixed into one chunk (§7.2).
    assert "Epsilon" not in chunks[0].text


def test_nested_headings_build_a_section_path() -> None:
    chunks = chunk_document(
        document("# Guide\n\n## Install\n\nRun the installer now.\n\n## Verify\n\nCheck output."),
        SMALL,
    )
    paths = [c.section_path for c in chunks]
    assert "Guide > Install" in paths
    assert "Guide > Verify" in paths


def test_ordinals_are_sequential_from_zero() -> None:
    chunks = chunk_document(document("# A\n\nOne two three.\n\n# B\n\nFour five six."), SMALL)
    assert [c.ordinal for c in chunks] == list(range(len(chunks)))


def test_no_chunk_exceeds_max_tokens_plus_overlap() -> None:
    text = " ".join(f"word{index}" for index in range(400))
    chunks = chunk_document(document(f"# Long\n\n{text}"), SMALL)
    assert len(chunks) > 1
    ceiling = SMALL.target_tokens_max + SMALL.overlap_tokens()
    for chunk in chunks:
        assert chunk.token_count <= ceiling
        assert chunk.token_count == estimate_tokens(chunk.text)


def test_long_block_splits_on_sentences_before_hard_cutting() -> None:
    sentences = " ".join(f"Sentence number {index} ends here." for index in range(40))
    chunks = chunk_document(document(f"# Prose\n\n{sentences}"), SMALL)
    assert len(chunks) > 1
    # Sentence boundaries survive: no chunk starts mid-word.
    for chunk in chunks:
        first = chunk.text.split(" ")[0]
        assert first == first.strip()


def test_hard_cut_when_one_sentence_exceeds_the_cap() -> None:
    """Last-resort split: ~4 chars per token, no tokenizer (§7.3)."""
    blob = "x" * 400  # 100 tokens, no spaces and no sentence breaks
    policy = ChunkingPolicy(
        split_on_headings=True,
        target_tokens_min=8,
        target_tokens_max=24,
        overlap_fraction=0.0,  # no overlap, so the pieces reassemble exactly
    )
    chunks = chunk_document(document(f"# Blob\n\n{blob}"), policy)
    assert len(chunks) > 1
    assert "".join(chunk.text for chunk in chunks) == blob
    assert all(chunk.token_count <= policy.target_tokens_max for chunk in chunks)


def paragraphs(count: int = 4) -> str:
    """Blocks that each fill a chunk alone, with a unique first word."""
    return "\n\n".join(
        f"Para{index} has enough words here to fill a whole chunk by itself."
        for index in range(count)
    )


def test_overlap_carries_the_previous_tail_into_the_next_chunk() -> None:
    chunks = chunk_document(document(f"# Same section\n\n{paragraphs()}"), SMALL)
    assert len(chunks) >= 2
    first_words = set(chunks[0].text.split(" "))
    # The next chunk opens with a word carried over from the previous tail.
    assert chunks[1].text.split(" ")[0] in first_words


def test_zero_overlap_produces_disjoint_chunks() -> None:
    policy = ChunkingPolicy(
        split_on_headings=True,
        target_tokens_min=8,
        target_tokens_max=24,
        overlap_fraction=0.0,
    )
    chunks = chunk_document(document(f"# S\n\n{paragraphs()}"), policy)
    # Each chunk opens on its own paragraph: nothing was carried over.
    assert [chunk.text.split(" ")[0] for chunk in chunks] == [
        f"Para{index}" for index in range(len(chunks))
    ]


def test_page_numbers_are_preserved_for_citation() -> None:
    chunks = chunk_document(
        document("# A\n\nFirst page content here.\n", "# B\n\nSecond page content here."), SMALL
    )
    assert [(c.page_start, c.page_end) for c in chunks] == [(1, 1), (2, 2)]


def test_content_hash_is_whitespace_insensitive_for_embedding_reuse() -> None:
    """§14.5: a re-flowed PDF must reuse embeddings, not pay for new ones."""
    tight = chunk_document(document("# A\n\nalpha beta gamma delta epsilon."), SMALL)
    loose = chunk_document(document("# A\n\nalpha   beta\tgamma\ndelta  epsilon."), SMALL)
    assert tight[0].content_hash == loose[0].content_hash == content_hash(tight[0].text)


def test_different_text_hashes_differently() -> None:
    a = chunk_document(document("# A\n\nalpha beta gamma delta epsilon zeta."), SMALL)
    b = chunk_document(document("# A\n\nalpha beta gamma delta epsilon eta."), SMALL)
    assert a[0].content_hash != b[0].content_hash


def test_code_fence_is_one_block_and_headings_inside_it_are_not_structure() -> None:
    page = "# Real\n\nIntro line.\n\n```yaml\n# not a heading\nkey: value\n```\n\nAfter line."
    chunks = chunk_document(document(page), SMALL)
    assert all(c.section_path == "Real" for c in chunks)
    assert any("# not a heading" in c.text for c in chunks)


def test_empty_document_produces_no_chunks() -> None:
    assert chunk_document(document(""), SMALL) == []
    assert chunk_document(document("   \n\n  "), SMALL) == []


def test_chunk_cap_raises_too_large() -> None:
    policy = ChunkingPolicy(
        split_on_headings=True,
        target_tokens_min=8,
        target_tokens_max=24,
        overlap_fraction=0.0,
        max_chunks_per_document=2,
    )
    pages = "\n\n".join(f"Section {index} text that is long enough to chunk." for index in range(9))
    with pytest.raises(IngestError) as info:
        chunk_document(document(f"# Many\n\n{pages}"), policy)
    assert info.value.code.value == "too_large"
    assert info.value.stage == "chunk"


def test_min_above_max_is_a_policy_error_not_a_silent_default() -> None:
    broken = ChunkingPolicy(target_tokens_min=900, target_tokens_max=800)
    with pytest.raises(IngestError) as info:
        chunk_document(document("# A\n\ntext"), broken)
    assert info.value.code.value == "internal"


def test_headings_can_be_disabled_by_policy() -> None:
    policy = ChunkingPolicy(
        split_on_headings=False, target_tokens_min=8, target_tokens_max=24, overlap_fraction=0.0
    )
    chunks = chunk_document(
        document("# A\n\nalpha beta gamma.\n\n# B\n\ndelta epsilon zeta."), policy
    )
    # Without heading splits the text is one run; section paths stay empty.
    assert all(c.section_path == "" for c in chunks)
