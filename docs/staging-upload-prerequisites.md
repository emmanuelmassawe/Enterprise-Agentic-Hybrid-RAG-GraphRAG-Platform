# Upload prerequisites bila Oracle/live ingestion

Oracle provisioning imesitishwa kwa sasa. HTTP pull consumer ya `ingest-jobs`
imesanidiwa na user, lakini **hiyo si ushahidi wa running Python ingest-worker**.
Usianzishe complete-upload, queue messages, search/model calls au PDF ingestion
kwa kutegemea browser health/ping/warmup pekee. Hakuna billing/hosting change
inayohitajika kwa offline code/tests hapa.

## Kazi inayoweza kuendelea bila host

Document initialization hutumia `documents.created_by` yenye Neon user UUID;
Clerk session `sub` kawaida ni `user_...`. Sasa shared resolver ya conversations
na uploads inatafuta mapping moja tu ndani ya verified tenant transaction:
`users.id::text = subject OR users.external_user_id = subject`. Tenant filter na
RLS vyote vinatumika. Unknown, cross-tenant au ambiguous mappings zinakataliwa;
hakuna user creation, role elevation au arbitrary subject-to-UUID cast.

Upload init inarudisha fixed HTTP403 ikiwa mapping haipo/ina utata, badala ya
kujaribu kuingiza Clerk subject kwenye UUID FK na kuanguka na SQL error. Hakuna
presigned URL inayotengenezwa baada ya identity denial. Kurekebisha mapping
kunahitaji reviewed admin provisioning tofauti, si kubadili Clerk role kuwa admin.
Mapping must use `users.external_user_id` matching verified Clerk `sub` na tenant
UUID sahihi; hakuna haja ya kupaste session token/credentials kwenye chat.

`embedding_spaces` ni global reference table yenye SELECT tu kwa app_user.
Runtime `ensure` sasa inathibitisha exact provider/model/dims/taskDoc/taskQuery/
normalization kwa SELECT; haijaribu INSERT/UPSERT wala kubadili normalization.
Contract isiyoprovisioniwa inatoa fixed HTTP503 bila upload/presign badala ya
kupanua global-table privileges. Reviewed owner provisioning inahitajika baadaye
kwa exact configured model/task space; usitumie arbitrary test seed kwenye live DB.
Existing model switch/backfill rules hazijabadilika.

Pending-upload detail lookup sasa ina explicit UUID type kwa nullable
current_version_id parameter; PostgreSQL haihitaji kubahatisha parameter type
wakati current version bado ni NULL. Current-version lookup inaendelea kufanya kazi.

## Validation na mipaka

Offline tests zinatumia migrations halisi, synthetic two-tenant seed na app_user
kwenye embedded PostgreSQL/PGlite. Zina-check external/internal identity,
foreign/missing/duplicate/colliding identities, same subject in two tenants,
created_by ownership, document/version rollback, nullable/current-version read,
reference table read-only contract, na route403/503 bila presign.

Hizi si live Clerk/Neon transport, R2 browser PUT/CORS, ingestion throughput au
model retrieval acceptance. Hakuna live SQL, migrations, workflow dispatch,
Oracle deployment, provider/model call au permission grant inayofanywa na tests.

## Tukiendelea baadaye

1. Reviewed staging user mapping na exact embedding-space provisioning.
2. Optional init/upload smoke tooling yenye synthetic fixture pekee, browser→R2
   exact-origin CORS/CSP na presigned URL protection; hakuna JWT kwenye logs.
3. Confirm Python consumer host/liveness kabla ya `/complete` au queue production.
4. Approve bounded synthetic provider usage kabla ya embeddings/extraction/search.
5. Ingestion status/searchable chunks, filtered retrieval na usage/audit validation.

Review/merge na green main CI vinaweza kufanyika sasa. Workers deployment ni
manual na ni hatua tofauti; ikiwa user ataideploy, chagua database_url_source
`app_password` kama staging setup ya sasa. Hakuna schema migration inayohitajika
kwa fixes hizi. User/space prerequisites haziundwi automatically na code hii.
