import { defineConfig } from "vitest/config";
import { withQuarantine } from "../../scripts/lib/test-quarantine.mjs";
// Keyless and sign-in-free: core's setup removes the Future AGI variables and installs the sign-in guard
// before any test file loads (core's sign-in-guard.test.ts checks every vitest package does this).
export default withQuarantine(import.meta.url, defineConfig({
  test: {
    maxWorkers: "50%",
    minWorkers: 1,
    setupFiles: ["../core/vitest.setup.ts"]
  }
}));
