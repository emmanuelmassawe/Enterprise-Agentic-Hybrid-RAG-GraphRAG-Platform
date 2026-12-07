# Clerk login na browser smoke tests (staging tu)

`apps/web` sasa ina login/check page ndogo; si full product console. Haifanyi
model calls, uploads, conversations au auto warmups. Buttons ni manual. Haionyeshi
JWT, user/tenant echo au raw error body. Token hupatikana kwa Clerk `getToken()`
kila authenticated check; app haiiandiki kwenye logs/localStorage/sessionStorage.
Clerk SDK yenyewe inasimamia session cookies/cache zake; hili si dai kwamba
browser/SDK haihifadhi authentication state. Usishare browser HAR/network exports.

## 1. Frontend public configuration

Weka **build-time public environment variables** kwenye hosting project ya web:

| Variable | Thamani |
| --- | --- |
| `VITE_API_BASE_URL` | `https://platform-gateway-staging.emmanuellelo.workers.dev` |
| `VITE_CLERK_PUBLISHABLE_KEY` | `pk_test_…` kutoka Clerk dev app `up-reptile-7618.clerk.accounts.dev` |

Clerk Dashboard → dev application hiyo → API keys → **Publishable key**.
**Usitumie Secret key (`sk_…`)**. VITE values zinaingia kwenye public JS bundle.
GitHub `staging-evals` Secrets haziendi frontend hosting automatically.
Usi-copy Environment yote kutoka backend kwenda frontend.

Page inafail closed ikiwa config haipo, gateway ni tofauti, key si `pk_test_`,
au decoded Clerk host hailingani na app iliyopitiwa review. Hii ni staging-only
console: kwa account/domain nyingine, badilisha `src/config.ts`, CSP na tests
pamoja kupitia review; hakuna input field ya kupeleka token kwa arbitrary API.

## 2. Deploy static web (dashboard, si local computer)

Repo tayari ina `apps/web/vercel.json`; hii runbook hutumia static Vercel project:

1. Review/merge changes na subiri green main CI.
2. Hosting dashboard → import GitHub repository hii kama **frontend project**.
   Chagua Root Directory **`apps/web`**, framework **Vite**. Hakikisha monorepo
   build inaweza kusoma workspace files nje ya Root Directory ikiwa dashboard
   ina option hiyo. Hakuna backend/server functions zinazohitajika.
3. Build command: `pnpm --filter @platform/web run build`; output: **`dist`**;
   install: pnpm/frozen lockfile ya repo (repo pins pnpm 10.0.0). Node **22**.
4. Weka public vars za sehemu 1 kwa deployment environment unayotumia. Redeploy
   frontend baada ya build-time var change; hakuna key inayoingizwa kupitia chat.
5. Tumia stable **HTTPS frontend origin**, si preview inayobadilika kila commit.
   `vercel.json` CSP/security headers lazima zitumike kwenye deployed responses.
   Static hosting nyingine inahitaji headers zilezile kwa njia yake; Vite preview
   peke yake hai-install Vercel response headers.

CSP sasa inaruhusu exact staging gateway na exact Clerk dev Frontend API host
kwa connect/scripts, Clerk image host, na `challenges.cloudflare.com` kwa Clerk
bot challenge scripts/frame. `cdn.protect.clerk.com` inaruhusiwa kwa Clerk Protect
bootstrap scripts, na `worker-src 'self' blob:` inaruhusu Clerk background workers
bila kuongeza blob kwenye script-src. Hakuna wildcard, unsafe-eval, frame embedding ya
console, backend proxy au production API destination. Inline styles zinahitajika
kwa hosted Clerk UI. Existing `api.example.com` placeholders zimeondolewa hapa.
Ikiwa Clerk flow nyingine inahitaji origin mpya, review specific origin na tests;
usiweke `*` au kuzima CSP. Anza existing-user email/password/code sign-in; OAuth,
new sign-up, organization management na custom callbacks si acceptance ya PR hii.

