# Staging migrations na Workers deploy kupitia GitHub Actions

Mwendelezo wa `docs/cloudflare-staging.md`. Hizi ni workflows mpya; hazifanyi kazi
kwenye Run workflow hadi changes zikaguliwe na ziwe kwenye default branch `main`.
Hakuna database migration au live deployment iliyofanywa kwa kuongeza files hizi.

## A. Ulichokwisha andaa

- Cloudflare KV `platform-cache-staging` na `platform-flags-staging`;
- private R2 bucket `platform-docs-staging`, bucket-scoped S3 credentials;
- queues `events`, `webhooks`, `ingest-jobs` (staging-only katika account hii);
- AI Gateway `platform-staging`;
- Neon branch `staging`, database-owner connection, **si destructive test branch**;
- Clerk test application na users wawili.

Account ID na KV IDs si passwords. Unaweza kuzitaja, lakini hauhitaji: weka katika
GitHub **Environment variables** hapa chini. Usitume API keys, connection URLs,
passwords, user JWTs, signing secret au tokens kwenye chat/PR.

## B. `staging-evals`: Variables (non-secret)

GitHub repo → Settings → Environments → `staging-evals`. Weka required reviewers,
zuia self-review na restrict deployment branches kwa `main` ikiwa plan inaruhusu.
Workflows zinakagua `main` na successful **CI ya commit hiyo hiyo kwenye main (push au manual CI)** pia; hii
si mbadala wa Environment protection au review ya code inayopokea secrets.

| Variable | Thamani |
| --- | --- |
| `CLOUDFLARE_ACCOUNT_ID` | Account ID halisi, herufi/namba 32 za hex |
| `STAGING_CACHE_KV_ID` | ID ya `platform-cache-staging` |
| `STAGING_FLAGS_KV_ID` | ID ya `platform-flags-staging` (tofauti na cache) |
| `STAGING_NEON_HOST` | Direct hostname ya branch `staging`: `ep-….neon.tech`, bila scheme/path/password, si `-pooler` |
| `STAGING_NEON_DATABASE` | Jina halisi la database kwenye branch hiyo, mfano `neondb` ikiwa ndilo ulilochagua |
| `AI_GATEWAY_BASE_URL` | `https://gateway.ai.cloudflare.com/v1/ACCOUNT_ID/platform-staging` |
| `STAGING_LLM_TIER` | `free` au `paid`, ikilingana na Gemini project; synthetic data tu |
| `CLERK_ISSUER` | Issuer halisi ya Clerk dev application, mfano `https://YOUR-INSTANCE.clerk.accounts.dev` |
| `CLERK_JWKS_URL` | Issuer host hiyo hiyo + `/.well-known/jwks.json` |
| `CORS_ALLOWED_ORIGINS` | Optional, origin halisi ya frontend ya HTTPS; acha empty kwa server/Actions clients, si `*` |
| `MAINTENANCE_TENANT_IDS` | Optional UUIDs za staging tenants, comma-separated; daily cleanup haitafanya kazi ikiwa haijawekwa |

Renderer inafail ikiwa values zinakosekana/ni placeholders. Inatoa config zenye
non-secret values pekee; hai-copy environment yote. Host/database allowlist ni
uthibitisho wako wa target, si uwezo wa code kutambua branch name ya Neon. Linganisha
Neon **Connect → branch staging** kabla ya kuzi-save.

### Clerk gateway vars zinazohitajika

Ni **`CLERK_ISSUER` na `CLERK_JWKS_URL`**, pamoja na `ENVIRONMENT=staging` ambayo
config inaweka yenyewe. Verifier ya sasa haihitaji `CLERK_SECRET_KEY` wala
`CLERK_PUBLISHABLE_KEY` kwenye gateway. Public frontend ya login ikiongezwa
itahitaji public publishable key yake; hiyo si sehemu ya verifier hii.

JWTs lazima ziwe na `sub`, server-controlled `tenant_id` yenye **Neon tenant UUID**,
na role sahihi. Clerk `org_…` ID si PostgreSQL UUID. Neon user rows lazima ziwepo
zikiwa na `external_user_id` ya Clerk user. Usibadili gateway kuwa `dev` wala
kuamini tenant/role kutoka request headers/body ili kupita provisioning hii.

