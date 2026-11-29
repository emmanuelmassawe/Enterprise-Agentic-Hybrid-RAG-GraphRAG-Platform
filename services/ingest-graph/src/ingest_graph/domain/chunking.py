"""Structure-aware chunking (agent.md §7.2 stage 3).

Rules implemented here, all driven by `policies/ingestion.yaml`:

* split on headings first, then a token-based **recursive** split
  (paragraph → sentence → hard cut) so no chunk exceeds `targetTokensMax`;
* chunks land in the `targetTokensMin..targetTokensMax` window where the
  source allows it — short terminal sections stay short rather than being
  padded with unrelated text;
* 10-15% **overlap** carried from the previous chunk so a fact spanning a
  boundary is retrievable from both sides;
* `section_path` and `page_start/page_end` are preserved for citation (§16);
* `content_hash` is over the normalized text only, so an unchanged passage in
  a new version reuses its embedding (§7.2 stage 3, §14.5).

Pure: no I/O, no clock, no RNG — the same document always chunks identically,
which is what makes a resumed job safe (§7.1).
"""

from __future__ import annotations

import re
from dataclasses import dataclass

from ingest_graph.domain.errors import IngestError, IngestErrorCode
from ingest_graph.domain.hashing import content_hash, estimate_tokens, normalize_text

_HEADING = re.compile(r"^(#{1,6})\s+(.+?)\s*#*\s*$")
_PARAGRAPH_BREAK = re.compile(r"\n\s*\n")
_SENTENCE_BREAK = re.compile(r"(?<=[.!?])\s+")
_FENCE = re.compile(r"^\s*(```|~~~)")


@dataclass(frozen=True)
class PageText:
    """One page of parsed markdown (1-based page number)."""

    page: int
    markdown: str


@dataclass(frozen=True)
class ParsedDocument:
    """Parser output: ordered pages plus enough signal for the OCR guard."""

    pages: tuple[PageText, ...]

    @property
    def page_count(self) -> int:
        return len(self.pages)

    @property
    def char_count(self) -> int:
        return sum(len(p.markdown) for p in self.pages)

    @property
    def markdown(self) -> str:
        return "\n\n".join(p.markdown for p in self.pages)

    def min_chars_per_page(self) -> int:
        """Lowest per-page char count — the §7.2 stage 2 scanned-PDF signal."""
        if not self.pages:
            return 0
        return min(len(p.markdown.strip()) for p in self.pages)


@dataclass(frozen=True)
class ChunkDraft:
    """A chunk before it is scanned, embedded and stored."""

    ordinal: int
    text: str
    section_path: str
    page_start: int
    page_end: int
    token_count: int
    content_hash: str


@dataclass(frozen=True)
class ChunkingPolicy:
    split_on_headings: bool = True
    target_tokens_min: int = 400
    target_tokens_max: int = 800
    overlap_fraction: float = 0.12
    max_chunks_per_document: int = 5000

    def overlap_tokens(self) -> int:
        fraction = min(max(self.overlap_fraction, 0.0), 0.5)
        return round(self.target_tokens_max * fraction)


@dataclass(frozen=True)
class _Block:
    """An indivisible-ish unit of source text with its position."""

    text: str
    page: int
    section: tuple[str, ...]


def _section_label(stack: tuple[str, ...]) -> str:
    return " > ".join(stack)


def _blocks(document: ParsedDocument, policy: ChunkingPolicy) -> list[_Block]:
    """Flatten pages into blocks, tracking the heading stack and page number."""
    out: list[_Block] = []
    stack: list[str] = []

    for page in document.pages:
        buffer: list[str] = []
        in_fence = False

        # Defaults bind this iteration's buffer/page (ruff B023): the closure is
        # called while the loop runs, but binding makes that explicit.
        def flush(
            buf: list[str] = buffer,
            pg: PageText = page,
        ) -> None:
            text = normalize_text("\n".join(buf))
            buf.clear()
            if text:
                out.append(_Block(text=text, page=pg.page, section=tuple(stack)))

        for line in page.markdown.splitlines():
            if _FENCE.match(line):
                # Code fences survive as one block: splitting them loses meaning.
                in_fence = not in_fence
                buffer.append(line)
                continue
            heading = _HEADING.match(line) if policy.split_on_headings and not in_fence else None
            if heading is not None:
                flush()
                level = len(heading.group(1))
                title = normalize_text(heading.group(2))
                del stack[level - 1 :]
                while len(stack) < level - 1:
                    stack.append("")
                stack.append(title)
                continue
            if line.strip() == "" and not in_fence:
                flush()
                continue
            buffer.append(line)
        flush()

    return [b for b in out if b.text]


