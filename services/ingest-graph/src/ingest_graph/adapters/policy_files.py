"""Policy files from disk (agent.md §17 rule 4, rule 8).

Workers cannot read a filesystem, so the api Worker bundles `policies/*.yaml`
into JSON at build time. This service runs on a VM with the repo checked into
the image, so it reads the **same YAML files** directly — one source of truth,
no generated copy to drift.

Resolution order:
  1. `POLICIES_DIR` (set in the Dockerfile to `/app/policies`);
  2. `policies/` next to the repo root, for local development.

A missing or malformed file fails at boot with the key name, never with a
silently invented default (§17 rule 5).
"""

from __future__ import annotations

import os
from pathlib import Path
from typing import Any

import yaml

from ingest_graph.domain.coerce import try_mapping
from ingest_graph.domain.policies import IngestionPolicy, PolicyError, parse_ingestion_policy
from ingest_graph.domain.pricing import PriceBook


def policies_dir(explicit: str | None = None) -> Path:
    """Locate the policies directory, or fail with a usable message."""
    candidate = explicit or os.environ.get("POLICIES_DIR")
    if candidate:
        path = Path(candidate).expanduser()
        if not path.is_dir():
            raise PolicyError("POLICIES_DIR", f"{path} is not a directory")
        return path

    # services/ingest-graph/src/ingest_graph/adapters → repo root is 4 levels up.
    here = Path(__file__).resolve()
    for parent in here.parents:
        candidate_dir = parent / "policies"
        if (candidate_dir / "ingestion.yaml").is_file():
            return candidate_dir
    raise PolicyError("POLICIES_DIR", "no policies/ directory found above the service")


def _load_yaml(directory: Path, name: str) -> dict[str, Any]:
    path = directory / f"{name}.yaml"
    if not path.is_file():
        raise PolicyError(name, f"{path} does not exist")
    with path.open("r", encoding="utf-8") as handle:
        document: object = yaml.safe_load(handle)
    mapping = try_mapping(document)
    if mapping is None:
        raise PolicyError(name, "file must contain a YAML mapping")
    return mapping


def load_ingestion_policy(directory: Path | None = None) -> IngestionPolicy:
    return parse_ingestion_policy(_load_yaml(directory or policies_dir(), "ingestion"))


def load_price_book(directory: Path | None = None) -> PriceBook:
    return PriceBook.from_document(_load_yaml(directory or policies_dir(), "prices"))
