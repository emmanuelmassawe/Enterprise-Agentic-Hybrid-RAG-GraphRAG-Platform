import { Hono } from "hono";
import {
  ClerkAuthProvider,
  DevAuthProvider,
  signGatewayMarker,
  type AuthProvider,
  type Identity,
} from "@platform/auth";
import { problemResponse } from "@platform/contracts";
import { createLogger, type Logger } from "@platform/observability";
import type { PlansPolicy } from "@platform/config";
import type { GatewayEnv } from "./env.js";
import {
  allowAllBudget,
  BindingRateLimiter,
  InMemoryRateLimiter,
  KvKillSwitch,
  neverDisabled,
  staticPlanResolver,
  type BudgetChecker,
  type KillSwitch,
  type PlanResolver,
  type RateLimiter,
} from "./ports.js";
import plansJson from "./plans.json" with { type: "json" };

/**
 * Gateway app factory (agent.md §5.1). Testable without the Workers
 * runtime: production wires real bindings in index.ts; tests inject fakes.
 *
 * Middleware order (spec §5.1, with CORS preflight first per §4.7):
 *   sanitize → CORS/OPTIONS → auth → plan → rate-limit → kill-switch →
 *   budget → validate → forward (service binding, trusted headers).
 */

export interface GatewayDeps {
  env: GatewayEnv;
  auth: AuthProvider;
  plans: PlansPolicy;
  rateLimiter: RateLimiter;
  budget: BudgetChecker;
  killSwitch: KillSwitch;
  planResolver: PlanResolver;
  logger: Logger;
}

const PUBLIC_PATHS = new Set(["/healthz", "/readyz"]);
/** Signed webhooks (agent.md §11): no JWT; api verifies the signature. */
const WEBHOOK_PREFIX = "/webhooks/";
const MAX_BODY_BYTES = 1_000_000; // Worker never buffers uploads (§3.6)

function isPublic(path: string): boolean {
  return PUBLIC_PATHS.has(path) || path.startsWith(WEBHOOK_PREFIX);
}

function parseOrigins(raw: string): string[] {
  return raw
    .split(",")
    .map((o) => o.trim())
    .filter(Boolean);
}

function originAllowed(
  origin: string | null,
  allowed: string[],
  previewRegex: string | undefined,
): boolean {
  if (!origin) return false;
  if (allowed.includes(origin)) return true;
  if (previewRegex) {
    try {
      return new RegExp(previewRegex).test(origin);
    } catch {
      return false;
    }
  }
  return false;
}

function corsHeaders(origin: string): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers":
      "Authorization, Content-Type, Idempotency-Key, X-Request-Id",
    "Access-Control-Expose-Headers":
      "RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, Retry-After, X-Request-Id, X-Run-Id, Idempotency-Replayed",
    "Access-Control-Max-Age": "600",
  };
}

function securityHeaders(req: Request): Record<string, string> {
  const headers: Record<string, string> = {
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
  };
  if (new URL(req.url).protocol === "https:") {
    headers["Strict-Transport-Security"] =
      "max-age=63072000; includeSubDomains; preload";
  }
  return headers;
}

function stripUntrusted(headers: Headers): Headers {
  const out = new Headers();
  const strip = (name: string) =>
    name.startsWith("x-internal-") ||
    name.startsWith("x-tenant-") ||
    name.startsWith("x-user-") ||
    name.startsWith("x-forwarded-") ||
    name.toLowerCase() === "x-gateway-marker" ||
    name.toLowerCase() === "x-plan";
  headers.forEach((value, name) => {
    if (!strip(name)) out.set(name, value);
  });
  return out;
}

type GatewayVariables = { identity?: Identity; requestId: string };

