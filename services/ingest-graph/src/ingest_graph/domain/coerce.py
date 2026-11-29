"""Narrowing helpers for untyped input (agent.md §17 rule 1, §18 layering).

Policy YAML, queue messages and provider JSON all arrive as `object`. Under
`pyright --strict`, `isinstance(value, dict)` narrows to `dict[Unknown, Unknown]`
and every downstream access is then "unknown". These helpers narrow **once**, at
the boundary, and return `Any`-valued containers so the typed code above them
stays readable:

    section = as_mapping(document.get("chunking"))
    tokens = as_int(section.get("targetTokensMax"), default=800)

Numeric helpers never raise: a malformed policy number becomes the caller's
default, and policy validation reports the mismatch separately
(`domain/policies.py`) rather than blowing up mid-ingest.
"""

from __future__ import annotations

from collections.abc import Iterable
from typing import Any, cast

__all__ = [
    "as_bool",
    "as_float",
    "as_int",
    "as_list",
    "as_mapping",
    "as_str",
    "try_list",
    "try_mapping",
]


def try_mapping(value: object) -> dict[str, Any] | None:
    """`dict[str, Any]` when `value` is a mapping, else `None`.

    Callers that must *reject* a wrong shape use this and raise their own
    error; `as_mapping` is for callers that accept a default.
    """
    if not isinstance(value, dict):
        return None
    narrowed = cast("dict[Any, Any]", value)
    return {str(key): item for key, item in narrowed.items()}


def try_list(value: object) -> list[Any] | None:
    """`list[Any]` when `value` is a non-string iterable, else `None`."""
    if isinstance(value, (str, bytes, dict)) or not isinstance(value, Iterable):
        return None
    narrowed = cast("Iterable[Any]", value)
    return list(narrowed)


def as_mapping(value: object) -> dict[str, Any]:
    """JSON/YAML object → `dict[str, Any]`; anything else → `{}`."""
    return try_mapping(value) or {}


def as_list(value: object) -> list[Any]:
    """JSON/YAML array (or any iterable) → `list[Any]`; anything else → `[]`."""
    return try_list(value) or []


def as_int(value: object, *, default: int = 0) -> int:
    """Best-effort integer. Booleans are ints in Python, so they pass through."""
    if isinstance(value, bool):
        return int(value)
    if isinstance(value, int):
        return value
    if isinstance(value, float):
        return int(value)
    text = as_str(value).strip()
    if not text:
        return default
    try:
        return int(float(text))
    except ValueError:
        return default


def as_float(value: object, *, default: float = 0.0) -> float:
    if isinstance(value, bool):
        return float(value)
    if isinstance(value, (int, float)):
        return float(value)
    text = as_str(value).strip()
    if not text:
        return default
    try:
        return float(text)
    except ValueError:
        return default


def as_str(value: object, *, default: str = "") -> str:
    if isinstance(value, str):
        return value
    if value is None:
        return default
    return str(value)


def as_bool(value: object, *, default: bool = False) -> bool:
    if isinstance(value, bool):
        return value
    if value is None:
        return default
    if isinstance(value, str):
        lowered = value.strip().lower()
        if lowered in {"true", "yes", "on", "1"}:
            return True
        if lowered in {"false", "no", "off", "0", ""}:
            return False
        return default
    if isinstance(value, (int, float)):
        return bool(value)
    return default
