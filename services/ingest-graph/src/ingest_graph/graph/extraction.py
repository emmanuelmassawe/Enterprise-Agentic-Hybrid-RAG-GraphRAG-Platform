"""Entity/relation extraction (agent.md §7.2 stage 7).

Batched, schema-constrained Gemini calls over chunk text, producing the mentions
that become the graph. Four properties matter more than the prompt wording:

* **Constrained at the provider.** The ontology goes into the response schema as
  enums, not only into the instructions, so an off-vocabulary type is rejected by
  the model's own decoding rather than hoped away by the prompt. The parser still
  validates, because a provider that ignores its schema must not be able to
  corrupt the graph (§17 rule 5).
* **Batched.** One call per chunk would be ~150 round trips for a 50-page PDF
  (§7.2's own example). Batching is the difference between a viable cost per
  document and an unviable one (§14.5).
* **Deterministic identity.** Every mention becomes `uuid5(tenant, type,
  name_norm)` HERE, in Python. The model never invents an id, so re-extracting the
  same text lands on the same nodes and `MERGE` stays idempotent (§6.2).
* **Only names leave the document.** The artifact carries entity names and ids,
  never chunk text: names are what the graph is for and are already visible to
  anyone who can search the tenant, while text stays in Neon behind the ACL
  (§4.4 rule 5).
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any

from ingest_graph.domain.coerce import as_float, as_list, as_mapping, as_str
from ingest_graph.domain.hashing import sha256_bytes
from ingest_graph.domain.ports import GenerationResult, Generator, UsageEvent
from ingest_graph.domain.pricing import PriceBook
from ingest_graph.graph.ids import entity_id, normalize_name, relation_id
from ingest_graph.graph.models import ChunkExtraction, EntityMention, RelationMention
from ingest_graph.graph.ontology import Ontology, normalize_entity_type, normalize_predicate

# Re-exported: `domain.ports` owns these two types, but a caller wiring up
# extraction reaches for them here, and one definition beats two that can drift.
__all__ = [
    "ExtractionOutcome",
    "ExtractionSettings",
    "GenerationResult",
    "Generator",
    "batch_chunks",
    "batch_count",
    "batch_prompt",
    "extract_document",
    "response_schema",
    "usage_for_extraction",
    "usage_for_generations",
]

INSTRUCTIONS = """\
You extract a knowledge graph from chunks of an enterprise document.

For each chunk, list:
- entities: the named things the chunk is ABOUT (not every noun it contains).
- relations: facts connecting two entities that BOTH appear in that chunk's list.

Rules:
- Use only the entity types and relation predicates given below.
- An entity name is the chunk's own wording; do not invent a fuller name.
- confidence is your estimate in [0,1] that the mention really is that entity.
- Prefer FEWER, well-supported items. An omitted entity costs a little recall; a
  hallucinated one poisons every answer that later traverses it.
- Do not merge two entities the chunk keeps distinct.
- Echo the chunkId exactly as given, for every chunk you were given.

{vocabulary}
"""


@dataclass(frozen=True)
class ExtractionSettings:
    """Knobs for one extraction run.

    The caps are ceilings, not targets. A chunk that genuinely mentions forty
    entities is unusual, and an uncapped list is how one runaway generation
    becomes a runaway graph (§20.2).
    """

    batch_size: int = 8
    max_entities_per_chunk: int = 24
    max_relations_per_chunk: int = 24
    min_confidence: float = 0.35
    model: str = ""


@dataclass(frozen=True)
class ExtractionOutcome:
    """One document's extraction, plus what it cost and what was rejected."""

    chunks: tuple[ChunkExtraction, ...]
    generations: tuple[GenerationResult, ...] = ()

    @property
    def entity_count(self) -> int:
        return sum(len(c.entities) for c in self.chunks)

    @property
    def relation_count(self) -> int:
        return sum(len(c.relations) for c in self.chunks)

    @property
    def dropped_off_ontology(self) -> int:
        return sum(c.dropped_off_ontology for c in self.chunks)

    @property
    def dropped_unusable(self) -> int:
        return sum(c.dropped_unknown_predicate for c in self.chunks)

    def llm_calls(self) -> int:
        return len(self.generations)


