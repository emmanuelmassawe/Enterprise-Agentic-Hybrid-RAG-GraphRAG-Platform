# ADR-0013: PDF → Markdown with pymupdf4llm's text path; the ML layout engine stays disabled

- Status: Accepted
- Date: 2026-11-29
- Relates to: agent.md §7.2 stage 2, §7.3 (worker budgets, "no heavy ML parsers"), §7.4 (`needs_ocr`), §22 (open items)

## Context

§7.2 stage 2 names the job: turn an uploaded PDF into Markdown **with headings
and page numbers**, keep a `parsed.md` artifact so re-chunking never re-parses,
and fail with `needs_ocr` when a page has almost no extractable text. §7.3 then
constrains how: `ingest-worker` may use at most **2.25 GB**, and v1 must not
ship heavy ML parsers.

`pymupdf4llm` is the library the spec names. Its 2.x releases pull in
`pymupdf_layout`, a GNN layout model that runs on `onnxruntime`, and
`pymupdf4llm.use_layout()` defaults to **True** whenever the layout package is
importable. Two concrete problems followed from that default:

1. **Budget.** Loading the layout model brings `onnxruntime` + `numpy` into a
   worker whose whole budget is 2.25 GB and whose other resident work is up to
   two 50 MB PDFs. It is exactly the "heavy ML parser" §7.3 rules out.
2. **It does not accept our input.** The layout path calls `parse_document(doc)`
   → `pymupdf.open(doc)`, which raises `TypeError` for the `bytes` we download
   from R2 (verified against the installed 2.2 source on 2026-11-29). Depending
   on it silently would mean writing every upload to a temp file first.

The alternatives were: pin the older `pymupdf4llm` 1.28 line (which still
requires `pymupdf_layout`), drop `pymupdf4llm` and hand-roll Markdown from
`pymupdf`'s text blocks (loses heading detection and table handling), or keep
2.2 and disable the layout engine.

## Decision

1. **Pin `pymupdf4llm~=2.2` (with `pymupdf==2.2`)** in
   `services/ingest-graph/pyproject.toml` and in the Dockerfile, so CI and the
   image resolve identically.
2. **Call `pymupdf4llm.use_layout(False)` once, at adapter import**
   (`src/ingest_graph/adapters/pdf.py`). The classic text path is used for
   every document; the ML engine is never loaded.
3. **Open the document ourselves**: `pymupdf.open(stream=pdf_bytes,
   filetype="pdf")` and pass the open `Document` to `to_markdown(...,
   page_chunks=True)`. `page_chunks` yields one dict per page with
   `metadata.page` (1-based), which is how `page_start`/`page_end` survive into
   citations (§16) without re-parsing.
4. **A regression test asserts the engine stays out of memory.**
   `tests/test_pdf_adapter.py::test_the_ml_layout_engine_is_never_loaded` runs a
   subprocess that imports the adapter and prints whether `pymupdf_layout` or
   `onnxruntime` reached `sys.modules`; both must be `False`. Measured worker
   RSS for import + parse is ~66 MB, against the 2.25 GB budget.
5. **No OCR in v1.** A document whose lowest page has fewer than
   `parse.minTextCharsPerPage` (40) extracted characters fails with
   `needs_ocr` (§7.4). We do not ship an OCR path, and we do not silently
   index an empty document as if it succeeded.
6. **Everything is typed at the port boundary.** `pymupdf4llm` ships no
   `py.typed`, so `pdf.py` is the only module checked in `# pyright: basic`; it
   converts provider output into `ParsedDocument`/`PageText` before returning,
   and the rest of the service stays strict.

## Consequences

**Positive**

- The worker keeps a ~66 MB floor instead of a several-hundred-MB ML runtime,
  leaving the budget for two concurrent 50 MB documents (§7.1, §7.3).
- Parsing accepts the bytes we already have from R2: no temp files, no
  filesystem writes in the hot path.
- Heading and page-number extraction still comes from the library the spec
  named, so chunk `section_path` and citation pages behave as §7.2/§16 describe.

**Negative**

- The image still *installs* `onnxruntime`, `numpy`, `networkx` and
  `pymupdf_layout` (~290 MB of wheels) because `pymupdf==2.2` requires them in
  its metadata. They are never imported. If image size ever matters more than
  install simplicity, the follow-up is an explicit `--no-deps` install list.
- Complex multi-column or table-heavy PDFs get the plain text path, which is
  worse at reading order than the layout model. That is a §22 open item, not a
  Phase 1 regression: v1 has no evaluation harness for layout quality yet.
- `use_layout(False)` is global, process-wide state set at import. Any future
  code that wants the layout engine must re-enable it explicitly, and would
  then own the memory budget argument again.

**Follow-ups**

- Phase 2+: if `evals/` shows reading-order errors dominating retrieval
  quality, re-run this decision with measurements (and a memory profile) rather
  than by preference.
- Keep the pin in sync with `apps/api`'s expectations: `parsed.md` is an R2
  artifact both sides can read, so a Markdown-shape change is a contract change.
