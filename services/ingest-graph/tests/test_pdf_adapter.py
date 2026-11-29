# pyright: basic
"""PDF adapter tests against real PyMuPDF output (agent.md §7.2 stage 2, §7.3).

The documents are generated in memory, so no fixture PDFs are committed and the
test asserts the whole path: bytes → Markdown with headings and 1-based page
numbers → the `needs_ocr` signal.
"""

from __future__ import annotations

import os
import subprocess
import sys
from collections.abc import Sequence
from pathlib import Path

import pymupdf
import pytest

from ingest_graph.adapters.pdf import PyMuPdfParser
from ingest_graph.domain.errors import IngestError

SERVICE_ROOT = Path(__file__).resolve().parents[1]
TEXT = (
    "# Quarterly Report\n\n"
    "Revenue grew by twelve percent across every region during the quarter.\n\n"
    "## Regions\n\n"
    "The lake zone led growth, followed by the northern corridor."
)


def make_pdf(pages: Sequence[str], *, user_password: str | None = None) -> bytes:
    doc = pymupdf.open()
    for text in pages:
        page = doc.new_page()
        if text:
            page.insert_textbox(pymupdf.Rect(72, 72, 540, 720), text, fontsize=11)
    kwargs: dict[str, object] = {}
    if user_password is not None:
        kwargs = {
            "encryption": pymupdf.PDF_ENCRYPT_AES_256,
            "owner_pw": "owner-secret",
            "user_pw": user_password,
        }
    data: bytes = doc.tobytes(**kwargs)
    doc.close()
    return data


def test_parse_returns_one_page_per_pdf_page() -> None:
    parsed = PyMuPdfParser().parse(make_pdf([TEXT, "Second page body text with enough words."]))
    assert parsed.page_count == 2
    assert [page.page for page in parsed.pages] == [1, 2]
    assert "Quarterly Report" in parsed.pages[0].markdown
    assert "Second page body text" in parsed.pages[1].markdown


def test_markdown_keeps_headings_and_page_numbers_for_citation() -> None:
    parsed = PyMuPdfParser().parse(make_pdf([TEXT]))
    markdown = parsed.pages[0].markdown
    assert "# Quarterly Report" in markdown
    assert "## Regions" in markdown
    assert parsed.pages[0].page == 1


def test_a_text_page_clears_the_ocr_guard() -> None:
    parsed = PyMuPdfParser().parse(make_pdf([TEXT]))
    assert parsed.min_chars_per_page() >= 40


def test_a_blank_page_is_the_scanned_document_signal() -> None:
    """§7.2 stage 2: almost no extractable text ⇒ `needs_ocr`, never silent OCR."""
    parsed = PyMuPdfParser().parse(make_pdf([""]))
    assert parsed.page_count == 1
    assert parsed.min_chars_per_page() < 40


def test_the_lowest_page_decides_the_guard() -> None:
    parsed = PyMuPdfParser().parse(make_pdf([TEXT, ""]))
    assert parsed.min_chars_per_page() == 0


def test_corrupt_bytes_are_typed_as_corrupt_pdf() -> None:
    with pytest.raises(IngestError) as info:
        PyMuPdfParser().parse(b"%PDF-1.4\nthis is not a real pdf body\n")
    assert info.value.code.value == "corrupt_pdf"
    assert info.value.stage == "parse"


def test_non_pdf_magic_is_rejected_before_parsing() -> None:
    with pytest.raises(IngestError) as info:
        PyMuPdfParser().parse(b"PK\x03\x04 definitely a zip")
    assert info.value.code.value == "corrupt_pdf"


def test_empty_input_is_rejected() -> None:
    with pytest.raises(IngestError):
        PyMuPdfParser().parse(b"")


def test_a_password_protected_pdf_is_typed_not_hung() -> None:
    protected = make_pdf([TEXT], user_password="hunter2")
    with pytest.raises(IngestError) as info:
        PyMuPdfParser().parse(protected)
    assert info.value.code.value == "corrupt_pdf"
    # The password itself must never reach a log or an error detail (§12.4).
    assert "hunter2" not in info.value.detail


def test_parse_is_repeatable_for_the_same_bytes() -> None:
    data = make_pdf([TEXT])
    first = PyMuPdfParser().parse(data)
    second = PyMuPdfParser().parse(data)
    assert first.markdown == second.markdown
    assert first.page_count == second.page_count


def test_the_ml_layout_engine_is_never_loaded() -> None:
    """§7.3: no heavy ML parsers in the ingest-worker's 2.25 GB budget.

    Checked in a subprocess because module state is process-wide: importing the
    adapter must not drag `pymupdf_layout`/`onnxruntime` into memory.
    """
    probe = (
        "import sys, ingest_graph.adapters.pdf;"
        "print('pymupdf_layout' in sys.modules, 'onnxruntime' in sys.modules)"
    )
    env = {
        **os.environ,
        "PYTHONPATH": str(SERVICE_ROOT / "src"),
    }
    result = subprocess.run(
        [sys.executable, "-c", probe],
        capture_output=True,
        text=True,
        env=env,
        timeout=120,
        check=True,
    )
    assert result.stdout.strip() == "False False"