## 3. Ruhusu frontend origin kwenye gateway

GitHub → Settings → Environments → `staging-evals` → **Variables**:

`CORS_ALLOWED_ORIGINS=https://YOUR-STABLE-FRONTEND-HOST`

Tumia origin tu: scheme + hostname (+ explicit port ikiwa ipo), bila path/trailing
slash. Ikiwa origins ni zaidi ya moja, comma-separated exact HTTPS origins tu.
Usitumie `*`. Kisha endesha **Workers staging deploy workflow mpya** baada ya main
CI kupita ili gateway ipokee CORS var. Frontend deploy pekee haisasishi gateway.
Usiunde public API route; `platform-api-staging` ibaki private.

Clerk dev app inaweza kuweka limits kwa deployment domains/redirects. Ikiwa
Dashboard ina domain/redirect allowlist, ruhusu frontend origin halisi tu. Page
hutumia hash-based `<SignIn>` na sign-up link imezimwa. Hakuna Clerk Secret Key
inayoongezwa kwa frontend au gateway verifier. Sign out hurudi `/` kwenye origin
hiyo hiyo.

## 4. Server-controlled tenant claim (muhimu kabla ya ping)

Users pekee hawatoshi: gateway verifier inahitaji JWT `sub` na `tenant_id` (au org
claim, lakini Clerk `org_…` si Neon UUID). Kwa smoke tests, tumia tenant UUID ya
**synthetic staging** unayoisimamia, si ID inayochaguliwa na user kwenye page.

- Neon staging SQL Editor inaweza kusoma existing tenants kwa owner:
  `SELECT id, name FROM tenants ORDER BY created_at LIMIT 20;`
- Ikiwa hakuna tenant, simama: identity/tenant provisioning ya staging inahitaji
  hatua iliyoreviewiwa tofauti. Migrations haziseed tenant fixtures; usiendeshe
  destructive DB-test scripts dhidi ya live staging ili kupata tenant.
- Clerk Dashboard → user wa synthetic staging → **Public metadata** inayowekwa na
  admin, mfano `tenant_id` yenye existing Neon UUID, na `role` yenye `member`.
  Usitumie `unsafeMetadata`, browser input au frontend inayoweza kuandika claim.
  Public metadata si secret, lakini kuibadilisha ni privileged operation.
- Clerk session token customization (Sessions → token editor, jina la menu
  linaweza kutofautiana): ongeza top-level custom claims zinazosomeka na verifier:

```json
{
  "tenant_id": "{{user.public_metadata.tenant_id}}",
  "role": "{{user.public_metadata.role}}"
}
```

Haya ni **session token customizations**, si JWT template tofauti: page hutumia
`getToken()` bila template. Hakikisha live Clerk app inasupport syntax hiyo na
preview ya claims ina UUID/role halisi, si empty/template literal. Usipaste session
JWT kwenye online decoder au chat. Sign out/sign in upya baada ya claims change.
Backend verifier pekee ndiyo inayothibitisha signature/issuer; page haiamini
client-side decoded claims kama authorization proof.

Kwa conversation/document tests baadaye, Neon `users.external_user_id` lazima
ilingane na Clerk `sub` na tenant yake. Page hii haiprovision user/tenant, haibadilishi
roles, wala haipeani admin automatically. Warmup success haihakikishi kwamba row
ya tenant/user ipo au tenant isolation acceptance imepita.

## 5. Verify katika browser

Hakuna checks zinazoanza automatically baada ya page load/login. Bofya kwa order:

1. **Gateway health** (public): HTTP success na `status: ok`. Hii si auth/DB proof.
2. **Sign in** kwa existing test user. Token haionyeshwi/copy/download.
3. **Authenticated API ping**: inahitaji HTTP success + `pong: true`. Hii inakagua
   Clerk verification na gateway→private API signing/binding, si database.
