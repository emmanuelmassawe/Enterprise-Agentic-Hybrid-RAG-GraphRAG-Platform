"""The extraction ontology (agent.md §7.2 stage 7).

Two closed vocabularies — entity types and relation predicates — plus a
per-tenant override read from `tenants.settings`.

Closed on purpose. An open vocabulary is how a knowledge graph becomes
unqueryable: if the extractor can invent `works-at`, `works_at`, `WORKS_AT` and
`employedBy` for the same fact, then no traversal finds more than a fraction of
the edges, and the failure looks like bad recall rather than bad schema (§8.1's
graph channel depends on `RELATES` being consistent). Everything the model
produces outside the vocabulary is counted and dropped, never coerced by guesswork.

The tenant override can EXTEND the vocabulary but not shrink the base set: a
tenant that removed `Person` would silently lose entities its own documents
contain, and the projection would no longer match the artifact it was built from
(§4.4 rule 1 — the graph must be rebuildable from `extraction.jsonl`).
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any

from ingest_graph.domain.coerce import as_list, as_mapping, as_str
from ingest_graph.graph.ids import normalize_name

# §7.2's base ontology.
BASE_ENTITY_TYPES: tuple[str, ...] = (
    "Person",
    "Organization",
    "Location",
    "Product",
    "Concept",
    "Event",
    "Policy",
    "Regulation",
)

# Relation predicates. Directional and readable as subject-predicate-object, so a
# `paths` traversal can be turned into a sentence for a citation without another
# model call. Kept small: every added predicate is a new way for two documents to
# describe the same fact differently.
BASE_PREDICATES: tuple[str, ...] = (
    "employed_by",
    "part_of",
    "located_in",
    "owns",
    "produces",
    "regulates",
    "applies_to",
    "authored_by",
    "approved_by",
    "reported_by",
    "occurred_at",
    "occurred_on",
    "depends_on",
    "supersedes",
    "references",
    "party_to",
)

# A tenant override may add at most this many types/predicates. An unbounded
# override is an unbounded schema, and the prompt that carries it grows with it —
# which is a cost and a context-window problem, not just a tidy one (§14.5).
MAX_OVERRIDE_ENTRIES = 32

_TOKEN = re.compile(r"^[a-z][a-z0-9_]{1,63}$")
_TYPE = re.compile(r"^[A-Z][A-Za-z0-9_]{1,63}$")


@dataclass(frozen=True)
class Ontology:
    """The vocabulary one tenant's extraction runs against."""

    entity_types: tuple[str, ...] = BASE_ENTITY_TYPES
    predicates: tuple[str, ...] = BASE_PREDICATES

    def allows_type(self, entity_type: str) -> bool:
        return entity_type in self.entity_types

    def allows_predicate(self, predicate: str) -> bool:
        return predicate in self.predicates

    def as_prompt_block(self) -> str:
        """The vocabulary as text for the extraction prompt.

        Rendered from the data rather than hard-coded in the prompt string, so a
        tenant override actually reaches the model instead of being validated
        against a list the model was never told about.
        """
        types = ", ".join(self.entity_types)
        predicates = ", ".join(self.predicates)
        return (
            f"entity types: {types}\nrelation predicates (subject_predicate_object): {predicates}"
        )

    def as_schema_enums(self) -> dict[str, list[str]]:
        """Enums for the provider's structured-output schema (§7.2: constrained)."""
        return {
            "entity_types": list(self.entity_types),
            "predicates": list(self.predicates),
        }


def ontology_from_settings(settings: object) -> Ontology:
    """Build a tenant's ontology from `tenants.settings` (§7.2).

    Expected shape (all optional):

        {"graph": {"entityTypes": ["Contract"], "predicates": ["governs"]}}

    Malformed entries are dropped rather than raising: settings are tenant-editable
    data, and one bad string must not stop a document from being ingested. The
    base vocabulary always survives, so the worst case is an override that does
    nothing — which is visible in the extraction stats, not silent.
    """
    root = as_mapping(settings)
    graph = as_mapping(root.get("graph"))

    types = list(BASE_ENTITY_TYPES)
    for raw in as_list(graph.get("entityTypes"))[:MAX_OVERRIDE_ENTRIES]:
        value = as_str(raw).strip()
        # Types are capitalized to match the base set, so a traversal filter on
        # `type` reads consistently and a tenant cannot fork `Person` as `person`.
        if value and _TYPE.match(value) and value not in types:
            types.append(value)

    predicates = list(BASE_PREDICATES)
    for raw in as_list(graph.get("predicates"))[:MAX_OVERRIDE_ENTRIES]:
        value = normalize_predicate(as_str(raw))
        if value and value not in predicates:
            predicates.append(value)

    return Ontology(entity_types=tuple(types), predicates=tuple(predicates))


def normalize_predicate(predicate: str) -> str:
    """Fold a predicate onto `snake_case`, or return "" if it is not usable.

    Applied to tenant overrides and to model output alike, so both go through the
    same gate. A predicate that needs more than case folding to become valid is
    rejected rather than repaired: guessing at `worksForCompany` → `employed_by`
    would invent semantics the tenant did not ask for.
    """
    folded = predicate.strip().casefold().replace("-", "_").replace(" ", "_")
    folded = re.sub(r"_+", "_", folded).strip("_")
    return folded if _TOKEN.match(folded) else ""


def normalize_entity_type(entity_type: str, ontology: Ontology) -> str:
    """Match a model-supplied type onto the ontology, or return "".

    Exact match first, then a case-insensitive one. Nothing fuzzier: `Concept` and
    `Product` are different things, and a similarity-based guess would file a
    product under a concept where no query will ever look for it.
    """
    value = entity_type.strip()
    if ontology.allows_type(value):
        return value
    folded = value.casefold()
    for allowed in ontology.entity_types:
        if allowed.casefold() == folded:
            return allowed
    return ""


def entity_key(entity_type: str, name: str) -> tuple[str, str] | None:
    """`(type, name_norm)` for a mention, or `None` when the name is unusable.

    A name that normalizes to empty (punctuation only, or a single stopword the
    model hallucinated) would collapse every such mention onto ONE entity id,
    merging unrelated things. Rejecting it is cheaper than untangling the graph.
    """
    name_norm = normalize_name(name)
    if len(name_norm) < 2:
        return None
    return entity_type, name_norm


def ontology_fingerprint(ontology: Ontology) -> dict[str, Any]:
    """What to record in the artifact so a rebuild can detect a changed schema.

    Lengths and a stable hash rather than the full lists: this is logged (§12.4
    allows labels and counts, not content), and a tenant's override could be long.
    """
    import hashlib

    payload = "|".join(ontology.entity_types) + "#" + "|".join(ontology.predicates)
    return {
        "types": len(ontology.entity_types),
        "predicates": len(ontology.predicates),
        "fingerprint": hashlib.sha256(payload.encode("utf-8")).hexdigest()[:16],
    }
