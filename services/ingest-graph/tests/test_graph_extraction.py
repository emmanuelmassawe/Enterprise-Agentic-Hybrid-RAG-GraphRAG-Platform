# pyright: basic
"""Extraction, resolution and rebuild (agent.md §7.2 stages 7-9, §4.4 rule 1).

The through-line of these tests is that the graph must be reproducible from the
artifact alone: same text in, same ids out, and no model call on the replay path.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest
from fakes import FakeGraphStore, FakeObjectStore

from ingest_graph.domain.ports import RebuildTarget
from ingest_graph.domain.pricing import PriceBook
from ingest_graph.graph.catalog import WriteTemplate, load_catalog
from ingest_graph.graph.extraction import (
    ExtractionSettings,
    GenerationResult,
    batch_chunks,
    batch_count,
    batch_prompt,
    extract_document,
    response_schema,
    usage_for_extraction,
)
from ingest_graph.graph.ids import entity_id, normalize_name, relation_id
from ingest_graph.graph.models import (
    ChunkExtraction,
    DocumentExtraction,
    EntityMention,
    ExtractionArtifactError,
    MergeDecision,
    RelationMention,
    parse_extraction_lines,
)
from ingest_graph.graph.ontology import (
    BASE_ENTITY_TYPES,
    BASE_PREDICATES,
    Ontology,
    normalize_entity_type,
    ontology_from_settings,
)
from ingest_graph.graph.rebuild import (
    RebuildError,
    apply_canonical,
    extraction_key,
    load_artifact,
    rebuild_document,
    rebuild_documents,
    replay_merges,
    verify_identity,
)
from ingest_graph.graph.resolution import (
    Candidate,
    ResolutionOutcome,
    ResolutionSettings,
    alias_merges,
    apply_merges,
    cosine,
    recompute_ids,
    resolve,
    similarity_pairs,
)

REPO_GRAPH = Path(__file__).resolve().parents[3] / "graph"
ARTIFACT_CT = "application/x-ndjson"


TENANT = "11111111-2222-4333-8444-555555555555"
DOCUMENT = "aaaaaaaa-0000-4000-8000-000000000001"
VERSION_ID = "aaaaaaaa-0000-4000-8000-0000000000a1"


async def put_artifact(
    objects: FakeObjectStore, extraction: DocumentExtraction, doc: str, ver: int
) -> None:
    await objects.put(
        extraction_key(TENANT, doc, ver), extraction.to_json_lines().encode(), ARTIFACT_CT
    )


def writes():
    return load_catalog(REPO_GRAPH / "writes", WriteTemplate, schema=REPO_GRAPH / "schema.cypher")


class FakeGenerator:
    """Records every call and replays canned payloads, one per batch."""

    def __init__(self, payloads: list[dict[str, Any]]) -> None:
        self.payloads = payloads
        self.calls: list[dict[str, Any]] = []

    async def generate_json(
        self,
        *,
        instructions: str,
        text: str,
        schema: dict[str, Any],
        temperature: float = 0.0,
        cache_key: str | None = None,
    ) -> GenerationResult:
        self.calls.append(
            {
                "instructions": instructions,
                "text": text,
                "schema": schema,
                "temperature": temperature,
                "cache_key": cache_key,
            }
        )
        index = len(self.calls) - 1
        payload = self.payloads[index] if index < len(self.payloads) else {"chunks": []}
        return GenerationResult(
            payload=payload,
            provider="google",
            model="gemini-test",
            input_tokens=100 + index,
            output_tokens=20,
        )


def mention(name: str, entity_type: str = "Concept", confidence: float = 0.9, aliases=()):
    """Build a mention the way `extract_document` would: aliases arrive folded.

    Folding them here rather than passing raw strings keeps these tests faithful to
    the artifact, whose alias lists are all normalized (§8.1 matches on them).
    """
    name_norm = normalize_name(name)
    return EntityMention(
        id=entity_id(TENANT, entity_type, name_norm),
        type=entity_type,
        name=name,
        name_norm=name_norm,
        confidence=confidence,
        aliases=tuple(normalize_name(alias) for alias in aliases if normalize_name(alias)),
    )


# ---------------------------------------------------------------------------
# Ontology
# ---------------------------------------------------------------------------


def test_base_ontology_matches_the_spec() -> None:
    """§7.2 names the eight base types explicitly."""
    assert BASE_ENTITY_TYPES == (
        "Person",
        "Organization",
        "Location",
        "Product",
        "Concept",
        "Event",
        "Policy",
        "Regulation",
    )
    assert "employed_by" in BASE_PREDICATES


def test_a_tenant_override_extends_but_never_shrinks_the_base() -> None:
    """§4.4 rule 1: a tenant that could remove `Person` would lose entities its
    own documents contain, and the projection would no longer match the artifact."""
    ontology = ontology_from_settings(
        {"graph": {"entityTypes": ["Contract"], "predicates": ["governs"]}}
    )
    assert "Contract" in ontology.entity_types
    assert set(BASE_ENTITY_TYPES) <= set(ontology.entity_types)
    assert "governs" in ontology.predicates
    assert set(BASE_PREDICATES) <= set(ontology.predicates)


def test_malformed_override_entries_are_dropped_not_fatal() -> None:
    """Settings are tenant-editable data; one bad string must not stop ingestion."""
    ontology = ontology_from_settings(
        {"graph": {"entityTypes": ["", "lowercase", 42, None, "Valid"], "predicates": ["OK Pred"]}}
    )
    assert "Valid" in ontology.entity_types
    assert "lowercase" not in ontology.entity_types
    assert "" not in ontology.entity_types
    # A predicate is folded to snake_case rather than rejected for its spacing.
    assert "ok_pred" in ontology.predicates


def test_override_size_is_capped() -> None:
    ontology = ontology_from_settings({"graph": {"entityTypes": [f"Type{i}" for i in range(200)]}})
    assert len(ontology.entity_types) == len(BASE_ENTITY_TYPES) + 32


def test_type_matching_is_exact_or_case_only() -> None:
    ontology = Ontology()
    assert normalize_entity_type("Person", ontology) == "Person"
    assert normalize_entity_type("person", ontology) == "Person"
    # Nothing fuzzier: guessing `Product` for `Concept` would file an entity where
    # no query will ever look for it.
    assert normalize_entity_type("Products", ontology) == ""
    assert normalize_entity_type("", ontology) == ""


def test_prompt_block_carries_the_tenant_vocabulary() -> None:
    """An override must actually reach the model, not just be validated."""
    ontology = ontology_from_settings({"graph": {"entityTypes": ["Contract"]}})
    block = ontology.as_prompt_block()
    assert "Contract" in block
    assert "Person" in block


def test_schema_enums_constrain_generation() -> None:
    """§7.2: schema-constrained. The vocabulary is an enum, not a suggestion."""
    schema = response_schema(Ontology())
    entity = schema["properties"]["chunks"]["items"]["properties"]["entities"]["items"]
    assert entity["properties"]["type"]["enum"] == list(BASE_ENTITY_TYPES)
    relation = schema["properties"]["chunks"]["items"]["properties"]["relations"]["items"]
    assert relation["properties"]["predicate"]["enum"] == list(BASE_PREDICATES)


# ---------------------------------------------------------------------------
# Extraction
# ---------------------------------------------------------------------------


def test_batching_is_consecutive_and_complete() -> None:
    chunks = [(f"c{i}", i, f"text {i}") for i in range(10)]
    batches = batch_chunks(chunks, ExtractionSettings(batch_size=4))
    assert [len(b) for b in batches] == [4, 4, 2]
    assert [c[0] for batch in batches for c in batch] == [f"c{i}" for i in range(10)]
    assert batch_count(10, ExtractionSettings(batch_size=4)) == 3
    assert batch_count(0, ExtractionSettings(batch_size=4)) == 0


def test_batch_prompt_carries_the_chunk_ids() -> None:
    prompt = batch_prompt([("c1", 0, "first"), ("c2", 1, "second")])
    assert "=== CHUNK c1 (ordinal 0) ===" in prompt
    assert "first" in prompt and "second" in prompt


async def test_extraction_produces_deterministic_ids() -> None:
    """The model never invents an id (§6.2), so a re-run lands on the same nodes."""
    generator = FakeGenerator(
        [
            {
                "chunks": [
                    {
                        "chunkId": "c1",
                        "entities": [
                            {"name": "ACME Corp", "type": "Organization", "confidence": 0.95}
                        ],
                        "relations": [],
                    }
                ]
            }
        ]
    )
    outcome = await extract_document(
        generator,
        [("c1", 0, "ACME Corp issued a refund")],
        ontology=Ontology(),
        settings=ExtractionSettings(),
        tenant_id=TENANT,
        extracted_at="2026-11-29T00:00:00Z",
    )
    entity = outcome.chunks[0].entities[0]
    assert entity.id == entity_id(TENANT, "Organization", "acme corp")
    # Canonical name keeps the model's wording; only the KEY is folded.
    assert entity.name == "ACME Corp"
    assert entity.name_norm == "acme corp"


async def test_extraction_is_temperature_zero_and_schema_constrained() -> None:
    generator = FakeGenerator([{"chunks": []}])
    await extract_document(
        generator,
        [("c1", 0, "text")],
        ontology=Ontology(),
        settings=ExtractionSettings(),
        tenant_id=TENANT,
        extracted_at="",
    )
    call = generator.calls[0]
    # Temperature 0 because rebuild replays this artifact: a stochastic extraction
    # would make two runs of one document produce different graphs (§4.4 rule 1).
    assert call["temperature"] == 0.0
    assert call["schema"]["properties"]["chunks"]["items"]["properties"]["entities"]
    assert "Person" in call["instructions"]


async def test_off_ontology_types_are_dropped_and_counted() -> None:
    generator = FakeGenerator(
        [
            {
                "chunks": [
                    {
                        "chunkId": "c1",
                        "entities": [
                            {"name": "A wizard", "type": "Wizard", "confidence": 0.9},
                            {"name": "ACME", "type": "Organization", "confidence": 0.9},
                        ],
                        "relations": [],
                    }
                ]
            }
        ]
    )
    outcome = await extract_document(
        generator,
        [("c1", 0, "text")],
        ontology=Ontology(),
        settings=ExtractionSettings(),
        tenant_id=TENANT,
        extracted_at="",
    )
    chunk = outcome.chunks[0]
    assert [e.name for e in chunk.entities] == ["ACME"]
    assert chunk.dropped_off_ontology == 1
    assert outcome.dropped_off_ontology == 1


async def test_unknown_predicates_are_dropped_and_counted() -> None:
    generator = FakeGenerator(
        [
            {
                "chunks": [
                    {
                        "chunkId": "c1",
                        "entities": [
                            {"name": "ACME", "type": "Organization"},
                            {"name": "Refund policy", "type": "Policy"},
                        ],
                        "relations": [
                            {
                                "subject": "ACME",
                                "predicate": "vibes_with",
                                "object": "Refund policy",
                            },
                            {
                                "subject": "ACME",
                                "predicate": "produces",
                                "object": "Refund policy",
                                "confidence": 0.8,
                            },
                        ],
                    }
                ]
            }
        ]
    )
    outcome = await extract_document(
        generator,
        [("c1", 0, "text")],
        ontology=Ontology(),
        settings=ExtractionSettings(),
        tenant_id=TENANT,
        extracted_at="",
    )
    chunk = outcome.chunks[0]
    assert len(chunk.relations) == 1
    assert chunk.relations[0].predicate == "produces"
    assert chunk.dropped_unknown_predicate >= 1


async def test_a_relation_to_an_unmentioned_entity_is_dropped() -> None:
    """merge_relates MATCHes both endpoints, so such a row would vanish server-side
    with no error anywhere. Counting it here makes the gap visible (§15.5)."""
    generator = FakeGenerator(
        [
            {
                "chunks": [
                    {
                        "chunkId": "c1",
                        "entities": [{"name": "ACME", "type": "Organization"}],
                        "relations": [
                            {"subject": "ACME", "predicate": "produces", "object": "Nobody"}
                        ],
                    }
                ]
            }
        ]
    )
    outcome = await extract_document(
        generator,
        [("c1", 0, "text")],
        ontology=Ontology(),
        settings=ExtractionSettings(),
        tenant_id=TENANT,
        extracted_at="",
    )
    assert outcome.chunks[0].relations == ()
    assert outcome.chunks[0].dropped_unknown_predicate == 1


async def test_a_relation_may_name_an_entity_by_its_alias() -> None:
    generator = FakeGenerator(
        [
            {
                "chunks": [
                    {
                        "chunkId": "c1",
                        "entities": [
                            {"name": "ACME Corp", "type": "Organization", "aliases": ["ACME"]},
                            {"name": "Refund policy", "type": "Policy"},
                        ],
                        "relations": [
                            {"subject": "ACME", "predicate": "produces", "object": "Refund policy"}
                        ],
                    }
                ]
            }
        ]
    )
    outcome = await extract_document(
        generator,
        [("c1", 0, "text")],
        ontology=Ontology(),
        settings=ExtractionSettings(),
        tenant_id=TENANT,
        extracted_at="",
    )
    relation = outcome.chunks[0].relations[0]
    assert relation.subject_id == entity_id(TENANT, "Organization", "acme corp")
    # The edge id includes the chunk: §6.2 stores one RELATES per supporting chunk.
    assert relation.id == relation_id(
        TENANT, relation.subject_id, "produces", relation.object_id, "c1"
    )


async def test_self_relations_are_dropped() -> None:
    generator = FakeGenerator(
        [
            {
                "chunks": [
                    {
                        "chunkId": "c1",
                        "entities": [{"name": "ACME", "type": "Organization"}],
                        "relations": [
                            {"subject": "ACME", "predicate": "part_of", "object": "ACME"}
                        ],
                    }
                ]
            }
        ]
    )
    outcome = await extract_document(
        generator,
        [("c1", 0, "text")],
        ontology=Ontology(),
        settings=ExtractionSettings(),
        tenant_id=TENANT,
        extracted_at="",
    )
    assert outcome.chunks[0].relations == ()


@pytest.mark.parametrize(
    ("confidence", "expected"),
    [(0.5, 0.5), (1.7, 1.0), (-0.4, 0.0), (None, 1.0), ("0.8", 0.8)],
)
async def test_confidence_is_clamped_and_a_missing_one_is_not_penalized(
    confidence: Any, expected: float
) -> None:
    entity: dict[str, Any] = {"name": "ACME", "type": "Organization"}
    if confidence is not None:
        entity["confidence"] = confidence
    generator = FakeGenerator(
        [{"chunks": [{"chunkId": "c1", "entities": [entity], "relations": []}]}]
    )
    outcome = await extract_document(
        generator,
        [("c1", 0, "text")],
        ontology=Ontology(),
        settings=ExtractionSettings(min_confidence=0.0),
        tenant_id=TENANT,
        extracted_at="",
    )
    assert outcome.chunks[0].entities[0].confidence == expected


async def test_a_mention_below_the_confidence_floor_is_dropped() -> None:
    generator = FakeGenerator(
        [
            {
                "chunks": [
                    {
                        "chunkId": "c1",
                        "entities": [
                            {"name": "Maybe", "type": "Concept", "confidence": 0.1},
                            {"name": "Certain", "type": "Concept", "confidence": 0.9},
                        ],
                        "relations": [],
                    }
                ]
            }
        ]
    )
    outcome = await extract_document(
        generator,
        [("c1", 0, "text")],
        ontology=Ontology(),
        settings=ExtractionSettings(min_confidence=0.35),
        tenant_id=TENANT,
        extracted_at="",
    )
    assert [e.name for e in outcome.chunks[0].entities] == ["Certain"]


async def test_caps_bound_a_runaway_generation() -> None:
    """§20.2: an uncapped list is how one bad generation becomes a runaway graph."""
    entities = [{"name": f"Entity {i}", "type": "Concept", "confidence": 0.9} for i in range(60)]
    relations = [
        {"subject": f"Entity {i}", "predicate": "references", "object": f"Entity {i + 1}"}
        for i in range(59)
    ]
    generator = FakeGenerator(
        [{"chunks": [{"chunkId": "c1", "entities": entities, "relations": relations}]}]
    )
    outcome = await extract_document(
        generator,
        [("c1", 0, "text")],
        ontology=Ontology(),
        settings=ExtractionSettings(max_entities_per_chunk=5, max_relations_per_chunk=4),
        tenant_id=TENANT,
        extracted_at="",
    )
    assert len(outcome.chunks[0].entities) == 5
    assert len(outcome.chunks[0].relations) == 4


async def test_a_chunk_the_model_ignored_yields_an_empty_extraction_not_an_error() -> None:
    """Returning fewer chunks than were sent would make a document's graph look
    complete while missing pieces (§17 rule 5)."""
    generator = FakeGenerator([{"chunks": [{"chunkId": "c1", "entities": [], "relations": []}]}])
    outcome = await extract_document(
        generator,
        [("c1", 0, "one"), ("c2", 1, "two")],
        ontology=Ontology(),
        settings=ExtractionSettings(batch_size=8),
        tenant_id=TENANT,
        extracted_at="",
    )
    assert [c.chunk_id for c in outcome.chunks] == ["c1", "c2"]
    assert outcome.chunks[1].entities == ()


async def test_a_duplicate_chunk_id_keeps_the_first_answer() -> None:
    """Deterministic across runs, which "last wins" would not be."""
    generator = FakeGenerator(
        [
            {
                "chunks": [
                    {
                        "chunkId": "c1",
                        "entities": [{"name": "First", "type": "Concept"}],
                        "relations": [],
                    },
                    {
                        "chunkId": "c1",
                        "entities": [{"name": "Second", "type": "Concept"}],
                        "relations": [],
                    },
                ]
            }
        ]
    )
    outcome = await extract_document(
        generator,
        [("c1", 0, "text")],
        ontology=Ontology(),
        settings=ExtractionSettings(),
        tenant_id=TENANT,
        extracted_at="",
    )
    assert [e.name for e in outcome.chunks[0].entities] == ["First"]


async def test_every_generation_is_metered_even_when_its_output_was_rejected() -> None:
    """§14.3: the tokens were bought either way."""
    generator = FakeGenerator(
        [
            {
                "chunks": [
                    {
                        "chunkId": "c1",
                        "entities": [{"name": "X", "type": "Wizard"}],
                        "relations": [],
                    }
                ]
            },
            {"chunks": []},
        ]
    )
    outcome = await extract_document(
        generator,
        [(f"c{i}", i, "text") for i in range(2)],
        ontology=Ontology(),
        settings=ExtractionSettings(batch_size=1),
        tenant_id=TENANT,
        extracted_at="",
    )
    assert outcome.llm_calls() == 2
    assert outcome.entity_count == 0  # both rejected, both still paid for

    prices = PriceBook.from_document(
        {
            "reviewedAt": "2026-11-29",
            "prices": [
                {
                    "provider": "google",
                    "model": "gemini-test",
                    "unit": "input_tokens",
                    "microUsdPerUnit": 0.3,
                }
            ],
        }
    )
    events = usage_for_extraction(
        outcome,
        job_id="job-1",
        attempt=0,
        request_id="req-1",
        ts="2026-11-29T00:00:00Z",
        price_book=prices,
    )
    assert len(events) == 2
    # Deterministic ids: a redelivered job cannot double-count spend (§4.6).
    assert events[0].event_id == "ue_job-1_extract_0_0"
    assert events[1].event_id == "ue_job-1_extract_0_1"
    assert events[0].input_tokens == 100
    assert events[0].cost_micro_usd == 30
    assert events[0].meta["stage"] == "extract"


# ---------------------------------------------------------------------------
# Resolution (§7.2 stage 8)
# ---------------------------------------------------------------------------


def test_cosine_handles_the_degenerate_cases() -> None:
    assert cosine([1.0, 0.0], [1.0, 0.0]) == pytest.approx(1.0)
    assert cosine([1.0, 0.0], [0.0, 1.0]) == pytest.approx(0.0)
    assert cosine([], []) == 0.0
    assert cosine([1.0], [1.0, 2.0]) == 0.0
    assert cosine([float("nan"), 1.0], [1.0, 1.0]) == 0.0
    assert cosine([0.0, 0.0], [1.0, 1.0]) == 0.0


def test_thresholds_must_be_ordered() -> None:
    with pytest.raises(ValueError):
        ResolutionSettings(similarity_threshold=0.5, adjudicate_floor=0.9)
    with pytest.raises(ValueError):
        ResolutionSettings(similarity_threshold=1.5)
    with pytest.raises(ValueError):
        ResolutionSettings(adjudication_budget=-1)


def test_exact_duplicates_need_no_merge_decision() -> None:
    """Tier 1 is free: identity IS the normalized key, so two mentions of
    "ACME Corp" and "acme  corp" are already the same node."""
    a = mention("ACME Corp", "Organization")
    b = mention("acme   corp", "Organization")
    assert a.id == b.id
    assert alias_merges([Candidate(a), Candidate(b)]) == []


def test_alias_merges_stay_inside_a_type() -> None:
    """ "ACME" as an alias of Organization:ACME Corp says nothing about
    Product:ACME, and merging across types would misfile chunks."""
    org = mention("ACME Corp", "Organization", aliases=("acme",))
    org_alias = mention("ACME", "Organization")
    product = mention("ACME", "Product")

    decisions = alias_merges([Candidate(org), Candidate(org_alias), Candidate(product)])
    pairs = {(d.from_id, d.to_id) for d in decisions}
    assert (org_alias.id, org.id) in pairs
    assert product.id not in {f for f, _ in pairs}


async def test_a_pair_above_the_threshold_merges_without_a_model_call() -> None:
    calls: list[tuple[str, str]] = []

    async def adjudicator(a, b) -> bool:
        calls.append((a.name, b.name))
        return False

    left = Candidate(mention("ACME Corp", "Organization"), embedding=[1.0, 0.0])
    right = Candidate(mention("ACME Corporation", "Organization"), embedding=[0.99, 0.14])
    outcome = await resolve(
        [left, right],
        settings=ResolutionSettings(similarity_threshold=0.93, adjudicate_floor=0.5),
        adjudicator=adjudicator,
    )
    assert len(outcome.merges) == 1
    assert outcome.merges[0].reason == "embedding"
    assert calls == []  # tier 3 accepted it outright
    assert outcome.adjudications == 0


async def test_a_borderline_pair_is_adjudicated() -> None:
    async def yes(a, b) -> bool:
        return True

    left = Candidate(mention("ACME Corp", "Organization"), embedding=[1.0, 0.0])
    right = Candidate(mention("Acme Holdings", "Organization"), embedding=[0.92, 0.39])
    outcome = await resolve(
        [left, right],
        settings=ResolutionSettings(similarity_threshold=0.95, adjudicate_floor=0.85),
        adjudicator=yes,
    )
    assert outcome.adjudications == 1
    assert [m.reason for m in outcome.merges] == ["adjudicated"]


async def test_an_adjudicated_no_records_nothing() -> None:
    """Keeping two entities separate is the default state; writing a decision for
    it would bloat the artifact with non-events."""

    async def no(a, b) -> bool:
        return False

    left = Candidate(mention("ACME Corp", "Organization"), embedding=[1.0, 0.0])
    right = Candidate(mention("Acme Holdings", "Organization"), embedding=[0.92, 0.39])
    outcome = await resolve(
        [left, right],
        settings=ResolutionSettings(similarity_threshold=0.95, adjudicate_floor=0.85),
        adjudicator=no,
    )
    assert outcome.adjudications == 1
    assert outcome.merges == ()


async def test_the_budget_is_capped_and_the_remainder_under_merges() -> None:
    """§7.2: prefer under-merging. When the budget runs out the answer is "keep
    separate", never "merge anyway"."""
    adjudicated: list[int] = []

    async def always_yes(a, b) -> bool:
        adjudicated.append(1)
        return True

    candidates = [
        Candidate(mention(f"ACME Variant {i}", "Organization"), embedding=[1.0, 0.05 * i])
        for i in range(6)
    ]
    outcome = await resolve(
        candidates,
        settings=ResolutionSettings(
            similarity_threshold=0.999, adjudicate_floor=0.5, adjudication_budget=2
        ),
        adjudicator=always_yes,
    )
    assert outcome.adjudications == 2
    assert len(adjudicated) == 2
    # The pairs that never got asked are reported, not silently dropped.
    assert outcome.deferred > 0


