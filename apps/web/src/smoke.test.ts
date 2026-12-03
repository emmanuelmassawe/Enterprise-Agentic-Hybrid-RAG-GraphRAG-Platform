import { describe, expect, it, vi } from "vitest";
import { runProbe, type Probe } from "./smoke";
import { smokeConfig, STAGING_CLERK_HOST, STAGING_GATEWAY } from "./config";

const key = `pk_test_${btoa(`${STAGING_CLERK_HOST}$`)}`;
const signal = () => new AbortController().signal;

describe("staging public configuration", () => {
  it("accepts only the reviewed gateway and matching dev Clerk key", () => {
    expect(
      smokeConfig({
        VITE_API_BASE_URL: STAGING_GATEWAY,
        VITE_CLERK_PUBLISHABLE_KEY: key,
      }),
    ).toEqual({ apiBase: STAGING_GATEWAY, publishableKey: key });
  });
  it.each([
    {},
    {
      VITE_API_BASE_URL: "http://localhost:8787",
      VITE_CLERK_PUBLISHABLE_KEY: key,
    },
    {
      VITE_API_BASE_URL: "https://attacker.invalid",
      VITE_CLERK_PUBLISHABLE_KEY: key,
    },
    {
      VITE_API_BASE_URL: STAGING_GATEWAY,
      VITE_CLERK_PUBLISHABLE_KEY: "sk_test_private",
    },
    {
      VITE_API_BASE_URL: STAGING_GATEWAY,
      VITE_CLERK_PUBLISHABLE_KEY: "pk_live_abc",
    },
    {
      VITE_API_BASE_URL: STAGING_GATEWAY,
      VITE_CLERK_PUBLISHABLE_KEY: "pk_test_!!!",
    },
    {
      VITE_API_BASE_URL: STAGING_GATEWAY,
      VITE_CLERK_PUBLISHABLE_KEY: `pk_test_${btoa("other.clerk.accounts.dev$")}`,
    },
  ])("fails closed without loading Clerk on invalid config", (env) => {
    expect(smokeConfig(env)).toBeNull();
  });
});

describe("token-safe smoke requests", () => {
  it.each([
    ["health", "/healthz", "GET", { status: "ok" }],
    ["ping", "/v1/ping", "GET", { pong: true, tenant: { private: "hidden" } }],
    ["warmup", "/v1/warmup", "POST", { warmed: true }],
  ] as const)(
    "uses fixed destination/method and no token on public health: %s",
    async (probe, path, method, body) => {
      const fetcher = vi
        .fn<typeof fetch>()
        .mockResolvedValue(Response.json(body));
      const getToken = vi.fn().mockResolvedValue("private-session-token");
      const result = await runProbe(probe, getToken, signal(), fetcher);
      expect(result.ok).toBe(true);
      expect(fetcher).toHaveBeenCalledWith(
        `${STAGING_GATEWAY}${path}`,
        expect.objectContaining({
          method,
          credentials: "omit",
          redirect: "error",
          cache: "no-store",
          referrerPolicy: "no-referrer",
          headers:
            probe === "health"
              ? {}
              : { Authorization: "Bearer private-session-token" },
        }),
      );
      expect(getToken).toHaveBeenCalledTimes(probe === "health" ? 0 : 1);
      expect(JSON.stringify(result)).not.toMatch(
        /private-session-token|hidden/,
      );
    },
  );
  it("never sends an unauthenticated protected request", async () => {
    const fetcher = vi.fn<typeof fetch>();
    expect(
      (await runProbe("ping", async () => null, signal(), fetcher)).ok,
    ).toBe(false);
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("treats HTTP 200 warmed false as a failed check", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ warmed: false }));
    const result = await runProbe(
      "warmup",
      async () => "token",
      signal(),
      fetcher,
    );
    expect(result.ok).toBe(false);
    expect(result.message).toContain("warmed: false");
  });
  it.each([401, 403, 429, 500])(
    "does not echo error body for HTTP %s",
    async (status) => {
      const fetcher = vi
        .fn<typeof fetch>()
        .mockResolvedValue(new Response("private-jwt-and-error", { status }));
      const result = await runProbe(
        "ping",
        async () => "token",
        signal(),
        fetcher,
      );
      expect(result.ok).toBe(false);
      expect(result.message).not.toContain("private-jwt-and-error");
      expect(result.message).toContain(String(status));
    },
  );
  it.each(["health", "ping", "warmup"] as Probe[])(
    "rejects unexpected shape for %s",
    async (probe) => {
      const fetcher = vi
        .fn<typeof fetch>()
        .mockResolvedValue(Response.json({ private: "raw-token" }));
      const result = await runProbe(
        probe,
        async () => "token",
        signal(),
        fetcher,
      );
      expect(result.ok).toBe(false);
      expect(result.message).not.toContain("raw-token");
    },
  );
  it("hides token/transport errors and never retries", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockRejectedValue(new Error("private-jwt"));
    const result = await runProbe(
      "ping",
      async () => "token",
      signal(),
      fetcher,
    );
    expect(result.ok).toBe(false);
    expect(result.message).not.toContain("private-jwt");
    expect(fetcher).toHaveBeenCalledTimes(1);
    fetcher.mockClear();
    await runProbe(
      "ping",
      async () => {
        throw new Error("private-jwt");
      },
      signal(),
      fetcher,
    );
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("stops waiting for a hung token on cancellation and never sends a late token", async () => {
    const controller = new AbortController();
    const fetcher = vi.fn<typeof fetch>();
    let resolve!: (token: string) => void;
    const waiting = new Promise<string>((r) => {
      resolve = r;
    });
    const probe = runProbe("ping", () => waiting, controller.signal, fetcher);
    controller.abort();
    const result = await probe;
    expect(result.message).toContain("cancelled or timed out");
    resolve("private-late-token");
    await Promise.resolve();
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("does not send a request if aborted while getting token", async () => {
    const controller = new AbortController();
    const fetcher = vi.fn<typeof fetch>();
    const result = await runProbe(
      "ping",
      async () => {
        controller.abort();
        return "token";
      },
      controller.signal,
      fetcher,
    );
    expect(result.ok).toBe(false);
    expect(fetcher).not.toHaveBeenCalled();
  });
});
