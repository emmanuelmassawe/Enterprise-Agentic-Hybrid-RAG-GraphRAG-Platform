# Retrieval and read-only agent

```mermaid
flowchart TD
  request[Authenticated tenant request] --> gates[Plan, role, kill switch and input validation]
  gates --> scope[Tenant scope and owned conversation]
  scope --> budget[Per-run nested reservations and deadlines]
  budget --> route[Route and bounded read-only tool selection]
  route --> vector[Neon vector candidates]
  route --> text[Neon lexical candidates]
  route --> graphNode[Graph IDs via authenticated Python service]
  vector --> fusion[RRF fusion and bounded reranking]
  text --> fusion
  graphNode --> fusion
  fusion --> hydrate[Neon hydration with current ACL, hash and version checks]
  hydrate --> evidence[Context construction and guardrails]
  evidence --> synth[Bounded provider synthesis]
  synth --> verify[Output guards and exact citation verification]
  verify --> persist[Durable accounting and final state persistence]
  persist --> delivery[Verified SSE or JSON response]
  verify -->|Invalid or no supported evidence| abstain[Abstain or fail closed]
  graphNode -->|Timeout or outage| degraded[Record actual degraded channel]
  degraded --> fusion
```

- A streaming provider token is **not** permission to publish provisional output.
  Verification and persistence gates precede user-visible verified output.
- Graph/reranker failures have bounded fallbacks and explicit degradation flags;
  both retrieval dependencies failing is not fabricated as a healthy answer.
- This is the existing read-only agent. It has no send/delete tool dispatcher.
- Quality, benign false positives, attack success, p95 verified-token TTFT and
  retrieval latency require the approved staging evaluator, not a unit-test count.
