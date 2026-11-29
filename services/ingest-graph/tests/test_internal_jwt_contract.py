# pyright: basic
# TestClient/httpx stubs are partially unknown; tests are checked in basic mode.
"""Cross-language contract test for the internal JWT (agent.md §5.4, §12.2).

`packages/auth/src/internal-jwt.ts` MINTS this token in the api Worker;
`ingest_graph.api.auth.verify_internal_jwt` VERIFIES it here in graph-api. The
two run in different languages, different processes and different deployables,
so a drift in claim names, epoch units or base64url padding cannot be caught by
either side's own unit tests — it surfaces only as a 401 on every graph call in
production, which §15.3 would then report as a permanent ``degraded: ["graph"]``.

So the token below is a FROZEN VECTOR minted by the TypeScript side, and this
file pushes it through the real production verifier. The TypeScript suite
(`packages/auth/src/internal-jwt.test.ts`) asserts it mints exactly this string.
Change either implementation and one of the two tests fails.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import time

import pytest
from fastapi import HTTPException

from ingest_graph.api.auth import verify_internal_jwt
from ingest_graph.config import Settings

SECRET = "test-internal-jwt-secret-0123456789"
AUDIENCE = "graph-api"
TENANT = "11111111-2222-4333-8444-555555555555"
NOW_S = 1_700_000_000  # the minter's frozen clock (1_700_000_000_000 ms)

HEADER_B64 = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9"
PAYLOAD_B64 = (
    "eyJhdWQiOiJncmFwaC1hcGkiLCJpYXQiOjE3MDAwMDAwMDAsImV4cCI6MTcw"
    "MDAwMDA2MCwidGVuYW50X2lkIjoiMTExMTExMTEtMjIyMi00MzMzLTg0NDQt"
    "NTU1NTU1NTU1NTU1Iiwic3ViIjoicmVxX3Rlc3RfMSJ9"
)
SIGNATURE_B64 = "5G-MwEiBTqoYH2S_PPc45FS-nKHYuj-dbuoVCUQeGQc"
FROZEN_TOKEN = f"{HEADER_B64}.{PAYLOAD_B64}.{SIGNATURE_B64}"


def _settings(**overrides: object) -> Settings:
    """Test settings with the contract's secret/audience, overridable per test."""
    base: dict[str, object] = {
        "environment": "dev",
        "internal_jwt_secret": SECRET,
        "internal_jwt_audience": AUDIENCE,
    }
    base.update(overrides)
    return Settings(**base)  # type: ignore[arg-type]


@pytest.fixture(name="frozen_clock")
def _frozen_clock(monkeypatch: pytest.MonkeyPatch) -> None:
    """Pin wall-clock time so the frozen token is neither expired nor future."""
    monkeypatch.setattr(time, "time", lambda: float(NOW_S))


def test_the_vector_really_is_the_typescript_token() -> None:
    """Guard the guard: recompute the signature independently of both sides.

    If this passes, the literal above is a genuine HS256 token over that exact
    header and payload, so the assertions below test the verifier rather than a
    typo in a pasted string.
    """
    expected = hmac.new(
        SECRET.encode(), f"{HEADER_B64}.{PAYLOAD_B64}".encode(), hashlib.sha256
    ).digest()
    assert base64.urlsafe_b64encode(expected).rstrip(b"=").decode() == SIGNATURE_B64
    payload = json.loads(base64.urlsafe_b64decode(PAYLOAD_B64 + "=="))
    assert payload["aud"] == AUDIENCE
    assert payload["exp"] == NOW_S + 60
    assert payload["tenant_id"] == TENANT


def test_accepts_the_token_minted_by_typescript(frozen_clock: None) -> None:
    payload = verify_internal_jwt(FROZEN_TOKEN, _settings())
    assert payload["aud"] == AUDIENCE
    assert payload["tenant_id"] == TENANT
    assert payload["sub"] == "req_test_1"
    assert payload["exp"] == NOW_S + 60


def test_rejects_a_tampered_signature(frozen_clock: None) -> None:
    tampered = f"{HEADER_B64}.{PAYLOAD_B64}.{SIGNATURE_B64[:-2]}AA"
    with pytest.raises(HTTPException) as exc:
        verify_internal_jwt(tampered, _settings())
    assert exc.value.status_code == 401
    assert exc.value.detail == "invalid token signature"


def test_rejects_a_forged_tenant_in_an_otherwise_valid_token(frozen_clock: None) -> None:
    """The §12.3 case: re-encode the payload for ANOTHER tenant without re-signing.

    If the signature check ever moved after the claim checks, one tenant's token
    would read another tenant's graph.
    """
    forged_payload = (
        base64.urlsafe_b64encode(
            json.dumps(
                {"aud": AUDIENCE, "iat": NOW_S, "exp": NOW_S + 60, "tenant_id": "other"}
            ).encode()
        )
        .rstrip(b"=")
        .decode()
    )
    with pytest.raises(HTTPException) as exc:
        verify_internal_jwt(f"{HEADER_B64}.{forged_payload}.{SIGNATURE_B64}", _settings())
    assert exc.value.status_code == 401
    assert exc.value.detail == "invalid token signature"


def test_rejects_the_token_once_it_expires(
    frozen_clock: None, monkeypatch: pytest.MonkeyPatch
) -> None:
    # exp is NOW_S + 60; one second later it must be refused (§5.4: exp ≤ 60 s).
    monkeypatch.setattr(time, "time", lambda: float(NOW_S + 61))
    with pytest.raises(HTTPException) as exc:
        verify_internal_jwt(FROZEN_TOKEN, _settings())
    assert exc.value.status_code == 401
    assert exc.value.detail == "token expired"


def test_rejects_a_longer_lifetime_than_configured(frozen_clock: None) -> None:
    # The token is valid for 60 s; a verifier configured for 30 s allows the 5 s
    # slack and no more.
    with pytest.raises(HTTPException) as exc:
        verify_internal_jwt(FROZEN_TOKEN, _settings(internal_jwt_ttl_s=30))
    assert exc.value.status_code == 401
    assert exc.value.detail == "token lifetime too long"


def test_rejects_the_wrong_audience(frozen_clock: None) -> None:
    with pytest.raises(HTTPException) as exc:
        verify_internal_jwt(FROZEN_TOKEN, _settings(internal_jwt_audience="ingest-worker"))
    assert exc.value.status_code == 401
    assert exc.value.detail == "wrong audience"


def test_fails_closed_when_no_secret_is_configured(frozen_clock: None) -> None:
    with pytest.raises(HTTPException) as exc:
        verify_internal_jwt(FROZEN_TOKEN, _settings(internal_jwt_secret=None))
    assert exc.value.status_code == 503
    assert exc.value.detail == "internal JWT not configured"


def test_rejects_a_malformed_token(frozen_clock: None) -> None:
    with pytest.raises(HTTPException) as exc:
        verify_internal_jwt("only.two", _settings())
    assert exc.value.status_code == 401
    assert exc.value.detail == "malformed token"
