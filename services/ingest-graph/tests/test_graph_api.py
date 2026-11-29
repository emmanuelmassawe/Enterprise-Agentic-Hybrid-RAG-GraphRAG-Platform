# pyright: basic
# TestClient/httpx stubs are partially unknown; tests are checked in basic mode.
"""graph-api tests: health, auth (Access + JWT), and the real catalog endpoints.

Phase 2 replaced the stubs, so the interesting assertions are now about what the
endpoint refuses to do: serve an unknown strategy, trust the body's tenant over
the token's, or return an empty 200 when Neo4j is missing (which the api Worker
could not distinguish from "no graph evidence").
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import time

import pytest
from fakes import FakeGraphStore
from fastapi.testclient import TestClient

from ingest_graph.api.graph_deps import get_store, reset_state
from ingest_graph.config import Settings
from ingest_graph.entrypoints.graph_api import create_app
from ingest_graph.graph.store import GraphUnavailableError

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


def _client(store: FakeGraphStore | None = None) -> TestClient:
    """A TestClient whose graph store is the fake (or deliberately absent)."""
    reset_state()
    app = create_app()
    from ingest_graph.config import load_settings

    app.dependency_overrides[load_settings] = _settings
    if store is not None:
        app.dependency_overrides[get_store] = lambda: store
    return TestClient(app)


def _headers(tenant_id: str = "tenant-1", token_tenant: str | None = None) -> dict[str, str]:
    return {
        "authorization": f"Bearer {_jwt(tenant_id=token_tenant or tenant_id)}",
        "x-tenant-id": tenant_id,
    }


def test_healthz() -> None:
    client = _client()
    res = client.get("/healthz")
    assert res.status_code == 200
    assert res.json()["status"] == "ok"


def test_retrieve_requires_auth() -> None:
    client = _client(FakeGraphStore())
    res = client.post("/internal/graph/retrieve", json={"tenant_id": "tenant-1"})
    assert res.status_code == 401


def test_retrieve_runs_the_catalog_and_returns_ids_only() -> None:
    store = FakeGraphStore(
        rows=[
            {"id": "chunk-1", "score": 0.91, "evidence": ["ent-1", "rel-7"]},
            {"id": "chunk-2", "score": 0.42, "evidence": ["rel-8"]},
        ]
    )
    client = _client(store)
    res = client.post(
        "/internal/graph/retrieve",
        json={"tenant_id": "tenant-1", "entity_ids": ["ent-1"], "strategy": "paths", "hops": 3},
        headers=_headers(),
    )
    assert res.status_code == 200
    body = res.json()
    # Ids and scores only — never text (§4.4 rule 5).
    assert body == {
        "chunk_ids": ["chunk-1", "chunk-2"],
        "scores": {"chunk-1": 0.91, "chunk-2": 0.42},
        "evidence_ids": ["ent-1", "rel-7", "rel-8"],
    }

    # Exactly one statement, and it is the catalog's `paths` template verbatim:
    # Cypher text and parameters travelled separately (§12.3 rule 3).
    assert len(store.calls) == 1
    cypher, params = store.calls[0]
    assert "shortestPath" in cypher
    assert params == {
        "tenant_id": "tenant-1",
        "entity_ids": ["ent-1"],
        "hops": 3,
        "limit": 20,
    }
    # The entity ids never became part of the query text.
    assert "ent-1" not in cypher


def test_retrieve_short_circuits_an_empty_entity_list() -> None:
    store = FakeGraphStore()
    client = _client(store)
    res = client.post(
        "/internal/graph/retrieve",
        json={"tenant_id": "tenant-1", "entity_ids": []},
        headers=_headers(),
    )
    assert res.status_code == 200
    assert res.json()["chunk_ids"] == []
    # Nothing to ask about, so no round trip: the caller's 400 ms budget stays
    # available to the channels that do have work (§15.2 rule 8).
    assert store.calls == []


@pytest.mark.parametrize(
    "strategy", ["", "NEIGHBORHOOD", "merge_entities", "neighborhood; DETACH DELETE n"]
)
def test_retrieve_rejects_anything_outside_the_catalog(strategy: str) -> None:
    store = FakeGraphStore()
    client = _client(store)
    res = client.post(
        "/internal/graph/retrieve",
        json={"tenant_id": "tenant-1", "entity_ids": ["e1"], "strategy": strategy},
        headers=_headers(),
    )
    assert res.status_code == 400
    # Rejected before a statement existed, so nothing reached Neo4j.
    assert store.calls == []


def test_retrieve_reports_503_when_neo4j_is_unreachable() -> None:
    store = FakeGraphStore(fail=True)
    client = _client(store)
    res = client.post(
        "/internal/graph/retrieve",
        json={"tenant_id": "tenant-1", "entity_ids": ["e1"]},
        headers=_headers(),
    )
    # 503, NOT an empty 200: an empty 200 is indistinguishable from "this corpus
    # has no graph evidence", so a dead database would silently degrade retrieval
    # with nothing in agent_runs.degraded[] to show for it (§15.3).
    assert res.status_code == 503


def test_retrieve_without_a_configured_store_is_503() -> None:
    client = _client()  # no override: get_store tries to build a real one
    res = client.post(
        "/internal/graph/retrieve",
        json={"tenant_id": "tenant-1", "entity_ids": ["e1"]},
        headers=_headers(),
    )
    assert res.status_code == 503


def test_retrieve_uses_the_token_tenant_not_the_body_tenant() -> None:
    """§5.4: the JWT is bound to ONE tenant and is the authority."""
    store = FakeGraphStore(rows=[{"id": "c1", "score": 0.5, "evidence": []}])
    client = _client(store)
    # No tenant in the body at all: the token supplies it.
    res = client.post(
        "/internal/graph/retrieve",
        json={"entity_ids": ["e1"]},
        headers=_headers(tenant_id="tenant-9", token_tenant="tenant-9"),
    )
    assert res.status_code == 200
    assert store.calls[0][1]["tenant_id"] == "tenant-9"


def test_retrieve_rejects_a_body_tenant_that_disagrees_with_the_token() -> None:
    store = FakeGraphStore()
    client = _client(store)
    res = client.post(
        "/internal/graph/retrieve",
        json={"tenant_id": "tenant-2", "entity_ids": ["e1"]},
        headers=_headers(tenant_id="tenant-1", token_tenant="tenant-1"),
    )
    # A 403 rather than a silent substitution: answering for the token's tenant
    # would return results for a different question than the caller asked (§12.1).
    assert res.status_code == 403
    assert store.calls == []


def test_retrieve_coerces_a_nan_score_to_zero() -> None:
    store = FakeGraphStore(rows=[{"id": "c1", "score": float("nan"), "evidence": []}])
    client = _client(store)
    res = client.post(
        "/internal/graph/retrieve",
        json={"tenant_id": "tenant-1", "entity_ids": ["e1"]},
        headers=_headers(),
    )
    assert res.status_code == 200
    # NaN would make RRF's ordering arbitrary on the api side rather than merely
    # wrong, and it is not valid JSON to begin with.
    assert res.json()["scores"] == {"c1": 0.0}


def test_retrieve_skips_a_malformed_row_but_keeps_the_good_ones() -> None:
    store = FakeGraphStore(
        rows=[{"id": "", "score": 1.0}, {"score": 0.5}, {"id": "c2", "score": 0.7}]
    )
    client = _client(store)
    res = client.post(
        "/internal/graph/retrieve",
        json={"tenant_id": "tenant-1", "entity_ids": ["e1"]},
        headers=_headers(),
    )
    # One corrupt row costs that row, not the whole channel (§7.4).
    assert res.json()["chunk_ids"] == ["c2"]


def test_catalog_endpoint_lists_the_closed_set() -> None:
    client = _client(FakeGraphStore())
    res = client.get("/catalog")
    assert res.status_code == 200
    assert res.json() == {
        "strategies": ["chunks_for_entities", "expand_context", "neighborhood", "paths"]
    }


def test_delete_document_deletes_then_garbage_collects() -> None:
    store = FakeGraphStore(
        rows=[
            {
                "chunks_deleted": 3,
                "relates_deleted": 2,
                "mentions_deleted": 5,
                "touched_entities": ["ent-1", "ent-2"],
            }
        ]
    )
    client = _client(store)
    res = client.post(
        "/internal/graph/delete-document",
        json={"tenant_id": "tenant-1", "document_id": "doc-1"},
        headers=_headers(),
    )
    assert res.status_code == 200
    assert res.json() == {
        "status": "deleted",
        "chunks_deleted": 3,
        "relates_deleted": 2,
        "mentions_deleted": 5,
        "entities_collected": 0,
    }
    # Two statements, in order: the delete, then a GC scoped to the entities that
    # delete touched. An unscoped GC would sweep the tenant while searches are
    # live (§21 Phase 2 acceptance).
    assert len(store.calls) == 2
    assert "DETACH DELETE" in store.calls[0][0]
    assert store.calls[1][1]["entity_ids"] == ["ent-1", "ent-2"]
    assert store.calls[1][1]["tenant_id"] == "tenant-1"


def test_delete_document_reports_503_when_the_graph_is_down() -> None:
    store = FakeGraphStore(fail=True)
    client = _client(store)
    res = client.post(
        "/internal/graph/delete-document",
        json={"tenant_id": "tenant-1", "document_id": "doc-1"},
        headers=_headers(),
    )
    assert res.status_code == 503


def test_graph_unavailable_error_carries_no_query_text() -> None:
    """§12.4: the driver's message can embed the Cypher and its parameters."""
    error = GraphUnavailableError("neo4j query failed (ServiceUnavailable)")
    assert "tenant" not in str(error)
    assert "$" not in str(error)


def test_retrieve_rejects_tenant_mismatch() -> None:
    client = _client(FakeGraphStore())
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
    client = _client(FakeGraphStore())
    res = client.post(
        "/internal/graph/retrieve",
        json={"tenant_id": "tenant-1"},
        headers={
            "authorization": f"Bearer {_jwt(exp_offset=-10)}",
            "x-tenant-id": "tenant-1",
        },
    )
    assert res.status_code == 401
