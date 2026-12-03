export const STAGING_GATEWAY =
  "https://platform-gateway-staging.emmanuellelo.workers.dev";
export const STAGING_CLERK_HOST = "up-reptile-7618.clerk.accounts.dev";

export interface SmokeConfig {
  apiBase: string;
  publishableKey: string;
}

/** Staging-only UI: no user-supplied API destination or production Clerk key.
 * Keep destinations aligned with vercel.json's exact-origin CSP. Vite env is
 * public build-time config, never a place for backend credentials.
 */
export function smokeConfig(env: Record<string, unknown>): SmokeConfig | null {
  const api = env.VITE_API_BASE_URL;
  const key = env.VITE_CLERK_PUBLISHABLE_KEY;
  if (
    api !== STAGING_GATEWAY ||
    typeof key !== "string" ||
    !key.startsWith("pk_test_")
  )
    return null;
  try {
    const encoded = key
      .slice("pk_test_".length)
      .replace(/-/g, "+")
      .replace(/_/g, "/");
    if (atob(encoded) !== `${STAGING_CLERK_HOST}$`) return null;
  } catch {
    return null;
  }
  return { apiBase: STAGING_GATEWAY, publishableKey: key };
}
