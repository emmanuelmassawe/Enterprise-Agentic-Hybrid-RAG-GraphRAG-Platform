"""Domain ports (agent.md §18): Parser, Chunker, Embedder, Extractor,
GraphStore, ObjectStore. Phase 0 declares the ports; adapters and the
staged pipeline land in Phase 1/2 (agent.md §7.2)."""

from __future__ import annotations

from typing import Protocol


class Parser(Protocol):
    async def parse(self, pdf_bytes: bytes) -> str: ...


class Chunker(Protocol):
    async def chunk(self, markdown: str) -> list[dict[str, object]]: ...


class Embedder(Protocol):
    async def embed(self, texts: list[str], task: str) -> list[list[float]]: ...


class Extractor(Protocol):
    async def extract(self, chunks: list[dict[str, object]]) -> list[dict[str, object]]: ...


class GraphStore(Protocol):
    async def write_graph(self, payload: dict[str, object]) -> None: ...


class ObjectStore(Protocol):
    async def get(self, key: str) -> bytes: ...
    async def put(self, key: str, data: bytes) -> None: ...
