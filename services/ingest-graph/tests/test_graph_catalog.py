# pyright: basic
"""The closed Cypher catalog (agent.md §12.3 rules 2 and 3).

These tests are the Python half of the tenant-isolation gate. `scripts/
cypher-tenant-lint.sh` checks that `$tenant_id` appears somewhere in every file;
this checks the stronger property that matters — that every *bound node* in every
template is constrained by it — and that the catalog refuses to load anything
else.
"""

from __future__ import annotations

from pathlib import Path

import pytest

from ingest_graph.graph.catalog import (
    CatalogError,
    CypherCatalog,
    GraphTemplate,
    WriteTemplate,
    graph_dir,
    load_catalog,
    node_labels,
)

# tests -> ingest-graph -> services -> repo root
REPO_GRAPH = Path(__file__).resolve().parents[3] / "graph"


def executable(cypher: str) -> str:
    """Cypher with `//` comments stripped and lowercased.

    These files document the rule in prose ("chunk text is not stored here"), so a
    test that scanned comments would fail on the very sentence that explains why
    the property is absent. Only executable Cypher is a fact about the query.
    """
    lines = [line.split("//", 1)[0] for line in cypher.splitlines()]
    return "\n".join(lines).lower()


def retrieval_catalog() -> CypherCatalog:
    return load_catalog(REPO_GRAPH / "queries", GraphTemplate, schema=REPO_GRAPH / "schema.cypher")


def write_catalog() -> CypherCatalog:
    return load_catalog(REPO_GRAPH / "writes", WriteTemplate, schema=REPO_GRAPH / "schema.cypher")


# ---------------------------------------------------------------------------
# The shipped catalog
# ---------------------------------------------------------------------------


def test_graph_dir_finds_the_repo_catalog() -> None:
    found = graph_dir()
    assert (found / "schema.cypher").is_file()
    assert (found / "queries").is_dir()


def test_node_labels_come_from_the_schema() -> None:
    labels = node_labels(REPO_GRAPH / "schema.cypher")
    # Derived, not hard-coded: the validator's notion of "node" must be the
    # schema's, or it drifts and the check silently stops checking.
    assert labels == {"Document", "Entity", "Chunk", "Community"}


def test_all_four_retrieval_templates_load() -> None:
    catalog = retrieval_catalog()
    assert catalog.names == (
        "chunks_for_entities",
        "expand_context",
        "neighborhood",
        "paths",
    )


def test_all_write_templates_load() -> None:
    catalog = write_catalog()
    assert "merge_entities" in catalog.names
    assert "delete_document" in catalog.names
    assert "gc_orphan_entities" in catalog.names


def test_every_template_is_returned_verbatim() -> None:
    """The catalog hands back file text; nothing reformats or interpolates it."""
    template = retrieval_catalog().get("neighborhood")
    on_disk = (REPO_GRAPH / "queries" / "neighborhood.cypher").read_text(encoding="utf-8")
    assert template.cypher == on_disk


def test_wire_names_resolve_to_the_same_four_templates() -> None:
    catalog = retrieval_catalog()
    for name in ("neighborhood", "paths", "chunks_for_entities", "expand_context"):
        assert catalog.get(name).name.value == name


# ---------------------------------------------------------------------------
# Refusing to serve anything else (§12.3 rule 3)
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "strategy",
    [
        "",
        "DROP TABLE",
        "neighborhood; MATCH (n) DETACH DELETE n",
        "NEIGHBORHOOD",  # case-sensitive: the wire contract is exact
        "merge_entities",  # a WRITE template is not a retrieval strategy
        "__import__",
        "neighborhood ",
    ],
)
def test_unknown_strategies_are_rejected_before_any_cypher_exists(strategy: str) -> None:
    catalog = retrieval_catalog()
    with pytest.raises(CatalogError) as excinfo:
        catalog.get(strategy)
    # The error names the allowed set, so an operator can see the boundary, and
    # echoes the rejected name, which is a debugging aid and not a risk: nothing
    # downstream ever receives it as Cypher. The API test asserts the 400 happens
    # before any statement reaches the store.
    message = str(excinfo.value)
    assert "allowed:" in message
    assert "neighborhood" in message


def test_write_templates_are_not_reachable_from_the_read_catalog() -> None:
    with pytest.raises(CatalogError):
        retrieval_catalog().get("delete_document")


def test_read_templates_are_not_reachable_from_the_write_catalog() -> None:
    with pytest.raises(CatalogError):
        write_catalog().get("neighborhood")


# ---------------------------------------------------------------------------
# Load-time validation
# ---------------------------------------------------------------------------


