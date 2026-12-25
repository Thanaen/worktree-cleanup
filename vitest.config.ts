import { defineConfig } from "vitest/config"

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    // Integration tests mostly wait on Git processes, each in its own temporary repository.
    sequence: { concurrent: true },
    testTimeout: 30_000,
    coverage: {
      reporter: ["text", "lcov"]
    }
  }
})
