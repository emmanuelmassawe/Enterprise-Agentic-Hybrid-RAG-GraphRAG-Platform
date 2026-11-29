# ADR-0002: Python runtime — code targets 3.11+, images ship 3.12

- Status: Accepted
- Date: 2026-11-29

## Context

agent.md §3.1/§18 assumes Python 3.12 on the Oracle VM (uv-managed). The
current dev sandbox only has 3.11.2, and pinned dependency versions must
install on both.

## Decision

1. `requires-python = ">=3.11"` in `services/ingest-graph/pyproject.toml`;
   ruff/pyright target 3.11 semantics. No 3.12-only syntax (e.g. PEP 695
   generics) until the fleet is uniformly 3.12.
2. The production Dockerfile ships `python:3.12-slim` (arm64-compatible),
   matching the Oracle VM plan.
3. CI runs pytest/pyright on 3.12; local dev on 3.11 is supported.

## Consequences

- Positive: same codebase runs in the sandbox today and on the VM later.
- Negative: we forgo 3.12 syntax sugar for now.
- Follow-up: when uv is available in CI, add a 3.11 matrix leg.
