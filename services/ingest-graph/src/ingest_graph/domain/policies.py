"""Typed view of `policies/ingestion.yaml` (agent.md §17 rule 4: policy is data).

The YAML file is the single source of truth shared with the api Worker (which
bundles the same file into `apps/api/src/policies.json`). This module only
*reads* a parsed dict and fails fast on anything malformed — no constants are
invented here, and a missing knob is a boot error, not a silent default that
disagrees with the Worker's.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from ingest_graph.domain.chunking import ChunkingPolicy
from ingest_graph.domain.coerce import as_str, try_list, try_mapping
from ingest_graph.domain.errors import IngestError, IngestErrorCode, transient_codes_from
from ingest_graph.domain.scanning import ScanPolicy


class PolicyError(IngestError):
    """Raised when a policy document is missing a knob or has a bad value."""

    def __init__(self, key: str, reason: str) -> None:
        super().__init__(IngestErrorCode.INTERNAL, f"{key}: {reason}", stage="policy")


@dataclass(frozen=True)
class ParsePolicy:
    min_text_chars_per_page: int = 40
    max_pages: int = 2000
    max_bytes: int = 52_428_800
    require_pdf_magic: bool = True


@dataclass(frozen=True)
class EmbeddingPolicy:
    task: str = "RETRIEVAL_DOCUMENT"
    dims: int = 768
    normalize: bool = True
    truncate_dims: bool = True
    batch_size: int = 64
    reuse_by_content_hash: bool = True


@dataclass(frozen=True)
class RetryPolicy:
    max_attempts: int = 5
    backoff_base_ms: int = 500
    backoff_max_ms: int = 300_000
    transient_error_codes: frozenset[str] = frozenset()


@dataclass(frozen=True)
class WorkerPolicy:
    max_concurrent_documents: int = 2
    visibility_timeout_s: int = 1800
    heartbeat_s: int = 60
    poll_idle_ms: int = 15_000
    poll_busy_ms: int = 500


@dataclass(frozen=True)
class IngestionPolicy:
    version: int
    parse: ParsePolicy
    chunking: ChunkingPolicy
    embedding: EmbeddingPolicy
    scan: ScanPolicy
    retry: RetryPolicy
    worker: WorkerPolicy


def _section(doc: dict[str, Any], name: str) -> dict[str, Any]:
    section = try_mapping(doc.get(name))
    if section is None:
        raise PolicyError(name, "section is missing from policies/ingestion.yaml")
    return section


def _int(section: dict[str, Any], key: str, *, minimum: int = 0) -> int:
    value = section.get(key)
    if not isinstance(value, int) or isinstance(value, bool):
        raise PolicyError(key, "must be an integer")
    if value < minimum:
        raise PolicyError(key, f"must be >= {minimum}")
    return value


def _float(section: dict[str, Any], key: str, *, minimum: float, maximum: float) -> float:
    value = section.get(key)
    if not isinstance(value, (int, float)) or isinstance(value, bool):
        raise PolicyError(key, "must be a number")
    if not minimum <= float(value) <= maximum:
        raise PolicyError(key, f"must be within {minimum}..{maximum}")
    return float(value)


def _bool(section: dict[str, Any], key: str) -> bool:
    value = section.get(key)
    if not isinstance(value, bool):
        raise PolicyError(key, "must be a boolean")
    return value


def _strings(section: dict[str, Any], key: str) -> tuple[str, ...]:
    items = try_list(section.get(key, ()))
    if items is None:
        raise PolicyError(key, "must be a list of strings")
    return tuple(as_str(item) for item in items)


def _str(section: dict[str, Any], key: str) -> str:
    value = section.get(key)
    if not isinstance(value, str) or not value:
        raise PolicyError(key, "must be a non-empty string")
    return value


def parse_ingestion_policy(document: object) -> IngestionPolicy:
    """Validate a parsed `ingestion.yaml` document into typed policy objects."""
    doc = try_mapping(document)
    if doc is None:
        raise PolicyError("ingestion", "policy document must be a mapping")

    parse = _section(doc, "parse")
    chunking = _section(doc, "chunking")
    embedding = _section(doc, "embedding")
    scan = _section(doc, "scan")
    retry = _section(doc, "retry")
    worker = _section(doc, "worker")

    return IngestionPolicy(
        version=_int(doc, "version", minimum=1),
        parse=ParsePolicy(
            min_text_chars_per_page=_int(parse, "minTextCharsPerPage", minimum=0),
            max_pages=_int(parse, "maxPages", minimum=1),
            max_bytes=_int(parse, "maxBytes", minimum=1),
            require_pdf_magic=_bool(parse, "requirePdfMagic"),
        ),
        chunking=ChunkingPolicy(
            split_on_headings=_bool(chunking, "splitOnHeadings"),
            target_tokens_min=_int(chunking, "targetTokensMin", minimum=1),
            target_tokens_max=_int(chunking, "targetTokensMax", minimum=1),
            overlap_fraction=_float(chunking, "overlapFraction", minimum=0.0, maximum=0.5),
            max_chunks_per_document=_int(chunking, "maxChunksPerDocument", minimum=1),
        ),
        embedding=EmbeddingPolicy(
            task=_str(embedding, "task"),
            dims=_int(embedding, "dims", minimum=1),
            normalize=_bool(embedding, "normalize"),
            truncate_dims=_bool(embedding, "truncateDims"),
            batch_size=_int(embedding, "batchSize", minimum=1),
            reuse_by_content_hash=_bool(embedding, "reuseByContentHash"),
        ),
        scan=ScanPolicy(
            quarantine_flag=_str(scan, "quarantineFlag"),
            max_flags_per_chunk=_int(scan, "maxFlagsPerChunk", minimum=1),
            injection_patterns=_strings(scan, "injectionPatterns"),
            secret_patterns=_strings(scan, "secretPatterns"),
            pii_patterns=_strings(scan, "piiPatterns"),
        ),
        retry=RetryPolicy(
            max_attempts=_int(retry, "maxAttempts", minimum=1),
            backoff_base_ms=_int(retry, "backoffBaseMs", minimum=1),
            backoff_max_ms=_int(retry, "backoffMaxMs", minimum=1),
            transient_error_codes=transient_codes_from(retry.get("transientErrorCodes")),
        ),
        worker=WorkerPolicy(
            max_concurrent_documents=_int(worker, "maxConcurrentDocuments", minimum=1),
            visibility_timeout_s=_int(worker, "visibilityTimeoutS", minimum=1),
            heartbeat_s=_int(worker, "heartbeatS", minimum=1),
            poll_idle_ms=_int(worker, "pollIdleMs", minimum=1),
            poll_busy_ms=_int(worker, "pollBusyMs", minimum=1),
        ),
    )
