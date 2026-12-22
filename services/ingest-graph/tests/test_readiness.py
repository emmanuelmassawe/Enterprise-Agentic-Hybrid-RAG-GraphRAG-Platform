# pyright: basic
"""Operational probes are fail-closed and independent from liveness."""
from unittest.mock import AsyncMock

import pytest
from fastapi.testclient import TestClient

from ingest_graph.api.graph_deps import get_store, reset_state, set_store
from ingest_graph.config import Settings, load_settings
from ingest_graph.entrypoints.graph_api import create_app


@pytest.fixture(autouse=True)
def clean_state(monkeypatch):
    monkeypatch.setitem(Settings.model_config, "env_file", None)
    reset_state()
    yield
    reset_state()


def client(store=None, **settings):
    app = create_app()
    app.dependency_overrides[load_settings] = lambda: Settings(**settings)
    if store is not None:
        app.dependency_overrides[get_store] = lambda: store
    return TestClient(app)


def test_liveness_does_not_pretend_unconfigured_graph_is_ready():
    with client() as c:
        assert c.get("/healthz").status_code == 200
        assert c.get("/readyz").status_code == 503


def test_bounded_constant_readiness_query():
    store = AsyncMock()
    store.execute.return_value = [{"ok": 1}]
    with client(store) as c:
        assert c.get("/readyz").json() == {"status": "ready"}
        store.execute.assert_awaited_once_with("RETURN 1 AS ok", {})


@pytest.mark.parametrize("rows", [[], [{"ok": 0}], [{"ok": 1}, {"ok": 1}]])
def test_invalid_probe_results_are_not_ready(rows):
    store = AsyncMock()
    store.execute.return_value = rows
    with client(store) as c:
        assert c.get("/readyz").status_code == 503


@pytest.mark.parametrize("error", [TimeoutError("PRIVATE-URI"), RuntimeError("PRIVATE-URI")])
def test_probe_errors_are_generic(error):
    store = AsyncMock()
    store.execute.side_effect = error
    with client(store) as c:
        response = c.get("/readyz")
        assert response.status_code == 503
        assert "PRIVATE" not in response.text


def test_missing_catalog_is_not_ready(tmp_path):
    store = AsyncMock()
    store.execute.return_value = [{"ok": 1}]
    with client(store, graph_dir=str(tmp_path)) as c:
        assert c.get("/readyz").status_code == 503


def test_shutdown_closes_cached_store_once():
    store = AsyncMock()
    set_store(store)
    with client():
        pass
    store.close.assert_awaited_once()
