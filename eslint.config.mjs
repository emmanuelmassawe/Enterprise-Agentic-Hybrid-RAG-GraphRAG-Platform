// Shared ESLint flat config for the whole workspace (agent.md §17 rule 9:
// strict CI gates). Packages run `eslint .`; this config is discovered from
// the repo root. Boring defaults: recommended JS + TS rules, no stylistic
// noise. React-specific linting for apps/web stays minimal (recommended).
import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: [
      "**/dist/**",
      "**/node_modules/**",
      "**/.wrangler/**",
      "**/.turbo/**",
      "**/.venv/**",
      "**/coverage/**",
      "apps/gateway/src/plans.json",
      "docs/api/openapi.json",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["**/*.{ts,tsx}"],
    languageOptions: {
      // Workers runtime exposes both Web and some Node globals; browsers
      // expose Web globals; scripts/tests expose Node globals. One union
      // keeps the config boring — `no-undef` is off for TS anyway.
      globals: { ...globals.browser, ...globals.node },
    },
    rules: {
      // Secrets hygiene: no console.log in committed code (structured
      // logger only, agent.md §16.2).
      "no-console": "error",
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
      "@typescript-eslint/no-explicit-any": "error",
    },
  },
  {
    // Build/dev scripts and tests run under Node and may log.
    files: ["**/*.test.{ts,tsx}", "**/scripts/**"],
    languageOptions: { globals: { ...globals.node } },
    rules: { "no-console": "off" },
  },
  {
    // The structured logger is the sanctioned console sink (§16.2).
    files: ["packages/observability/src/logger.ts"],
    rules: { "no-console": "off" },
  },
);
