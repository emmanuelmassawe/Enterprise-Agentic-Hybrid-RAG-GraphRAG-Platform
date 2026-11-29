"""Adapters (agent.md §18): the only layer allowed to import a vendor SDK.

Each module implements one port from `ingest_graph.domain.ports` and nothing
else. Swapping R2 for another S3-compatible store, or PyMuPDF for another
parser, touches exactly one file.
"""

from __future__ import annotations
