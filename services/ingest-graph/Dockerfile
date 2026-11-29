# One image, two processes (ADR-0006): graph-api + ingest-worker.
# arm64-compatible (Oracle Ampere A1, agent.md §3.1).
FROM python:3.12-slim AS base

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1

WORKDIR /app

# Build context is the REPO ROOT (see infra/oracle/docker-compose.yml) so the
# image can carry `policies/*.yaml` — policy is data and both runtimes read the
# same files (§17 rule 4).
# Same pins as pyproject.toml so the image and CI resolve identically.
# pymupdf4llm 2.2 pulls an ML layout engine (onnxruntime, pymupdf_layout); the
# adapter disables it at import (use_layout(False), §7.3 "no heavy ML parsers"),
# so those wheels are installed but never loaded — measured worker RSS ~66 MB
# against the 2.25 GB budget. See docs/adr/0013.
COPY services/ingest-graph/pyproject.toml ./pyproject.toml
RUN pip install --no-cache-dir \
    "fastapi>=0.115" "uvicorn>=0.32" "pydantic>=2.9" \
    "pydantic-settings>=2.6" "structlog>=24.4" "httpx>=0.28,<1" \
    "neo4j>=5.27" "tenacity>=9.0" \
    "boto3~=1.44" "pymupdf4llm~=2.2" "psycopg[binary,pool]~=3.3" "pyyaml~=6.0"

COPY services/ingest-graph/src/ ./src/
COPY policies/ ./policies/
# The closed Cypher catalog travels with the image, exactly like policies/*.yaml:
# it is data that both runtimes read, and a graph-api that boots without it would
# answer every retrieval with an empty result (§12.3 rule 3, §17 rule 4).
COPY graph/ ./graph/
ENV PYTHONPATH=/app/src \
    POLICIES_DIR=/app/policies \
    GRAPH_DIR=/app/graph

# Non-root user (agent.md §20.1).
RUN useradd --system --no-create-home appuser
USER appuser

# Default: graph-api. Compose overrides the command for ingest-worker.
EXPOSE 8000
CMD ["uvicorn", "ingest_graph.entrypoints.graph_api:app", "--host", "0.0.0.0", "--port", "8000"]
