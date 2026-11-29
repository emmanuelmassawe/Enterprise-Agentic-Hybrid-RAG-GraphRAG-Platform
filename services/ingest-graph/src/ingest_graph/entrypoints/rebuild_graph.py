"""`make rebuild-graph TENANT=<uuid>` (agent.md §4.4 rule 1, §16.2).

Publishes ONE `graph_rebuild` message to the `ingest-jobs` queue and exits. It does
not touch Neo4j, R2 or the artifacts itself:

* §4.4 rule 2 makes the Python services the only Neo4j clients, and the worker is
  the one holding those credentials. An operator's laptop — or a CI runner — should
  not need a bolt:// route into the graph to ask for a rebuild.
* The worker already has the concurrency budget (§7.1) and the write catalog
  (§12.3 rule 3). A second implementation of "replay the artifacts" would be a
  second place to get tenant scoping wrong.
* A rebuild of a large tenant is long-running. Enqueueing it means the queue's
  visibility timeout and the worker's lease handle interruption, instead of an SSH
  session doing so (§4.6).

Message body is ids only, like every other message on this queue (§4.6).
"""

from __future__ import annotations

import argparse
import asyncio
from collections.abc import Sequence

from ingest_graph.config import Settings, load_settings
from ingest_graph.entrypoints.ingest_worker import build_client
from ingest_graph.observability import configure_logging, get_logger
from ingest_graph.queue import QueueClient


def rebuild_message(tenant_id: str, document_id: str = "") -> dict[str, object]:
    """The `graph_rebuild` body. Ids only — never a title, key or count (§4.6)."""
    body: dict[str, object] = {"kind": "graph_rebuild", "tenantId": tenant_id}
    if document_id:
        body["documentId"] = document_id
    return body


async def publish_rebuild(client: QueueClient, *, tenant_id: str, document_id: str = "") -> int:
    return await client.publish([rebuild_message(tenant_id, document_id)])


def parse_args(argv: Sequence[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        prog="rebuild-graph",
        description=(
            "Enqueue a graph_rebuild job: replay every current version of a tenant "
            "from its extraction.jsonl artifacts, with zero model calls (§4.4 rule 1)."
        ),
    )
    parser.add_argument("--tenant", required=True, help="tenant uuid")
    parser.add_argument(
        "--document",
        default="",
        help="rebuild one document instead of the whole tenant (uuid)",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="print the message that would be published and publish nothing",
    )
    return parser.parse_args(list(argv) if argv is not None else None)


async def amain(argv: Sequence[str] | None = None) -> int:
    configure_logging("rebuild-graph")
    args = parse_args(argv)
    log = get_logger()
    body = rebuild_message(args.tenant, args.document)

    if args.dry_run:
        log.info("dry run; would publish", body=body)
        return 0

    settings: Settings = load_settings()
    # Required rather than defaulted: `build_client` falls back to an in-memory
    # queue when the Cloudflare variables are absent, which is right for local dev
    # and wrong here — an operator running `make rebuild-graph` after losing Neo4j
    # must not be told "enqueued" when the message went nowhere (§17 rule 5).
    settings.require("cf_account_id", "queue_ingest_id", "queue_api_token")
    client = build_client(settings)
    published = await publish_rebuild(client, tenant_id=args.tenant, document_id=args.document)
    log.info("graph rebuild enqueued", published=published, body=body)
    return 0


def main() -> None:
    raise SystemExit(asyncio.run(amain()))


__all__ = ["amain", "main", "parse_args", "publish_rebuild", "rebuild_message"]


if __name__ == "__main__":
    main()
