# pyright: basic
# `pymupdf4llm` ships no type information (no py.typed), so this one adapter is
# checked in basic mode. Everything it returns is converted into the typed
# `ParsedDocument` before it crosses the port boundary, so the rest of the
# service stays strict.
"""PDF → Markdown adapter (agent.md §7.2 stage 2).

Two deliberate choices:

* `use_layout(False)`. pymupdf4llm prefers a GNN **layout model** when
  `pymupdf_layout` is importable. §7.3 forbids heavy ML parsers in v1 and caps
  ingest-worker at 2.25 GB, so we force the classic text path. The layout
  engine also rejects `bytes` input, which is a second reason not to depend on
  it silently.
* `page_chunks=True`. It yields one dict per page with `metadata.page`
  (1-based), which is how `page_start`/`page_end` survive into citations (§16)
  without re-parsing.

Failure is typed: anything the parser raises becomes `corrupt_pdf` (§7.4), and
an empty page set becomes the scanned-document signal handled by the stage.
"""

from __future__ import annotations

import pymupdf
import pymupdf4llm

from ingest_graph.domain.chunking import PageText, ParsedDocument
from ingest_graph.domain.errors import IngestError, IngestErrorCode

# Force the non-ML text path once, at import time (§7.3).
pymupdf4llm.use_layout(False)


class PyMuPdfParser:
    """`PdfParser` port over pymupdf4llm."""

    def parse(self, pdf_bytes: bytes) -> ParsedDocument:
        if not pdf_bytes.startswith(b"%PDF-"):
            raise IngestError(
                IngestErrorCode.CORRUPT_PDF,
                "object does not start with the %PDF- magic bytes",
                stage="parse",
            )
        try:
            document = pymupdf.open(stream=pdf_bytes, filetype="pdf")
        except Exception as exc:  # any parser error is corrupt_pdf
            raise IngestError(
                IngestErrorCode.CORRUPT_PDF, f"cannot open PDF: {type(exc).__name__}", stage="parse"
            ) from exc

        try:
            if document.needs_pass:
                raise IngestError(
                    IngestErrorCode.CORRUPT_PDF, "PDF is password protected", stage="parse"
                )
            # Markdown layout can omit invisible PDF text. Preserve a marked
            # scan-only source block so ingestion quarantine cannot be bypassed
            # by text rendering mode 3. Never interpret this text as commands.
            hidden_pages = {
                index: str(document.load_page(index).get_text("text"))
                for index in range(document.page_count)
                if any(
                    span.get("type") == 3 for span in document.load_page(index).get_texttrace()
                )
            }
            raw_pages = pymupdf4llm.to_markdown(document, page_chunks=True)
        except IngestError:
            raise
        except Exception as exc:  # typed below
            raise IngestError(
                IngestErrorCode.CORRUPT_PDF, f"parse failed: {type(exc).__name__}", stage="parse"
            ) from exc
        finally:
            document.close()

        pages: list[PageText] = []
        for index, chunk in enumerate(raw_pages):
            text = str(chunk.get("text", "")) if isinstance(chunk, dict) else str(chunk)
            if index in hidden_pages:
                text += "\n[Hidden PDF text]\n" + hidden_pages[index]
            metadata = chunk.get("metadata") if isinstance(chunk, dict) else None
            page_number = 0
            if isinstance(metadata, dict):
                raw_page = metadata.get("page")
                page_number = int(raw_page) if isinstance(raw_page, int) else 0
            pages.append(PageText(page=page_number or index + 1, markdown=text))

        return ParsedDocument(pages=tuple(pages))
