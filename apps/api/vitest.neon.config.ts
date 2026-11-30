import { defineConfig } from "vitest/config";

/** Opt-in Neon or isolated CI PostgreSQL only; excluded from normal unit tests. */
export default defineConfig({
  test: {
    include: ["integration/neon-conversations.integration.ts"],
    fileParallelism: false,
    hookTimeout: 60000,
    testTimeout: 60000,
  },
});