async def test_without_an_adjudicator_the_borderline_band_stays_separate() -> None:
    """This is what makes `resolve` usable on the rebuild path, where no model
    exists at all."""
    left = Candidate(mention("ACME Corp", "Organization"), embedding=[1.0, 0.0])
    right = Candidate(mention("Acme Holdings", "Organization"), embedding=[0.92, 0.39])
    outcome = await resolve(
        [left, right],
        settings=ResolutionSettings(similarity_threshold=0.95, adjudicate_floor=0.85),
    )
    assert outcome.merges == ()
    assert outcome.adjudications == 0
    assert outcome.deferred == 1


def test_entities_without_embeddings_never_reach_tier_three() -> None:
    left = Candidate(mention("ACME Corp", "Organization"))
    right = Candidate(mention("Acme Holdings", "Organization"))
    assert similarity_pairs([left, right], ResolutionSettings(adjudicate_floor=0.0)) == []


def test_pairs_are_blocked_by_type() -> None:
    """§7.2: similarity is compared WITHIN a type. Comparing across types is both
    wasteful and wrong — a Person and a Product are never the same entity."""
    person = Candidate(mention("ACME", "Person"), embedding=[1.0, 0.0])
    product = Candidate(mention("ACME", "Product"), embedding=[1.0, 0.0])
    pairs = similarity_pairs([person, product], ResolutionSettings(adjudicate_floor=0.5))
    assert pairs == []


