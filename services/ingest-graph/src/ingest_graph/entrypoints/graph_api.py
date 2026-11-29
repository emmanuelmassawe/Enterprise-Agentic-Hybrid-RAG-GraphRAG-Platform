"""graph-api entrypoint (agent.md §4.3): low-latency graph reads.

Served behind nginx on Oracle (Tunnel → cloudflared → nginx → graph-api).
Small RAM, high CPU priority (agent.md §7.3). The ONLY inbound route on
Oracle; ingest-worker has no inbound routes by design.
"""

from __future__ import annotations

from fastapi import FastAPI

from ingest_graph.api.errors import problem_handlers
from ingest_graph.api.routers import router
from ingest_graph.observability import configure_logging


def create_app() -> FastAPI:
    configure_logging("graph-api")
    app = FastAPI(title="graph-api", version="0.1.0")
    app.add_exception_handler(Exception, problem_handlers)  # type: ignore[arg-type]
    app.include_router(router)
    return app


app = create_app()
