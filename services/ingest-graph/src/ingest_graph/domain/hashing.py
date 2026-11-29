"""Hashing helpers (agent.md §7.2 stages 1 and 3).

Pure and deterministic: the same bytes always produce the same digest, which
is what makes `content_hash`-based embedding reuse (§14.5) and sha256 upload
verification (§4.5 A.3) safe across versions and processes.
"""

from __future__ import annotations

import hashlib
import re

_WHITESPACE = re.compile(r"\s+")


def sha256_bytes(data: bytes) -> str:
    """Hex sha256 of raw bytes — the upload verification digest."""
    return hashlib.sha256(data).hexdigest()


def normalize_text(text: str) -> str:
    """Collapse whitespace so trivially different layouts hash identically.

    Mirrors `normalizeQuery` in @platform/core: a re-flowed PDF that produces
    the same words must reuse the same embedding rather than pay for a new one.
    """
    return _WHITESPACE.sub(" ", text).strip()


def content_hash(text: str) -> str:
    """Chunk identity for embedding reuse (§7.2 stage 3, §14.5)."""
    return sha256_bytes(normalize_text(text).encode("utf-8"))


def estimate_tokens(text: str) -> int:
    """Deterministic token estimate: ~4 chars per token.

    v1 ships no tokenizer (§7.3: no heavy ML parsers in the ingest-worker's
    2.25 GB budget), and the api Worker uses the same approximation for
    metering, so both sides agree on chunk sizes and costs.
    """
    return max(1, -(-len(text) // 4))
