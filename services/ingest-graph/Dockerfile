# One image, two processes (ADR-0006): graph-api + ingest-worker.
# arm64-compatible (Oracle Ampere A1, agent.md §3.1).
FROM python:3.12-slim AS base

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1

WORKDIR /app

COPY pyproject.toml ./
RUN pip install --no-cache-dir \
    "fastapi>=0.115" "uvicorn>=0.32" "pydantic>=2.9" \
    "pydantic-settings>=2.6" "structlog>=24.4" "httpx>=0.28" \
    "neo4j>=5.27" "tenacity>=9.0"

COPY src/ ./src/
ENV PYTHONPATH=/app/src

# Non-root user (agent.md §20.1).
RUN useradd --system --no-create-home appuser
USER appuser

# Default: graph-api. Compose overrides the command for ingest-worker.
EXPOSE 8000
CMD ["uvicorn", "ingest_graph.entrypoints.graph_api:app", "--host", "0.0.0.0", "--port", "8000"]