def test_canonical_of_walks_a_chain() -> None:
    """A merge recorded as a->b and a later one as b->c must resolve a to c; a
    flattened map built at insert time would leave `a` pointing at a dead id."""
    merges = [
        MergeDecision(from_id="a", to_id="b", reason="alias"),
        MergeDecision(from_id="b", to_id="c", reason="embedding"),
    ]
    outcome = ResolutionOutcome(
        merges=tuple(merges), canonical={m.from_id: m.to_id for m in merges}
    )
    assert outcome.canonical_of("a") == "c"
    assert outcome.canonical_of("zzz") == "zzz"


# ---------------------------------------------------------------------------
# The artifact: extraction.jsonl
# ---------------------------------------------------------------------------


def sample_extraction() -> DocumentExtraction:
    acme = mention("ACME Corp", "Organization", aliases=("ACME",))
    refund = mention("Refund policy", "Policy")
    relation = RelationMention(
        id=relation_id(TENANT, acme.id, "produces", refund.id, "c1"),
        subject_id=acme.id,
        predicate="produces",
        object_id=refund.id,
        chunk_id="c1",
        confidence=0.8,
    )
    return DocumentExtraction(
        tenant_id=TENANT,
        document_id=DOCUMENT,
        version=3,
        chunks=(
            ChunkExtraction(
                chunk_id="c1",
                ordinal=0,
                entities=(acme, refund),
                relations=(relation,),
                merges=(MergeDecision(from_id="x", to_id=acme.id, reason="embedding", score=0.97),),
                model="gemini-test",
                extracted_at="2026-11-29T00:00:00Z",
                dropped_off_ontology=2,
            ),
            ChunkExtraction(chunk_id="c2", ordinal=1, entities=(acme,)),
        ),
    )


