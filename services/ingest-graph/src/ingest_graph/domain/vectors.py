"""Vector post-processing (agent.md §6.1, §7.2 stage 5).

Two invariants, both cheap and both load-bearing:

1. **Matryoshka truncation** to the configured dims, because `chunks.embedding`
   is `halfvec(768)` and the model returns up to 3072.
2. **L2 normalization after truncation** — truncating a unit vector does not
   leave it unit-length, and cosine distance on unnormalized vectors silently
   changes ranking.

Pure functions: no provider, no database, no clock.
"""

from __future__ import annotations

import math

from ingest_graph.domain.errors import IngestError, IngestErrorCode


def truncate(vector: list[float], dims: int) -> list[float]:
    """Keep the first `dims` components (§6.1: dims are a config value)."""
    if dims <= 0:
        raise IngestError(IngestErrorCode.INTERNAL, "embedding dims must be positive")
    if len(vector) < dims:
        raise IngestError(
            IngestErrorCode.INTERNAL,
            f"model returned {len(vector)} dims, expected at least {dims}",
        )
    return vector[:dims]


def l2_normalize(vector: list[float]) -> list[float]:
    """Scale to unit length; a zero vector is returned unchanged (never NaN)."""
    norm = math.sqrt(sum(v * v for v in vector))
    if norm == 0.0 or not math.isfinite(norm):
        return vector
    return [v / norm for v in vector]


def prepare(vector: list[float], *, dims: int, truncate_dims: bool, normalize: bool) -> list[float]:
    """Apply the configured post-processing, in the spec's order."""
    out = truncate(vector, dims) if truncate_dims else vector
    return l2_normalize(out) if normalize else out


def is_unit_length(vector: list[float], *, tolerance: float = 1e-3) -> bool:
    """Test helper / ingest assertion: vectors stored in Neon must be unit."""
    norm = math.sqrt(sum(v * v for v in vector))
    return math.isfinite(norm) and abs(norm - 1.0) <= tolerance
