# Staging ya kwanza kwenye Cloudflare Workers (workers.dev)

Mwongozo huu ni wa mazingira ya majaribio pekee, bila production/custom domain.
Haujasemi kwamba deployment imefanyika. Anza na GitHub Actions, si kuendesha
secrets au database tests kwenye kompyuta yako.

## 1. Kuelewa kinachodeployiwa

Repo ina Workers wawili, si website moja:

- `apps/gateway`: public API gateway; JWT, CORS, rate limits na service binding.
- `apps/api`: private API; conversations, retrieval, Neon, R2, queue consumers na
  ingestion Workflow. Ibaki `workers_dev: false`, bila public routes.
- `apps/web`: console stub; frontend kamili si sehemu ya deployment hii.
- `services/ingest-graph`: Python ingest-worker + graph-api. Hizi HAZIWEKWI kwenye
  Workers kwa `wrangler deploy`. Ingest-worker inahitaji host inayorun Python/
  containers; Neo4j inahitaji persistent hosting. Angalia `infra/oracle/README.md`.

Kwa subdomain `emmanuellelo.workers.dev`, worker public aitwaye
`platform-gateway-staging` anatarajiwa kupata:

`https://platform-gateway-staging.emmanuellelo.workers.dev`

Hii ni URL inayotarajiwa baada ya deployment iliyofaulu, si URL iliyothibitishwa
kuwa live sasa. Huhitaji kununua domain ili kuanza gateway/API staging. Graph
Tunnel + Access setup ni kazi tofauti; mwongozo wa Oracle una mfano wa hostname
ya domain ambayo bado utahitaji kuandaa ikiwa utafuata topology hiyo.

## 2. Config na docs zilizopo

| Faili | Matumizi / hali |
| --- | --- |
| `apps/gateway/wrangler.jsonc` | Public gateway; bado ina KV placeholder |
| `apps/api/wrangler.jsonc` | Private API, KV/Queues/AI/Workflow; bado ina placeholder |
| `.env.example` | Orodha ya config; si faili ya kupakia secrets kwenye Git |
| `apps/api/src/env.ts`, `apps/gateway/src/env.ts` | Majina halisi ya Worker bindings/vars/secrets |
| `scripts/db-migrate.sh` | SQL migrations tu, tofauti na destructive test runner |
| `docs/neon-testing.md` | Neon TESTING ONLY, si provisioning ya staging hai |
| `infra/oracle/README.md` | Host ya Python/Neo4j, Tunnel/nginx |
| `evals/staging/README.md` | Acceptance setup baada ya app kufanya kazi |

**Hakuna `wrangler.toml`; repo inatumia `wrangler.jsonc`. Usitengeneze TOML nyingine
inayopingana. Hakuna workflow ya app deployment kwenye `.github/workflows/` kwa
sasa**: zilizopo ni CI, Neon tests, nightly evals na Phase-3 staging evals.
Eval workflow HAIDEPLOY app.

## 3. Cloudflare: andaa resources za staging

1. Ingia Cloudflare Dashboard → **Workers & Pages**. Hakikisha workers.dev
   subdomain yako imewashwa. Copy **Account ID** (si API token).
2. Kagua Billing/limits za Workers, KV, Queues, R2, Workflows na AI. Usidhani
   huduma zote au CPU limits za config ya repo zinapatikana bila billing. Weka
   budgets/alerts kabla ya paid evals.
3. Tengeneza KV namespaces mbili: `platform-cache-staging` na
   `platform-flags-staging`. Hifadhi IDs zake kama non-secret config.
4. Tengeneza R2 bucket `platform-docs-staging`, ibaki private. Tengeneza R2 S3
   access credentials zenye read/write kwa bucket hiyo tu. Hifadhi access key na
   secret katika password manager/GitHub Environment secrets, si Git/chat.
5. Tengeneza queues kwa deployment hii. **Kwa code ya sasa, majina yanayotambuliwa
   na push-consumer ni `events` na `webhooks`; producer ya ingestion ni
   `ingest-jobs`.** Kwa account hii mpya bila production, unaweza kuyatenga majina
   hayo kwa staging pekee. Usifunge Worker mwingine kama consumer wake.
   Ukichagua majina ya `*-staging`, handler ya `apps/api/src/index.ts` lazima
   irekebishwe na itestiwe pia: kubadili config pekee hakutoshi na unknown batches
   zinaweza ku-ackiwa bila kuingizwa kwenye usage ledger.
