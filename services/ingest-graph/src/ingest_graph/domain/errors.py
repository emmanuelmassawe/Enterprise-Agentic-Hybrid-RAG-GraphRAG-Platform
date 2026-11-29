"""Typed ingestion failures (agent.md §7.4).

Every failure that leaves the pipeline carries one of these codes, because the
code decides three things downstream: whether the job is retried, what the
admin API shows, and whether the document is salvageable (`needs_ocr`) or
poison (`corrupt_pdf`).

Nothing here performs I/O (§18: the domain layer is pure).
"""

from __future__ import annotations

from enum import StrEnum

from ingest_graph.domain.coerce import as_list, as_str


class IngestErrorCode(StrEnum):
    """Mirrors `INGEST_ERROR_CODES` in packages/contracts/src/enums.ts."""

    NEEDS_OCR = "needs_ocr"
    CORRUPT_PDF = "corrupt_pdf"
    TOO_LARGE = "too_large"
    LLM_RATE_LIMITED = "llm_rate_limited"
    LLM_INVALID_OUTPUT = "llm_invalid_output"
    GRAPH_UNAVAILABLE = "graph_unavailable"
    INTERNAL = "internal"


class IngestError(Exception):
    """A stage failure with a typed code.

    `detail` is operator-facing and MUST NOT contain document text: it is
    persisted to `ingestion_jobs.error_detail` and surfaced in the admin API
    (§0.1 rule 7, §12.4). Keep it to shapes, sizes and codes.
    """

    def __init__(self, code: IngestErrorCode, detail: str = "", *, stage: str = "") -> None:
        self.code = code
        self.detail = detail[:512]
        self.stage = stage
        super().__init__(f"{code.value}: {detail}" if detail else code.value)

    def is_transient(self, transient_codes: frozenset[str]) -> bool:
        """Whether a retry can plausibly succeed (§7.4)."""
        return self.code.value in transient_codes


def transient_codes_from(codes: object) -> frozenset[str]:
    """Coerce the policy list into a frozen set of code strings."""
    return frozenset(as_str(code) for code in as_list(codes))
