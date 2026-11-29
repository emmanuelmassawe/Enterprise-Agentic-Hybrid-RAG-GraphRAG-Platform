// Neo4j schema (agent.md §6.2) — Phase 0 stub; indexes/constraints are
// created here so `graph-api` readiness and the rebuild path have a stable
// target. Full population happens in Phase 2.
//
// Tenant isolation rule (§12.3): EVERY query file in graph/queries/ must
// anchor on $tenant_id — enforced by scripts/cypher-tenant-lint.sh in CI.

CREATE CONSTRAINT document_id IF NOT EXISTS
FOR (d:Document) REQUIRE d.id IS UNIQUE;

CREATE CONSTRAINT entity_id IF NOT EXISTS
FOR (e:Entity) REQUIRE e.id IS UNIQUE;

CREATE CONSTRAINT chunk_id IF NOT EXISTS
FOR (c:Chunk) REQUIRE c.id IS UNIQUE;

CREATE CONSTRAINT community_id IF NOT EXISTS
FOR (co:Community) REQUIRE co.id IS UNIQUE;

CREATE INDEX document_tenant IF NOT EXISTS
FOR (d:Document) ON (d.tenant_id);

CREATE INDEX entity_tenant IF NOT EXISTS
FOR (e:Entity) ON (e.tenant_id);

CREATE INDEX chunk_tenant IF NOT EXISTS
FOR (c:Chunk) ON (c.tenant_id);

// Relationship types (created by the graph stage, Phase 2):
//   (:Document)-[:HAS_CHUNK]->(:Chunk)
//   (:Chunk)-[:NEXT]->(:Chunk)
//   (:Chunk)-[:MENTIONS]->(:Entity)
//   (:Entity)-[:RELATES]->(:Entity)   // one edge per chunk mention
//   (:Entity)-[:IN_COMMUNITY]->(:Community)