export function createGatewayApp(
  deps: GatewayDeps,
): Hono<{ Variables: GatewayVariables }> {
  const app = new Hono<{ Variables: GatewayVariables }>();
  const allowedOrigins = parseOrigins(deps.env.CORS_ALLOWED_ORIGINS);
  const isProd = deps.env.ENVIRONMENT === "prod";

  // Outermost response policy must also wrap early auth/limit rejections.
  // Without this, an allowed browser sees fetch/TypeError instead of HTTP 401.
  // Never trust upstream CORS headers: the gateway owns the origin allowlist.
  app.use("*", async (c, next) => {
    await next();
    // Decorate the final response: a raw binding Response replaces headers
    // prepared before next(), so this must run after forwarding/early errors.
    const requestId = c.get("requestId");
    if (requestId) c.header("X-Request-Id", requestId);
    const corsNames: string[] = [];
    c.res.headers.forEach((_value, name) => {
      if (name.toLowerCase().startsWith("access-control-"))
        corsNames.push(name);
    });
    for (const name of corsNames) c.header(name, undefined);
    const origin = c.req.raw.headers.get("origin");
    if (
      originAllowed(origin, allowedOrigins, deps.env.CORS_PREVIEW_ORIGIN_REGEX)
    ) {
      for (const [key, value] of Object.entries(corsHeaders(origin!)))
        c.header(key, value);
    }
    // Vary even on denied/no-Origin responses; do not replace upstream Vary.
    const vary = (c.res.headers.get("vary") ?? "")
      .split(",")
      .map((v) => v.trim())
      .filter(Boolean);
    if (!vary.some((v) => v === "*" || v.toLowerCase() === "origin"))
      vary.push("Origin");
    c.header("Vary", vary.join(", "));
    for (const [key, value] of Object.entries(securityHeaders(c.req.raw)))
      c.header(key, value);
  });

  app.use("*", async (c, next) => {
    const started = Date.now();
    const req = c.req.raw;

    // 1. Normalize: request id + strip untrusted headers.
    const requestId =
      req.headers.get("x-request-id") ||
      `req_${crypto.randomUUID().replace(/-/g, "")}`;
    c.set("requestId", requestId);
    const log = deps.logger.child({ requestId, service: "gateway" });

    // HTTPS enforcement in prod (Workers are HTTPS; this guards the
    // forwarded-proto spoof case in non-Cloudflare environments).
    if (isProd && new URL(req.url).protocol !== "https:") {
      return problemResponse("validation_failed", "HTTPS required");
    }

    // CORS preflight answered BEFORE auth/rate limits (§4.7).
    if (req.method === "OPTIONS") return c.body(null, 204);

    // Body size cap (never buffer uploads in a Worker, §3.6).
    const contentLength = req.headers.get("content-length");
    if (contentLength && Number(contentLength) > MAX_BODY_BYTES) {
      return problemResponse("validation_failed", "request body too large");
    }

    // 2. Authenticate (skip public paths).
    let identity: Identity | undefined;
    if (!isPublic(new URL(req.url).pathname)) {
      const authz = req.headers.get("authorization");
      if (!authz?.startsWith("Bearer ")) {
        return problemResponse("unauthorized", "missing bearer token");
      }
      try {
        identity = await deps.auth.verify(authz.slice("Bearer ".length));
      } catch {
        return problemResponse("unauthorized", "invalid or expired token");
      }
      c.set("identity", identity);
    }

    // 3. Resolve plan (cached; limits from policies/plans.yaml).
    const plan = identity
      ? await deps.planResolver.resolve(identity.tenantId, identity.plan)
      : undefined;

    // 4. Rate limit: per-IP + per-user/tenant (coarse backstop, §5.5).
    const ip =
      req.headers.get("cf-connecting-ip") ??
      req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ??
      "unknown";
    const rlKeys = [
      `ip:${ip}`,
      ...(identity ? [`tenant:${identity.tenantId}`] : []),
    ];
    for (const key of rlKeys) {
      const rl = await deps.rateLimiter.check(key);
      if (!rl.allowed) {
        const res = problemResponse("rate_limited", "too many requests", {
          retry_after_s: rl.retryAfterS ?? 10,
        });
        res.headers.set("Retry-After", String(rl.retryAfterS ?? 10));
        res.headers.set("RateLimit-Limit", "100");
        res.headers.set("RateLimit-Remaining", "0");
        return res;
      }
    }

    // 6. Kill switch (global + tenant).
    if (await deps.killSwitch.isGloballyDisabled()) {
      return problemResponse("service_unavailable", "service disabled");
    }
    if (
      identity &&
      (await deps.killSwitch.isTenantDisabled(identity.tenantId))
    ) {
      return problemResponse("service_unavailable", "tenant disabled");
    }

    // Budget pre-check (Phase 0 stub; TenantBudget DO in Phase 5).
    if (identity) {
      const budget = await deps.budget.check(identity.tenantId);
      if (!budget.allowed) {
        return problemResponse(
          "budget_exceeded",
          budget.reason ?? "budget exceeded",
        );
      }
    }

    // Content-type enforcement for JSON APIs.
    if (
      !isPublic(new URL(req.url).pathname) &&
      ["POST", "PUT", "PATCH"].includes(req.method)
    ) {
      const ct = req.headers.get("content-type") ?? "";
      if (ct && !ct.includes("application/json")) {
        return problemResponse(
          "validation_failed",
          "expected application/json",
        );
      }
    }

    await next();

    // Success-path rate-limit hints; outer policy also covers early responses.
    c.header("RateLimit-Limit", "100");
    c.header("RateLimit-Remaining", "99");

    log.info("request", {
      route: new URL(req.url).pathname,
      method: req.method,
      status: c.res.status,
      latencyMs: Date.now() - started,
      tenantId: identity?.tenantId,
      plan: plan?.name,
    });
  });

  // Health probes (public).
  app.get("/healthz", (c) =>
    c.json({
      status: "ok",
      version: "0.1.0",
      time: new Date().toISOString(),
    }),
  );
  app.get("/readyz", (c) =>
    c.json({ status: "ready", checks: { gateway: "ok", api: "skipped" } }),
  );

  // Forward everything else to the private api via service binding.
  app.all("*", async (c) => {
    const req = c.req.raw;
    const url = new URL(req.url);
    const headers = stripUntrusted(req.headers);
    headers.set("X-Request-Id", c.get("requestId"));
    headers.delete("authorization"); // gateway verified it; don't forward tokens

    const authz = req.headers.get("authorization");
    let identity: Identity | undefined;
    if (!isPublic(url.pathname)) {
      // Already verified in middleware; re-derive cheaply for headers.
      // (Middleware guarantees presence for non-public paths.)
      void authz;
    }

    // Re-verify to obtain identity for trusted headers (JWKS is cached).
    if (!isPublic(url.pathname)) {
      try {
        identity = await deps.auth.verify(
          (req.headers.get("authorization") ?? "").slice("Bearer ".length),
        );
      } catch {
        return problemResponse("unauthorized", "invalid or expired token");
      }
    }

    if (identity) {
      const plan = await deps.planResolver.resolve(
        identity.tenantId,
        identity.plan,
      );
      headers.set("X-Tenant-Id", identity.tenantId);
      headers.set("X-User-Id", identity.userId);
      headers.set("X-Role", identity.role);
      headers.set("X-Plan", plan.name);
      const marker = await signGatewayMarker(deps.env.GATEWAY_SIGNING_SECRET, {
        requestId: c.get("requestId"),
        tenantId: identity.tenantId,
        timestamp: Date.now(),
      });
      headers.set("X-Gateway-Marker", marker);
    }

    const forwarded = new Request(req, { headers });
    const res = await deps.env.API.fetch(forwarded);
    return res;
  });

  return app;
}

/** Production wiring (Workers entrypoint). */
export function createProductionGateway(
  env: GatewayEnv,
): Hono<{ Variables: GatewayVariables }> {
  const isDev = env.ENVIRONMENT === "dev";
  let auth: AuthProvider;
  if (isDev) {
    auth = new DevAuthProvider();
  } else {
    if (!env.CLERK_JWKS_URL || !env.CLERK_ISSUER) {
      throw new Error(
        "CLERK_JWKS_URL and CLERK_ISSUER are required outside dev",
      );
    }
    auth = new ClerkAuthProvider({
      jwksUrl: env.CLERK_JWKS_URL,
      issuer: env.CLERK_ISSUER,
    });
  }
  const plans = plansJson as unknown as PlansPolicy;
  return createGatewayApp({
    env,
    auth,
    plans,
    rateLimiter: env.RATE_LIMITER
      ? new BindingRateLimiter(env.RATE_LIMITER)
      : new InMemoryRateLimiter(),
    budget: allowAllBudget(),
    killSwitch: env.FLAGS ? new KvKillSwitch(env.FLAGS) : neverDisabled(),
    planResolver: staticPlanResolver(plans),
    logger: createLogger({ service: "gateway" }),
  });
}
