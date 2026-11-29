# ADR-0004: Single Oracle Cloud VM, no L7 load balancer in v1

- Status: Accepted — **Locked decision** (agent.md §2); changing requires a
  new ADR + owner approval
- Date: 2026-11-29 (records the spec's locked decision)

## Context

The graph/ingest tier needs a persistent host for self-hosted Neo4j
Community. v1 traffic is small; multi-node HA is deferred to Phase 6.

## Decision

1. One Oracle Cloud VM, arm64 Ampere A1 (2 OCPU / 12 GB), runs Docker:
   Neo4j Community, `graph-api`, `ingest-worker`, nginx, cloudflared.
2. No L7 load balancer, no second node, no Kubernetes in v1.
3. Inbound path: Cloudflare Tunnel → nginx (443, loopback-bound) →
   graph-api only. Neo4j has no published ports.
4. Failure posture: if the VM dies, retrieval degrades (graph leg dropped,
   §15.3 ladder) but the platform stays up — vector+BM25 live in Neon.
5. Recovery: Neo4j is a rebuildable projection of `extraction.jsonl` in R2
   (§4.4 rule 1); nightly `neo4j-admin dump` to object storage.

## Consequences

- Positive: lowest cost/ops surface; one bootstrap script; boring.
- Negative: single point of failure for graph features (mitigated by the
  degradation ladder and rebuildability).
- Trigger to revisit: sustained >70% CPU/RAM, or HA requirement (§21 P6).