## C. Environment Secrets

| Secret | Target/kazi |
| --- | --- |
| `STAGING_DATABASE_OWNER_URL` | Ipo tayari; migration job tu, direct TLS connection ya owner role (mfano `neondb_owner`), si `app_user` |
| `STAGING_APP_DB_PASSWORD` | **Mpya kabla ya migrations**: password random yenye angalau characters 32, tofauti na owner password; password manager inaweza kutengeneza characters za URL-safe |
| `STAGING_DATABASE_URL` | Baada ya migrations, direct TLS connection ya `app_user` yenye password hiyo hiyo; deploy job/runtime tu |
| `CLOUDFLARE_API_TOKEN` | Account-restricted deploy token; si Global API Key, si R2 S3 secret |
| `GATEWAY_SIGNING_SECRET` | Random high-entropy angalau characters 32; thamani moja huwekwa kwenye Workers wote wawili |
| `R2_ACCESS_KEY_ID` | S3 access key ya bucket ya staging |
| `R2_SECRET_ACCESS_KEY` | S3 secret ya bucket ya staging |
| `GEMINI_API_KEY` | Synthetic testing Gemini project key |

Ikiwa S3 secrets uliweka kwa majina mengine, copy/rename kwenye majina **hayo hayo**
(hakuna kutuma values hapa). `R2_ACCOUNT_ID` inawekwa kama runtime var kutoka
`CLOUDFLARE_ACCOUNT_ID`, kwa sababu bucket na Workers ziko account hii hii.

Deploy token ihusishwe na account hii pekee na ruhusa za Workers Scripts, KV
namespace bindings, Queues, Workflows, Workers AI na rate-limit bindings kulingana
na Cloudflare token permission catalog ya account. Haina haja ya Zone/DNS kwa
workers.dev. Token yenye permissions chache itafail closed; **usiibadilishe kuwa
Global API Key**. Kagua/ongeza permission maalumu inayokosekana. Resource IDs pekee
hazitoshi kubypass Cloudflare account plan/permissions.

## D. Run migration workflow kwanza

1. Review/merge changes, subiri **main CI** iwe green kwa commit mpya.
2. Hakikisha Variables za Neon na Secrets za owner/password zimewekwa.
3. Actions → **Staging schema migrations (manual)** → Run workflow → branch `main`.
4. Confirmation: **`MIGRATE_STAGING_ONLY`**. Approve environment deployment.
5. Soma gate outcomes (hakuna raw driver/SQL/password logs):
   - role iliyopo lazima isiwe na superuser/BYPASSRLS/CREATEDB/CREATEROLE/replication,
     membership au public table/schema/database ownership inayoweza kupita RLS;
   - ikiwa haipo, `app_user` inaundwa **NOLOGIN bila password** kabla ya baseline;
     hivyo baseline haitawahi kuweka CI placeholder login password;
   - migrations zote za repo zinapita; **hakuna fixtures**;
   - ndani ya **transaction moja**, role safety inakaguliwa tena, password yako
     inawekwa kutoka Secret, login inawezeshwa na full schema contract inapita;
     contract inahitaji LOGIN, kwa hiyo haiendeshwi tena kabla ya password setup;
   - transaction inacommit tu ikiwa contract yote imepita; failure inarollback
     password/login changes, bila kubadilisha masharti ya contract au RLS;
   - connection mpya ya `app_user` inajaribiwa kwa password hiyo: non-bypass login
     na fail-closed tenant visibility.
6. Neon Connect → branch `staging` → role `app_user` → pooling OFF. Hifadhi connection
   URL yenye TLS kama Secret **`STAGING_DATABASE_URL`**. Password iwe ile ya
   `STAGING_APP_DB_PASSWORD`; usibonyeze password reset bila kusawazisha secrets.
   Ikiwa unatengeneza URI mwenyewe, percent-encode username/password kwa usahihi.

Hii haitatumia `scripts/neon-test.sh` au kubadilisha password kwa random ya CI.
Haifanyi auto-demote role yenye BYPASSRLS: role hatari ikipatikana, workflow
itasimama **kabla ya migrations** ili operator aikague badala ya kuficha tatizo.