def _write_catalog_files(tmp_path: Path, files: dict[str, str]) -> Path:
    (tmp_path / "writes").mkdir()
    (tmp_path / "schema.cypher").write_text(
        "CREATE CONSTRAINT x IF NOT EXISTS FOR (n:Chunk) REQUIRE n.id IS UNIQUE;\n",
        encoding="utf-8",
    )
    for name, body in files.items():
        (tmp_path / "writes" / f"{name}.cypher").write_text(body, encoding="utf-8")
    return tmp_path / "writes"


def _complete_write_set(overrides: dict[str, str] | None = None) -> dict[str, str]:
    body = "UNWIND $rows AS r\nMERGE (n:Chunk {id: r.id})\nWHERE n.tenant_id = $tenant_id\n"
    files = {t.value: body for t in WriteTemplate}
    files["delete_document"] = "MATCH (n:Chunk) WHERE n.tenant_id = $tenant_id\nDELETE n\n"
    files["gc_orphan_entities"] = "MATCH (n:Chunk) WHERE n.tenant_id = $tenant_id\nDELETE n\n"
    files.update(overrides or {})
    return files


def test_missing_template_file_is_a_load_error(tmp_path: Path) -> None:
    files = _complete_write_set()
    del files["merge_entities"]
    directory = _write_catalog_files(tmp_path, files)
    with pytest.raises(CatalogError, match="missing cypher template"):
        load_catalog(directory, WriteTemplate, schema=directory.parent / "schema.cypher")


def test_uncatalogued_file_is_a_load_error(tmp_path: Path) -> None:
    files = _complete_write_set({"drop_everything": "MATCH (n) DETACH DELETE n"})
    directory = _write_catalog_files(tmp_path, files)
    with pytest.raises(CatalogError, match="uncatalogued"):
        load_catalog(directory, WriteTemplate, schema=directory.parent / "schema.cypher")


def test_template_without_tenant_id_is_rejected(tmp_path: Path) -> None:
    files = _complete_write_set(
        {"merge_entities": "UNWIND $rows AS r\nMERGE (n:Chunk {id: r.id})\n"}
    )
    directory = _write_catalog_files(tmp_path, files)
    with pytest.raises(CatalogError, match="tenant_id"):
        load_catalog(directory, WriteTemplate, schema=directory.parent / "schema.cypher")


@pytest.mark.parametrize(
    "fragment",
    ['"${tenant}"', "%s", "{}", ".format(", 'x + "y"', '"a" + b'],
)
def test_interpolation_is_rejected(tmp_path: Path, fragment: str) -> None:
    files = _complete_write_set(
        {
            "merge_entities": (
                f"UNWIND $rows AS r\nMERGE (n:Chunk {{id: {fragment}}})\n"
                "WHERE n.tenant_id = $tenant_id\n"
            )
        }
    )
    directory = _write_catalog_files(tmp_path, files)
    with pytest.raises(CatalogError, match="interpolate"):
        load_catalog(directory, WriteTemplate, schema=directory.parent / "schema.cypher")


def test_write_template_must_batch(tmp_path: Path) -> None:
    files = _complete_write_set(
        {"merge_entities": "MERGE (n:Chunk {id: $id}) WHERE n.tenant_id = $tenant_id"}
    )
    directory = _write_catalog_files(tmp_path, files)
    with pytest.raises(CatalogError, match="UNWIND"):
        load_catalog(directory, WriteTemplate, schema=directory.parent / "schema.cypher")


def test_write_template_must_merge_not_create(tmp_path: Path) -> None:
    files = _complete_write_set(
        {
            "merge_entities": (
                "UNWIND $rows AS r\nCREATE (n:Chunk {id: r.id, tenant_id: $tenant_id})\n"
            )
        }
    )
    directory = _write_catalog_files(tmp_path, files)
    with pytest.raises(CatalogError, match="MERGE"):
        load_catalog(directory, WriteTemplate, schema=directory.parent / "schema.cypher")


def test_retrieval_template_must_bound_its_results(tmp_path: Path) -> None:
    (tmp_path / "queries").mkdir()
    (tmp_path / "schema.cypher").write_text(
        "CREATE CONSTRAINT x IF NOT EXISTS FOR (n:Entity) REQUIRE n.id IS UNIQUE;\n",
        encoding="utf-8",
    )
    for name in GraphTemplate:
        body = "MATCH (e:Entity) WHERE e.tenant_id = $tenant_id\nRETURN e.id AS id\n"
        if name is not GraphTemplate.NEIGHBORHOOD:
            body += "LIMIT $limit\n"
        (tmp_path / "queries" / f"{name.value}.cypher").write_text(body, encoding="utf-8")
    with pytest.raises(CatalogError, match="LIMIT"):
        load_catalog(tmp_path / "queries", GraphTemplate, schema=tmp_path / "schema.cypher")


