import { describe, it, expect, vi } from "vitest";
import { runProbe, validatedUrl } from "./staging-db-probe.js";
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
