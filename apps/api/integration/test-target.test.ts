import { describe, expect, it } from "vitest";
import { sqlTestTarget } from "./test-target.js";

const neon = {
  DATABASE_URL:
    "postgresql://synthetic:private-test-password@ep-offline.example.neon.tech/testing?sslmode=require",
  APP_DB_PASSWORD: "synthetic-app-password",
  NEON_TEST_CONFIRM: "TESTING_ONLY",
};
const ci = {
  DATABASE_URL: "postgres://postgres:postgres@127.0.0.1:55432/app",
  APP_DB_PASSWORD: "ci-only-password",
  POSTGRES_TEST_CONFIRM: "ISOLATED_CI_ONLY",
  GITHUB_ACTIONS: "true",
};

describe("destructive SQL test target guard (no database connection)", () => {
  it("accepts only confirmed direct TLS Neon or the exact isolated CI endpoint", () => {
    expect(sqlTestTarget(neon).hostname).toBe("ep-offline.example.neon.tech");
    expect(sqlTestTarget(ci).hostname).toBe("127.0.0.1");
  });
  it("refuses arbitrary CI targets, missing opt-in and ambiguous opt-ins", () => {
    for (const env of [
      { ...ci, GITHUB_ACTIONS: "false" },
      { ...ci, POSTGRES_TEST_CONFIRM: undefined },
      { ...ci, NEON_TEST_CONFIRM: "TESTING_ONLY" },
      { ...ci, APP_DB_PASSWORD: "" },
      ...["127.0.0.2", "localhost", "database.invalid"].map((host) => ({
        ...ci,
        DATABASE_URL: ci.DATABASE_URL.replace("127.0.0.1", host),
      })),
      ...["55433", "5432"].map((port) => ({
        ...ci,
        DATABASE_URL: ci.DATABASE_URL.replace("55432", port),
      })),
      {
        ...ci,
        DATABASE_URL: ci.DATABASE_URL + "?options=-csearch_path%3Dprivate",
      },
      { ...ci, DATABASE_URL: ci.DATABASE_URL.replace("/app", "/production") },
    ])
      expect(() => sqlTestTarget(env)).toThrow(
        "dedicated_direct_sql_test_endpoint_required",
      );
  });
  it("retains fail-closed Neon TLS, direct-host and explicit testing confirmation", () => {
    for (const env of [
      { ...neon, NEON_TEST_CONFIRM: undefined },
      { ...neon, POSTGRES_TEST_CONFIRM: "ISOLATED_CI_ONLY" },
      {
        ...neon,
        DATABASE_URL: neon.DATABASE_URL.replace(
          "ep-offline.",
          "ep-offline-pooler.",
        ),
      },
      {
        ...neon,
        DATABASE_URL: neon.DATABASE_URL.replace(
          ".neon.tech",
          ".neon.tech.evil.invalid",
        ),
      },
      {
        ...neon,
        DATABASE_URL: neon.DATABASE_URL.replace(
          "sslmode=require",
          "sslmode=disable",
        ),
      },
      {
        ...neon,
        DATABASE_URL: neon.DATABASE_URL.replace("postgresql:", "https:"),
      },
      { ...neon, DATABASE_URL: neon.DATABASE_URL + "#fragment" },
    ])
      expect(() => sqlTestTarget(env)).toThrow(
        "dedicated_direct_sql_test_endpoint_required",
      );
  });
  it("never echoes malformed connection strings or credentials in diagnostics", () => {
    for (const DATABASE_URL of [
      "not a URL private-test-password",
      "https://private-test-password@[",
    ]) {
      expect(() => sqlTestTarget({ ...neon, DATABASE_URL })).toThrow(
        /^dedicated_direct_sql_test_endpoint_required$/,
      );
    }
  });
});