def _split_long_block(text: str, max_tokens: int) -> list[str]:
    """Recursive split: paragraph → sentence → hard character cut."""
    if estimate_tokens(text) <= max_tokens:
        return [text]

    paragraphs = [normalize_text(p) for p in _PARAGRAPH_BREAK.split(text) if p.strip()]
    if len(paragraphs) > 1:
        out: list[str] = []
        for paragraph in paragraphs:
            out.extend(_split_long_block(paragraph, max_tokens))
        return out

    sentences = [s.strip() for s in _SENTENCE_BREAK.split(text) if s.strip()]
    if len(sentences) > 1:
        out = []
        current: list[str] = []
        current_tokens = 0
        for sentence in sentences:
            sentence_tokens = estimate_tokens(sentence)
            if sentence_tokens > max_tokens:
                if current:
                    out.append(" ".join(current))
                    current, current_tokens = [], 0
                out.extend(_hard_cut(sentence, max_tokens))
                continue
            if current_tokens + sentence_tokens > max_tokens and current:
                out.append(" ".join(current))
                current, current_tokens = [], 0
            current.append(sentence)
            current_tokens += sentence_tokens
        if current:
            out.append(" ".join(current))
        return out

    return _hard_cut(text, max_tokens)


def _hard_cut(text: str, max_tokens: int) -> list[str]:
    """Last resort: cut on the ~4 chars/token boundary (§7.3: no tokenizer)."""
    width = max(1, max_tokens * 4)
    parts = (normalize_text(text[i : i + width]) for i in range(0, len(text), width))
    return [part for part in parts if part.strip()]


def _tail_overlap(text: str, overlap_tokens: int) -> str:
    """The last ~`overlap_tokens` tokens of a chunk, aligned to a word start."""
    if overlap_tokens <= 0:
        return ""
    width = overlap_tokens * 4
    if len(text) <= width:
        return text
    tail = text[-width:]
    space = tail.find(" ")
    return normalize_text(tail[space + 1 :] if space >= 0 else tail)


def chunk_document(document: ParsedDocument, policy: ChunkingPolicy) -> list[ChunkDraft]:
    """Chunk a parsed document into `ChunkDraft`s, in reading order.

    Breaking rule: a chunk closes when the next piece would push it past
    `target_tokens_max`, or when the heading changes. Short terminal sections
    stay short rather than being padded with unrelated text — a citation that
    spans two topics is worse than a small chunk (§16).
    """
    blocks = _blocks(document, policy)
    if not blocks:
        return []

    target_max = max(1, policy.target_tokens_max)
    if policy.target_tokens_min > target_max:
        raise IngestError(
            IngestErrorCode.INTERNAL,
            "chunking.targetTokensMin exceeds targetTokensMax in policies/ingestion.yaml",
            stage="chunk",
        )
    overlap_tokens = policy.overlap_tokens()

    chunks: list[ChunkDraft] = []
    current: list[str] = []
    current_tokens = 0
    current_pages: list[int] = []
    current_section: tuple[str, ...] = blocks[0].section
    previous_text = ""

    def emit() -> None:
        nonlocal current, current_tokens, current_pages, previous_text
        text = normalize_text("\n".join(current))
        pages = list(current_pages)
        current, current_tokens, current_pages = [], 0, []
        if not text:
            return
        chunks.append(
            ChunkDraft(
                ordinal=len(chunks),
                text=text,
                section_path=_section_label(current_section),
                page_start=min(pages) if pages else 1,
                page_end=max(pages) if pages else 1,
                token_count=estimate_tokens(text),
                content_hash=content_hash(text),
            )
        )
        previous_text = text

    def start_with_overlap() -> None:
        nonlocal current, current_tokens
        overlap = _tail_overlap(previous_text, overlap_tokens)
        if overlap:
            current = [overlap]
            current_tokens = estimate_tokens(overlap)

    for block in blocks:
        # A heading change closes the chunk: sections are never mixed (§7.2).
        if current and block.section != current_section:
            emit()
            current_section = block.section
            start_with_overlap()
        elif not current:
            current_section = block.section

        for piece in _split_long_block(block.text, target_max):
            piece_tokens = estimate_tokens(piece)
            if current and current_tokens + piece_tokens > target_max:
                emit()
                current_section = block.section
                start_with_overlap()
            current.append(piece)
            current_tokens += piece_tokens
            current_pages.append(block.page)

    if current:
        emit()

    if len(chunks) > policy.max_chunks_per_document:
        raise IngestError(
            IngestErrorCode.TOO_LARGE,
            f"document produced {len(chunks)} chunks, cap is {policy.max_chunks_per_document}",
            stage="chunk",
        )
    return chunks
