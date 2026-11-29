import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

/**
 * Sync policies/plans.yaml (source of truth) → src/plans.json (bundled
 * into the Worker; Workers cannot read YAML at runtime). `--check` fails
 * on drift (CI gate, agent.md §17 rule 17).
 */
const here = dirname(fileURLToPath(import.meta.url));
const yamlPath = resolve(here, "../../../policies/plans.yaml");
const outPath = resolve(here, "../src/plans.json");

const doc = parse(readFileSync(yamlPath, "utf8"));
const json = JSON.stringify(doc, null, 2) + "\n";

if (process.argv.includes("--check")) {
  let current = "";
  try {
    current = readFileSync(outPath, "utf8");
  } catch {
    console.error("plans.json missing; run plans:sync");
    process.exit(1);
  }
  if (current !== json) {
    console.error("plans.json is stale; run `pnpm --filter @platform/gateway run plans:sync`");
    process.exit(1);
  }
  console.log("plans.json is in sync with policies/plans.yaml");
} else {
  writeFileSync(outPath, json);
  console.log(`wrote ${outPath}`);
}
