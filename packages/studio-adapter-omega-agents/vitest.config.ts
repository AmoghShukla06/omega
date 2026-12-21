import { defineConfig } from "vitest/config";
import { withQuarantine } from "../../scripts/lib/test-quarantine.mjs";
import { withWorkspaceDist } from "../../scripts/lib/vitest-workspace-deps.mjs";

// Keyless and sign-in-free: core's setup removes the Future AGI variables and installs the sign-in guard
// before any test file loads (core's sign-in-guard.test.ts checks every vitest package does this).
export default withWorkspaceDist(import.meta.url, withQuarantine(import.meta.url, defineConfig({
  test: { setupFiles: ["../core/vitest.setup.ts"] }
})));
