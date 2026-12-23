# Cost governance

```mermaid
flowchart LR
  request[Run wants a provider call] --> local[Existing per-run reservation and limits]
  local --> dispatch[Existing bounded provider adapter]
  dispatch --> meter[Existing usage accounting]
  meter --> usage[Read-only usage UI]
  request -.-> coordinator[Missing tenant-scoped Durable Object coordinator]
  coordinator -.-> reserve[Implemented pure reserve transition]
  reserve -.-> persist[Missing durable persist-before-dispatch integration]
  persist -.-> dispatch
  dispatch -.-> settle[Implemented pure settle or confirmed-undispatched release]
  settle -.-> coordinator
```

Current production gateway still wires `allowAllBudget()`; **no tenant-wide hard
cap is claimed**. Local reducer tests do not simulate durable cross-request
coordination.

The reducer records actual overage honestly, rejects conflicting idempotency
amounts and never resurrects a settled/released key. Uncertain in-flight usage
must remain reserved until reconciliation; timeout alone is not release proof.
The bounded ledger fails closed at capacity rather than silently discarding
idempotency history. Future durable integration must address tenant identity,
serialization, rollover, reconciliation and retention before rollout.
