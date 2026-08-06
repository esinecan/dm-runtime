import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    // Tests spawn the compiled proxy + stub as child processes, so they must be
    // built first. The npm test script runs `npm run build` before vitest.
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // Keep Vitest's own API server off (offline, no UI) to avoid the known RCE
    // advisory surface and keep runs hermetic.
    api: false,
    pool: "forks",
  },
});
