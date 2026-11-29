"""Ingest + graph service (agent.md §4.3, ADR-0006).

One codebase, two processes:
- ``graph-api``: low-latency graph reads (FastAPI, behind nginx).
- ``ingest-worker``: queue consumer for the heavy ingestion pipeline.

The Python code is the ONLY Neo4j client (agent.md §4.4 rule 2).
"""

__version__ = "0.1.0"