def test_artifact_round_trips() -> None:
    original = sample_extraction()
    text = original.to_json_lines()
    parsed = parse_extraction_lines(text, tenant_id=TENANT, document_id=DOCUMENT, version=3)
    assert len(parsed.chunks) == 2
    assert parsed.chunks[0].entities[0].id == original.chunks[0].entities[0].id
    assert parsed.chunks[0].entities[0].aliases == ("acme",)
    assert parsed.chunks[0].relations[0].predicate == "produces"
    assert parsed.chunks[0].merges[0].reason == "embedding"
    assert parsed.chunks[0].dropped_off_ontology == 2
    assert parsed.entity_count == 3
    assert parsed.relation_count == 1


def test_artifact_serialization_is_byte_stable() -> None:
    """A rebuild writes identical bytes, so an R2 comparison can detect a REAL
    change rather than a key-order change (§4.4)."""
    extraction = sample_extraction()
    assert extraction.to_json_lines() == extraction.to_json_lines()
    assert extraction.to_json_lines().endswith("\n")
    # One JSON object per line, as the .jsonl name promises.
    assert len(extraction.to_json_lines().strip().split("\n")) == 2


def test_a_malformed_artifact_is_refused_with_line_numbers_and_no_content() -> None:
    text = '{"v": 1, "chunkId": "c1", "ordinal": 0}\nnot json at all\n{"v": 1}\n'
    with pytest.raises(ExtractionArtifactError) as excinfo:
        parse_extraction_lines(text, tenant_id=TENANT, document_id=DOCUMENT, version=1)
    message = str(excinfo.value)
    assert "line 2" in message
    assert "line 3" in message
    # §12.4: the reason is reported, never the offending content.
    assert "not json at all" not in message