Migrations si transaction moja ya files zote: failure inaweza kuacha baadhi ya
schema changes zikiwa committed, au role mpya ikiwa NOLOGIN. Finalization transaction
ikifeli, password/login changes ndani yake zinarollback (kwa role iliyopo, hali ya
awali inabaki). Hii hairudishi nyuma migrations zilizocommit kabla yake. Transaction
ikicommit lakini actual app login check ikafeli, password/login changes zinabaki;
usidai rollback, kagua host/role/credentials.
Files zilizopo zimeandikwa kwa idempotent rerun, lakini review error kabla ya rerun.
Workflow concurrency inazuia migration/deploy kuingiliana **ndani ya repository
hii tu**, si SQL editor au clients wa nje. Usikimbize destructive Neon testing
workflow dhidi ya staging hii. Owner password iliyowahi kushirikiwa bado irotatiwe.

### Ikiwa run ya zamani ilisimama kwenye `START: Schema contract`

Wrapper ya awali ilikuwa na order bug: role mpya ilikuwa NOLOGIN, lakini schema
contract inahitaji `rolcanlogin=true`, kabla wrapper haijafikia password/login
installation. Hii imereproduciwa kwa embedded PostgreSQL na migrations zote.
Usibadilishe secrets, ku-enable LOGIN kwa mkono, kufuta role, au kuzima contract.
Baada ya fix merge na green main CI, anza **Run workflow mpya kwenye main**;
migrations zitarudiwa kwa idempotent SQL, kisha atomic finalization gate mpya.
Hili halihakikishi kuwa hakuna schema drift nyingine; full contract bado lazima
ipite na actual app login/RLS bado hukaguliwa baada ya COMMIT.

### Kutambua migration failure bila kuonyesha secrets

Script sasa inachapisha fixed, reviewed diagnostics pekee (si raw parser/psql
errors, URL, password au SQL text):

- `FAIL: input validation: … No database commands were run.`: ujumbe unataja
  setting/rule iliyokosewa, bila kuonyesha value. Kagua URI format (si `psql '…'`),
  exact staging host/database, TLS, allowed query options na app password >=32.
  `***` kwenye Actions inathibitisha masking, si usahihi wa secret value.
- `PASS: staging input validation`: local config checks tu, si database proof.
- `START: Owner connection (read-only SELECT 1)` / `PASS: …`: hutenganisha actual
  owner connection na gate ya role creation; hatua hii haibadilishi schema.
- `START: …` bila `PASS: …` inayolingana inaonyesha gate iliyofeli. psql exit 2
  inaonyeshwa kama connection failure, exit 3 kama SQL/script gate failure; haya
  ni makundi ya failure, si uthibitisho wa chanzo maalumu kama password au TLS.
- Failure baada ya role/migration/password gates kuanza inaweza kuwa imeacha
  changes committed. Usidai automatic rollback wala kufuta role ili kupita gate.

Ukiomba msaada, share `START:`, `PASS:` na `FAIL:` lines tu. Usishare `env:` block,
connection URLs au raw SQL diagnostics. Changes hizi hazileti runtime secrets
kwenye artifacts na hazilegezi target/privilege/RLS checks. Ili kutumia script
iliyorekebishwa, review/merge PR, subiri main CI, kisha **Run workflow mpya kwa
main**; rerun ya run ya zamani hutumia code/commit ya zamani.

## E. Run Workers deploy baada ya migrations

1. Hakikisha resources zote zipo na Secrets/Variables zote za B/C zimewekwa.
2. Actions → **Deploy Workers staging (manual)** → `main`.
3. Confirmation: **`DEPLOY_SYNTHETIC_STAGING`**. Approve environment deployment.
4. Workflow:
   - inahitaji successful main CI ya commit hiyo hiyo (push au manual);
   - offline safety/policy/bundle checks + workspace build;
   - renders configs kutoka `apps/*/wrangler.staging.jsonc`;
   - inajaribu actual `app_user` login/RLS/privilege gate **kabla ya Cloudflare mutation**;
   - dry-runs bundles zote mbili;
   - deploys `platform-api-staging` private kwanza, halafu public `platform-gateway-staging`;
   - inatumia pinned Wrangler **4.169.1** `deploy --secrets-file` ili secrets ziende
     pamoja na Worker version, si public unconfigured stub;
   - JSON secret files zina permissions 0600 katika private temp directory na
     zinafutwa; raw Wrangler logs hazichapishwi wala kuhifadhiwa kama artifacts.