def test_unanchored_node_pattern_is_rejected(tmp_path: Path) -> None:
    """The check the bash lint cannot make: a file that mentions `$tenant_id`
    once but traverses freely from an unconstrained node."""
    (tmp_path / "queries").mkdir()
    (tmp_path / "schema.cypher").write_text(
        "CREATE CONSTRAINT x IF NOT EXISTS FOR (n:Entity) REQUIRE n.id IS UNIQUE;\n"
        "CREATE CONSTRAINT y IF NOT EXISTS FOR (n:Chunk) REQUIRE n.id IS UNIQUE;\n",
        encoding="utf-8",
    )
    leaking = (
        "MATCH (e:Entity) WHERE e.tenant_id = $tenant_id\n"
        # `other` is bound but never constrained: a cross-tenant read.
        "MATCH (e)-[:RELATES*1..2]-(other:Entity)\n"
        "MATCH (c:Chunk)-[:MENTIONS]->(other) WHERE c.tenant_id = $tenant_id\n"
        "RETURN c.id AS id, 1.0 AS score, [] AS evidence\n"
        "LIMIT $limit\n"
    )
    for name in GraphTemplate:
        body = (
            leaking
            if name is GraphTemplate.NEIGHBORHOOD
            else (
                "MATCH (e:Entity) WHERE e.tenant_id = $tenant_id\n"
                "RETURN e.id AS id, 1.0 AS score, [] AS evidence\nLIMIT $limit\n"
            )
        )
        (tmp_path / "queries" / f"{name.value}.cypher").write_text(body, encoding="utf-8")
    with pytest.raises(CatalogError, match="other"):
        load_catalog(tmp_path / "queries", GraphTemplate, schema=tmp_path / "schema.cypher")


def test_whole_path_predicate_satisfies_the_anchor(tmp_path: Path) -> None:
    """`paths` constrains interior nodes through nodes(p), which must count."""
    catalog = retrieval_catalog()
    template = catalog.get("paths")
    assert "ALL (node IN nodes(p) WHERE node.tenant_id = $tenant_id)" in template.cypher


# ---------------------------------------------------------------------------
# The shipped templates, semantically
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("name", [t.value for t in GraphTemplate])
def test_every_retrieval_template_returns_ids_scores_and_evidence(name: str) -> None:
    """The api-side client maps `id`/`score`/`evidence`; a template that returns
    anything else would silently produce an empty channel."""
    cypher = retrieval_catalog().get(name).cypher
    assert "AS id" in cypher
    assert "AS score" in cypher
    assert "AS evidence" in cypher


@pytest.mark.parametrize("name", [t.value for t in GraphTemplate])
def test_no_retrieval_template_can_return_chunk_text(name: str) -> None:
    """§4.4 rule 5: ids and scores only. Neo4j does not even store the text, so
    a template that tried would have to select a property that does not exist —
    this asserts nobody added one."""
    body = executable(retrieval_catalog().get(name).cypher)
    for forbidden in ("text", "content", "snippet", "body", "markdown"):
        assert forbidden not in body, f"{name} selects {forbidden!r}"


@pytest.mark.parametrize("name", [t.value for t in GraphTemplate])
def test_templates_take_exactly_the_contract_parameters(name: str) -> None:
    """The wire contract is tenant_id/entity_ids/hops/limit. A template reading a
    parameter the api never sends would fail at runtime, not at review."""
    import re

    cypher = retrieval_catalog().get(name).cypher
    used = set(re.findall(r"\$(\w+)", cypher))
    assert used <= {"tenant_id", "entity_ids", "hops", "limit"}, used
    assert "tenant_id" in used


def test_every_write_template_is_parameterized_by_tenant() -> None:
    for name in write_catalog().names:
        assert "$tenant_id" in write_catalog().get(name).cypher


def test_delete_document_reports_what_it_removed() -> None:
    """The caller scopes GC to the entities a delete touched, so the template has
    to return them — otherwise GC would have to sweep the whole tenant."""
    cypher = write_catalog().get("delete_document").cypher
    assert "touched_entities" in cypher
    assert "chunks_deleted" in cypher


def test_writers_never_touch_a_text_property() -> None:
    """Neo4j stores structure only; text lives in Neon (§4.4 rule 5)."""
    for name in write_catalog().names:
        body = executable(write_catalog().get(name).cypher)
        for forbidden in ("text", "content", "snippet", "body", "markdown"):
            assert forbidden not in body, f"{name} writes {forbidden!r}"
