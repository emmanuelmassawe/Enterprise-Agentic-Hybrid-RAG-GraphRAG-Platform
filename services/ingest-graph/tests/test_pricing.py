# pyright: basic
"""Price book tests (agent.md §14.1 rule 4, §14.3, ADR-0011).

The convention that makes these numbers line up with the api Worker:
`micro_usd_per_unit` is micro-USD for ONE unit, so a provider's "USD per 1M
tokens" figure is stored unchanged (0.15 means $0.15 per million tokens).
"""

from __future__ import annotations

import pytest
from fakes import price_book

from ingest_graph.domain.pricing import CostBreakdown, PriceBook, PriceRow

EMBED = "gemini-embedding-001"


def book() -> PriceBook:
    return PriceBook(
        [
            PriceRow(
                provider="google",
                model=EMBED,
                unit="input_tokens",
                micro_usd_per_unit=0.15,
            ),
            PriceRow(provider="google", model=EMBED, unit="units", micro_usd_per_unit=2.0),
        ],
        reviewed_at="2026-11-29",
    )


def test_one_million_tokens_costs_the_published_fifteen_cents() -> None:
    breakdown = book().cost(
        kind="embedding", provider="google", model=EMBED, input_tokens=1_000_000
    )
    # $0.15 == 150_000 micro-USD.
    assert breakdown.cost_micro_usd == 150_000


def test_cost_is_proportional_and_rounds_once_at_the_end() -> None:
    small = book().cost(kind="embedding", provider="google", model=EMBED, input_tokens=7)
    # 7 * 0.15 = 1.05 micro-USD → 1, rounded once rather than per line item.
    assert small.cost_micro_usd == 1

    mixed = book().cost(kind="embedding", provider="google", model=EMBED, input_tokens=3, units=0.4)
    assert mixed.cost_micro_usd == round(3 * 0.15 + 0.4 * 2.0)


def test_snapshot_records_the_rate_and_quantity_per_unit() -> None:
    breakdown = book().cost(
        kind="embedding", provider="google", model=EMBED, input_tokens=1000, units=2
    )
    snapshot = breakdown.unit_price_snapshot
    assert snapshot["reviewedAt"] == "2026-11-29"
    assert snapshot["currency"] == "USD"
    assert snapshot["kind"] == "embedding"
    assert snapshot["input_tokens"] == {"rate": 0.15, "quantity": 1000.0}
    assert snapshot["units"] == {"rate": 2.0, "quantity": 2}
    assert "missing" not in snapshot


def test_unknown_model_costs_zero_and_is_flagged_missing() -> None:
    """§14.2: unmetered spend must be visible, not silently reported as $0."""
    breakdown = book().cost(
        kind="embedding", provider="google", model="model-we-never-priced", input_tokens=5000
    )
    assert isinstance(breakdown, CostBreakdown)
    assert breakdown.cost_micro_usd == 0
    assert breakdown.unit_price_snapshot["missing"] is True


def test_zero_quantity_is_not_priced() -> None:
    breakdown = book().cost(kind="embedding", provider="google", model=EMBED)
    assert breakdown.cost_micro_usd == 0
    assert breakdown.unit_price_snapshot["missing"] is True


def test_rate_lookup_is_exact_on_provider_model_and_unit() -> None:
    prices = book()
    assert prices.rate("google", EMBED, "input_tokens") == 0.15
    assert prices.rate("google", EMBED, "output_tokens") is None
    assert prices.rate("openai", EMBED, "input_tokens") is None
    assert prices.reviewed_at == "2026-11-29"


def test_from_document_parses_the_yaml_shape() -> None:
    prices = PriceBook.from_document(
        {
            "version": 2,
            "reviewedAt": "2026-11-29",
            "prices": [
                {
                    "provider": "google",
                    "model": EMBED,
                    "unit": "input_tokens",
                    "microUsdPerUnit": 0.15,
                }
            ],
        }
    )
    assert prices.rate("google", EMBED, "input_tokens") == 0.15


def test_from_document_rejects_a_non_mapping() -> None:
    with pytest.raises(ValueError, match="must be a mapping"):
        PriceBook.from_document(["not", "a", "mapping"])


def test_from_document_rejects_a_non_list_prices_key() -> None:
    with pytest.raises(ValueError, match="must be a list"):
        PriceBook.from_document({"prices": {"provider": "google"}})


def test_from_document_rejects_a_row_that_is_not_a_mapping() -> None:
    with pytest.raises(ValueError, match="each price row"):
        PriceBook.from_document({"prices": ["google/gemini/0.15"]})


def test_test_helper_book_prices_the_test_model() -> None:
    assert price_book().rate("google", "test-embed-001", "input_tokens") == 0.15