Staging configs ni **separate configs**, si named environment. Commands zinatumia
`--config wrangler.staging.generated.json`, **si `--env staging`**. Generated files
zimegitignored; base configs hazisomi GitHub vars zenyewe.

API ina `workers_dev=false`, `preview_urls=false`, `routes=[]`. Gateway pekee ni
public, service binding yake `API` inaelekea `platform-api-staging`. Preview URLs
zimezimwa kwa wote. Gateway rate limiter ni binding halisi `RATE_LIMITER`, namespace
`1002`; base dev namespace ni `1001`. Queues bado ni `events`/`webhooks` ili consumer
handler itambue majina; usizi-rename bila code/test update.

Staging configs sasa **hazina custom `limits` overrides**: zinatumia CPU,
subrequest na quota limits za account/Workers plan yenyewe. Hii inaondoa custom
CPU setting iliyokataliwa kwenye Free plan; haiongezi CPU budget ya Free wala
kubadilisha billing. Free staging ni ya smoke tests kwanza (deploy, health,
Clerk auth na DB binding). Ingestion, signing/crypto, agent na model requests
zinaweza bado kufikia runtime limits; usizitangaze accepted kwa deploy tu.
Hizi si spend cap za provider. Usilete real tenant data kwenye
Gemini free tier; dashboard privacy/logging na billing controls bado ni jukumu la
operator. API Gateway authentication mode ikiwa inahitaji credential ya ziada
ambayo adapter haijawekwa kupeleka, deploy pekee haitathibitisha model calls.

Hakuna auto-rollback: API ikideploy na gateway ikafeli, partial deployment inaweza
kubaki. Rotation ya app password/signing secret inaweza kukatisha requests kati
ya hatua; hii si zero-downtime rollout. Review statuses, rekebisha config na rerun
kwa utaratibu. Workflows hizi haziendeshi paid model eval wala ku-deploy Python.

### Kutambua deploy failure kabla ya Cloudflare

Deploy script inachapisha `START:`/`PASS:` kwa non-secret config validation,
secret validation, DB preflight, bundle dry-runs na kila Worker deployment.
`***` kwenye Actions ni masking tu: haithibitishi URI, password length au token
permissions. Input validation failure sasa inataja rule/setting bila kuonyesha
value na kuthibitisha kuwa hakuna DB command wala Cloudflare deploy iliyoanza.

Hasa kagua `STAGING_DATABASE_URL` iwe URI ya `app_user`, direct staging host na
exact database, TLS, password ile ya migration (>=32 characters), si owner URL,
`psql '…'` wrapper au quotes. `GATEWAY_SIGNING_SECRET` pia inahitaji >=32 characters.
Usibadilishe Cloudflare permissions kwa failure inayotokea kabla ya DB preflight.

DB gate failure haifanyi Cloudflare deployment. Baada ya `START: staging api
deployment`, failure inaweza kuwa partial; kagua provider status kabla ya retry.
Raw provider errors bado hazichapishwi. Code fix hutumika kupitia **Run workflow
mpya kwenye main baada ya merge/green CI**, si rerun iliyopinned kwa commit ya zamani.
Share START/PASS/FAIL pekee; kamwe secret values au env blocks.

## F. Verify baada ya deploy

URL inayotarajiwa ikiwa subdomain yako bado ni `emmanuellelo.workers.dev`:

`https://platform-gateway-staging.emmanuellelo.workers.dev`

- `/healthz` → gateway health tu.
- `/readyz` ya gateway kwa sasa ina `api: skipped`: si Neon readiness proof.
- Bila JWT, conversation API irudishe 401.
- JWT ya staging → `/v1/ping` ithibitishe gateway→private API; `/v1/warmup` body iwe
  `warmed: true` (200 yenye `false` si success ya DB).
- User/tenant mapping → create conversation, kisha synthetic message, usage/audit
  zimepersist. Hii inaweza kuwa na gharama za provider.
- Thibitisha API haina workers.dev/custom/preview public access kwenye dashboard.

Python ingestion host, synthetic corpus/gold IDs, embedding accounting calibration,
reviewed baselines na live evals bado zinahitajika kwa Phase-3 acceptance. Usiwashe
`PHASE3_EVALS_ENABLED` kwa sababu deploy command imerudisha success tu.

