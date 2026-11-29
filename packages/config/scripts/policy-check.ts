import { readFileSync, readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  parsePolicyYaml,
  validatePolicy,
  type PolicyName,
} from "../src/policies.js";

/**
 * CI gate (agent.md §17 rule 17): every policies/*.yaml must validate
 * against policies/schemas/<name>.schema.json. Fails with all errors.
 */
const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../../..");
const policiesDir = resolve(root, "policies");
const schemasDir = resolve(policiesDir, "schemas");

const names = readdirSync(policiesDir)
  .filter((f) => f.endsWith(".yaml"))
  .map((f) => f.replace(/\.yaml$/, "") as PolicyName);

let failed = false;
for (const name of names) {
  const yamlText = readFileSync(resolve(policiesDir, `${name}.yaml`), "utf8");
  const schema = JSON.parse(
    readFileSync(resolve(schemasDir, `${name}.schema.json`), "utf8"),
  );
  let doc: unknown;
  try {
    doc = parsePolicyYaml(yamlText);
  } catch (e) {
    console.error(`${name}: YAML parse error: ${(e as Error).message}`);
    failed = true;
    continue;
  }
  const errors = validatePolicy(name, doc, schema);
  if (errors.length > 0) {
    failed = true;
    for (const e of errors) console.error(e);
  } else {
    console.log(`${name}: ok`);
  }
}

if (failed) process.exit(1);
console.log("all policies valid");