4. **Database warmup**: manual **POST**; success inahitaji `warmed: true`.
   HTTP 200 + `warmed: false` ni **NOT PASSED**, si success. Inaweza kuamsha Neon na
   kugusa tenant/cache queries; hakuna LLM/model request. Free CPU limits bado zipo.
5. **Sign out**: results zinafutwa, in-flight request inafutwa na authenticated
   buttons zinadisable session ikitoka. Session-switch stale responses hazionyeshwi.

Requests zina 20s timeout, no retries, no redirects na no cookies kwa gateway
(`credentials: omit`); Bearer JWT hutumwa kwa fixed HTTPS gateway tu. Response
body/tenant context/raw transport exceptions hazionyeshwi. Fixed safe result
messages tu. UI tests/mock sessions si uthibitisho wa live Clerk/CORS/CSP flow.

401 inaweza kuwa missing/expired session, issuer au tenant claim; 403 access;
429 rate limit. Gateway sasa ina outer CORS/security response policy inayofunika
pia early auth/limit rejections: allowed exact frontend origin inaweza kusoma
HTTP 401/429 badala ya generic fetch failure. Disallowed origins hazipewi CORS
headers, wala upstream hairuhusiwi kupanua allowlist. Generic network failure
bado inaweza kuwa CSP, TLS, network, wrong origin, timeout au failure kabla ya
Worker response. Usizime auth/RLS ili kupita. Angalia reviewed origin/claim
settings; share fixed result message tu, si HAR/JWT.
Usipaste passwords/Gemini/R2/signing secrets kwenye page.

## Scope na gharama

Hii si authorization/security audit, ingestion acceptance, measured latency,
agent quality eval au product frontend. Smoke probes si tenant adversarial tests.
Hakuna telemetry SDK ya app iliyoongezwa; Clerk SDK inaweza kufanya own auth-related
network traffic. Hakuna live deployment au user provisioning inayofanywa kwa
kuongeza files hizi. Operator huapprove frontend na gateway deployment. Hakuna
billing change, paid model eval au production data iliyoidhinishwa.

### Health PASS lakini authenticated checks zinaonyesha “Check unavailable”

Old gateway code iliruka CORS/security response headers wakati auth, rate limiter,
kill switch au budget middleware ilirudisha response mapema. Kwa hiyo CORS
preflight na public health zingeweza kupita, lakini actual 401 ikafichwa na
browser. Regression tests zinareproduce bug hiyo; fix ina outer response policy
kwa all handled statuses na exact configured origins. Signature/issuer/tenant
claim checks bado lazima zipite. Hii ni error visibility fix, si auth bypass.

Baada ya review/merge na green main CI, endesha **Workers staging deploy mpya**
kwenye main ili gateway ipate fix; hakuna DB migration/password reset inayohitajika.
Frontend rebuild haihitajiki kwa gateway fix hii. Kisha sign out/sign in, jaribu
ping na share fixed result message. Ikiwa sasa ni HTTP401, kagua admin-controlled
tenant claim kwenye session (sehemu4) badala ya kubadili DB credentials. Ikiwa
bado generic, kagua origin/CSP/network bila kupaste tokens au HAR.

### Clerk CSP violations na HTTP401 ni signals mbili tofauti

Browser reports zimeonyesha blob Worker blocked kwa sababu worker-src haikuwepo
(fallback script-src), na bootstrap script ya `cdn.protect.clerk.com` blocked.
Frontend CSP fix inaongeza worker-src self/blob na exact Protect CDN kwenye
script-src tu; connect-src, frame-src na existing gateway/auth allowlists
hazijapanuliwa. CSP haizimwi na hakuna unsafe-eval au script unsafe-inline.
Blob workers ni capability inayoruhusiwa kwa SDK; si general script-source
allowance. Ikiwa SDK baadaye inahitaji origin nyingine, review violation halisi;
usiweke wildcard au kunakili dynamic instance/session URLs kwenye config.