### Cloudflare deploy inaanza lakini command inafeli

Ikiwa DB preflight na bundles zimepita lakini hakuna `PASS: deployed staging api`,
hii si URI-validation failure. API upload au resource updates zinaweza kuwa
zimefanyika kabla ya error. Kagua Workers & Pages → `platform-api-staging` →
Deployments na pia Workflow/Queues status kabla ya retry; gateway command
haiendeshwi baada ya API command kufeli.

Wrapper huchunguza combined Wrangler output kwa muda katika memory na kutoa
**fixed allowlisted categories tu**, kama authorization rejection, Worker
validation rejection au possible CPU/paid-plan requirement. Hai-print raw logs,
URLs, numeric error strings zisizotambuliwa au snippets; disk logs zimezimwa na
hakuna raw diagnostic artifact. Hints si uthibitisho wa root cause (output
inaweza kuwa na warnings zisizohusika). Unknown category hubaki generic badala
ya kuvuja data. Secret temp files zinafutwa hata command ikifeli.

Usiongeze Global API Key, ku-upgrade billing, kuondoa limits au kuongeza all-account
permissions kwa kubahatisha. Review safe category kwanza. Custom CPU override ya zamani ya 30000ms imeondolewa kwenye staging profile;
provider plan defaults sasa hutumika. LLM tier `free` si Workers billing plan. Deployment success na
model/Phase-3 acceptance bado ni mambo tofauti.

### Migration 0006: chunk HNSW rebuild

Main ilipata genuine filtered-ANN failure kwenye graph build moja. Migration
0006 inaongeza chunk graph connectivity na ku-REINDEX; recall/cardinality/RLS
gates hazijapunguzwa. Soma [ADR-0019](adr/0019-filtered-ann-graph-connectivity.md).
REINDEX hii inablock writes: chagua maintenance window, hakikisha hakuna writers
au real corpus kubwa kabla ya run. Main CI ikipita baada ya merge, endesha
**migration workflow mpya kwenye main kabla ya deploy** ili staging ipate index
settings mpya. Usiongeze timeout, privileges au bypass gates ili kulazimisha
rebuild ipite bila review. Local tests si live latency/Phase-3 acceptance.

### Workers Free smoke-test rollout

Ikiwa deploy ilikataa CPU setting, tumia code mpya ya main baada ya review/merge
na green CI: staging config haiombi tena custom CPU/subrequest overrides. Hakuna
Variable mpya, Secret change, DB migration mpya au billing upgrade inayohitajika
kwa config change hii. Base development config haijabadilishwa. Kagua partial
API deployment/resource status kwanza, kisha anza **Run workflow mpya** ya deploy
kwenye main na `DEPLOY_SYNTHETIC_STAGING` (si rerun ya commit ya zamani).

DB role/RLS preflight, bundle dry-runs, private API, Clerk auth na version-bound
secrets bado ni mandatory. Resources nyingine (Queues/Workflows/AI) zinaweza kuwa
na account availability/quota/permission requirements tofauti: kuondoa CPU
override si guarantee kuwa deploy nzima itapita. Usibadilishe permissions/billing
bila sababu maalumu. Mabadiliko haya hayazimi endpoints au scheduled handlers;
ni config compatibility change, si runtime feature restriction wala cost cap.
Anza health/auth/binding smoke tests; model calls/ingestion bado zinahitaji
approval na synthetic data, na zinaweza kufikia Free CPU limits. Capture fixed
safe error category ikiwa deploy itafeli, bila raw logs au secrets.

### Deploy/migrations zinasimama kwenye exact-commit CI gate

Green CI ya commit ya zamani au PR haitoshi. Gate inahitaji full `ci.yml` iwe
completed/success kwa **SHA hiyo hiyo**, branch `main`, repository hii, na event
`push` au `workflow_dispatch`. Manual CI inaendesha jobs zote zilezile; hakuna
quality/SQL/security gate inayorukwa. API/permission error inafail closed pia.

Ikiwa auto push CI haikuanzishwa baada ya merge:

1. Actions → **ci** → **Run workflow** → branch **main**. Manual trigger itapatikana
   baada ya mabadiliko ya workflow hii ku-review/merge kwenye main.
