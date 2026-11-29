# Closed Cypher catalog (agent.md §12.3 rule 2)

Only parameterized templates in this directory may be executed against
Neo4j — no LLM-generated Cypher, ever (§17 anti-patterns). Every file
must:

1. Anchor on `$tenant_id` (enforced by `scripts/cypher-tenant-lint.sh` in CI).
2. Use `$parameters` — no string interpolation of user input.
3. Return ids/scores only — never chunk text (hydration happens in Neon,
   §4.4 rule 5).

Templates land in Phase 2 (retrieval) alongside the graph writer.