def test_an_unknown_artifact_version_is_refused() -> None:
    """Silently misreading an old artifact would write a graph that looks fine and
    answers wrongly (§17 rule 5)."""
    text = '{"v": 99, "chunkId": "c1", "ordinal": 0}\n'
    with pytest.raises(ExtractionArtifactError, match="unsupported extraction version"):
        parse_extraction_lines(text, tenant_id=TENANT, document_id=DOCUMENT, version=1)


def test_blank_lines_are_tolerated() -> None:
    text = sample_extraction().to_json_lines() + "\n\n"
    parsed = parse_extraction_lines(text, tenant_id=TENANT, document_id=DOCUMENT, version=3)
    assert len(parsed.chunks) == 2


def test_the_artifact_key_is_the_specified_r2_path() -> None:
    assert extraction_key(TENANT, DOCUMENT, 3) == (
        f"tenants/{TENANT}/documents/{DOCUMENT}/v3/extraction.jsonl"
    )


# ---------------------------------------------------------------------------
# Rebuild (§4.4 rule 1: zero LLM calls)
# ---------------------------------------------------------------------------


async def test_rebuild_replays_the_artifact_into_the_same_graph() -> None:
    objects = FakeObjectStore()
    extraction = sample_extraction()
    await put_artifact(objects, extraction, DOCUMENT, 3)

    store = FakeGraphStore()
    result = await rebuild_document(
        objects,
        store,
        writes(),
        tenant_id=TENANT,
        document_id=DOCUMENT,
        version=3,
        version_id=VERSION_ID,
        title="Refund policy",
    )

    assert result.as_dict()["llmCalls"] == 0
    assert result.chunks == 2
    assert result.entities == 2  # one entity is shared by both chunks
    assert result.merges_replayed == 1
    assert store.calls, "expected writes"


