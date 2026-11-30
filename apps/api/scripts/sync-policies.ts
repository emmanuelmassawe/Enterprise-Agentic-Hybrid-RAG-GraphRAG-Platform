import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";

/**
 * Bundle policies for the Worker (agent.md §17 rule 8).
 *
 * Workers cannot read the filesystem, so `policies/*.yaml` are compiled to a
 * single JSON file at build time. The YAML files stay the source of truth;
 * CI regenerates and diffs (`pnpm policies:check`) so the bundle can never
 * drift from policy-as-data.
 */
const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../../..");
const policiesDir = resolve(root, "policies");
const out = resolve(here, "../src/policies.json");

// Only the policies the api Worker needs at runtime. `ingestion.yaml` is
// bundled too: the api enforces the upload cap (§4.5 A.1), the PDF magic-byte
// rule and the workflow's bounded retry count (§7.4) — the Python service reads
// the SAME file from disk, so there is one source of truth and no drift.
// `agent.yaml` is bundled because the api Worker runs the agent loop (§9): the
// budgets, router model and latency targets are enforced there, not in Python.
// HITL tiers also govern the Phase-3 read-only tool boundary.
const NAMES = [
  "retrieval",
  "ingestion",
  "prices",
  "plans",
  "guardrails",
  "agent",
  "hitl",
] as const;

const bundle: Record<string, unknown> = { generatedFrom: "policies/*.yaml" };
for (const name of NAMES) {
  bundle[name] = parseYaml(
    readFileSync(resolve(policiesDir, `${name}.yaml`), "utf8"),
  );
}

const text = `${JSON.stringify(bundle, null, 2)}\n`;

if (process.argv.includes("--check")) {
  const current = readFileSync(out, "utf8");
  if (current !== text) {
    process.stderr.write(
      "policies.json is stale — run `pnpm --filter @platform/api run policies:sync`\n",
    );
    process.exit(1);
  }
  process.stdout.write("policies.json is up to date\n");
} else {
  writeFileSync(out, text);
  process.stdout.write(`wrote ${out}\n`);
}