Hii inahitaji **frontend Vercel redeployment ya main mpya**, si Workers redeploy
au DB migration. Baada ya frontend build deploy, hard-refresh, sign out/sign in,
na check kwamba response CSP ina directives mpya. Browser mock/static tests
haziwezi kuthibitisha SDK/live CSP resources zote; live flow bado ijaribiwe.

HTTP401 kutoka `/v1/ping` inathibitisha request imefika gateway na kukataliwa,
si kwamba database imeharibika. CSP fix haihakikishi token/tenant claim success.
Kagua session claim `tenant_id` yenye UUID halisi kutoka admin-controlled metadata
(sehemu4); app hutumia default `getToken()` session, si named JWT template.
Pia issuer/JWKS na public key lazima ziwe dev app hiyo hiyo. Baada ya claim change
sign out/sign in. Usishare JWT au private metadata/credentials katika issue/chat.

## 6. Kama tenants table iko tupu: manual synthetic tenant workflow

Migrations haziongezi tenant. Workflow **Staging synthetic tenant (manual)**
(`.github/workflows/staging-tenant.yml`) huunda row MOJA yenye ID ya kudumu,
name `Synthetic staging smoke tenant`, plan `free`, status `active`.
Haitengenezi Clerk user/claims, Neon user mapping, content au model calls.

Baada ya PR review/merge na green main CI:

1. Hakikisha `staging-evals` Environment variables `STAGING_NEON_HOST` na
   `STAGING_NEON_DATABASE` zinaelekeza **current staging branch**, si production.
   Shared URI validation inalinganisha host/database; haiwezi yenyewe kujua Neon
   branch ni staging. Reviewer lazima ahakiki target. Usitume URL/password chat.
2. Existing Environment secrets `STAGING_DATABASE_OWNER_URL` na
   `STAGING_APP_DB_PASSWORD` zinatumika kwenye shared validation. App password
   haiwekwi SQL wala kubadilishwa, na haipitishwi kwa psql na workflow hii.
   Hakuna secret mpya inayohitajika; usirotate passwords kwa ajili ya tenant.
3. GitHub → Actions → **Staging synthetic tenant (manual)** → Run workflow →
   branch **main**. Confirmation: `CREATE_SYNTHETIC_STAGING_TENANT`.
   Main-only gate, exact successful main CI gate, staging Environment approvals
   na shared control-plane concurrency bado vinatumika.
4. Baada ya PASS, log ina `Clerk Public metadata tenant_id: ...`. ID si secret.
   Tumia ID hiyo kwa synthetic test user pekee katika Clerk Public metadata,
   pamoja na `role: member`; fuata session token customization kwenye sehemu4.
5. Sign out/sign in, kisha manual authenticated ping na warmup.

Workflow inatumia transaction moja, fixed constants na transaction advisory lock;
rerun haitengenezi row nyingine. Row yenye same ID lakini name/plan/status au org
mapping tofauti inafanya workflow FAIL bila ku-overwrite. Haidisable RLS wala
kubadilisha role/password. SQL/driver output inafichwa; validation/gate messages
pekee zinaonekana. Connection ikikatika baada ya COMMIT, outcome inaweza kutokuwa
wazi: rerun ni salama na itathibitisha row badala ya kuunda duplicate.

Owner insert permission na schema iliyomigrate zinahitajika. Schema/privilege
failure si ruhusa ya kuzima RLS. Usirun destructive test fixtures kwenye staging.
Workflow hii haitoi uthibitisho wa live Clerk authentication, user mapping au
full tenant isolation acceptance. Output ID inaonyeshwa tu baada ya gate success.

### Authenticated ping HTTP403 baada ya kuweka tenant claims