async def test_rebuild_is_idempotent() -> None:
    """MERGE on deterministic ids means a second rebuild writes the same graph."""
    objects = FakeObjectStore()
    extraction = sample_extraction()
    await put_artifact(objects, extraction, DOCUMENT, 3)

    first = FakeGraphStore()
    second = FakeGraphStore()
    for store in (first, second):
        await rebuild_document(
            objects,
            store,
            writes(),
            tenant_id=TENANT,
            document_id=DOCUMENT,
            version=3,
            version_id=VERSION_ID,
        )

    assert first.statements == second.statements
    assert [p for _c, p in first.calls] == [p for _c, p in second.calls]


async def test_rebuild_needs_no_generator_and_no_embedder() -> None:
    """The signature is the proof: there is no model to call. This test pins that
    the module does not import one either."""
    import inspect

    import ingest_graph.graph.rebuild as rebuild_module

    for name in ("rebuild_document", "rebuild_documents"):
        signature = inspect.signature(getattr(rebuild_module, name))
        for banned in ("generator", "embedder", "prices", "adjudicator"):
            assert banned not in signature.parameters, f"{name} can call a model via {banned}"
    # And nothing in the module reaches the extraction call path at import time.
    source = Path(rebuild_module.__file__).read_text(encoding="utf-8")
    assert "graph.extraction import" not in source
    assert "extract_document" not in source


