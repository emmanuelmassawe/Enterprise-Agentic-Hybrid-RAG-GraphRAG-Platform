/** Destructive SQL tests must only target an explicitly confirmed Neon testing
 * database or the fixed loopback container created by the credential-free CI
 * job. The CI exception never accepts arbitrary hosts, ports or credentials.
 * No parse/driver diagnostics containing connection strings escape this gate.
 */
export function sqlTestTarget(env: Record<string, string | undefined>): URL {
  try {
    if (!env.DATABASE_URL || !env.APP_DB_PASSWORD) throw new Error();
    const url = new URL(env.DATABASE_URL);
    const isolatedCi =
      env.POSTGRES_TEST_CONFIRM === "ISOLATED_CI_ONLY" &&
      env.GITHUB_ACTIONS === "true" &&
      env.NEON_TEST_CONFIRM === undefined &&
      url.toString() === "postgres://postgres:postgres@127.0.0.1:55432/app";
    const neon =
      env.NEON_TEST_CONFIRM === "TESTING_ONLY" &&
      env.POSTGRES_TEST_CONFIRM === undefined &&
      ["postgres:", "postgresql:"].includes(url.protocol) &&
      url.hostname.endsWith(".neon.tech") &&
      url.hostname.startsWith("ep-") &&
      !url.hostname.includes("-pooler.") &&
      !!url.username &&
      !!url.password &&
      url.pathname !== "/" &&
      url.pathname !== "" &&
      !url.hash &&
      ["require", "verify-full"].includes(
        url.searchParams.get("sslmode") ?? "",
      );
    if (isolatedCi || neon) return url;
  } catch {
    /* Connection strings must never appear in thrown diagnostics. */
  }
  throw new Error("dedicated_direct_sql_test_endpoint_required");
}