def response_schema(ontology: Ontology) -> dict[str, Any]:
    """Structured-output schema (OpenAPI subset) for one extraction batch.

    The enums are the point: they make the ontology a constraint on generation
    rather than a request. `propertyOrdering` is included because Gemini's
    structured output uses it to emit keys in a stable order, which keeps the
    artifact byte-comparable between runs (§4.4).
    """
    enums = ontology.as_schema_enums()
    entity = {
        "type": "object",
        "properties": {
            "name": {"type": "string"},
            "type": {"type": "string", "enum": enums["entity_types"]},
            "confidence": {"type": "number"},
            "aliases": {"type": "array", "items": {"type": "string"}},
        },
        "required": ["name", "type"],
        "propertyOrdering": ["name", "type", "confidence", "aliases"],
    }
    relation = {
        "type": "object",
        "properties": {
            "subject": {"type": "string"},
            "predicate": {"type": "string", "enum": enums["predicates"]},
            "object": {"type": "string"},
            "confidence": {"type": "number"},
        },
        "required": ["subject", "predicate", "object"],
        "propertyOrdering": ["subject", "predicate", "object", "confidence"],
    }
    chunk = {
        "type": "object",
        "properties": {
            "chunkId": {"type": "string"},
            "entities": {"type": "array", "items": entity},
            "relations": {"type": "array", "items": relation},
        },
        "required": ["chunkId", "entities", "relations"],
        "propertyOrdering": ["chunkId", "entities", "relations"],
    }
    return {
        "type": "object",
        "properties": {"chunks": {"type": "array", "items": chunk}},
        "required": ["chunks"],
        "propertyOrdering": ["chunks"],
    }


def batch_chunks(
    chunks: Sequence[tuple[str, int, str]], settings: ExtractionSettings
) -> list[list[tuple[str, int, str]]]:
    """Split `(chunk_id, ordinal, text)` into batches of at most `batch_size`.

    Order is preserved so a batch's chunks are consecutive in the document: the
    model resolves "the above policy" against nearby text, and scattering a
    document across random batches measurably costs coreference accuracy.
    """
    size = max(1, settings.batch_size)
    return [list(chunks[i : i + size]) for i in range(0, len(chunks), size)]


def batch_prompt(batch: Sequence[tuple[str, int, str]]) -> str:
    """Render one batch as the user turn.

    Chunks are separated by an explicit header carrying the id, so the model has
    an unambiguous way to echo it back. A header rather than a code fence: fences
    invite the model to reproduce fences inside JSON strings, which is a parse
    failure waiting to happen.
    """
    return "\n\n".join(
        f"=== CHUNK {chunk_id} (ordinal {ordinal}) ===\n{text}" for chunk_id, ordinal, text in batch
    )


