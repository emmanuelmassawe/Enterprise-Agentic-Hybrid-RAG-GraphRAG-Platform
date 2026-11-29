"""FastAPI dependencies for the graph endpoints (agent.md §4.3, §12.3).

Two things are provided to the routers: the closed Cypher catalog and a Neo4j
store. Both are process-scoped singletons, because loading eleven files from disk
or opening a Bolt connection pool per request would put both well outside the
400 ms budget the api Worker allows the whole graph channel (§8.1).

The deliberate choice here is what happens when Neo4j is NOT configured: the
retrieve endpoint fails with 503 rather than returning an empty result. An empty
200 is indistinguishable, to the caller, from "this corpus has no graph
evidence" — so a missing database would silently degrade retrieval quality
forever with nothing in `agent_runs.degraded[]` to show for it (§15.3). A 503 is
counted by the api Worker's circuit breaker (§15.2 rule 8) and shows up as
`degraded: ["graph"]`, which is the truth.
"""

from __future__ import annotations

from typing import Any

from fastapi import Depends, HTTPException

from ingest_graph.adapters.neo4j_store import Neo4jGraphStore
from ingest_graph.config import Settings, load_settings
from ingest_graph.graph.catalog import (
    CatalogError,
    CypherCatalog,
    GraphTemplate,
    WriteTemplate,
    graph_dir,
    load_catalog,
)
from ingest_graph.graph.store import GraphStore, GraphUnavailableError

_catalog: CypherCatalog | None = None
_write_catalog: CypherCatalog | None = None
_store: GraphStore | None = None


def reset_state() -> None:
    """Drop the cached singletons. Tests use this between cases."""
    global _catalog, _write_catalog, _store
    _catalog = None
    _write_catalog = None
    _store = None


def get_catalog(settings: Settings = Depends(load_settings)) -> CypherCatalog:
    """The read catalog, loaded once and validated at first use.

    A FastAPI dependency so a test can override it; also the reason the catalog is
    never re-read per request (§8.1's 400 ms budget covers the whole channel).
    """
    global _catalog
    if _catalog is None:
        root = graph_dir(settings.graph_dir)
        try:
            _catalog = load_catalog(root / "queries", GraphTemplate, schema=root / "schema.cypher")
        except CatalogError as exc:
            # Boot-time configuration failure surfaced per request: the message
            # names the problem without echoing any query text (§12.4).
            raise HTTPException(status_code=503, detail="graph catalog unavailable") from exc
    return _catalog


def get_write_catalog(settings: Settings = Depends(load_settings)) -> CypherCatalog:
    """The write catalog, used by the ingest-worker path (§7.2 stage 9)."""
    global _write_catalog
    if _write_catalog is None:
        root = graph_dir(settings.graph_dir)
        try:
            _write_catalog = load_catalog(
                root / "writes", WriteTemplate, schema=root / "schema.cypher"
            )
        except CatalogError as exc:
            raise HTTPException(status_code=503, detail="graph catalog unavailable") from exc
    return _write_catalog


def set_store(store: GraphStore | None) -> None:
    """Install a store (tests inject a fake; production uses `get_store`)."""
    global _store
    _store = store


def get_store(settings: Settings = Depends(load_settings)) -> GraphStore:
    """The process-wide store, or 503 when Neo4j is not configured."""
    global _store
    if _store is not None:
        return _store
    try:
        _store = Neo4jGraphStore.from_settings(settings)
    except GraphUnavailableError as exc:
        raise HTTPException(status_code=503, detail="graph store unavailable") from exc
    return _store


async def close_store() -> None:
    """Close the driver on shutdown (lifespan hook)."""
    global _store
    if _store is not None:
        await _store.close()
        _store = None


def tenant_of(auth: dict[str, Any], body_tenant_id: str) -> str:
    """The tenant this request may read, and only that tenant.

    The JWT is the authority (§5.4: the token is bound to ONE tenant). The body's
    `tenant_id` is cross-checked rather than trusted: `require_service_auth`
    already compares the token against the `x-tenant-id` header, and this closes
    the remaining gap where a caller sends a header and a body that disagree.

    A mismatch is a 403, not a silent substitution. Substituting the token's
    tenant would answer a different question than the one asked, and the caller
    would have no way to notice (§12.1).
    """
    token_tenant = auth.get("tenant_id")
    if isinstance(token_tenant, str) and token_tenant:
        if body_tenant_id and token_tenant != body_tenant_id:
            raise HTTPException(status_code=403, detail="tenant mismatch")
        return token_tenant
    # A token without a tenant claim is a service-level credential; the body then
    # decides, but only after the Access + signature checks have already passed.
    if not body_tenant_id:
        raise HTTPException(status_code=400, detail="tenant_id is required")
    return body_tenant_id
