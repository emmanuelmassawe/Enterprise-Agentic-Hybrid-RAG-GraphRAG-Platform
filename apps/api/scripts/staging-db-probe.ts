/** Read-only staging diagnostic. No deployment, password reset, model or seed. */
import { pathToFileURL } from "node:url";
import { Kysely, sql } from "kysely";
import { NeonPoolDialect } from "../src/adapters/neon/dialect.js";
import { NeonHealthStore } from "../src/adapters/neon/health.js";
import { withTenantReadOnly } from "../src/adapters/neon/tenant.js";
import type { Database } from "../src/adapters/neon/schema.js";
import { warmupFailureCategory } from "../src/modules/health/warmup-diagnostics.js";

const TENANT = "a82fba58-9037-4ec8-93ea-05618c5f530d";
export function validatedUrl(env: NodeJS.ProcessEnv): string {
  if (
    env.STAGING_DB_PROBE_CONFIRM !== "PROBE_STAGING_DATABASE_ONLY" ||
    env.GITHUB_REF !== "refs/heads/main"
  ) {
    throw new Error("input_validation");
  }
  const raw = env.STAGING_DATABASE_URL ?? "";
  if (!raw || /\s/.test(raw) || ["\0", "'", '"'].some((c) => raw.includes(c)))
    throw new Error("input_validation");
  const url = new URL(raw);
  const host = env.STAGING_NEON_HOST ?? "";
  if (
    !/^ep-[a-z0-9-]+\.[a-z0-9.-]+\.neon\.tech$/.test(host) ||
    host.includes("-pooler.")
  )
    throw new Error("input_validation");
  if (
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    url.hash ||
    url.hostname !== host ||
    (url.port && url.port !== "5432") ||
    decodeURIComponent(url.username) !== "app_user" ||
    !env.STAGING_NEON_DATABASE ||
    decodeURIComponent(url.pathname.slice(1)) !== env.STAGING_NEON_DATABASE ||
    decodeURIComponent(url.password).length < 32
  )
    throw new Error("input_validation");
  if (
    ["\0", "\r", "\n"].some((c) => decodeURIComponent(url.password).includes(c))
  )
    throw new Error("input_validation");
  if (
    !["require", "verify-full"].includes(
      url.searchParams.get("sslmode") ?? "",
    ) ||
    url.searchParams.getAll("sslmode").length !== 1
  )
    throw new Error("input_validation");
  for (const [key, value] of url.searchParams) {
    if (
      !["sslmode", "channel_binding"].includes(key) ||
      !value ||
      (key === "channel_binding" && value !== "require")
    )
      throw new Error("input_validation");
  }
  if (url.searchParams.getAll("channel_binding").length > 1)
    throw new Error("input_validation");
  return raw;
}

export async function runtimeProbe(
  url: string,
  log: (text: string) => void,
): Promise<void> {
  const db = new Kysely<Database>({
    dialect: new NeonPoolDialect({
      connectionString: url,
      max: 1,
      poolOptions: { connectionTimeoutMillis: 20000, query_timeout: 20000 },
    }),
  });
  try {
    log("START: Neon WebSocket login and read-only role/context check");
    await withTenantReadOnly(db, TENANT, async (tx) => {
      const result = await sql<{ safe: boolean }>`select (
        current_user = 'app_user' and rolcanlogin and not rolsuper and not rolbypassrls
        and not rolcreatedb and not rolcreaterole and not rolreplication
        and current_setting('app.tenant_id', true) = ${TENANT}
      ) as safe from pg_roles where rolname = current_user`.execute(tx);
      if (result.rows[0]?.safe !== true)
        throw new Error("role_or_context_check_failed");
    });
    log("PASS: Neon WebSocket login and read-only role/context check");
    log("START: same NeonHealthStore warmup as Worker");
    await new NeonHealthStore(db).warm(TENANT);
    log("PASS: same NeonHealthStore warmup as Worker");
  } finally {
    await db.destroy();
  }
}

export async function runProbe(
  env: NodeJS.ProcessEnv,
  probe = runtimeProbe,
  log: (text: string) => void = console.log,
): Promise<boolean> {
  let url: string;
  try {
    url = validatedUrl(env);
  } catch {
    log(
      "FAIL: input_validation; check confirmation, main ref and staging URL/host/database fields. No database commands run. Raw values withheld.",
    );
    return false;
  }
  try {
    await probe(url, log);
    log(
      "PASS: Actions Node WebSocket probe only; not live Workers, Clerk or full tenant acceptance. No persistent data changes.",
    );
    return true;
  } catch (error) {
    log(
      "FAIL: Neon WebSocket probe category=" +
        warmupFailureCategory(error) +
        "; raw driver diagnostics withheld. No deployment attempted.",
    );
    return false;
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  process.exitCode = (await runProbe(process.env)) ? 0 : 1;
}
