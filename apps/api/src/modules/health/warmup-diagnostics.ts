/** Fixed categories only; never return provider messages, SQL or connection URLs. */
export function warmupFailureCategory(error: unknown): string {
  const code = error !== null && typeof error === "object" && "code" in error
    ? (error as { code: unknown }).code : undefined;
  if (typeof code !== "string") return "unclassified";
  if (code === "28P01" || code === "28000") return "database_auth";
  if (/^08[A-Z0-9]{3}$/.test(code)) return "database_connection";
  if (code === "42501") return "database_permission";
  if (code === "42P01" || code === "42703" || code === "3F000") return "database_schema";
  if (code === "22P02") return "database_input_or_context";
  if (code === "57014") return "database_query_cancelled";
  return "unclassified";
}
