import { defineConfig } from "vitest/config";

/** Opt-in only; *.integration.ts is not discovered by the normal unit suite. */
export default defineConfig({
  test: {
    include: ["integration/neon-conversations.integration.ts"],
    fileParallelism: false,
    hookTimeout: 60000,
    testTimeout: 60000,
  },
});