6. Tengeneza AI Gateway, kwa mfano `platform-staging`. API inatarajia base URL
   ya muundo `https://gateway.ai.cloudflare.com/v1/ACCOUNT_ID/GATEWAY_ID`;
   yenyewe huongeza provider/model path. Usiongeze `/google-ai/...` mara mbili.
   Epuka kuhifadhi raw prompts/documents katika dashboard logs; tumia synthetic
   data tu, budgets na settings za privacy zinazofaa. Kagua provider endpoint/model
   compatibility kabla ya kuita hii production-ready.

R2 S3 credentials, Cloudflare deployment token, na ingest-worker queue token ni
credentials tofauti zenye kazi/permissions tofauti. Usiziunganishe kuwa token moja
ya nguvu zote.

## 4. Neon: staging tofauti na destructive tests

1. Tengeneza Neon branch/database mpya ya staging, tofauti na database inayotumika
   na **Neon testing (manual)**. Test runner hubadilisha password ya `app_user` na
   fixtures; isiendeshwe dhidi ya staging inayoendelea kutumika na app.
2. Owner role itumike kwa migrations pekee, kupitia job ya migrations iliyokaguliwa
   au Neon SQL editor ya database hiyo tu. SQL files ni `db/migrations/*.sql`, kwa
   mpangilio wa namba. `scripts/db-migrate.sh` ndiyo script ya migrations, si
   `scripts/neon-test.sh`/`db-test.sh` zinazounda test fixtures/role password.
3. Owner aweke password mpya yenye nguvu ya `app_user` katika database hii kwa
   njia ya siri. Application `DATABASE_URL` iwe ya **app_user**, TLS ikiwa required,
   si owner/superuser. Usipe Worker `BYPASSRLS`.
4. Tengeneza tenant ya synthetic staging na users zinazolingana na auth. Usitumie
   synthetic RLS fixtures za CI kama user accounts za app.

Hakuna production data inayohitajika. Rotate password yoyote iliyowahi kuwekwa
kwenye chat; usiandike replacement yake kwenye chat au Git.

## 5. Authentication na Gemini

### Clerk

Gateway ya `ENVIRONMENT=staging` inahitaji Clerk. Usitumie `ENVIRONMENT=dev` kwenye
public worker: dev auth si authentication ya intaneti.

1. Tengeneza application ya Clerk ya majaribio na users wawili.
2. Pata issuer na JWKS URL za application hiyo; tumia values zake halisi.
3. JWT iliyosainiwa ihusishe `sub` ya user, **server-controlled** `tenant_id`
   yenye UUID ya tenant iliyo Neon, na role sahihi (kwa kuanzia `member`).
   Usiruhusu user kujipandisha role/tenant kupitia metadata anayoedit mwenyewe.
4. Weka Neon user rows katika tenant hiyo, `external_user_id` ikilingana na Clerk
   `sub`. Clerk `org_id` ya kawaida (mfano `org_...`) si PostgreSQL UUID: kuweka
   token pekee bila tenant/user mapping hakutoshi. Identity webhook auto-sync bado
   si provisioning kamili kwenye scope hii.

### Gemini

Tengeneza API key ya project ya majaribio yenye quota/spend controls. Weka
`LLM_TIER=free` tu ikiwa key/project ni free tier na data yote ni synthetic;
ukitumia paid project, tumia `paid`. Kubadili variable hakubadilishi billing tier
ya Google. Usiwashe `ALLOW_FREE_TIER_REAL_DATA` ili kubypass safety.

`EMBED_MODEL`/dims lazima zilingane na ingestion. Model IDs za agent ziko kwenye
`policies/agent.yaml`; `.env.example` si mamlaka ya runtime ya kila router/judge.
Kuweka `MODEL_ROUTER` pekee hakubadilishi bundled agent policy. Ikiwa model ya
policy haipatikani, update policy/prices, regenerate bundle na pitisha CI kwanza;
usiweke model mpya yenye bei isiyojulikana.

## 6. GitHub: Environment na credentials

Repository → **Settings → Environments → New environment → `staging-evals`**.
Weka required reviewer na `main` branch restriction ikiwa plan inaruhusu. Deploy
na eval jobs zitumie Environment hii (au Environment tofauti yenye protections
sawa ikiwa pipeline itaandaliwa hivyo).

