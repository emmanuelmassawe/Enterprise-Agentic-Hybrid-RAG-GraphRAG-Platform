# ADR-0001: Auth provider — Clerk behind an AuthProvider port

- Status: Accepted (assumed default; agent.md §22 blocking item #1 — owner
  must confirm before Phase 4 console work; reversible via this port)
- Date: 2026-11-29

## Context

The spec locks *where* auth happens (JWT verified at the Cloudflare gateway,
edge) but leaves the *provider* open (§22 #1, default Clerk). Swapping
providers later must not touch business code.

## Decision

1. Implement Clerk as the default adapter (`packages/auth/src/clerk.ts`):
   JWKS verification of Clerk-issued JWTs at the gateway.
2. All consumers depend only on the `AuthProvider` port
   (`packages/auth/src/auth-provider.ts`): `verifyToken`, `resolveIdentity`,
   `jwksUrl`.
3. A dev-only token provider (`packages/auth/src/dev.ts`) issues/verifies
   local HMAC tokens so tests and `wrangler dev` need no Clerk account.
   It refuses to run when `ENVIRONMENT=production`.
4. Identity → tenant/role mapping stays in Postgres (`users` table); the
   provider only asserts *who*, never *what they may do*.

## Consequences

- Positive: provider swap (Auth0, Keycloak, …) = new adapter + config flip.
- Positive: gateway tests run offline against the dev provider.
- Negative: Clerk free-tier limits apply until confirmed (§22 #1); session
  model assumptions (JWT claims layout) live in one adapter file only.
- Risk: JWKS rotation handling must be cached with TTL — done in the adapter.