Usipandishe user kuwa admin kama njia ya kutatua hili. `/v1/ping` haina
admin-role/DB-row lookup; API middleware kwanza inahitaji gateway marker na
nonempty X-Request-Id/X-Tenant-Id, kisha inaverify signature. Fixed UI wording ya
403 ni generic; si uthibitisho kwamba tenant row/role ndiyo imekosewa.

Regression ilipatikana: gateway ilitengeneza request ID kwa log/response lakini
forwarding/signing ilitumia incoming header pekee (empty kama browser haikutuma).
Hii husababisha private API missing-marker-context HTTP403 hata Clerk token
ikiwa imepita. Fix inahifadhi ID mara moja kwenye request context, kisha huitumia
kwa forwarded X-Request-Id, marker signature na final response header. Empty
incoming ID pia hubadilishwa na generated ID. Private API signature/freshness
checks hazijalegezwa. Tests zinatumia browser-style requests bila request-id,
empty ID na supplied ID kwa member ping/warmup, na verifier kwenye fake binding.
Hizi si live Clerk/Workers integration acceptance.

Baada ya review/merge na green main CI, run **Workers staging deploy mpya** kwenye
main. Hakuna DB migration, role elevation, secret reset au frontend rebuild
inayohitajika kwa request-ID fix. Kisha manual ping → warmup. Ikiwa 403 inaendelea,
kagua service binding destination na shared signing-secret deployment kwa njia
salama; usitume secret/marker/JWT kwenye chat. Usidisable private API marker check.

### Warmup HTTP200 yenye warmed:false baada ya auth kupita

Hii ina maana API warmup handler imefikiwa, lakini `health.warm()` imethrow.
HTTP200 ni best-effort response, **si warmup success**. Usibadili Clerk role,
password au kuunda tenant nyingine kwa kutegemea result hii pekee.

Warmup adapter sasa hutumia shared `withTenantReadOnly`: BEGIN → READ ONLY →
transaction-local tenant context → explicitly tenant-filtered queries → COMMIT
(au ROLLBACK). RLS haijazimwa. Chunk touch ni EXISTS yenye LIMIT1, si count(*)
ambayo inge-scan kila matching chunk licha ya LIMIT1 baada ya aggregate.
Regression tests hutumia migrated embedded PostgreSQL, app_user role, empty
pooled tenant setting, invalid UUID na revoked privileges/rollback. Old code
inashindwa transaction/context contract assertion; hilo si uthibitisho wa
specific live error wala Neon WebSocket/TLS connectivity.

Baada ya reviewed merge, green main CI na **Workers staging deploy mpya**, run
manual warmup tena. Hakuna DB migration, frontend rebuild au credential change
inayohitajika kwa adapter fix. Ikiwa bado warmed:false:

- Cloudflare Dashboard → Workers & Pages → **platform-api-staging** →
  Observability/Logs (jina la tab linaweza kutofautiana). Fungua logs kabla ya
  manual warmup ikiwa unatumia live view; usiendeshe check loop/keep-alive.
- Tafuta event `database warmup failed` kwa request ID/time ya check. API ina-log
  `category` kutoka fixed allowlist, si raw error, SQL, token au database URL.
- `database_auth`: role/login/password verification; `database_connection`:
  SQLSTATE connection class; `database_permission`: DB privileges;
  `database_schema`: missing relation/column/schema; `database_input_or_context`:
  invalid SQL input/context; `database_query_cancelled`: statement cancelled;
  `unclassified`: code haijulikani/haipo, **si uthibitisho** wa network au auth.
- Share category na check outcome tu; usipaste full request headers/HAR, SQL,
  secrets, connection URLs au tokens. Logs zikikosekana, hilo si success proof.

`warmed:true` bado si user mapping/provisioning, content retrieval au full tenant
isolation acceptance. Adapter touch haina sharti la tenant row kuwepo; existing
tenant provisioning ina-reviewiwa tofauti. No model/provider call or retries added.

### database_auth kwenye Worker lakini deploy preflight imepita

