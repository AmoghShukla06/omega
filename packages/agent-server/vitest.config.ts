import { defineConfig } from "vitest/config";
import { withQuarantine } from "../../scripts/lib/test-quarantine.mjs";
import { withWorkspaceDist } from "../../scripts/lib/vitest-workspace-deps.mjs";

export default withWorkspaceDist(import.meta.url, withQuarantine(import.meta.url, defineConfig({
  test: {
    // Keyless: core's setup removes the Future AGI variables before any test file loads, so no runtime
    // a test builds traces to the real platform with a developer's own keys.
    // The *.postgres files share one schema and drop it: they hold a Postgres advisory lock so they never overlap.
    setupFiles: ["../core/vitest.setup.ts", "./vitest.postgres-serial.ts"],
    // One synthetic deployment mask key, as omega deploy gives every server of a deployment: servers that share a run store URL
    // in these tests share one mask set. The keyless cases delete it from the environment they pass.
    env: { OMEGA_RUN_STORE_MASK_KEY: "7777777777777777777777777777777777777777777777777777777777777777" },
    include: ["src/**/*.test.ts"],
    testTimeout: 60_000,
    hookTimeout: 60_000
  }
})));
