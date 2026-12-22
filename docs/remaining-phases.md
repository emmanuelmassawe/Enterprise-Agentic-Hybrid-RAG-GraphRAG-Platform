> Current target: **EC2**, not Oracle or Hugging Face. Deployment is deferred.
> See [current project status](project-status.md), [EC2 handoff](../infra/ec2/README.md)
> and [diagrams](diagrams/README.md). Evidence counts below describe the earlier
> console batch, not the current commit's acceptance.

# Hali ya phases zilizobaki — 2026-11-29

Hii ni rekodi ya utekelezaji, **si cheti kwamba acceptance imekamilika**.
Oracle imesitishwa kwa ombi la mtumiaji. Hakuna hosting/billing mpya,
deployment, live SQL au provider/model call inayofanywa na mabadiliko haya.
Majaribio yanapaswa kuonekana pia kwenye GitHub Actions ya PR; matokeo ya sandbox
hapa chini si ushahidi wa CI ya commit ambayo bado haijakimbia.

## Phase 3: staging acceptance bado inahitajika

Code ya ingestion/retrieval/agent ipo; angalia [Phase 3](phase-3.md) na
[staging acceptance](../evals/staging/README.md). Health/ping/DB warmup haithibitishi
kwamba hati imechakatwa au jibu lenye citations limepatikana. HTTP pull queue
iliyowekwa haimaanishi Python consumer ina host inayokimbia. Hosting mbadala
wa consumer, synthetic corpus, approved paid/provider runs, quality/safety/latency
na invoice reconciliation bado vinahitaji ushahidi. Hakuna namba iliyobuniwa.

## Phase 4: console ya kusoma + HITL primitives

### Vilivyoongezwa

- Clerk staging UI ina kurasa za manual read: documents, usage, approvals,
  review-queue, audit. Hakuna polling/auto-fetch, send/delete/approve/reject,
  exports, wala local/session storage ya records au bearer token.
- GET `/v1/approvals`, `/v1/review-queue`, `/v1/audit`: Zod query/response,
  `Cache-Control: no-store`, limit 1–50 na opaque keyset cursor. SQL hutumia
  tenant read-only transaction, exact provisioned tenant user na RLS. Owner/admin
  wanaweza kusoma zote; reviewer review-queue tu; member hana access hizi mpya.
  Documents/usage zinabaki na authorization zao zilizopo.
- Payloads za approval, email bodies, correction text na audit meta hazimo kwenye
  closed SQL projection wala response. API inaproject schema tena kwenye mpaka.
  Audit inaweza kuwa na action name, si raw event body. Kurasa si action API.
- Pagination huhifadhi microseconds za PostgreSQL kwenye cursor: JS Date
  precision haitumiki kuamua mpaka wa ukurasa.
- UI hutumia gateway iliyowekwa, bearer header tu, no-store/omit credentials,
  redirect error, response cap 256 KiB, timeout/cancel na stale-request fencing.
  React huonyesha maandishi tu; raw error bodies hazionyeshwi.
- `packages/core/src/hitl.ts`: minimum tiers (read T0, ingest/draft T1,
  send T2, delete T3), escalation, canonical bounded plain-JSON SHA-256 inayofunga
  tenant/tool/payload, expiry/role/hash/tenant checks. T3 inahitaji approvers
  wawili tofauti na requester pamoja na step-up ya wote; policy haiwezi kupunguza
  minimum tier au lazima za T3.

### Havijakamilika — utekelezaji umefungwa

Hakuna durable approval proposal/decision API, multiple-vote storage, verified
reauthentication integration, Cloudflare Workflow human wait/resume, execution
claim/replay fencing, audited outbox provider dispatch au purge coordinator.
`assertApprovalExecutable` ni validation primitive tu: caller lazima asome
trusted server-side evidence. Boolean ya client/model si step-up proof. Hash
haizuii replay yenyewe; inahitaji atomic durable execution claim. Send/delete
hazijaunganishwa na validator wala console, kwa makusudi.

Hakuna migration mpya kwenye batch hii. Tables zilizopo zinasomwa tu; hiyo
haithibitishi kwamba workflow ya approval imejengwa.

## Phase 5: reservation foundations, si production hard cap

`packages/core/src/tenant-budget.ts` ni pure reservation ledger ya micro-USD:

- reserve kabla ya dispatch; pending reservations huhesabiwa katika cap;
- idempotency key na amount lazima zilingane; settled/released key haifunguki tena;
- settlement ya mara moja hurekodi actual cost, hata ikizidi estimate;
- release ni kwa coordinator akithibitisha dispatch haitafanyika, si timeout;
- safe integers, corrupted totals/duplicate IDs na bounded ledger (4096) checks;
  ledger ikijaa inakataa mpya badala ya kusahau deduplication history.

Hii **haijaunganishwa kwenye gateway**. Production bado ina `allowAllBudget()`.
Pure reducer haina tenant identity, auth, storage, concurrency au rollover:
future tenant-scoped Durable Object lazima i-serialize na ku-persist transitions
kabla ya side effect, ihifadhi deduplication/tombstones na ifanye reconciliation.
In-flight charge haiwezi kuondolewa kwa muda pekee. Actual overage inahifadhiwa
kwa uaminifu, si kudai cap imeheshimiwa kwa kufuta gharama.

Bado: DO wiring/fail-closed admission, policy-derived tenant caps, conservative
provider ceilings, restore drills, alerts, SLO/load tests, invoice reconciliation
na measured cost acceptance. Usage UI ina recorded ledger totals tu, si invoice
wala guarantee ya billing.

## Phase 6: optional scaling

Scale work ya spec si prerequisite ya kudai MVP acceptance. Partitioning,
provider expansion na operational scale measurements hazijafanywa hapa.

## Ushahidi wa majaribio wa batch hii

- Sandbox: workspace lint/typecheck/build/test zimepita. Core tests 163;
  web tests 48; API tests 557 (pamoja na PGlite migrations + `app_user` console
  tests). Hizi si live Neon/provider/browser acceptance.
- Core mpya: HITL 23 tests; reservation ledger 12 tests.
- Console mpya: API 20 tests (route 12, migrated SQL 8); web 14 tests
  (transport/projection/cancel 11, React controls/stale response 3).
- Generated OpenAPI inajumuisha GET routes mpya; drift check imepita sandbox.
- Vercel clean build sasa inabuild workspace dependencies kabla ya web; bila
  `contracts/dist` build ya zamani ilifail (TS2307), mpya imepita. Hii si live
  deployment acceptance; GitHub/Vercel status ya commit mpya inakaguliwa tofauti.
- GitHub Actions `.github/workflows/ci.yml` tayari ina workspace gates na
  isolated PostgreSQL migrations/RLS/multi-session suite. Hakuna workflow
  inayobadilishwa kuwa auto-deploy/auto-paid run hapa.

### Mpangilio wa kuendelea bila kupunguza safety

1. Durable approval evidence + authenticated decision/re-auth flow + Workflow
   waiting, kisha atomic action execution claim na audited outbox.
2. Tenant Durable Object budget coordinator, persist-before-dispatch, denial and
   settlement/reconciliation integration; si kuondoa limits ili tests zipite.
3. Synthetic staging ingestion → retrieval → agent baada ya Python host
   kuamuliwa bila kurudia Oracle iliyositishwa.
4. Explicit approved deployment/model/load/restore runs, kisha acceptance report
   yenye artifacts halisi. Usimark phase kuwa complete kwa sababu CI ni green.