Deployment preflight hutumia native psql/libpq. API hutumia
`@neondatabase/serverless` Pool kupitia Neon WebSocket dialect. Hivyo native
login success si runtime WebSocket proof. `database_auth` ni fixed category ya
SQLSTATE28000/28P01, si uthibitisho kwamba password pekee imekosewa. Usibadili
Clerk claims, RLS, database role, password au Worker secret manually kwa guess.

Workflow mpya **Staging database runtime probe (read-only)** inatumia same
`NeonPoolDialect` na `NeonHealthStore`, na exact unmodified
`staging-evals` secret `STAGING_DATABASE_URL`. Haipokei owner URL au Cloudflare
API token; hakuna deployment, migration, role/password changes, seeds, model
calls au periodic keep-alive. Transactions ni READ ONLY na LOCAL tenant context.
SQL hureturn role-safety boolean tu (si rows za content au connection fields).
Probe hutumia synthetic staging UUID iliyoundwa na tenant workflow.

Baada ya reviewed merge na green main CI:

1. Hakiki Environment `staging-evals` host/database bado ni current staging,
   si production. Input validation hulinganisha target lakini haiwezi kutambua
   staging intent kutoka Neon hostname pekee.
2. GitHub Actions → **Staging database runtime probe (read-only)** → Run workflow
   → **main** → confirmation `PROBE_STAGING_DATABASE_ONLY`.
3. Fungua job **probe**, step **Probe staging database with Worker WebSocket
   dialect (no deployment)**. Share `START`/`PASS`/`FAIL` fixed lines tu; usitume
   secret, URL, SQL au raw provider diagnostics.
4. FAIL kabla ya login PASS yenye `category=database_auth`: WebSocket driver
   imekataa login hata kwa current GitHub URL; si proof ya manually edited Worker
   secret. Kagua transport/auth/URL handling kwa ushahidi kabla ya password reset.
5. Login PASS lakini warmup FAIL: login imepita; tumia last START na safe category
   kutenganisha schema/permission/context/query failure.
6. Zote PASS lakini live Worker bado false: chunguza Worker active version,
   bound secret/environment na Workers-specific runtime differences. Node22
   Actions success si proof ya live Workers TLS/WebSocket/network behavior.

Probe ina connection/query timeouts na job timeout, ina-cleanup pool na inarudisha
nonzero exit baada ya failure. No automatic retries. Error messages/SQL/DSNs
hazichapishwi; unknown SQLSTATE hugeuzwa `unclassified`. Offline tests hazifanyi
live connection. Workflow haijirun yenyewe baada ya merge.

#### Probe ikisema input_validation kabla ya connection

Hii si WebSocket login failure: hakuna database command iliyojaribiwa. Generic
message ya awali ilificha field iliyokataliwa. Updated probe ina-log fixed
`input_validation category=...` bila values, URL fragments, password length/hash
au raw parser exception. Hakuna validation rule iliyolegezwa.

- `confirmation`/`main_ref`: new manual run lazima iwe main na confirmation sahihi.
- `url_missing`/`url_format`/`url_parse`: secret haipo, ina wrapper/whitespace/control
  au URI syntax haiwezi kusomeka. Usi-copy secret hapa.
- `host_config`/`host_mismatch`/`url_port`: direct Neon target config/match/port.
- `url_scheme`/`url_fragment`: PostgreSQL URI only, no fragment; password reserved
  characters lazima ziwe URL-encoded.
- `username`/`username_encoding`: username lazima iwe app_user na URI encoding halali.
- `database_config`/`database_encoding`/`database_mismatch`: config au database URI path.
- `password_encoding`: percent-encoded password haiwezi kudecode kama UTF-8 URI
  component (mfano literal percent iliyounda invalid percent sequence). Hii ni
  parser input issue, si proof password yenyewe ni wrong. URL field iwe encoded
  exactly once, wakati app-password secret ni raw. Usirotate bila review.
