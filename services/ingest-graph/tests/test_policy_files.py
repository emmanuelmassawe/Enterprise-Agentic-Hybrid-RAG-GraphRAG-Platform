# pyright: basic
"""Policy-file tests (agent.md §17 rule 4, rule 5, rule 8; ADR-0011).

These read the **shipped** `policies/ingestion.yaml` and `policies/prices.yaml`,
so the numbers the spec quotes are asserted against the real files the api
Worker also bundles. A knob that drifts from §7.2/§7.3 fails here.
"""

from __future__ import annotations

from pathlib import Path

import pytest
import yaml

from ingest_graph.adapters.policy_files import (
    load_ingestion_policy,
    load_price_book,
    policies_dir,
)
from ingest_graph.domain.policies import PolicyError

POLICY = load_ingestion_policy()
PRICES = load_price_book()


def test_policies_dir_finds_the_repo_policies() -> None:
    found = policies_dir()
    assert (found / "ingestion.yaml").is_file()
    assert (found / "prices.yaml").is_file()


def test_policies_dir_honours_an_explicit_override(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import shutil

    target = tmp_path / "policies"
    shutil.copytree(policies_dir(), target)
    monkeypatch.setenv("POLICIES_DIR", str(target))
    assert policies_dir() == target


def test_policies_dir_rejects_a_bad_override(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("POLICIES_DIR", "/definitely/not/here")
    with pytest.raises(PolicyError) as info:
        policies_dir()
    # The message names the key, never a document (§17 rule 5).
    assert "POLICIES_DIR" in info.value.detail


def test_parse_policy_names_the_missing_file() -> None:
    with pytest.raises(PolicyError) as info:
        load_ingestion_policy(Path("/tmp"))
    assert "ingestion" in str(info.value).lower()


# -- §7.2 stage 2/3 knobs ---------------------------------------------------
def test_chunking_window_is_the_spec_window() -> None:
    assert POLICY.chunking.target_tokens_min == 400
    assert POLICY.chunking.target_tokens_max == 800
    assert POLICY.chunking.split_on_headings is True


def test_overlap_is_inside_the_ten_to_fifteen_percent_band() -> None:
    assert 0.10 <= POLICY.chunking.overlap_fraction <= 0.15
    assert POLICY.chunking.overlap_tokens() == 96  # 12% of 800


def test_parse_guard_matches_the_upload_cap() -> None:
    assert POLICY.parse.max_bytes == 50 * 1024 * 1024  # §4.5 A.1: 50 MB
    assert POLICY.parse.max_pages == 2000
    assert POLICY.parse.min_text_chars_per_page == 40
    assert POLICY.parse.require_pdf_magic is True


# -- §7.2 stage 5 / §6.1 ----------------------------------------------------
def test_embedding_policy_is_the_locked_vector_shape() -> None:
    assert POLICY.embedding.dims == 768  # §22 item 17: halfvec(768)
    assert POLICY.embedding.task == "RETRIEVAL_DOCUMENT"
    assert POLICY.embedding.normalize is True
    assert POLICY.embedding.truncate_dims is True
    assert POLICY.embedding.batch_size == 64
    assert POLICY.embedding.reuse_by_content_hash is True  # §14.5


# -- §7.1 / §7.3 worker budget ---------------------------------------------
def test_worker_budget_respects_the_memory_cap() -> None:
    assert POLICY.worker.max_concurrent_documents == 2  # §7.3: 2.25 GB
    assert POLICY.worker.visibility_timeout_s >= 1800  # §4.6: ≥ 30 min
    assert POLICY.worker.heartbeat_s == 60
    assert POLICY.worker.poll_busy_ms < POLICY.worker.poll_idle_ms  # §4.6 adaptive


def test_retry_policy_lists_the_transient_codes_from_7_4() -> None:
    assert POLICY.retry.max_attempts == 5
    assert POLICY.retry.backoff_base_ms < POLICY.retry.backoff_max_ms
    assert {"llm_rate_limited", "graph_unavailable", "internal"} <= set(
        POLICY.retry.transient_error_codes
    )
    # A document-level failure must not be retried (§7.4).
    assert "needs_ocr" not in POLICY.retry.transient_error_codes
    assert "corrupt_pdf" not in POLICY.retry.transient_error_codes


def test_scan_policy_carries_the_three_families() -> None:
    assert POLICY.scan.quarantine_flag == "injection_suspected"
    assert POLICY.scan.max_flags_per_chunk >= 1
    assert POLICY.scan.injection_patterns
    assert POLICY.scan.secret_patterns
    assert POLICY.scan.pii_patterns


# -- prices.yaml (ADR-0011) -------------------------------------------------
def test_price_book_review_date_is_recorded() -> None:
    assert PRICES.reviewed_at == "2026-11-29"


def test_embedding_model_is_priced_at_the_verified_rate() -> None:
    """$0.15 per 1M input tokens, verified against aistudio.google.com."""
    assert PRICES.rate("google", "gemini-embedding-001", "input_tokens") == 0.15


def test_deprecated_models_follow_the_auto_routing_note() -> None:
    """ADR-0011: from 2026-12-01 `gemini-2.5-flash` auto-routes to
    `gemini-3.5-flash-lite` and bills at that model's rates, so the deprecated
    id carries the *target's* price. `gemini-2.5-pro` has no row at all: it must
    surface as `missing` rather than be billed at a stale rate."""
    for unit in ("input_tokens", "output_tokens"):
        assert PRICES.rate("google", "gemini-2.5-flash", unit) == PRICES.rate(
            "google", "gemini-3.5-flash-lite", unit
        )
    assert PRICES.rate("google", "gemini-2.5-pro", "input_tokens") is None


def test_no_free_tier_rates_are_published() -> None:
    """§13.3: free-tier prompts may train the provider, so tenant data is blocked."""
    raw = yaml.safe_load((policies_dir() / "prices.yaml").read_text(encoding="utf-8"))
    text = str(raw).lower()
    assert "free tier" not in text
    assert "freetier" not in text


def test_prices_yaml_only_contains_known_units() -> None:
    raw = yaml.safe_load((policies_dir() / "prices.yaml").read_text(encoding="utf-8"))
    units = {row["unit"] for row in raw["prices"]}
    assert units <= {"input_tokens", "output_tokens", "units"}


def test_every_price_row_resolves_through_the_book() -> None:
    raw = yaml.safe_load((policies_dir() / "prices.yaml").read_text(encoding="utf-8"))
    for row in raw["prices"]:
        assert PRICES.rate(row["provider"], row["model"], row["unit"]) == row["microUsdPerUnit"], (
            row["model"]
        )
