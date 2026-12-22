# System diagrams — EC2 target, deployment deferred

These Mermaid diagrams render directly on GitHub. **Solid paths describe
implemented code or the prepared EC2 configuration, not proof of deployment.**
Dashed boxes/paths explicitly describe missing integrations. No credentials or
account-specific infrastructure identifiers belong in diagrams.

| Diagram                                   | Purpose                                                          |
| ----------------------------------------- | ---------------------------------------------------------------- |
| [Architecture](architecture.md)           | Components, authoritative storage and trust boundaries           |
| [Ingestion](ingestion.md)                 | Upload, queue leases, checkpoints and graph projection           |
| [Retrieval and agent](retrieval-agent.md) | ACL hydration, fusion, verification and delivery                 |
| [Actions / HITL](actions-hitl.md)         | Implemented primitives versus unimplemented durable execution    |
| [Budget governance](budget.md)            | Existing per-run controls and missing tenant coordinator         |
| [Data model](data-model.md)               | Selected logical relationships, not a replacement for migrations |
| [Delivery and recovery](operations.md)    | Offline CI, deferred deployment and recovery checkpoints         |

Read [project status](../project-status.md) before interpreting any picture as a
completion certificate. Exact contracts: [OpenAPI](../api/openapi.json); exact
SQL/RLS: `db/migrations/`; exact graph templates: `graph/queries/`, `graph/writes/`.