- `password_short`/`password_control`: minimum raw decoded password length/control rule.
- `sslmode`/`query_options`/`channel_binding`: reviewed query options/duplicates/TLS rule.

Baada ya merge na green main CI, **new run** ya read-only probe kwenye main ndiyo
itatumia diagnostics mpya. Re-run failed run ya zamani bado hutumia old commit.
Hakuna Workers deploy, DB migration au frontend rebuild inayohitajika kwa
validation diagnostics hizi. Share fixed category tu; rekebisha relevant input
baada ya kujua category, si kubadilisha secrets zote kwa kubahatisha.

#### Kutatua password_encoding bila kunakili secret au ku-encode mtandaoni

Chaguo jipya **database_url_source** lipo kwenye read-only runtime probe na
Workers staging deploy. Default ni **existing_url** (tabia ya zamani, hakuna
silent switch). Kwa `password_encoding`, chagua **app_password** ili shared
Python helper ijenge canonical URI kutoka:

- `STAGING_APP_DB_PASSWORD`: raw password iliyohifadhiwa kwenye `staging-evals`
  na kutumiwa na migration kuweka password ya `app_user`;
- `STAGING_NEON_HOST` na `STAGING_NEON_DATABASE`: reviewed current staging target.

Helper inatumia `quote(..., safe="")` ku-encode password/path exactly once,
fixed username `app_user`, port5432, sslmode=require na channel_binding=require.
Literal `%FF`, `%2F`, `@`, `#`, slash, quotes na Unicode kwenye **raw** password
zina-encodeiwa kama data, si URI syntax. Raw secret haipaswi kuwa password
iliyokwisha-URL-encodeiwa. Minimum length/no NUL-CR-LF/placeholder checks bado zipo.
Helper haibadili password, GitHub secret au Neon configuration. Hakuna owner URL,
credential argv, GITHUB_ENV, connection URL logging au secret artifact.

Baada ya reviewed merge na green main CI:

1. **NEW** run ya **Staging database runtime probe (read-only)** kwenye main:
   confirmation `PROBE_STAGING_DATABASE_ONLY`, database_url_source **app_password**.
2. Ikiwa role/login na warmup zote PASS, **NEW** run ya **Deploy Workers staging
   (manual)** kwenye main: confirmation `DEPLOY_SYNTHETIC_STAGING`, na
   database_url_source **app_password** pia. Deploy bado inafanya independent
   app_user login/privilege/RLS gate kabla ya Cloudflare mutation.
3. Jaribu frontend manual ping → warmup baada ya deployment success.
4. Ikiwa probe imefika WebSocket login lakini database_auth bado ipo, simama:
   raw secret inaweza kutolingana na installed DB password au kuna runtime/auth
   issue nyingine. Hii si ruhusa ya ku-reset password/migrate blindly.

Hakuna migration au frontend rebuild inayohitajika. Malformed legacy
STAGING_DATABASE_URL hairekebishwi/kuandikwa upya automatically: app_password
mode **haiitumii**. Chagua app_password tena kwa runs zinazofuata mpaka legacy
URI irekebishwe kwa njia iliyoreviewiwa. Usichague existing_url ukitarajia helper
ibadilishe secret. Canonical URI hutumiwa privately kwa native deployment gate
na Worker version-bound DATABASE_URL; probe hupokea URI hiyo ndani ya child env
tu, si raw password secret. No live acceptance claimed until user runs checks.

## Baada ya connection checks: offline upload prerequisites

Oracle provisioning imesitishwa kwa sasa. Kazi ya user mapping/global embedding
space/nullable upload lookup inaweza kuendelea bila live ingestion au model calls:
angalia [staging upload prerequisites](staging-upload-prerequisites.md).
Smoke PASS si ruhusa ya kuanza `/complete` wakati Python consumer host haijathibitishwa.
