# ADR-0003: Contracts-first — Zod schemas generate OpenAPI

- Status: Accepted
- Date: 2026-11-29

## Context

agent.md §11 requires REST+SSE under `/v1` with Zod validation and RFC 9457
errors; §17 rule 2 makes contracts-first a principle. The public OpenAPI
document must never drift from the runtime validators.

## Decision

1. `packages/contracts` holds the single source of truth: Zod schemas,
   enums, and the RFC 9457 problem shapes.
2. `docs/api/openapi.json` is **generated** (`pnpm openapi:generate`) via
   zod-to-json-schema; CI fails on drift (`openapi:check` regenerates and
   diffs against the committed file).
3. Gateway and api Workers import the same schemas for request validation —
   no parallel hand-written types.

## Consequences

- Positive: one edit updates validation, docs, and client typings.
- Positive: drift is a CI failure, not a review burden.
- Negative: generated OpenAPI lacks prose richness; descriptions are added
  in the Zod schemas themselves.
