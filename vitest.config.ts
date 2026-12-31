import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globalSetup: ["tests/globalSetup.ts"], // builds dist/ once, for the tests that run the real CLI
    testTimeout: 30_000,
    fileParallelism: true,
  },
});
