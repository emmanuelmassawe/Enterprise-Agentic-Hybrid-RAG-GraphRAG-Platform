"""graph-api entrypoint (agent.md §4.3): low-latency graph reads.

Served behind nginx on EC2 (Tunnel → cloudflared → nginx → graph-api).
Small RAM, high CPU priority (agent.md §7.3). The ONLY inbound route on
the VM; ingest-worker has no inbound routes by design.
"""

from __future__ import annotations

from collections.abc import AsyncGenerator
from contextlib import asynccontextmanager

from fastapi import FastAPI

from ingest_graph.api.errors import problem_handlers
from ingest_graph.api.graph_deps import close_store
from ingest_graph.api.routers import router
from ingest_graph.observability import configure_logging


@asynccontextmanager
async def lifespan(app: FastAPI) -> AsyncGenerator[None]:
    try:
        yield
    finally:
        await close_store()


def create_app() -> FastAPI:
    configure_logging("graph-api")
    app = FastAPI(title="graph-api", version="0.1.0", lifespan=lifespan)
    app.add_exception_handler(Exception, problem_handlers)  # type: ignore[arg-type]
    app.include_router(router)
    return app


app = create_app()