Deployment vars/non-secret config:

- `CLOUDFLARE_ACCOUNT_ID`, KV IDs, bucket/queue/workflow names;
- `ENVIRONMENT=staging`, `EMBED_MODEL`, `EMBED_DIMS=768`;
- `AI_GATEWAY_BASE_URL`, `CLERK_ISSUER`, `CLERK_JWKS_URL`;
- `CORS_ALLOWED_ORIGINS`: origin halisi ya UI ikiwa ipo. Kwa Actions/server clients
  tu inaweza kubaki empty; usiweke `*`. CORS si mbadala wa JWT auth.

Secrets za deployment:

| Secret / Worker target | Maelezo |
| --- | --- |
| `CLOUDFLARE_API_TOKEN` (Actions pekee) | Deploy token, restricted kwa account hii na huduma zinazohitajika; si Global API Key |
| `GATEWAY_SIGNING_SECRET` (gateway + API) | Random high-entropy value ileile kwa Workers wawili, tofauti na JWT ya user |
| `DATABASE_URL` (API) | Staging app_user connection, TLS required |
| `R2_ACCOUNT_ID` (API; inaweza kuwa var) | Account yenye bucket |
| `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` (API) | Bucket-scoped S3 credentials |
| `GEMINI_API_KEY` (API) | Synthetic testing project |

Cloudflare deploy token haipewi kwa Worker runtime. Clerk public issuer/JWKS
hazihitaji Clerk secret key kwa verifier iliyopo; user JWT ni secret tofauti.
GitHub Environment secrets HAZIJIWEKI zenyewe kwenye Worker: deploy job lazima
izipakie kwenye **Worker Secrets**, bila kuzichapisha kwenye logs/artifacts.

## 7. Marekebisho ya repo yanayohitajika KABLA ya Deploy

Base configs si staging profiles zilizo tayari kupakiwa. Hii ni checklist ya
mabadiliko ya repo, si kusema kwamba files/workflow hizo mpya tayari zipo:

1. Tengeneza staging-specific configs au `env.staging` zilizokamilika. Named env
   bindings/vars nyingi hazirithiwi kiotomatiki: declare KV/services/queues/AI/
   workflows na vars zote zinazohitajika. Usitumie `--env staging` ukidhani profile
   ambayo haijaandikwa itajitengeneza salama.
2. Worker names: `platform-api-staging` (private) na `platform-gateway-staging`
   (public). Gateway `API` service binding ielekee `platform-api-staging`.
   Workflow ya API iwe na jina la staging, si shared future-production name.
3. Badili KV placeholders kwa IDs halisi, R2 bucket iwe staging, Queues ziwe zile
   zilizotengwa katika hatua 3. Thibitisha queue dispatch kabla ya namespace rename.
4. Weka `ENVIRONMENT=staging` kwa zote mbili; usibadilishe private API kuwa public
   ili kutatua service-binding error. Hakuna custom route/domain inayohitajika.
5. Reconcile Wrangler/tooling schema. Lockfile ya sasa ina Wrangler **3.114.17**;
   top-level gateway `ratelimits` si field inayotambuliwa na schema ya version
   hiyo. Rate-limit binding ihakikiwe dhidi ya Wrangler version inayotumika badala
   ya kutegemea ignored config/in-memory fallback. API `limits` pia ihakikiwe
   dhidi ya schema/plan; kuweka `subrequests` kwenye config si uthibitisho wa cap.
   Tooling upgrade/lockfile/config changes lazima zipitie CI na dry-run.
6. Tengeneza manual **staging deploy** workflow: `workflow_dispatch`, `main` only,
   protected Environment, least-privilege GitHub permissions, no PR secrets,
   concurrency ya deployment moja, frozen lockfile, workspace build, config/policy
   checks na Wrangler dry-run kwa Workers wote. Dry-run si live deployment proof.
7. Deploy private API kwanza, provision Worker secrets salama, kisha deploy public
   gateway yenye signing secret ileile na Clerk settings. Zuia eval/traffic mpaka
   secret provisioning/readiness ikamilike. Thibitisha `workers_dev=false`, no
   routes na preview-URL exposure settings za private API; health endpoint ya API
   si auth boundary ya kuifanya public.
