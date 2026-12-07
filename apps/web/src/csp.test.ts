import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * CSP gate (agent.md §4.7): connect-src must contain ONLY 'self', the API
 * origin, and the AuthProvider origins. No wildcard, no *.vercel.app.
 */
const here = dirname(fileURLToPath(import.meta.url));
const vercel = JSON.parse(
  readFileSync(resolve(here, "../vercel.json"), "utf8"),
) as {
  buildCommand: string;
  headers: Array<{ headers: Array<{ key: string; value: string }> }>;
};

function header(key: string): string {
  for (const group of vercel.headers) {
    for (const h of group.headers) {
      if (h.key === key) return h.value;
    }
  }
  throw new Error(`missing header ${key}`);
}

function directive(csp: string, name: string): string[] {
  const part = csp
    .split(";")
    .map((s) => s.trim())
    .find((s) => s.startsWith(`${name} `));
  if (!part) return [];
  return part.split(/\s+/).slice(1);
}

describe("vercel.json CSP", () => {
  it("locks down connect-src to self + API + auth origins", () => {
    const connect = directive(header("Content-Security-Policy"), "connect-src");
    expect(connect).toContain("'self'");
    expect(connect).toContain(
      "https://platform-gateway-staging.emmanuellelo.workers.dev",
    );
    expect(connect.some((o) => o.includes("clerk.accounts.dev"))).toBe(true);
    for (const origin of connect) {
      expect(origin).not.toBe("*");
      expect(origin).not.toContain("*");
      expect(origin === "'self'" || origin.startsWith("https://")).toBe(true);
    }
  });

  it("permits only reviewed Clerk scripts/frames and no response caching", () => {
    const csp = header("Content-Security-Policy");
    expect(directive(csp, "script-src")).toEqual([
      "'self'",
      "https://up-reptile-7618.clerk.accounts.dev",
      "https://challenges.cloudflare.com",
      "https://cdn.protect.clerk.com",
    ]);
    expect(directive(csp, "frame-src")).toEqual([
      "https://challenges.cloudflare.com",
    ]);
    expect(header("Cache-Control")).toBe("no-store");
    expect(csp).not.toContain("unsafe-eval");
    expect(csp).not.toContain("api.example.com");
  });

  it("allows Clerk blob workers without broadening executable scripts or connections", () => {
    const csp = header("Content-Security-Policy");
    expect(directive(csp, "worker-src")).toEqual(["'self'", "blob:"]);
    const scripts = directive(csp, "script-src");
    expect(scripts).toContain("https://cdn.protect.clerk.com");
    expect(scripts).not.toContain("blob:");
    expect(scripts).not.toContain("'unsafe-inline'");
    expect(scripts).not.toContain("'unsafe-eval'");
    expect(csp).not.toContain("*");
    expect(directive(csp, "connect-src")).toEqual([
      "'self'",
      "https://platform-gateway-staging.emmanuellelo.workers.dev",
      "https://up-reptile-7618.clerk.accounts.dev",
      "https://challenges.cloudflare.com",
    ]);
    expect(directive(csp, "frame-src")).not.toContain("blob:");
  });

  it("disables objects, base, and framing", () => {
    const csp = header("Content-Security-Policy");
    expect(directive(csp, "object-src")).toEqual(["'none'"]);
    expect(directive(csp, "base-uri")).toEqual(["'none'"]);
    expect(directive(csp, "frame-ancestors")).toEqual(["'none'"]);
    expect(directive(csp, "default-src")).toEqual(["'self'"]);
  });

  it("sets transport and sniffing protections", () => {
    expect(header("Strict-Transport-Security")).toContain("max-age=");
    expect(header("X-Content-Type-Options")).toBe("nosniff");
    expect(header("Referrer-Policy")).toBe("no-referrer");
  });
});

describe("Vercel clean workspace build", () => {
  it("builds workspace dependencies before web without relying on cached dist", () => {
    expect(vercel.buildCommand).toBe(
      "pnpm --filter @platform/web^... run build && pnpm --filter @platform/web run build",
    );
  });
});
