import { STAGING_GATEWAY } from "./config";

export type Probe = "health" | "ping" | "warmup";
export interface ProbeResult {
  ok: boolean;
  message: string;
}
const ROUTES = {
  health: { path: "/healthz", method: "GET" },
  ping: { path: "/v1/ping", method: "GET" },
  warmup: { path: "/v1/warmup", method: "POST" },
} as const;

/** Clerk token acquisition is not itself abortable. Stop awaiting it and remove
 * the listener on either outcome; runProbe never sends a late cancelled token.
 */
export function sessionToken(
  getToken: () => Promise<string | null>,
  signal: AbortSignal,
): Promise<string | null> {
  if (signal.aborted) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    const abort = () => {
      cleanup();
      resolve(null);
    };
    const cleanup = () => signal.removeEventListener("abort", abort);
    signal.addEventListener("abort", abort, { once: true });
    Promise.resolve()
      .then(getToken)
      .then(
        (token) => {
          cleanup();
          resolve(token);
        },
        () => {
          cleanup();
          reject(new Error("session unavailable"));
        },
      );
  });
}

/** Never render/forward response bodies, tenant echo, exception text or tokens.
 * Only fixed safe status messages leave this function. No model/ingestion calls.
 */
export async function runProbe(
  probe: Probe,
  getToken: () => Promise<string | null>,
  signal: AbortSignal,
  request: typeof fetch = fetch,
): Promise<ProbeResult> {
  try {
    const route = ROUTES[probe];
    const headers: Record<string, string> = {};
    if (probe !== "health") {
      const token = await sessionToken(getToken, signal);
      if (signal.aborted)
        return { ok: false, message: "Check cancelled or timed out." };
      if (!token)
        return { ok: false, message: "No active session. Sign in again." };
      headers.Authorization = `Bearer ${token}`;
    }
    if (signal.aborted)
      return { ok: false, message: "Check cancelled or timed out." };
    const response = await request(`${STAGING_GATEWAY}${route.path}`, {
      method: route.method,
      headers,
      signal,
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
      referrerPolicy: "no-referrer",
    });
    if (!response.ok) {
      if (response.status === 401)
        return {
          ok: false,
          message:
            "HTTP 401: check session, issuer and server-controlled tenant_id claim. A CORS-blocked error may appear as a network failure instead.",
        };
      if (response.status === 403)
        return {
          ok: false,
          message:
            "HTTP 403: access denied. Check tenant provisioning and role.",
        };
      if (response.status === 429)
        return {
          ok: false,
          message: "HTTP 429: rate limited. Wait before another check.",
        };
      return {
        ok: false,
        message: `Gateway returned HTTP ${response.status}. No response body is displayed.`,
      };
    }
    const body: unknown = await response.json();
    const data =
      body && typeof body === "object" ? (body as Record<string, unknown>) : {};
    if (probe === "health" && data.status === "ok")
      return {
        ok: true,
        message:
          "Gateway healthy. This does not verify authentication or database access.",
      };
    if (probe === "ping" && data.pong === true)
      return {
        ok: true,
        message:
          "Authenticated gateway → private API passed. This is not a database check.",
      };
    if (probe === "warmup" && data.warmed === true)
      return {
        ok: true,
        message:
          "API reports warmed: true. Database warmup passed; this is not tenant provisioning or model acceptance.",
      };
    if (probe === "warmup" && data.warmed === false)
      return {
        ok: false,
        message: "HTTP 200 but warmed: false. Database warmup did not pass.",
      };
    return {
      ok: false,
      message: "Unexpected response shape. Check did not pass.",
    };
  } catch {
    return {
      ok: false,
      message: signal.aborted
        ? "Check cancelled or timed out."
        : "Check unavailable: verify network, exact frontend CORS origin and Clerk session. Raw diagnostics are hidden.",
    };
  }
}