async def test_recorded_merges_are_replayed_without_recomputing_them() -> None:
    acme = mention("ACME Corp", "Organization")
    duplicate = mention("Acme Corporation", "Organization")
    extraction = DocumentExtraction(
        tenant_id=TENANT,
        document_id=DOCUMENT,
        version=1,
        chunks=(
            ChunkExtraction(
                chunk_id="c1",
                ordinal=0,
                entities=(acme, duplicate),
                relations=(
                    RelationMention(
                        id="rel-1",
                        subject_id=duplicate.id,
                        predicate="produces",
                        object_id=acme.id,
                        chunk_id="c1",
                    ),
                ),
                merges=(
                    MergeDecision(
                        from_id=duplicate.id, to_id=acme.id, reason="embedding", score=0.97
                    ),
                ),
            ),
        ),
    )
    canonical = replay_merges(extraction)
    assert canonical == {duplicate.id: acme.id}

    resolved = apply_canonical(extraction, canonical)
    chunk = resolved.chunks[0]
    assert [e.id for e in chunk.entities] == [acme.id]
    # The survivor keeps the loser's surface form as an alias, so §8.1's entity
    # linking can still match the name the document actually used.
    assert "acme corporation" in chunk.entities[0].aliases
    # The relation collapsed onto a self-loop and was dropped: it was a fact about
    # two entities and is now a fact about one, which says nothing.
    assert chunk.relations == ()


