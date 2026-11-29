"""graph-api routers (agent.md §11, internal contract).

Phase 2: the endpoints run the closed Cypher catalog in `graph/queries/` against
Neo4j. Every response is ids and scores — never chunk text (§4.4 rule 5);
hydration and the ACL check happen in Neon, on the api side (§8.6).

Two rules shape the code below:

* the strategy name is resolved through the catalog, so an unknown one is a 400
  and there is no Cypher string anywhere in this file (§12.3 rule 3);
* the JWT's tenant is the authority, and the body's `tenant_id` is cross-checked
  against it rather than trusted (§5.4, §12.1).
"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from ingest_graph.api.auth import require_service_auth
from ingest_graph.api.graph_deps import get_catalog, get_store, get_write_catalog, tenant_of
from ingest_graph.config import Settings, load_settings
from ingest_graph.graph.catalog import CatalogError, CypherCatalog
from ingest_graph.graph.store import GraphStore, GraphUnavailableError, delete_document, retrieve

router = APIRouter()


class GraphRetrieveRequest(BaseModel):
    # Optional since Phase 2: the JWT is bound to ONE tenant and is the authority
    # (§5.4). The body field is accepted and cross-checked so a caller that sends
    # a disagreeing tenant gets a 403 instead of a silently substituted answer,
    # but omitting it is the safer way to call this endpoint.
    tenant_id: str = ""
    entity_ids: list[str] = Field(default_factory=list)
    strategy: str = "neighborhood"
    hops: int = Field(default=2, ge=1, le=4)
    limit: int = Field(default=20, ge=1, le=100)


class GraphRetrieveResponse(BaseModel):
    chunk_ids: list[str] = []
    scores: dict[str, float] = {}
    evidence_ids: list[str] = []


class GraphDeleteRequest(BaseModel):
    """`tenant_id` is optional for the same reason as on retrieve."""

    tenant_id: str = ""
    document_id: str = Field(min_length=1)


@router.get("/healthz")
async def healthz() -> dict[str, str]:
    return {"status": "ok"}


@router.get("/catalog")
async def catalog_names(catalog: CypherCatalog = Depends(get_catalog)) -> dict[str, Any]:
    """The templates this deployment can serve.

    Exposed internally so an operator can confirm the image carries the catalog it
    was built with, and so a test can assert the closed set without reading the
    filesystem. Names only — the Cypher text is not served over HTTP.
    """
    return {"strategies": list(catalog.names)}


@router.get("/readyz")
async def readyz(settings: Settings = Depends(load_settings)) -> dict[str, object]:
    """Readiness: Neo4j reachable (skipped when unconfigured, e.g. local dev)."""
    checks: dict[str, str] = {"graph_api": "ok"}
    if settings.neo4j_password:
        try:
            from neo4j import GraphDatabase

            driver = GraphDatabase.driver(  # pyright: ignore[reportUnknownMemberType]
                settings.neo4j_uri,
                auth=(settings.neo4j_user, settings.neo4j_password),
            )
            with driver.session() as session:  # pyright: ignore[reportUnknownMemberType]
                session.run("RETURN 1")
            driver.close()
            checks["neo4j"] = "ok"
        except Exception:
            checks["neo4j"] = "fail"
            return {"status": "not_ready", "checks": checks}
    else:
        checks["neo4j"] = "skipped"
    return {"status": "ready", "checks": checks}


@router.post("/internal/graph/retrieve", response_model=GraphRetrieveResponse)
async def graph_retrieve(
    body: GraphRetrieveRequest,
    auth: dict[str, Any] = Depends(require_service_auth),
    catalog: CypherCatalog = Depends(get_catalog),
    store: GraphStore = Depends(get_store),
) -> GraphRetrieveResponse:
    """Run one catalog template and return chunk ids, scores and evidence ids."""
    tenant_id = tenant_of(auth, body.tenant_id)

    # An empty entity list has no neighbourhood to expand. Answering without a
    # round trip keeps the caller's 400 ms budget for the channels that do have
    # work, and avoids a Neo4j query that could only return nothing (§15.2).
    if not body.entity_ids:
        return GraphRetrieveResponse()

    try:
        result = await retrieve(
            store,
            catalog,
            tenant_id=tenant_id,
            entity_ids=list(body.entity_ids),
            strategy=body.strategy,
            hops=body.hops,
            limit=body.limit,
        )
    except CatalogError as exc:
        # An unknown strategy is a caller bug or a probe, never something to fall
        # back on: defaulting would silently answer a different question.
        raise HTTPException(status_code=400, detail="unknown graph strategy") from exc
    except GraphUnavailableError as exc:
        # 503, not an empty 200: the api Worker's breaker must be able to tell
        # "graph is down" from "this corpus has no graph evidence" (§15.3).
        raise HTTPException(status_code=503, detail="graph retrieval failed") from exc

    return GraphRetrieveResponse(
        chunk_ids=result.chunk_ids,
        scores=result.scores,
        evidence_ids=result.evidence_ids,
    )


@router.post("/internal/graph/delete-document")
async def graph_delete_document(
    body: GraphDeleteRequest,
    auth: dict[str, Any] = Depends(require_service_auth),
    writes: CypherCatalog = Depends(get_write_catalog),
    store: GraphStore = Depends(get_store),
) -> dict[str, Any]:
    """Remove a document's projection and GC the entities it orphaned (§6.2).

    Synchronous rather than "accepted": the caller is the ingest-worker, which
    needs to know the projection actually shrank before it marks a version
    inactive, and the delete is bounded (one document) so it fits the request.
    Counts are returned for the audit log — ids only, never text (§12.4).
    """
    tenant_id = tenant_of(auth, body.tenant_id)
    try:
        counts = await delete_document(
            store,
            # Deletion uses the WRITE catalog, so this endpoint cannot be talked
            # into running a retrieval template, and /retrieve cannot be talked
            # into running a delete (§12.3 rule 3: the catalog is the boundary).
            writes,
            tenant_id=tenant_id,
            document_id=body.document_id,
        )
    except GraphUnavailableError as exc:
        raise HTTPException(status_code=503, detail="graph deletion failed") from exc
    return {"status": "deleted", **counts}
