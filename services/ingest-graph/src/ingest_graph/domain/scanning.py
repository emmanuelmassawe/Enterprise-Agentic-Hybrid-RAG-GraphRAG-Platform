"""Ingestion-time guardrail scanning (agent.md §7.2 stage 4, §10.4).

Chunk text is matched against three pattern families from
`policies/ingestion.yaml`: prompt injection, secrets and PII. A chunk that
matches an injection pattern gets the **quarantine flag** and is excluded from
default retrieval (§8.6); secrets and PII are flagged for reviewer triage but
the stored text is never rewritten here — redaction is a human decision
(§10.4), and silently mutating a source document would break citations.

Only **labels** leave this module (which pattern family and which index
matched). Matched content never does: it ends up in `guardrail_events.reasons`
and in logs, both of which must stay free of document text (§0.1 rule 7).
"""

from __future__ import annotations

import re
from dataclasses import dataclass

from ingest_graph.domain.errors import IngestError, IngestErrorCode

FLAG_SECRET = "secret_detected"
FLAG_PII = "pii_detected"


@dataclass(frozen=True)
class ScanPolicy:
    quarantine_flag: str = "injection_suspected"
    max_flags_per_chunk: int = 5
    injection_patterns: tuple[str, ...] = ()
    secret_patterns: tuple[str, ...] = ()
    pii_patterns: tuple[str, ...] = ()


@dataclass(frozen=True)
class ScanResult:
    """Flags to persist on `chunks.flags`, plus label-only reasons."""

    flags: tuple[str, ...]
    reasons: tuple[str, ...]

    @property
    def quarantined(self) -> bool:
        return bool(self.flags)

    @staticmethod
    def clean() -> ScanResult:
        return ScanResult(flags=(), reasons=())


class ChunkScanner:
    """Compiled-once scanner. Regexes come from policy data, so a bad pattern
    fails at construction (boot) rather than mid-document (§17 rule 5)."""

    def __init__(self, policy: ScanPolicy) -> None:
        self._policy = policy
        # (flag written to chunks.flags, reason label, compiled patterns)
        self._families: tuple[tuple[str, str, tuple[re.Pattern[str], ...]], ...] = (
            (policy.quarantine_flag, "injection", _compile(policy.injection_patterns, "injection")),
            (FLAG_SECRET, "secret", _compile(policy.secret_patterns, "secret")),
            (FLAG_PII, "pii", _compile(policy.pii_patterns, "pii")),
        )

    def scan(self, text: str) -> ScanResult:
        flags: list[str] = []
        reasons: list[str] = []
        for flag, label, patterns in self._families:
            for index, pattern in enumerate(patterns):
                if pattern.search(text):
                    if flag not in flags:
                        flags.append(flag)
                    # Label + index only: never the matched substring (§10.4).
                    reasons.append(f"{label}:{index}")
                    break  # one hit per family is enough to flag it

        if not flags:
            return ScanResult.clean()
        cap = max(1, self._policy.max_flags_per_chunk)
        return ScanResult(flags=tuple(flags[:cap]), reasons=tuple(reasons[:cap]))


def _compile(patterns: tuple[str, ...], family: str) -> tuple[re.Pattern[str], ...]:
    compiled: list[re.Pattern[str]] = []
    for index, raw in enumerate(patterns):
        try:
            compiled.append(re.compile(raw))
        except re.error as exc:
            raise IngestError(
                IngestErrorCode.INTERNAL,
                f"invalid {family} pattern at index {index} in policies/ingestion.yaml",
                stage="scan",
            ) from exc
    return tuple(compiled)