8. Verify queues push consumers, Workflow binding/export, KV IDs na Worker names.
   Kwa kuanzia `RERANKER_ADAPTER=noop` na graph URL unset ni supported degraded
   setup, si uthibitisho wa GraphRAG/rerank acceptance. **Usiondoe events queue**:
   metering ni sehemu ya release gate. Cron iwe daily tu; si Neon keep-alive.

Usibonyeze base `deploy` script kabla ya checklist hii. Hakuna workflow ya deploy
yenye jina la ku-run katika Actions hadi definition yake iwe imeandikwa,
imekaguliwa na kuwekwa kwenye default branch. Tokens pekee hazitengenezi pipeline.

## 8. Vipimo vya deployment ya kwanza

Kutoka GitHub Actions (unaweza pia kufungua public health URL kwenye browser):

1. `GET https://platform-gateway-staging.emmanuellelo.workers.dev/healthz` → 200.
   Hii inaweza kuthibitisha gateway tu, si private API/database.
2. `GET .../readyz` ya gateway kwa code ya sasa hurudisha
   `checks: {gateway: "ok", api: "skipped"}`. **Hii HAIPROBE private API wala Neon**.
   `/readyz` ya private API ndiyo yenye database check, lakini usiifanye public
   kwa ajili hiyo. Deploy check ya service binding inahitaji kuandaliwa tofauti.
3. Hakikisha private API haina workers.dev/custom/preview public access iliyowashwa.
4. `POST .../v1/conversations` bila bearer JWT → 401.
5. Kwa JWT ya staging, `GET .../v1/ping` → `pong: true` ithibitishe gateway →
   private API. `POST .../v1/warmup` lazima iwe na body `warmed: true` kuthibitisha
   query ya Neon imefanikiwa; endpoint hii inaweza kurudisha HTTP 200 ikiwa body
   ni `warmed: false`, hivyo status pekee haitoshi. Usiitumie kama keep-alive cron.
6. JWT halisi yenye user/tenant mapping iunde conversation; ujumbe urudishe
   verified SSE au abstention salama, usage/audit zihifadhiwe. Hii inaweza kuita
   model yenye gharama. Ping/warm-up pekee haithibitishi mapping ya Neon users.
7. CORS preflight kutoka origin isiyoruhusiwa isipewe allow-origin. Usibypass gateway
   kwa kutuma `x-tenant-id` kutoka browser; gateway hutoa trusted context kutoka JWT.

Gateway health/readiness haihakikishi Gemini, R2, Queues, ingestion, model quality,
budgets za billing, JWT-to-Neon provisioning au p95 latency. Usichukulie 200 ya
`/readyz` yenye `api: skipped` kuwa Phase-3 staging readiness.

## 9. Kutoka Workers zilizo live kwenda Phase-3 acceptance

- Deploy Python ingest-worker kwenye host tofauti inayofaa. Bila hiyo, browser
  upload inaweza kufika R2/Workflow/queue lakini PDF haitageuzwa kuwa searchable.
  Graph inaweza kuanza disabled; full graph routes zinahitaji topology yake.
- Ingest synthetic corpus kupitia document APIs. Hifadhi gold document/chunk/page/
  version IDs halisi na uhakiki quarantine/ACL. Usitengeneze fake IDs/model answers.
- Weka `PHASE3_STAGING_ORIGIN` (public gateway origin), user secrets
  `PHASE3_STAGING_TOKEN` na JSON array `PHASE3_STAGING_TOKENS` kwenye protected
  Environment. Hizi si Cloudflare deploy token wala gateway signing secret.
- Fuata `evals/staging/README.md` kwa manifest, bootstrap review, smoke na full
  reports. Usitumie bootstrap iliyofeli quality kama approved baseline.
- Accounting ya embedding bado ni estimated; strict evaluator itaizuia. Hii ni
  kazi ya accounting/calibration, si kubadili password au kulegeza threshold.
- Usiwashe `PHASE3_EVALS_ENABLED` mpaka setup, reviewed baselines na spending
  approval vikamilike. Model calls zinaweza kutozwa hata deployment ya staging.

**Public health URL inayofanya kazi si sawa na Phase 3 accepted.** Hakuna production
au custom domain inayohitajika kwa hatua ya kwanza ya Workers; backend services,
auth na measured acceptance bado ni kazi tofauti.
