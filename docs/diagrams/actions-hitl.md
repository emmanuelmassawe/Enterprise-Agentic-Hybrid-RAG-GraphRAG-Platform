# HITL actions — honest implementation boundary

```mermaid
flowchart TD
  proposal[Tool name and plain JSON payload] --> policy[IMPLEMENTED pure risk-policy evaluator]
  policy --> canonical[IMPLEMENTED bounded canonical payload hash]
  canonical -.-> record[NOT IMPLEMENTED durable proposal and workflow wait]
  record -.-> votes[NOT IMPLEMENTED authenticated approval votes and re-auth evidence]
  votes -.-> validate[IMPLEMENTED pure evidence validator]
  validate -.-> claim[NOT IMPLEMENTED atomic execution claim]
  claim -.-> outbox[NOT IMPLEMENTED audited durable outbox]
  outbox -.-> send[NOT IMPLEMENTED provider send dispatch and reconciliation]
  outbox -.-> purge[NOT IMPLEMENTED R2 plus Neon plus Neo4j purge verification]
  record -.-> terminal[Reject, expire or cancel without side effect]
```

The console exposes metadata GETs, not proposal/approve/execute operations.
Dashed arrows are **planned integration, not running code**.

Required invariants for future integration:

1. Server-derived tenant, role, risk and policy; never trust model-selected tier.
2. T2 send requires approval; T3 deletion requires two distinct authorized
   approvers other than requester and verified step-up evidence for both.
3. Hash binds tenant/tool/exact payload; expiry is checked again at execution.
4. Durable atomic execution claim prevents repeated dispatch. A payload hash
   alone cannot provide replay protection or exactly-once external delivery.
5. Provider timeouts are ambiguous: reconcile using provider idempotency/state,
   do not send again blindly. Audit the decision, attempt and final outcome.
6. Deletion stays unavailable until its multi-store coordinator and verification
   can enforce a reliable terminal state without resurrecting data.
