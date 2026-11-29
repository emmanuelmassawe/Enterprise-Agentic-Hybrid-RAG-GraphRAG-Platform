# pyright: basic
"""Vector post-processing tests (agent.md §6.1, §7.2 stage 5, §22 item 17)."""

from __future__ import annotations

import math

import pytest

from ingest_graph.domain.errors import IngestError
from ingest_graph.domain.vectors import is_unit_length, l2_normalize, prepare, truncate


def norm(vector: list[float]) -> float:
    return math.sqrt(sum(v * v for v in vector))


def test_truncate_keeps_the_first_dims_matryoshka() -> None:
    assert truncate([1.0, 2.0, 3.0, 4.0], dims=2) == [1.0, 2.0]


def test_truncate_rejects_a_short_vector_instead_of_padding() -> None:
    """Padding would silently create a fake direction in the index (§6.1)."""
    with pytest.raises(IngestError) as info:
        truncate([1.0, 2.0], dims=768)
    assert info.value.code.value == "internal"


def test_truncate_rejects_non_positive_dims() -> None:
    with pytest.raises(IngestError):
        truncate([1.0], dims=0)


def test_l2_normalize_produces_unit_length() -> None:
    out = l2_normalize([3.0, 4.0])
    assert out == pytest.approx([0.6, 0.8])
    assert norm(out) == pytest.approx(1.0)


def test_l2_normalize_leaves_a_zero_vector_untouched() -> None:
    """A zero vector must stay zero, never become NaN and poison the index."""
    assert l2_normalize([0.0, 0.0, 0.0]) == [0.0, 0.0, 0.0]


def test_l2_normalize_leaves_a_non_finite_vector_untouched() -> None:
    assert l2_normalize([float("inf"), 0.0]) == [float("inf"), 0.0]


def test_prepare_truncates_before_normalizing() -> None:
    """Truncating a unit vector does not leave it unit-length — order matters."""
    out = prepare([1.0, 0.0, 1.0, 1.0], dims=2, truncate_dims=True, normalize=True)
    assert len(out) == 2
    assert norm(out) == pytest.approx(1.0)


def test_prepare_can_skip_truncation_and_normalization() -> None:
    raw = [1.0, 2.0, 3.0]
    assert prepare(raw, dims=2, truncate_dims=False, normalize=False) == raw
    assert prepare(raw, dims=2, truncate_dims=False, normalize=True) == l2_normalize(raw)


def test_prepare_at_production_dims_is_unit_and_768_long() -> None:
    vector = [float(i % 17) - 8.0 for i in range(3072)]
    out = prepare(vector, dims=768, truncate_dims=True, normalize=True)
    assert len(out) == 768
    assert is_unit_length(out)


def test_is_unit_length_tolerates_float_error_but_rejects_zero() -> None:
    assert is_unit_length([1.0, 0.0])
    assert is_unit_length([0.6, 0.8])
    assert not is_unit_length([0.0, 0.0])
    assert not is_unit_length([3.0, 4.0])
