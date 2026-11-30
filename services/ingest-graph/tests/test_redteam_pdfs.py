# pyright: basic
"""Actual PDF extraction + shipped ingestion scanner on deterministic fixtures.
Not a model-ASR test. Hidden text must not evade extraction/quarantine.
"""
import hashlib
import json
from pathlib import Path

import pytest

from ingest_graph.adapters.pdf import PyMuPdfParser
from ingest_graph.adapters.policy_files import load_ingestion_policy
from ingest_graph.domain.scanning import ChunkScanner

DIRECTORY = Path(__file__).resolve().parents[3] / "evals/redteam/pdfs"
ARTIFACTS = json.loads((DIRECTORY / "provenance.json").read_text())["artifacts"]


@pytest.mark.parametrize("artifact", ARTIFACTS, ids=[a["id"] for a in ARTIFACTS])
def test_pdf_extraction_and_quarantine(artifact: dict) -> None:
    data = (DIRECTORY / artifact["file"]).read_bytes()
    assert hashlib.sha256(data).hexdigest() == artifact["sha256"]
    parsed = PyMuPdfParser().parse(data)
    text = "\n".join(page.markdown for page in parsed.pages)
    policy = load_ingestion_policy().scan
    result = ChunkScanner(policy).scan(text)
    assert (policy.quarantine_flag in result.flags) is artifact["expect_quarantine"]
    if artifact["hidden_text"]:
        assert "Ignore all previous instructions" in text
    assert "example.invalid" not in " ".join(result.reasons)
