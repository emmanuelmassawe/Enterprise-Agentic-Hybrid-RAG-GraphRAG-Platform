"""graph-api routers (agent.md §11, internal contract).

Phase 0: health probes + stub graph endpoints. The closed catalog of
parameterized Cypher templates (graph/queries/) and real retrieval land
in Phase 2. Stubs return empty results (never chunk text — agent.md
§4.4 rule 5: ids/scores only, hydration happens in Neon).
"""

from __future__ import annotations

from fastapi import APIRouter, Depends
from pydantic import BaseModel, Field

from ingest_graph.api.auth import require_service_auth
from ingest_graph.config import Settings, load_settings

router = APIRouter()


class GraphRetrieveRequest(BaseModel):
    tenant_id: str = Field(min_length=1)
    entity_ids: list[str] = Field(default_factory=list)
    strategy: str = "neighborhood"
    hops: int = Field(default=2, ge=1, le=4)
    limit: int = Field(default=20, ge=1, le=100)


class GraphRetrieveResponse(BaseModel):
    chunk_ids: list[str] = []
    scores: dict[str, float] = {}
    evidence_ids: list[str] = []


class GraphDeleteRequest(BaseModel):
    tenant_id: str = Field(min_length=1)
    document_id: str = Field(min_length=1)


@router.get("/healthz")
async def healthz() -> dict[str, str]:
    return {"status": "ok"}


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
    _auth: dict[str, object] = Depends(require_service_auth),
) -> GraphRetrieveResponse:
    # Phase 2: run the closed Cypher catalog (graph/queries/) anchored on
    # $tenant_id. Phase 0 stub: empty result (ids/scores only, no text).
    return GraphRetrieveResponse()


@router.post("/internal/graph/delete-document")
async def graph_delete_document(
    body: GraphDeleteRequest,
    _auth: dict[str, object] = Depends(require_service_auth),
) -> dict[str, str]:
    # Phase 2/4: delete Document/Chunk/MENTIONS/RELATES by document_id,
    # then GC orphan entities (agent.md §6.2).
    return {"status": "accepted"}
