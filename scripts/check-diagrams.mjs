/** Offline Mermaid syntax + local-link gate. No browser or remote renderer. */
import { readdir, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const folder = resolve(root, "docs/diagrams");
const dom = new JSDOM("<!doctype html><html><body></body></html>");
globalThis.window = dom.window;
globalThis.document = dom.window.document;
const { default: mermaid } = await import("mermaid");
mermaid.initialize({ startOnLoad: false, securityLevel: "strict" });
let diagrams = 0;
try {
  for (const name of (await readdir(folder)).filter((name) =>
    name.endsWith(".md"),
  )) {
    const text = await readFile(resolve(folder, name), "utf8");
    for (const block of text.matchAll(/```mermaid\s*\n([\s\S]*?)```/g)) {
      await mermaid.parse(block[1]);
      diagrams++;
    }
    for (const link of text.matchAll(/\]\(([^)]+)\)/g)) {
      const target = link[1];
      if (/^(https?:|#)/.test(target)) continue;
      if (!existsSync(resolve(folder, target.split("#")[0]))) {
        throw new Error(`Broken local link: ${name}: ${target}`);
      }
    }
  }
  if (diagrams < 8) throw new Error("Expected the full eight-diagram handoff");
  console.log(
    `${diagrams} Mermaid diagrams parsed; local diagram links valid (no deployment)`,
  );
} finally {
  dom.window.close();
}
