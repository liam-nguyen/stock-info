import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    setupFiles: ["tests/setup.ts"],
    coverage: {
      provider: "v8",
      /**
       * Measure the logic surface only: everything under `src/` except the
       * process entrypoint. `src/server.ts` binds a port and never returns, so
       * it is exercised by deployment, not by the suite. Pinning `include`
       * keeps the number honest — with the default scope, files no test ever
       * imports are simply absent from the table (100% by omission).
       */
      include: ["src/**/*.ts"],
      exclude: ["src/server.ts"],
      reporter: ["text", "json"],
      reportsDirectory: "coverage",
    },
  },
});
