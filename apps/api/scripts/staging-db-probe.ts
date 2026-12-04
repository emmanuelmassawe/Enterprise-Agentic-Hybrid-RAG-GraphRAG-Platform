/** Read-only staging diagnostic. No deployment, password reset, model or seed. */
import { pathToFileURL } from "node:url";
import { Kysely, sql } from "kysely";
import { NeonPoolDialect } from "../src/adapters/neon/dialect.js";
import { NeonHealthStore } from "../src/adapters/neon/health.js";
import { withTenantReadOnly } from "../src/adapters/neon/tenant.js";
import type { Database } from "../src/adapters/neon/schema.js";
import { warmupFailureCategory } from "../src/modules/health/warmup-diagnostics.js";

const TENANT = "a82fba58-9037-4ec8-93ea-05618c5f530d";
// Fixed reason codes only. Never embed values, parser exceptions, lengths,
// passwords or URI fragments in validation messages.
export const INPUT_FAILURES = [
  "confirmation",
  "main_ref",
  "url_missing",
  "url_format",
  "url_parse",
  "host_config",
  "url_scheme",
  "url_fragment",
  "host_mismatch",
  "url_port",
  "username_encoding",
  "username",
  "database_config",
  "database_encoding",
  "database_mismatch",
  "password_encoding",
  "password_short",
  "password_control",
  "sslmode",
  "query_options",
  "channel_binding",
] as const;
type InputFailure = (typeof INPUT_FAILURES)[number];
export class ProbeInputError extends Error {
  constructor(readonly code: InputFailure) {
    super("input_validation");
  }
}
function reject(code: InputFailure): never {
  throw new ProbeInputError(code);
}
function decode(value: string, code: InputFailure): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return reject(code);
  }
}

export function validatedUrl(env: NodeJS.ProcessEnv): string {
  if (env.STAGING_DB_PROBE_CONFIRM !== "PROBE_STAGING_DATABASE_ONLY")
    reject("confirmation");
  if (env.GITHUB_REF !== "refs/heads/main") reject("main_ref");
  const raw = env.STAGING_DATABASE_URL ?? "";
  if (!raw) reject("url_missing");
  if (/\s/.test(raw) || ["\0", "'", '"'].some((c) => raw.includes(c)))
    reject("url_format");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return reject("url_parse");
  }
  const host = env.STAGING_NEON_HOST ?? "";
  if (
    !/^ep-[a-z0-9-]+\.[a-z0-9.-]+\.neon\.tech$/.test(host) ||
    host.includes("-pooler.")
  )
    reject("host_config");
  if (!["postgres:", "postgresql:"].includes(url.protocol))
    reject("url_scheme");
  if (url.hash) reject("url_fragment");
  if (url.hostname !== host) reject("host_mismatch");
  if (url.port && url.port !== "5432") reject("url_port");
  if (decode(url.username, "username_encoding") !== "app_user")
    reject("username");
  if (!env.STAGING_NEON_DATABASE) reject("database_config");
  if (
    decode(url.pathname.slice(1), "database_encoding") !==
    env.STAGING_NEON_DATABASE
  )
    reject("database_mismatch");
  const password = decode(url.password, "password_encoding");
  if (password.length < 32) reject("password_short");
  if (["\0", "\r", "\n"].some((c) => password.includes(c)))
    reject("password_control");
  if (
    !["require", "verify-full"].includes(
      url.searchParams.get("sslmode") ?? "",
    ) ||
    url.searchParams.getAll("sslmode").length !== 1
  )
    reject("sslmode");
  for (const [key, value] of url.searchParams) {
    if (!["sslmode", "channel_binding"].includes(key) || !value)
      reject("query_options");
    if (key === "channel_binding" && value !== "require")
      reject("channel_binding");
  }
  if (url.searchParams.getAll("channel_binding").length > 1)
    reject("channel_binding");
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
  } catch (error) {
    const category =
      error instanceof ProbeInputError && INPUT_FAILURES.includes(error.code)
        ? error.code
        : "unclassified";
    log(
      "FAIL: input_validation category=" +
        category +
        "; No database commands run. Raw values withheld.",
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
