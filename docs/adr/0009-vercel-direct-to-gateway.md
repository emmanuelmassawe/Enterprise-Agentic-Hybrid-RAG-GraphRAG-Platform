# ADR-0009: Vercel console calls the Cloudflare gateway directly

- Status: Accepted — **Locked decision** (agent.md §2)
- Date: 2026-11-29 (records the spec's locked decision)

## Context

`apps/web` (admin console + chat UI) deploys to Vercel. The browser could
call Vercel serverless functions that proxy to the gateway, or call the
gateway origin directly.

## Decision

1. Browser → gateway **directly** (`https://api.<domain>`), no Vercel
   proxy, no rewrite layer (§4.7).
2. Vercel serves static assets only; `vercel.json` sets CSP with
   `connect-src 'self' https://api.<domain> https://*.clerk.accounts.dev`
   — exact-match origins, no wildcards, no `*.vercel.app`.
3. CORS on the gateway exact-matches the console origin(s) from
   `WEB_ORIGINS` (env), preflight handled before auth so OPTIONS never
   needs a token.
4. Auth tokens are held by the Clerk frontend SDK; the gateway verifies
   JWTs itself (ADR-0001). Vercel functions never see credentials.
5. Vercel **Pro** before real customers (§22 blocking #23: custom domain +
   removal of Vercel branding/auth-wall).

## Consequences

- Positive: one public API origin; edge caching/rate-limiting apply
  uniformly; no double hop latency; Vercel stays a dumb static host.
- Negative: the console must handle CORS correctly in dev (Vite proxy is
  NOT used in production builds).
- Test gate: `apps/web/src/csp.test.ts` fails CI if connect-src widens.