def batch_count(chunk_count: int, settings: ExtractionSettings) -> int:
    """How many LLM calls one document costs — the number §14.5 cares about."""
    if chunk_count <= 0:
        return 0
    return -(-chunk_count // max(1, settings.batch_size))


async def extract_document(
    generator: Generator,
    chunks: Sequence[tuple[str, int, str]],
    *,
    ontology: Ontology,
    settings: ExtractionSettings,
    tenant_id: str,
    extracted_at: str,
    cache_key_prefix: str = "",
) -> ExtractionOutcome:
    """Extract every chunk of one document.

    Returns one `ChunkExtraction` per INPUT chunk, including empty ones for chunks
    the model did not answer for. Returning fewer would make a document's graph
    look complete while missing pieces, and the only symptom would be worse
    multi-hop retrieval weeks later (§17 rule 5).
    """
    if not chunks:
        return ExtractionOutcome(chunks=())

    schema = response_schema(ontology)
    instructions = INSTRUCTIONS.format(vocabulary=ontology.as_prompt_block())
    generations: list[GenerationResult] = []
    extractions: list[ChunkExtraction] = []

    for index, batch in enumerate(batch_chunks(chunks, settings)):
        prompt = batch_prompt(batch)
        result = await generator.generate_json(
            instructions=instructions,
            text=prompt,
            schema=schema,
            # Temperature 0: the artifact is replayed by rebuild-graph, and a
            # stochastic extraction would make two runs of the same document
            # produce different graphs (§4.4 rule 1).
            temperature=0.0,
            cache_key=_cache_key(cache_key_prefix, index, prompt),
        )
        generations.append(result)
        by_id = _index_payload(result.payload)
        for chunk_id, ordinal, _text in batch:
            extractions.append(
                _parse_chunk(
                    by_id.get(chunk_id),
                    chunk_id=chunk_id,
                    ordinal=ordinal,
                    ontology=ontology,
                    settings=settings,
                    tenant_id=tenant_id,
                    model=settings.model or result.model,
                    extracted_at=extracted_at,
                )
            )

    return ExtractionOutcome(chunks=tuple(extractions), generations=tuple(generations))


def _index_payload(payload: dict[str, Any]) -> dict[str, dict[str, Any]]:
    """Map chunkId → payload, keeping the FIRST of any duplicates.

    A model that answers for the same chunk twice is contradicting itself; taking
    the first keeps the result deterministic across runs, which a "last wins"
    rule would not.
    """
    out: dict[str, dict[str, Any]] = {}
    for item in as_list(payload.get("chunks")):
        chunk = as_mapping(item)
        chunk_id = as_str(chunk.get("chunkId"))
        if chunk_id and chunk_id not in out:
            out[chunk_id] = chunk
    return out


def _parse_chunk(
    payload: dict[str, Any] | None,
    *,
    chunk_id: str,
    ordinal: int,
    ontology: Ontology,
    settings: ExtractionSettings,
    tenant_id: str,
    model: str,
    extracted_at: str,
) -> ChunkExtraction:
    """Validate one chunk's payload into typed mentions, counting every rejection.

    Counting matters: a tenant whose documents produce mostly off-ontology output
    should show up in the job stats as a schema problem, not as a mysteriously
    thin graph (§15.5).
    """
    if payload is None:
        # The model did not answer for this chunk. Empty is a legitimate answer (a
        # table of contents mentions nothing), so this is not an error.
        return ChunkExtraction(
            chunk_id=chunk_id, ordinal=ordinal, model=model, extracted_at=extracted_at
        )

    entities: list[EntityMention] = []
    # Every surface form the model used, mapped to the id it became, so a relation
    # may name an entity either by its name or by an alias.
    known: dict[str, str] = {}
    dropped_type = 0
    dropped_unusable = 0

    for item in as_list(payload.get("entities")):
        if len(entities) >= settings.max_entities_per_chunk:
            break
        raw = as_mapping(item)
        entity_type = normalize_entity_type(as_str(raw.get("type")), ontology)
        if not entity_type:
            dropped_type += 1
            continue
        name = as_str(raw.get("name")).strip()
        name_norm = normalize_name(name)
        if len(name_norm) < 2:
            # A one-character or punctuation-only "name" would collapse every such
            # mention onto ONE entity id, merging unrelated things.
            dropped_unusable += 1
            continue
        confidence = _clamp_confidence(raw.get("confidence"))
        if confidence < settings.min_confidence:
            # Below the floor the model is guessing, and a guess becomes an edge,
            # and an edge becomes a citation (§8.4).
            dropped_unusable += 1
            continue

        node_id = entity_id(tenant_id, entity_type, name_norm)
        aliases = tuple(
            alias
            for alias in (normalize_name(a) for a in as_list(raw.get("aliases")))
            if alias and alias != name_norm
        )
        entities.append(
            EntityMention(
                id=node_id,
                type=entity_type,
                # The model's own wording, not the folded form: `canonical_name` is
                # what a human reads in a citation, and casefolding it would make
                # every entity name look like a search query.
                name=name,
                name_norm=name_norm,
                confidence=confidence,
                aliases=aliases,
            )
        )
        known[name.casefold()] = node_id
        known[name_norm] = node_id
        for alias in aliases:
            known.setdefault(alias, node_id)

    relations: list[RelationMention] = []
    dropped_predicate = 0
    dropped_endpoint = 0
    for item in as_list(payload.get("relations")):
        if len(relations) >= settings.max_relations_per_chunk:
            break
        raw = as_mapping(item)
        predicate = normalize_predicate(as_str(raw.get("predicate")))
        if not predicate or not ontology.allows_predicate(predicate):
            dropped_predicate += 1
            continue
        subject = known.get(as_str(raw.get("subject")).strip().casefold())
        obj = known.get(as_str(raw.get("object")).strip().casefold())
        if subject is None or obj is None or subject == obj:
            # A relation to an entity this chunk did not mention cannot be
            # written: merge_relates MATCHes both endpoints, so the row would be
            # dropped server-side with no error anywhere. Counted here instead.
            dropped_endpoint += 1
            continue
        relations.append(
            RelationMention(
                id=relation_id(tenant_id, subject, predicate, obj, chunk_id),
                subject_id=subject,
                predicate=predicate,
                object_id=obj,
                chunk_id=chunk_id,
                confidence=_clamp_confidence(raw.get("confidence")),
            )
        )

    return ChunkExtraction(
        chunk_id=chunk_id,
        ordinal=ordinal,
        entities=tuple(entities),
        relations=tuple(relations),
        model=model,
        extracted_at=extracted_at,
        dropped_off_ontology=dropped_type,
        dropped_unknown_predicate=dropped_predicate + dropped_endpoint + dropped_unusable,
    )


def _clamp_confidence(value: object) -> float:
    """Coerce a model-supplied confidence into [0,1].

    Missing becomes 1.0 rather than the floor: the schema marks it optional, and
    penalizing an otherwise valid mention for an absent field would bias the graph
    against exactly the entities the model was most sure about.
    """
    parsed = as_float(value, default=1.0)
    if parsed != parsed:  # NaN
        return 1.0
    return max(0.0, min(1.0, parsed))


def _cache_key(prefix: str, index: int, prompt: str) -> str | None:
    """A tenant-scoped AI Gateway cache key for one batch (§3.4, §13.1).

    The prefix carries `tenant_id` (and the version), so identical text extracted
    for two tenants can never share a cache entry. The batch index AND a digest of
    the prompt are both in the key: the index alone would collide across documents
    of the same length, the digest alone would collide across two batches with
    identical text in one document, and either collision would silently answer one
    batch with another batch's entities.
    """
    if not prefix:
        return None
    return f"{prefix}extract:{index}:{sha256_bytes(prompt.encode('utf-8'))[:16]}"


def usage_for_generations(
    generations: Sequence[GenerationResult],
    *,
    stage: str,
    job_id: str,
    attempt: int,
    request_id: str,
    ts: str,
    price_book: PriceBook,
) -> list[UsageEvent]:
    """Meter every extraction call (§14.3).

    Kept next to the extractor rather than in the runner because only this module
    knows how many calls a document cost — and because a call whose output was
    entirely rejected still bought tokens and must still be metered.

    `event_id` is deterministic per (job, attempt, call index), matching the
    runner's embedding event, so a redelivered queue message cannot double-count
    spend (§4.6).
    """
    events: list[UsageEvent] = []
    for index, generation in enumerate(generations):
        breakdown = price_book.cost(
            kind="llm",
            provider=generation.provider,
            model=generation.model,
            input_tokens=generation.input_tokens,
            output_tokens=generation.output_tokens,
        )
        events.append(
            UsageEvent(
                event_id=f"ue_{job_id}_{stage}_{attempt}_{index}",
                ts=ts,
                kind="llm",
                provider=generation.provider,
                model=generation.model,
                input_tokens=generation.input_tokens,
                output_tokens=generation.output_tokens,
                unit_price_snapshot=breakdown.unit_price_snapshot,
                cost_micro_usd=breakdown.cost_micro_usd,
                cached=generation.cached,
                meta={
                    "requestId": request_id,
                    "stage": stage,
                    "jobId": job_id,
                    "callIndex": index,
                },
            )
        )
    return events


def usage_for_extraction(
    outcome: ExtractionOutcome,
    *,
    job_id: str,
    attempt: int,
    request_id: str,
    ts: str,
    price_book: PriceBook,
) -> list[UsageEvent]:
    """Meter stage 7's calls. `usage_for_generations` with `stage="extract"`."""
    return usage_for_generations(
        outcome.generations,
        stage="extract",
        job_id=job_id,
        attempt=attempt,
        request_id=request_id,
        ts=ts,
        price_book=price_book,
    )