async def test_identity_drift_is_refused() -> None:
    """A recorded id that no longer equals uuid5(tenant, type, name_norm) means the
    normalization rules changed; replaying would fork those entities."""
    tampered = ChunkExtraction(
        chunk_id="c1",
        ordinal=0,
        entities=(
            EntityMention(
                id="not-the-right-id",
                type="Organization",
                name="ACME Corp",
                name_norm="acme corp",
            ),
        ),
    )
    extraction = DocumentExtraction(
        tenant_id=TENANT, document_id=DOCUMENT, version=1, chunks=(tampered,)
    )
    with pytest.raises(RebuildError) as excinfo:
        verify_identity(extraction)
    message = str(excinfo.value)
    assert "1 of 1" in message
    # The reason is reported; the entity name (document text) is not (§12.4).
    assert "ACME" not in message


async def test_a_missing_or_empty_artifact_is_an_error() -> None:
    objects = FakeObjectStore()
    with pytest.raises(RebuildError, match="not readable"):
        await load_artifact(objects, tenant_id=TENANT, document_id=DOCUMENT, version=1)

    await objects.put(extraction_key(TENANT, DOCUMENT, 1), b"", "application/x-ndjson")
    with pytest.raises(RebuildError, match="empty"):
        await load_artifact(objects, tenant_id=TENANT, document_id=DOCUMENT, version=1)


async def test_a_multi_document_rebuild_finishes_before_reporting_failures() -> None:
    """One corrupt artifact must not leave a tenant half-rebuilt with no report of
    which half."""
    objects = FakeObjectStore()
    good = sample_extraction()
    await put_artifact(objects, good, DOCUMENT, 3)
    await objects.put(extraction_key(TENANT, "doc-2", 1), b"{ not json", "application/x-ndjson")

    with pytest.raises(RebuildError) as excinfo:
        await rebuild_documents(
            objects,
            FakeGraphStore(),
            writes(),
            tenant_id=TENANT,
            documents=[
                RebuildTarget(DOCUMENT, 3, VERSION_ID, "Refund policy"),
                RebuildTarget("doc-2", 1, "v2"),
            ],
        )
    assert "1 of 2" in str(excinfo.value)


async def test_a_clean_multi_document_rebuild_accumulates_counts() -> None:
    objects = FakeObjectStore()
    extraction = sample_extraction()
    await put_artifact(objects, extraction, DOCUMENT, 3)
    await put_artifact(objects, extraction, "doc-2", 3)

    result = await rebuild_documents(
        objects,
        FakeGraphStore(),
        writes(),
        tenant_id=TENANT,
        documents=[
            RebuildTarget(DOCUMENT, 3, VERSION_ID),
            RebuildTarget("doc-2", 3, "v2"),
        ],
    )
    assert result.documents == 2
    assert result.chunks == 4
    assert result.llm_calls == 0


# ---------------------------------------------------------------------------
# Applying the decisions
# ---------------------------------------------------------------------------


def test_a_merged_mention_survives_as_an_alias_of_the_canonical_entity() -> None:
    """The loser's name is still a way a query might refer to the entity, and §8.1's
    entity linking matches aliases — dropping it would lose retrieval, not just a node."""
    canonical = mention("ACME Corp", "Organization", confidence=0.6)
    loser = mention("Acme Corporation", "Organization", confidence=0.95, aliases=("ACME Co",))
    outcome = ResolutionOutcome(
        merges=(MergeDecision(from_id=loser.id, to_id=canonical.id, reason="embedding"),),
        canonical={loser.id: canonical.id},
    )
    merged = apply_merges([canonical, loser], outcome)
    assert len(merged) == 1
    survivor = merged[0]
    assert survivor.id == canonical.id
    assert survivor.name == "ACME Corp"  # the survivor's own wording wins
    assert survivor.confidence == 0.95  # max'd, not averaged away
    assert set(survivor.aliases) == {"acme corporation", "acme co"}


def test_applying_no_decisions_is_the_identity() -> None:
    """The overwhelmingly common case: a document whose entities are already distinct."""
    mentions = [mention("ACME Corp", "Organization"), mention("Refund policy", "Policy")]
    assert apply_merges(mentions, ResolutionOutcome()) == list(mentions)


def test_recompute_ids_reproduces_the_extraction_identity() -> None:
    """This is the drift check `rebuild.verify_identity` runs: same inputs, so the
    id a re-ingest computes must equal the id the artifact recorded."""
    mentions = [mention("ACME Corp", "Organization"), mention("Refund policy", "Policy")]
    assert recompute_ids(mentions, TENANT) == [m.id for m in mentions]
    # A different tenant is a different entity, even with the same name and type:
    # entity ids are tenant-scoped so one tenant's graph can never answer for
    # another's (§11.1).
    other = "22222222-3333-4444-8555-666666666666"
    assert recompute_ids(mentions, other) != [m.id for m in mentions]


def test_the_same_name_in_two_types_is_two_entities() -> None:
    assert entity_id(TENANT, "Person", "acme") != entity_id(TENANT, "Organization", "acme")
