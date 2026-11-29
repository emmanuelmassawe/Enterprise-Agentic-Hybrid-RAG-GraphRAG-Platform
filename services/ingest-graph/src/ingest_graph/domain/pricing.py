"""Price lookup for ingestion metering (agent.md §14.1 rule 4, §14.3, ADR-0011).

Same convention as `apps/api/src/adapters/pricing.ts`: `micro_usd_per_unit` is
micro-USD per ONE unit, so a provider's "per 1M tokens" USD price is stored
unchanged. Costs are summed as floats and rounded to integer micro-dollars
**once**, at the end (§6.1).

A model with no row costs 0 and is flagged `missing`, so unmetered spend shows
up in the dashboard instead of silently reporting $0 (§14.2).
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any

from ingest_graph.domain.coerce import as_float, as_str, try_list, try_mapping


@dataclass(frozen=True)
class PriceRow:
    provider: str
    model: str
    unit: str
    micro_usd_per_unit: float


@dataclass(frozen=True)
class CostBreakdown:
    cost_micro_usd: int
    unit_price_snapshot: dict[str, Any]


class PriceBook:
    """Pure lookup over the parsed `policies/prices.yaml` document."""

    def __init__(self, rows: Sequence[PriceRow], reviewed_at: str) -> None:
        self._rows = tuple(rows)
        self._reviewed_at = reviewed_at

    @classmethod
    def from_document(cls, document: object) -> PriceBook:
        mapping = try_mapping(document)
        if mapping is None:
            raise ValueError("prices policy must be a mapping")
        raw_rows = try_list(mapping.get("prices", ()))
        if raw_rows is None:
            raise ValueError("prices.prices must be a list")
        rows: list[PriceRow] = []
        for item in raw_rows:
            row = try_mapping(item)
            if row is None:
                raise ValueError("each price row must be a mapping")
            rows.append(
                PriceRow(
                    provider=as_str(row.get("provider")),
                    model=as_str(row.get("model")),
                    unit=as_str(row.get("unit")),
                    micro_usd_per_unit=as_float(row.get("microUsdPerUnit")),
                )
            )
        return cls(rows, as_str(mapping.get("reviewedAt")))

    @property
    def reviewed_at(self) -> str:
        return self._reviewed_at

    def rate(self, provider: str, model: str, unit: str) -> float | None:
        for row in self._rows:
            if row.provider == provider and row.model == model and row.unit == unit:
                return row.micro_usd_per_unit
        return None

    def cost(
        self,
        *,
        kind: str,
        provider: str,
        model: str,
        input_tokens: int = 0,
        output_tokens: int = 0,
        units: float = 0.0,
    ) -> CostBreakdown:
        snapshot: dict[str, Any] = {
            "reviewedAt": self._reviewed_at,
            "currency": "USD",
            "kind": kind,
        }
        micro = 0.0
        priced = False

        def add(unit: str, quantity: float) -> None:
            nonlocal micro, priced
            if quantity <= 0:
                return
            rate = self.rate(provider, model, unit)
            if rate is None:
                return
            priced = True
            micro += quantity * rate
            snapshot[unit] = {"rate": rate, "quantity": quantity}

        add("input_tokens", float(input_tokens))
        add("output_tokens", float(output_tokens))
        add("units", units)

        if not priced:
            snapshot["missing"] = True
        return CostBreakdown(cost_micro_usd=max(0, round(micro)), unit_price_snapshot=snapshot)
