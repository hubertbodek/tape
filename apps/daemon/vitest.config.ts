import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    exclude: ["test/e2e/**"],
    globalSetup: ["test/fixtures.setup.ts"],
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
