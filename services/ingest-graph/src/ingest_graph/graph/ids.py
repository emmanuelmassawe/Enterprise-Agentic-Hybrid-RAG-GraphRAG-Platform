"""Deterministic graph identity (agent.md §6.2).

Neo4j is a rebuildable projection, so every id in it must be recomputable from
Neon data alone (§4.4 rule 1). That rules out auto-generated Neo4j ids: a rebuild
would produce different ones and every `RELATES` edge would be orphaned.

`uuid5(namespace, name)` gives a stable id from a tenant-scoped natural key, so
`MERGE` is genuinely idempotent — replaying the same extraction twice writes the
same nodes, which is what makes `graph_rebuild` safe to retry (§7.2 stage 9).
"""

from __future__ import annotations

import hashlib
import re
import unicodedata
from uuid import UUID, uuid5

# A fixed, arbitrary namespace for this platform's graph. Never derived from a
# tenant id: the tenant is part of the *name*, so the namespace stays constant
# across rebuilds and deployments.
GRAPH_NAMESPACE = UUID("6ba7b810-9dad-11d1-80b4-00c04fd430c8")

_WHITESPACE = re.compile(r"\s+")
# Leading/trailing punctuation and symbols: "ACME Corp." and "ACME Corp" are the
# same entity, and a stray quote from PDF extraction must not fork one.
_EDGE_PUNCT = re.compile(r"^[\W_]+|[\W_]+$", re.UNICODE)


def normalize_name(name: str) -> str:
    """Fold a mention onto the `name_norm` key used for identity and matching.

    NFKC (so full-width and ligature forms collapse), casefold (stronger than
    lower for Greek/German), whitespace collapsed, surrounding punctuation
    dropped. Mirrors `normalizeEntityName` in apps/api — the two MUST agree, or
    the api Worker's exact-match entity linking silently degrades to trigram
    matching against keys the writer never produced.
    """
    folded = unicodedata.normalize("NFKC", name).casefold()
    collapsed = _WHITESPACE.sub(" ", folded).strip()
    return _EDGE_PUNCT.sub("", collapsed).strip()


def entity_id(tenant_id: str, entity_type: str, name_norm: str) -> str:
    """`Entity.id = uuid5(tenant_id, type + ":" + name_norm)` (§6.2).

    The tenant id is part of the name, so the same "ACME Corp" in two tenants is
    two different nodes. That is deliberate: cross-tenant identity resolution
    would leak the fact that both tenants hold the same document (§12.1).
    """
    return str(uuid5(GRAPH_NAMESPACE, f"{tenant_id}|{entity_type}|{name_norm}"))


def relation_id(
    tenant_id: str, subject_id: str, predicate: str, object_id: str, chunk_id: str
) -> str:
    """`RELATES.id` — one edge per supporting chunk (§6.2).

    The chunk id is part of the key, so two chunks asserting the same relation
    produce two edges rather than overwriting each other. That is what makes
    confidence accumulating across a corpus possible, and what lets
    `delete-document` remove exactly the edges a document asserted.

    Hashed rather than concatenated straight into uuid5 because five uuids plus
    a predicate would make an unwieldy name; sha256 keeps it fixed-length and
    collision-free for this purpose.
    """
    digest = hashlib.sha256(
        "|".join((tenant_id, subject_id, predicate, object_id, chunk_id)).encode("utf-8")
    ).hexdigest()
    return str(uuid5(GRAPH_NAMESPACE, f"relates|{digest}"))


def document_node_id(tenant_id: str, document_id: str) -> str:
    """`Document.id` is the Neon document id, tenant-scoped for safety.

    Kept as the raw id (not a uuid5) so `delete-document` can find the node from
    the queue message without recomputing anything.
    """
    return f"{tenant_id}:{document_id}"


def chunk_node_id(tenant_id: str, chunk_id: str) -> str:
    """`Chunk.id` — same reasoning as `document_node_id`."""
    return f"{tenant_id}:{chunk_id}"


def neon_chunk_id(tenant_id: str, node_id: str) -> str:
    """Strip a Chunk node id's tenant prefix, giving the Neon `chunks.id`.

    The graph stores `Chunk.id = "{tenant}:{chunk_uuid}"` so the id is unique on
    its own rather than only in combination with a tenant predicate. Nothing
    outside this service should have to know that: the api Worker fuses graph hits
    with the vector and BM25 hits BY CHUNK ID and then hydrates them from Neon
    (§8.3, §8.6), and both of those speak bare `chunks.id`. Handing it the
    composite would not error anywhere — the fusion step would simply see ids that
    match nothing, and the graph channel would contribute zero results while
    reporting success.
    """
    prefix = f"{tenant_id}:"
    return node_id[len(prefix) :] if node_id.startswith(prefix) else node_id