2. Subiri **jobs zote** zipite. Failure irekebishwe; usipite gate kwa CI ya zamani.
3. Anza **staging Run workflow mpya** kwenye main hiyo hiyo. Ikiwa main imepata
   commit nyingine tangu CI, commit mpya nayo inahitaji full CI.

Ikiwa run ipo lakini bado inaendelea, subiri. Ikiwa haipo kwenye Actions list,
check workflow enabled/Actions permissions na approval ya GitHub inayohitajika.
Hakuna staging Secret inayohitajika kubadilishwa kwa missing-CI failure. Gate
haianzishe CI/deployment yenyewe wala kuendesha polling/retry ili kulazimisha pass.

### CI gate CLI compatibility na diagnostics

Gate ya awali ilitegemea `gh api --slurp`, ambayo haipo kwenye gh 2.23.0 na
versions nyingine za zamani. CLI ikikataa flag, ujumbe generic uliifanya ionekane
kama missing/failed CI. Gate sasa hutumia `gh api --paginate` bila `--slurp`,
kisha standard-library JSON decoder inasoma successive JSON page objects.
Response yote inakaguliwa kabla ya success; malformed/trailing data hufail closed.

Log inaonyesha `CHECK: full ci.yml for main commit <SHA>` na fixed category moja:
context invalid, CLI/API inaccessible, timeout, malformed response, no qualifying
run, CI pending, au CI unsuccessful. Hakuna raw CLI stderr/response/token
inayochapishwa. CLI error si uthibitisho wa missing CI. Kwa missing run, anza
full CI kwenye main; kwa CLI/API error, kagua gh availability/permissions/network.
Usibadili DB/Cloudflare secrets kwa CI gate error.

Compatibility fix haibuni successful CI: commit bado lazima iwe na completed
successful `ci.yml`, source repository hii, branch main na push/manual event.
Ukitumia old-commit staging rerun, code/gate ya zamani bado ndiyo itaendeshwa.

### Frontend Clerk login kwa smoke tests

`apps/web` ina staging-only login na buttons za health, authenticated ping na
manual POST warmup. Fuata [browser smoke runbook](staging-web-smoke.md) kwa public
frontend vars, static deploy, exact CORS origin na server-controlled session
claims. Backend secrets hazihamishiwi frontend. Hakuna automatic model calls,
user/tenant provisioning au live deployment kwa kuongeza page hii.

### App password validation: exact failure rule

Ujumbe wa zamani uliunganisha password length, NUL/CR/LF na owner-password equality
katika line moja. Diagnostics mpya zinatenganisha missing/empty, control characters,
forbidden CI placeholder, fewer than 32 characters, na equal-to-decoded-owner
password. Fixed rule pekee inaonyeshwa, si password, length halisi, hash au URI.
Checks hazibadilishi/trim/encode password na haziwasiliani na database.

Ikiwa validation ilipita kabla, kisha owner URL ikasasishwa na password validation
ikafeli, usihitimishe kuwa Neon haipatikani: sasa kuna input-rule failure kabla ya
connection. Inaweza kuwa secret imebadilika, owner password equality au run tofauti;
ujumbe mpya ndio utatenganisha rule. Usi-update secrets nyingi kwa kubahatisha.

- Missing: weka `STAGING_APP_DB_PASSWORD` kwenye **staging-evals Environment
  secrets**. Environment secret yenye jina sawa hushinda Repository secret.
- Control character: re-copy raw app password bila Enter/newline. Usichapishe
  value katika logs ili kuona newline.
- Too short/placeholder: tengeneza app password mpya ya random >=32 characters.
- Same as owner: tumia app password tofauti; usireset owner ili kupita equality.

Hifadhi app password halisi bila percent-encoding kwenye Secret hiyo. Kwenye
`STAGING_DATABASE_URL` password part peke yake ndiyo ina percent-encoding.
Migration ikipita na app password imebadilishwa, sasisha app URL kwa password mpya
kabla ya deploy. Secret edit haibadilishi database password yenyewe: migration
finalization ndiyo inayoweka password. Diagnostic fix itumike baada ya review/merge,
green main CI na **Run workflow mpya**; old-run rerun inaendelea kutumia code ya zamani.
