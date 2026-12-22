# Selected logical data relationships

```mermaid
erDiagram
  TENANTS ||--o{ USERS : contains
  TENANTS ||--o{ DOCUMENTS : owns
  DOCUMENTS ||--o{ DOCUMENT_VERSIONS : versions
  DOCUMENT_VERSIONS ||--o{ CHUNKS : partitions
  EMBEDDING_SPACES ||--o{ DOCUMENT_VERSIONS : defines_vectors
  TENANTS ||--o{ CONVERSATIONS : scopes
  CONVERSATIONS ||--o{ MESSAGES : contains
  TENANTS ||--o{ AGENT_RUNS : records
  TENANTS ||--o{ USAGE_EVENTS : meters
  TENANTS ||--o{ APPROVALS : scopes
  TENANTS ||--o{ REVIEW_QUEUE : scopes
  TENANTS ||--o{ AUDIT_LOG : scopes
```

This is a selected **logical** view, not exhaustive physical foreign-key DDL.
Use versioned SQL migrations for exact columns, constraints and RLS policies.
The `users` database UUID is not a Clerk subject; resolve the exact tenant-local
identity before writing ownership fields. Tenant identity in a URL or browser
payload does not override the authenticated scope.

R2 holds original documents and extraction artifacts. Neo4j holds Document,
Chunk and Entity projections linked by opaque IDs; ACL-sensitive text is
hydrated from Neon. Existing approvals/outbox table definitions do not mean
that durable voting, dispatch or purge orchestration has been implemented.
