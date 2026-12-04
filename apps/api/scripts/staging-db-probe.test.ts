import { describe, it, expect, vi } from "vitest";
import { Client } from "@neondatabase/serverless";
import { INPUT_FAILURES, runProbe, validatedUrl } from "./staging-db-probe.js";
const fixture = () => ({
  GITHUB_REF: "refs/heads/main",
  STAGING_DB_PROBE_CONFIRM: "PROBE_STAGING_DATABASE_ONLY",
  STAGING_NEON_HOST: "ep-synthetic.us-east-2.aws.neon.tech",
  STAGING_NEON_DATABASE: "neondb",
  STAGING_DATABASE_URL:
    "postgresql://app_user:synthetic-password-longer-than-32-characters@ep-synthetic.us-east-2.aws.neon.tech/neondb?sslmode=require&channel_binding=require",
});
describe("staging runtime probe offline safety", () => {
  it("passes exact validated URL unchanged (no password reconstruction)", async () => {
    const env = fixture();
    env.STAGING_DATABASE_URL = env.STAGING_DATABASE_URL.replace(
      "synthetic-password",
      "synthetic%40%3A%2F%25-password",
    );
    expect(validatedUrl(env)).toBe(env.STAGING_DATABASE_URL);
    const probe = vi.fn().mockResolvedValue(undefined);
    const lines: string[] = [];
    expect(await runProbe(env, probe, (s) => lines.push(s))).toBe(true);
    expect(probe.mock.calls[0]?.[0]).toBe(env.STAGING_DATABASE_URL);
    expect(lines.join(" ")).not.toContain("synthetic");
  });
  it.each([
    { STAGING_DB_PROBE_CONFIRM: "" },
    { GITHUB_REF: "refs/heads/other" },
    { STAGING_NEON_HOST: "ep-other.us-east-2.aws.neon.tech" },
    { STAGING_NEON_DATABASE: "other" },
    { STAGING_DATABASE_URL: "private-invalid-url" },
    ...["app_user:", "postgresql:", "sslmode=require"].map((p) => ({
      STAGING_DATABASE_URL: fixture().STAGING_DATABASE_URL.replace(
        p,
        p === "app_user:"
          ? "owner:"
          : p === "postgresql:"
            ? "https:"
            : "sslmode=disable",
      ),
    })),
    {
      STAGING_DATABASE_URL: fixture().STAGING_DATABASE_URL + "&options=private",
    },
    {
      STAGING_DATABASE_URL: fixture().STAGING_DATABASE_URL + "&sslmode=require",
    },
  ])("rejects unsafe input before connecting (%j)", async (patch) => {
    const probe = vi.fn();
    const lines: string[] = [];
    expect(
      await runProbe({ ...fixture(), ...patch }, probe, (s) => lines.push(s)),
    ).toBe(false);
    expect(probe).not.toHaveBeenCalled();
    expect(lines.join(" ")).toContain("input_validation");
    expect(lines.join(" ")).not.toContain("private");
  });
  const changedUrl = (from: string, to: string) => ({
    STAGING_DATABASE_URL: fixture().STAGING_DATABASE_URL.replace(from, to),
  });
  const failures: Array<[string, Record<string, string>]> = [
    ["confirmation", { STAGING_DB_PROBE_CONFIRM: "private-confirmation" }],
    ["main_ref", { GITHUB_REF: "refs/heads/private-branch" }],
    ["url_missing", { STAGING_DATABASE_URL: "" }],
    ["url_format", { STAGING_DATABASE_URL: " private-url" }],
    ["url_parse", { STAGING_DATABASE_URL: "private-invalid-url" }],
    ["host_config", { STAGING_NEON_HOST: "private-invalid-host" }],
    ["url_scheme", changedUrl("postgresql:", "https:")],
    [
      "url_fragment",
      {
        STAGING_DATABASE_URL:
          fixture().STAGING_DATABASE_URL + "#private-fragment",
      },
    ],
    [
      "host_mismatch",
      { STAGING_NEON_HOST: "ep-other.us-east-2.aws.neon.tech" },
    ],
    ["url_port", changedUrl("/neondb?", ":1234/neondb?")],
    ["username_encoding", changedUrl("app_user:", "%FFprivate:")],
    ["username", changedUrl("app_user:", "private-owner:")],
    ["database_config", { STAGING_NEON_DATABASE: "" }],
    ["database_encoding", changedUrl("/neondb?", "/%FFprivate?")],
    ["database_mismatch", { STAGING_NEON_DATABASE: "private-other-db" }],
    [
      "password_encoding",
      changedUrl("synthetic-password", "private%FF-password"),
    ],
    [
      "password_short",
      changedUrl(
        "synthetic-password-longer-than-32-characters",
        "private-short",
      ),
    ],
    [
      "password_control",
      changedUrl("synthetic-password", "private%0A-password"),
    ],
    ["sslmode", changedUrl("sslmode=require", "sslmode=disable")],
    [
      "query_options",
      {
        STAGING_DATABASE_URL:
          fixture().STAGING_DATABASE_URL + "&private-option=private-value",
      },
    ],
    [
      "channel_binding",
      changedUrl("channel_binding=require", "channel_binding=disable"),
    ],
  ];
  it("tests every fixed input failure code", () => {
    expect(failures.map(([code]) => code).sort()).toEqual(
      [...INPUT_FAILURES].sort(),
    );
  });
  it.each(failures)(
    "reports only fixed validation category %s before connecting",
    async (category, patch) => {
      const probe = vi.fn();
      const logs: string[] = [];
      expect(
        await runProbe({ ...fixture(), ...patch }, probe, (s) => logs.push(s)),
      ).toBe(false);
      expect(logs).toEqual([
        `FAIL: input_validation category=${category}; No database commands run. Raw values withheld.`,
      ]);
      expect(logs.join(" ")).not.toContain("private");
      expect(probe).not.toHaveBeenCalled();
    },
  );
  it("does not connect on duplicate channel binding or TLS parameters", async () => {
    for (const query of ["&sslmode=require", "&channel_binding=require"]) {
      const probe = vi.fn();
      expect(
        await runProbe(
          {
            ...fixture(),
            STAGING_DATABASE_URL: fixture().STAGING_DATABASE_URL + query,
          },
          probe,
          () => {},
        ),
      ).toBe(false);
      expect(probe).not.toHaveBeenCalled();
    }
  });
  it.each(["%FF", "%2F", "@:#/?&=+\\'\"!*()", "é雪", "has spaces"])(
    "accepts once-encoded raw password without changing driver credentials (%s)",
    (suffix) => {
      const raw = "synthetic-password-longer-than-32-characters" + suffix;
      // RFC3986 component escaping, equivalent to Python quote(safe="").
      const encoded = encodeURIComponent(raw).replace(
        /[!'()*]/g,
        (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase(),
      );
      const env = fixture();
      env.STAGING_DATABASE_URL = `postgresql://app_user:${encoded}@${env.STAGING_NEON_HOST}:5432/neondb?sslmode=require&channel_binding=require`;
      const url = validatedUrl(env);
      // Constructor/parser only, no connect/query and no credentials printed.
      const parsed = new Client({ connectionString: url }) as unknown as {
        password: string;
        host: string;
        user: string;
        database: string;
      };
      expect(parsed.password === raw).toBe(true);
      expect(parsed.host).toBe(env.STAGING_NEON_HOST);
      expect(parsed.user).toBe("app_user");
      expect(parsed.database).toBe("neondb");
    },
  );
  it.each(["28P01", "28000", "08006", "private-code"])(
    "redacts driver failures (%s)",
    async (code) => {
      const lines: string[] = [];
      const probe = vi
        .fn()
        .mockRejectedValue(
          Object.assign(new Error("private-password-and-dsn"), { code }),
        );
      expect(await runProbe(fixture(), probe, (s) => lines.push(s))).toBe(
        false,
      );
      expect(lines.join(" ")).toContain("category=");
      expect(lines.join(" ")).not.toContain("private");
      expect(lines.join(" ")).not.toContain("PASS:");
    },
  );
});
