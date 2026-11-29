"""The closed Cypher catalog (agent.md §12.3 rule 3, §17 anti-patterns).

Only the four templates in `graph/queries/` may ever reach Neo4j. There is no
code path that builds Cypher from a string, and no code path that lets a model
choose one: `strategy` arrives over HTTP as a *name*, and the name is looked up
in this catalog or rejected.

Two invariants are enforced at load time, so a bad image fails at startup rather
than at the first tenant request:

1. every template anchors on `$tenant_id` (§12.3 rule 2) — the same check
   `scripts/cypher-tenant-lint.sh` runs in CI, repeated here because CI linting a
   file does not guarantee the deployed image contains that file;
2. no template interpolates — `${`, `%s`, `{}` and f-string braces are rejected
   on sight, because parameters must travel as driver parameters (§12.3 rule 3).

Templates are returned as OPAQUE text. Nothing in this module formats them, and
callers pass parameters to the driver separately, so a value can never become
syntax.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from enum import StrEnum
from pathlib import Path
from typing import Final

# Interpolation markers. Cypher parameters are `$name`; anything that looks like
# a substitution site means somebody built a query by concatenation.
_INTERPOLATION: Final = re.compile(r"\$\{|%s|%\(|\{\}|\.format\(|\+\s*\"|\"\s*\+")


class GraphTemplate(StrEnum):
    """The catalog. Adding a member means adding a `.cypher` file and a test."""

    NEIGHBORHOOD = "neighborhood"
    PATHS = "paths"
    CHUNKS_FOR_ENTITIES = "chunks_for_entities"
    EXPAND_CONTEXT = "expand_context"


class CatalogError(RuntimeError):
    """A template is missing, malformed, or not in the closed catalog."""


class WriteTemplate(StrEnum):
    """The write catalog (§7.2 stage 9, §6.2). Batched, idempotent, tenant-anchored.

    Kept in files rather than inline in Python for the same reason the retrieval
    templates are: a Cypher statement is a security boundary, and a boundary
    belongs somewhere a reviewer (and the CI lint) can read it in one piece.
    """

    MERGE_DOCUMENT = "merge_document"
    MERGE_CHUNKS = "merge_chunks"
    MERGE_NEXT = "merge_next"
    MERGE_ENTITIES = "merge_entities"
    MERGE_MENTIONS = "merge_mentions"
    MERGE_RELATES = "merge_relates"
    DELETE_DOCUMENT = "delete_document"
    GC_ORPHAN_ENTITIES = "gc_orphan_entities"


Template = GraphTemplate | WriteTemplate


@dataclass(frozen=True)
class CypherTemplate:
    """One loaded template: its catalog name and the exact text sent to Neo4j."""

    name: Template
    cypher: str
    path: str


@dataclass(frozen=True)
class CypherCatalog:
    """An immutable, fully validated set of templates.

    Frozen and loaded once per process: the catalog is configuration, not state,
    and a request must never be able to observe (or cause) a partially loaded one.
    """

    templates: dict[Template, CypherTemplate]

    def get(self, strategy: str) -> CypherTemplate:
        """Resolve a wire `strategy` name to a template, or fail closed.

        An unknown strategy is a caller bug or a probe, never something to fall
        back on: defaulting to `neighborhood` would silently answer a different
        question than the one asked.
        """
        kind = self._kind()
        try:
            name: Template = kind(strategy)
        except ValueError as exc:
            allowed = ", ".join(sorted(t.value for t in kind))
            raise CatalogError(
                f"unknown graph strategy: {strategy!r} (allowed: {allowed})"
            ) from exc
        template = self.templates.get(name)
        if template is None:
            raise CatalogError(f"graph strategy {strategy!r} has no template on disk")
        return template

    @property
    def names(self) -> tuple[str, ...]:
        return tuple(sorted(t.value for t in self.templates))

    def _kind(self) -> type[GraphTemplate] | type[WriteTemplate]:
        """Which enum a wire name resolves against, inferred from what was loaded."""
        for key in self.templates:
            return GraphTemplate if isinstance(key, GraphTemplate) else WriteTemplate
        return GraphTemplate


def load_catalog(
    directory: Path,
    kind: type[GraphTemplate] | type[WriteTemplate],
    *,
    schema: Path | None = None,
) -> CypherCatalog:
    """Read and validate `directory/*.cypher` for one catalog kind.

    Missing files are an error rather than a silently smaller catalog: a
    deployment that cannot serve `paths` would answer every relational question
    with `neighborhood`, and the only symptom would be worse recall.
    """
    if not directory.is_dir():
        raise CatalogError(f"cypher catalog directory not found: {directory}")

    # graph/queries and graph/writes are siblings of graph/schema.cypher.
    labels = node_labels(schema if schema is not None else directory.parent / "schema.cypher")

    templates: dict[Template, CypherTemplate] = {}
    for name in kind:
        path = directory / f"{name.value}.cypher"
        if not path.is_file():
            raise CatalogError(f"missing cypher template: {path}")
        cypher = path.read_text(encoding="utf-8")
        _validate(name, path, cypher, is_write=kind is WriteTemplate, labels=labels)
        templates[name] = CypherTemplate(name=name, cypher=cypher, path=str(path))

    # Refuse files that are not in the enum: they cannot be requested, so their
    # presence means the catalog and the code have drifted.
    extra = sorted(
        p.stem for p in directory.glob("*.cypher") if p.stem not in {t.value for t in kind}
    )
    if extra:
        raise CatalogError(f"uncatalogued .cypher files in {directory}: {', '.join(extra)}")

    return CypherCatalog(templates=templates)


def graph_dir(explicit: str | None = None) -> Path:
    """Locate the repo's `graph/` directory, mirroring `adapters/policy_files.py`.

    Resolution order: `GRAPH_DIR` (the Dockerfile sets it to `/app/graph`, since
    the image carries the catalog the same way it carries `policies/*.yaml`), then
    a walk up from this package for local development.

    Failing loudly matters more than falling back: a graph-api that boots without
    its catalog would answer every retrieval with an empty result, which the api
    Worker cannot distinguish from "this corpus has no graph evidence" (§15.3
    records degradation, it does not guess at it).
    """
    import os

    candidate = explicit or os.environ.get("GRAPH_DIR")
    if candidate:
        path = Path(candidate).expanduser()
        if not path.is_dir():
            raise CatalogError(f"GRAPH_DIR is not a directory: {path}")
        return path

    here = Path(__file__).resolve()
    for parent in here.parents:
        found = parent / "graph"
        if (found / "schema.cypher").is_file() and (found / "queries").is_dir():
            return found
    raise CatalogError("no graph/ directory found above the service (set GRAPH_DIR)")


def load_retrieval_catalog(directory: Path) -> CypherCatalog:
    """The read catalog `graph-api` serves (§8.1)."""
    return load_catalog(directory, GraphTemplate)


def load_write_catalog(directory: Path) -> CypherCatalog:
    """The write catalog the graph stage and rebuild use (§7.2 stage 9)."""
    return load_catalog(directory, WriteTemplate)


def _validate(
    name: Template,
    path: Path,
    cypher: str,
    *,
    is_write: bool,
    labels: frozenset[str],
) -> None:
    if "$tenant_id" not in cypher:
        raise CatalogError(f"{path}: template does not anchor on $tenant_id (§12.3 rule 2)")
    match = _INTERPOLATION.search(cypher)
    if match is not None:
        raise CatalogError(
            f"{path}: template appears to interpolate ({match.group(0)!r}); "
            "parameters must be passed to the driver, never formatted in (§12.3 rule 3)"
        )
    if is_write:
        # §7.2 stage 9: writes are batched UNWIND MERGE, idempotent by
        # construction. A write template that creates instead of merges would
        # duplicate a node on every retry.
        # Only the five MERGE templates take a row batch; delete and GC are
        # single statements keyed by document_id / graph state.
        batched = {
            WriteTemplate.MERGE_DOCUMENT,
            WriteTemplate.MERGE_CHUNKS,
            WriteTemplate.MERGE_NEXT,
            WriteTemplate.MERGE_ENTITIES,
            WriteTemplate.MERGE_MENTIONS,
            WriteTemplate.MERGE_RELATES,
        }
        if name in batched and "UNWIND $rows" not in cypher:
            raise CatalogError(f"{path}: write template must batch with UNWIND $rows")
        if re.search(r"\bCREATE\s*\(", cypher) is not None:
            raise CatalogError(f"{path}: write template must MERGE, never CREATE (§7.2 stage 9)")
        _check_node_patterns_anchored(name, path, cypher, labels)
        return
    if "LIMIT $limit" not in cypher:
        # Every template must bound its own result set: an unbounded traversal on
        # a hub entity is how a 400 ms budget becomes a 40 s one (§15.2 rule 8).
        raise CatalogError(f"{path}: template must bound results with LIMIT $limit")
    if "RETURN" not in cypher:
        raise CatalogError(f"{path}: template has no RETURN clause")
    _check_node_patterns_anchored(name, path, cypher, labels)


# Node labels are read from graph/schema.cypher rather than hard-coded here: the
# schema is the authority on what a NODE is, and a validator that keeps its own
# list would drift from it silently — the one failure mode a security check must
# not have.
_SCHEMA_NODE_LABEL: Final = re.compile(r"FOR\s*\(\s*\w+\s*:\s*(\w+)\s*\)")

# A labeled node pattern: `(alias:Label` — the only form that BINDS a node to a
# name we can then require a tenant predicate for. Anonymous `(:Label)` patterns
# are existentially matched against an already-anchored neighbour, so there is no
# alias to constrain. Relationship patterns are excluded by the label set, which
# is why deriving that set from the schema matters: `(hub_edge:RELATES)` looks
# exactly like a node pattern to anything less precise.
_NODE_PATTERN: Final = re.compile(r"\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(\w+)")

# `alias.tenant_id = $tenant_id` — the direct anchor.
_DIRECT_ANCHOR: Final = re.compile(r"([A-Za-z_][A-Za-z0-9_]*)\.tenant_id\s*=\s*\$tenant_id")

# `ALL (n IN nodes(p) WHERE n.tenant_id = $tenant_id)` — the whole-path anchor a
# variable-length traversal needs, since its interior nodes are never written as
# explicit patterns.
_PATH_ANCHOR: Final = re.compile(
    r"ALL\s*\(\s*\w+\s+IN\s+nodes\([^)]*\)\s+WHERE[\s\S]{0,200}?tenant_id"
)


def node_labels(schema_path: Path) -> frozenset[str]:
    """The node labels declared by `graph/schema.cypher`."""
    if not schema_path.is_file():
        raise CatalogError(f"graph schema not found: {schema_path}")
    return frozenset(_SCHEMA_NODE_LABEL.findall(schema_path.read_text(encoding="utf-8")))


def _check_node_patterns_anchored(
    name: Template, path: Path, cypher: str, labels: frozenset[str]
) -> None:
    """Every named NODE pattern must have a `$tenant_id` predicate.

    The bash lint checks that `$tenant_id` appears somewhere in the file. That is
    necessary but not sufficient: a template could anchor one node and then
    traverse freely from it, which is how a cross-tenant read actually happens.
    This walks each bound node alias and requires it to be constrained, either
    directly or through a whole-path predicate.
    """
    if not labels:
        raise CatalogError(f"{path}: no node labels could be read from the graph schema")

    path_wide = bool(_PATH_ANCHOR.search(cypher))
    direct = set(_DIRECT_ANCHOR.findall(cypher))

    bound = {alias for alias, label in _NODE_PATTERN.findall(cypher) if label in labels}
    unanchored = sorted(alias for alias in bound if alias not in direct and not path_wide)
    if unanchored:
        raise CatalogError(
            f"{path}: {name.value} binds node(s) {', '.join(unanchored)} without a "
            "$tenant_id predicate (§12.3 rule 2)"
        )
