# pyright: basic
"""Coercion helper tests — the one place untyped input becomes typed."""

from __future__ import annotations

from ingest_graph.domain.coerce import (
    as_bool,
    as_float,
    as_int,
    as_list,
    as_mapping,
    as_str,
    try_list,
    try_mapping,
)


def test_as_mapping_stringifies_keys_and_defaults_to_empty() -> None:
    assert as_mapping({1: "a", "b": 2}) == {"1": "a", "b": 2}
    assert as_mapping(None) == {}
    assert as_mapping(["not", "a", "mapping"]) == {}
    assert as_mapping("text") == {}


def test_try_mapping_distinguishes_absent_from_empty() -> None:
    assert try_mapping({}) == {}
    assert try_mapping(None) is None
    assert try_mapping(42) is None


def test_as_list_accepts_sequences_but_not_strings() -> None:
    assert as_list([1, 2]) == [1, 2]
    assert as_list((1, 2)) == [1, 2]
    assert as_list("abc") == []  # a string is iterable but never a list of items
    assert as_list({"a": 1}) == []
    assert as_list(None) == []


def test_try_list_distinguishes_absent_from_empty() -> None:
    assert try_list([]) == []
    assert try_list("abc") is None
    assert try_list(None) is None


def test_as_int_handles_numbers_numeric_strings_and_defaults() -> None:
    assert as_int(3) == 3
    assert as_int(3.9) == 3
    assert as_int("42") == 42
    assert as_int(" 7 ") == 7
    assert as_int(None) == 0
    assert as_int("", default=5) == 5
    assert as_int("not a number", default=9) == 9
    assert as_int(True) == 1


def test_as_float_mirrors_as_int() -> None:
    assert as_float("1.5") == 1.5
    assert as_float(None) == 0.0
    assert as_float("junk", default=2.5) == 2.5


def test_as_str_keeps_strings_and_stringifies_the_rest() -> None:
    assert as_str("x") == "x"
    assert as_str(None) == ""
    assert as_str(None, default="fallback") == "fallback"
    assert as_str(12) == "12"


def test_as_bool_understands_yaml_style_words() -> None:
    for truthy in (True, "true", "YES", "on", "1", 1, 2.5):
        assert as_bool(truthy) is True
    for falsy in (False, "false", "no", "off", "0", "", 0):
        assert as_bool(falsy, default=True) is False
    # None means "absent", so the caller's default wins.
    assert as_bool(None, default=True) is True
    assert as_bool(None) is False


def test_as_bool_falls_back_for_unparseable_values() -> None:
    assert as_bool("maybe", default=True) is True
    assert as_bool(["list"], default=False) is False
