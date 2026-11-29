# pyright: basic
"""Fixtures: captured logs, the shipped policy, and a wired fake harness.

The real `policies/ingestion.yaml` is loaded rather than re-declared, so a knob
change in policy shows up as a test change instead of silent drift (§17 rule 4).
"""

from __future__ import annotations

from collections.abc import Callable, Iterator, Sequence
from dataclasses import replace

import pytest
import structlog
from fakes import (
    FakeEmbedder,
    FakeEvents,
    FakeGenerator,
    FakeGraphStore,
    FakeObjectStore,
    FakeParser,
    FakeRepo,
    Harness,
    document,
    version_record,
)
from structlog.typing import EventDict

from ingest_graph.adapters.policy_files import load_ingestion_policy
from ingest_graph.domain.policies import IngestionPolicy
from ingest_graph.domain.ports import VersionRecord


@pytest.fixture
def captured_logs() -> Iterator[list[EventDict]]:
    """Capture every structlog event so tests can assert on log hygiene (§12.4).

    The live list is yielded (not a copy) so entries logged during the test are
    visible to the assertions afterwards.
    """
    with structlog.testing.capture_logs() as logs:
        yield logs


@pytest.fixture(scope="session")
def shipped_policy() -> IngestionPolicy:
    return load_ingestion_policy()


@pytest.fixture
def policy(shipped_policy: IngestionPolicy) -> IngestionPolicy:
    """Shipped knobs, with retry delays and chunk sizes shrunk for fast tests."""
    return replace(
        shipped_policy,
        chunking=replace(shipped_policy.chunking, target_tokens_min=8, target_tokens_max=24),
        embedding=replace(shipped_policy.embedding, dims=16, batch_size=4),
        retry=replace(shipped_policy.retry, backoff_base_ms=1, backoff_max_ms=8),
    )


@pytest.fixture
def make_harness(policy: IngestionPolicy) -> Callable[..., Harness]:
    """Build a wired harness. Every argument is optional."""

    def build(
        *,
        pages: Sequence[str] | None = None,
        pdf: bytes = b"%PDF-1.4\n%not a real pdf, the parser is faked\n",
        record: VersionRecord | None = None,
        objects: FakeObjectStore | None = None,
        parser: FakeParser | None = None,
        embedder: FakeEmbedder | None = None,
        repo: FakeRepo | None = None,
        events: FakeEvents | None = None,
        reusable: dict[str, list[float]] | None = None,
        policy_override: IngestionPolicy | None = None,
        generator: FakeGenerator | None = None,
        graph_store: FakeGraphStore | None = None,
    ) -> Harness:
        version = record or version_record()
        return Harness(
            objects=objects if objects is not None else FakeObjectStore({version.r2_key: pdf}),
            parser=parser
            if parser is not None
            else FakeParser(
                document(
                    *(
                        pages
                        or [
                            "# Title\n\n"
                            "This default page carries enough extracted text to clear "
                            "the scanned-document guard in policies/ingestion.yaml."
                        ]
                    )
                )
            ),
            embedder=embedder
            if embedder is not None
            else FakeEmbedder(dims=(policy_override or policy).embedding.dims),
            repo=repo if repo is not None else FakeRepo(version, reusable=reusable),
            events=events if events is not None else FakeEvents(),
            policy=policy_override or policy,
            generator=generator if generator is not None else FakeGenerator(),
            graph_store=graph_store if graph_store is not None else FakeGraphStore(),
        )

    return build
