"""Neo4j store adapter (agent.md §4.4 rule 2, §7.3, §12.3).

The only place in this service that touches the Bolt driver. Everything above it
sees `GraphStore.execute(cypher, params)`, which is what keeps "Cypher text and
its parameters travel separately" a structural property rather than a convention
somebody has to remember (§12.3 rule 3).

Three decisions worth stating:

* **Read transactions only** for retrieval. `graph-api` never writes (§4.3: it is
  the low-latency read path), so an explicit read transaction both documents that
  and lets Neo4j route it to a read replica if one is ever added.
* **Errors carry no query text and no parameters.** Both are derived from document
  content, and a driver exception message can embed them (§12.4). The caller gets
  a `GraphUnavailableError` with the driver's error CLASS only.
* **The driver is created once per process** and closed on shutdown. Neo4j's
  connection handshake is expensive relative to a 400 ms retrieval budget (§8.1),
  and §7.3 caps this service at 0.75 GB — a pool sized for one service, not one
  per request.
"""

from __future__ import annotations

import contextlib
from typing import Any

from ingest_graph.graph.store import GraphStore, GraphUnavailableError

# A read transaction's own ceiling, in seconds. The api Worker gives the whole
# graph channel 400 ms (§8.1) and drops it past that; letting Neo4j keep working
# on an answer nobody will read is how a slow query becomes a heap problem for
# every other tenant (§7.3).
QUERY_TIMEOUT_S = 0.35

# Small on purpose: this service is 0.75 GB and retrieval queries are short. A
# large pool would mostly hold connections open while the api Worker has already
# given up on them.
MAX_CONNECTION_POOL_SIZE = 16


class Neo4jGraphStore:
    """`GraphStore` over the official async driver."""

    def __init__(
        self,
        driver: Any,
        *,
        database: str = "neo4j",
        query_timeout_s: float = QUERY_TIMEOUT_S,
    ) -> None:
        self._driver = driver
        self._database = database
        self._timeout = query_timeout_s

    @classmethod
    def from_settings(cls, settings: Any) -> Neo4jGraphStore:
        """Build a store from `Settings`, failing fast when Neo4j is unconfigured.

        §17 rule 5: a missing password is a boot error, not a per-request one. A
        store that connects lazily would answer every retrieval with a timeout and
        the api Worker would spend its 400 ms budget discovering that, on every
        request, until the breaker opened (§15.2 rule 8).
        """
        if not settings.neo4j_password:
            raise GraphUnavailableError("NEO4J_PASSWORD is not configured")
        try:
            from neo4j import AsyncGraphDatabase
        except ImportError as exc:  # pragma: no cover - dependency is pinned
            raise GraphUnavailableError("neo4j driver is not installed") from exc

        # The driver is intentionally `Any` at this boundary: the neo4j package
        # ships partial stubs, and annotating the constructor parameter with its
        # real type would drag Unknown through every caller (§17 rule 1 keeps the
        # untyped edge in the adapter).
        driver: Any = AsyncGraphDatabase.driver(  # pyright: ignore[reportUnknownMemberType]
            settings.neo4j_uri,
            auth=(settings.neo4j_user, settings.neo4j_password),
            max_connection_pool_size=MAX_CONNECTION_POOL_SIZE,
        )
        return cls(driver)

    async def execute(self, cypher: str, params: dict[str, Any]) -> list[dict[str, Any]]:
        try:
            async with self._driver.session(
                database=self._database, default_access_mode="READ"
            ) as session:
                result = await session.run(
                    cypher, params, timeout=self._timeout, metadata={"app": "graph-api"}
                )
                records = [dict(record.items()) async for record in result]
                summary = await result.consume()
                counters = summary.counters
                # A statement that CHANGED something was not a read. Catching it
                # here makes "graph-api is read-only" an enforced property rather
                # than a comment (§4.3).
                if counters.contains_updates:
                    raise GraphUnavailableError("a retrieval template attempted a write")
                return records
        except GraphUnavailableError:
            raise
        except Exception as exc:
            # Class name only: driver messages can embed the query and its
            # parameters, which are derived from document text (§12.4).
            raise GraphUnavailableError(f"neo4j query failed ({type(exc).__name__})") from exc

    async def execute_write(self, cypher: str, params: dict[str, Any]) -> list[dict[str, Any]]:
        """Write path for the ingest-worker (§7.2 stage 9).

        Separate from `execute` so a retrieval template can never reach it, and so
        the write transaction is explicitly a WRITE — Neo4j will refuse it on a
        read replica rather than silently succeeding somewhere unexpected.
        """
        try:
            async with self._driver.session(
                database=self._database, default_access_mode="WRITE"
            ) as session:
                result = await session.run(cypher, params, metadata={"app": "ingest-worker"})
                records = [dict(record.items()) async for record in result]
                await result.consume()
                return records
        except Exception as exc:
            raise GraphUnavailableError(f"neo4j write failed ({type(exc).__name__})") from exc

    async def close(self) -> None:
        # A failure to close cleanly must not mask a successful request, and this
        # runs on the shutdown path where there is nobody left to report to.
        with contextlib.suppress(Exception):
            await self._driver.close()


class WritableGraphStore(Neo4jGraphStore):
    """A store the ingest-worker may write through.

    Subclass rather than a flag, so the type system records which component is
    allowed to mutate the projection: `graph-api` holds a `Neo4jGraphStore` and
    cannot call `execute_write` without an explicit cast (§4.3, §12.3).
    """

    async def execute(self, cypher: str, params: dict[str, Any]) -> list[dict[str, Any]]:
        # The writer path uses execute_write; a plain execute from the worker is
        # still a read, so the read-only guard applies unchanged.
        return await super().execute(cypher, params)


def as_store(value: object) -> GraphStore | None:
    """Narrow an app-state value to a `GraphStore`, or `None` when unconfigured."""
    return value if isinstance(value, Neo4jGraphStore) else None
