import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildOpenApiDocument } from "../src/index.js";
/** Regenerate docs/api/openapi.json; `--check` fails on drift (CI). */
const here = dirname(fileURLToPath(import.meta.url));
const out = resolve(here, "../../../docs/api/openapi.json");
const json = JSON.stringify(buildOpenApiDocument(), null, 2) + "\n";
if (process.argv.includes("--check")) {
    let current = "";
    try {
        current = readFileSync(out, "utf8");
    }
    catch {
        console.error(`openapi.json missing at ${out}; run openapi:generate`);
        process.exit(1);
    }
    if (current !== json) {
        console.error("openapi.json is stale; run `pnpm --filter @platform/contracts run openapi:generate`");
        process.exit(1);
    }
    console.log("openapi.json is up to date");
}
else {
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, json);
    console.log(`wrote ${out}`);
}
//# sourceMappingURL=generate-openapi.js.map