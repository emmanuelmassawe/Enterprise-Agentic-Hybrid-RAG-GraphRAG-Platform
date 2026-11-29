# ADR-0011: Gemini model ids live in config; prices land only after page verification

- Status: Accepted
- Date: 2026-11-29
- Relates to: agent.md §3.5, §14.1 rule 4, §14.2, §17 rule 4 (prices are data), §0.4 (reviewed dates)

## Context

Two Gemini facts change under us, and both were live issues during Phase 1:

1. **Model ids rotate.** §3.5 states the docs on 2026-11-28 list a 3.x family
   and a second-generation embedding model, and instructs: *never hard-code
   model IDs*. On 2026-11-29 the official pricing page shows `gemini-2.5-flash`
   and `gemini-2.5-pro` as **deprecated**, with all API requests auto-routing
   to `gemini-3.5-flash-lite` / `gemini-3.8-flash` from **2026-12-01** and
   billing at the destination model's rates.
2. **Prices are time-boxed.** `gemini-3.8-flash` is $0.75/$3.75 per 1M tokens
   *through 2026-12-31* and $1.50/$7.50 *from 2027-01-01*. A price row without
   a review date silently becomes wrong.

The alternative to recording verified numbers is to guess them, or to leave
Gemini unpriced so every call meters as $0. Both violate §14.2 ("prices are
not hard-coded; verify against the pricing page") in different ways: guessing
produces confident-but-wrong cost dashboards, and silent $0 hides real spend.

## Decision

1. **No model id is a code default.** `createApiDeps()` fails fast with
   `MissingConfigError(["EMBED_MODEL", …])` when a model id is absent, exactly
   like a missing secret (§17 rule 5). `.env.example` carries the verified
   current ids as *documentation of a working configuration*, not as fallbacks:
   `EMBED_MODEL=gemini-embedding-001`, `MODEL_ROUTER`/`MODEL_SYNTH=
   gemini-3.5-flash-lite`, `MODEL_EXTRACT`/`MODEL_JUDGE=gemini-3.8-flash`.
2. **Prices are data in `policies/prices.yaml`**, validated by
   `policies/schemas/prices.schema.json` and bundled into the Worker at build
   time (`apps/api/src/policies.json`). `PolicyPriceBook` is a pure lookup.
3. **Unit convention, written down where it is used:** `microUsdPerUnit` is
   micro-USD per ONE unit, so a provider's "per 1M tokens" USD figure is
   recorded unchanged ($0.15 per 1M input tokens → `0.15`). Costs are summed as
   floats and rounded to integer micro-dollars **once**, at the end (§6.1).
4. **Only page-verified rows are added.** On 2026-11-29 the following were read
   off `https://aistudio.google.com/docs/pricing` (paid tier) and recorded with
   `reviewedAt: "2026-11-29"` and `version: 2`:
   - `gemini-embedding-001` input **$0.15**/1M
   - `gemini-embedding-2` text input **$0.20**/1M
   - `gemini-3.5-flash-lite` input **$0.30** / output **$2.50** per 1M
   - `gemini-2.5-flash` input **$0.30** / output **$2.50** per 1M — kept only
     because a deployment may still name it; from 2026-12-01 it bills at
     `gemini-3.5-flash-lite` rates, which are the same numbers
   - `gemini-3.1-flash-lite` input **$0.25** / output **$1.50** per 1M
   - `gemini-3.8-flash` input **$0.75** / output **$3.75** per 1M
     (**doubles 2027-01-01** — flagged in the file next to the row)
   Free-tier rates are deliberately not recorded: the free tier is $0 but is
   **blocked for tenant data in prod** (§13.3), so metering must never assume it.
5. **Unpriced ≠ free.** When no row matches, `costMicroUsd` returns 0 **and**
   sets `unit_price_snapshot.missing = true`; `RequestMeter` copies that into
   `usage_events.meta.priceMissing`. Unmetered spend is therefore visible in
   the §14.6 dashboard instead of silently reporting $0.
6. **A test pins the verified numbers** (`apps/api/src/adapters/pricing.test.ts`).
   If Google changes a price, the test fails and the reviewer must re-open the
   pricing page, update the row and bump `reviewedAt` — the §0.4 discipline
   enforced by CI rather than by memory.
7. **Platform costs are not metered per call.** Cloudflare Queues operations,
   R2 storage and Worker CPU are tracked in the Cloudflare dashboard and in the
   §14.7 storage/CU report; only queue *operations* get a `usage_events` row of
   `kind: "queue"` (~3 ops per delivered message, §4.6).

## Consequences

**Positive**

- Swapping a model is a config change plus one price row; no code edit, no
  redeploy of business logic, and no risk of a stale hard-coded id.
- Cost dashboards are honest: every number traces to a row with a review date,
  and every gap is flagged rather than rounded to zero.
- The deprecation of `gemini-2.5-flash` (2026-12-01, two days after this ADR)
  costs us nothing: the routing target is already priced identically.

**Negative**

- Boot now requires `EMBED_MODEL`, so a fresh environment fails until config is
  complete. That is the intended trade (§17 rule 5) and the error names the key.
- Prices need periodic human review. `gemini-3.8-flash` must be re-reviewed
  before 2027-01-01; the file says so inline and `reviewedAt` dates the rest.

**Follow-ups**

- Phase 2 adds `MODEL_EXTRACT` usage at scale; re-check whether the Batch API
  (50% off) is viable for offline extraction and, if so, add `batch` unit rows.
- If AI Gateway's own cost tracking is enabled (§5.2), reconcile its totals
  against `usage_events` in the evals harness rather than trusting either alone.
