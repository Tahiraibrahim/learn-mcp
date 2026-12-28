import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["test-rls/**/*.test.ts"],
    testTimeout: 180_000,
    hookTimeout: 120_000,
  },
});
