# pyright: basic
# TestClient/httpx stubs are partially unknown; tests are checked in basic mode.
"""graph-api tests: health, auth (Access + JWT), stub endpoints."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import time

from fastapi.testclient import TestClient

from ingest_graph.config import Settings
from ingest_graph.entrypoints.graph_api import create_app

SECRET = "test-internal-jwt-secret-0123456789"


def _settings() -> Settings:
    return Settings(
        environment="dev",
        internal_jwt_secret=SECRET,
        internal_jwt_audience="graph-api",
    )


def _jwt(tenant_id: str = "tenant-1", exp_offset: int = 30) -> str:
    def b64(data: bytes) -> str:
        return base64.urlsafe_b64encode(data).rstrip(b"=").decode()

    header = b64(json.dumps({"alg": "HS256", "typ": "JWT"}).encode())
    payload = b64(
        json.dumps(
            {
                "sub": "api-worker",
                "tenant_id": tenant_id,
                "aud": "graph-api",
                "exp": int(time.time()) + exp_offset,
            }
        ).encode()
    )
    sig = hmac.new(SECRET.encode(), f"{header}.{payload}".encode(), hashlib.sha256).digest()
    return f"{header}.{payload}.{b64(sig)}"


def _client() -> TestClient:
    app = create_app()
    # Override settings dependency with test settings.
    from ingest_graph.api.routers import router  # noqa: F401
    from ingest_graph.config import load_settings

    app.dependency_overrides[load_settings] = _settings
    return TestClient(app)


def test_healthz() -> None:
    client = _client()
    res = client.get("/healthz")
    assert res.status_code == 200
    assert res.json()["status"] == "ok"


def test_retrieve_requires_auth() -> None:
    client = _client()
    res = client.post("/internal/graph/retrieve", json={"tenant_id": "tenant-1"})
    assert res.status_code == 401


def test_retrieve_with_valid_jwt() -> None:
    client = _client()
    res = client.post(
        "/internal/graph/retrieve",
        json={"tenant_id": "tenant-1", "entity_ids": ["e1"]},
        headers={
            "authorization": f"Bearer {_jwt()}",
            "x-tenant-id": "tenant-1",
        },
    )
    assert res.status_code == 200
    body = res.json()
    assert body["chunk_ids"] == []  # Phase 0 stub: ids only, no text


def test_retrieve_rejects_tenant_mismatch() -> None:
    client = _client()
    res = client.post(
        "/internal/graph/retrieve",
        json={"tenant_id": "tenant-2"},
        headers={
            "authorization": f"Bearer {_jwt(tenant_id='tenant-1')}",
            "x-tenant-id": "tenant-2",
        },
    )
    assert res.status_code == 403


def test_retrieve_rejects_expired_jwt() -> None:
    client = _client()
    res = client.post(
        "/internal/graph/retrieve",
        json={"tenant_id": "tenant-1"},
        headers={
            "authorization": f"Bearer {_jwt(exp_offset=-10)}",
            "x-tenant-id": "tenant-1",
        },
    )
    assert res.status_code == 401
