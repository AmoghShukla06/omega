import { defineConfig } from "vitest/config";
import { withQuarantine } from "../../scripts/lib/test-quarantine.mjs";
import { withWorkspaceDist } from "../../scripts/lib/vitest-workspace-deps.mjs";

export default withWorkspaceDist(import.meta.url, withQuarantine(import.meta.url, defineConfig({
  test: {
    // Keyless: core's setup removes the Future AGI variables before any test file loads, so no runtime
    // a test builds traces to the real platform with a developer's own keys.
    setupFiles: ["../core/vitest.setup.ts"],
    include: ["src/**/*.test.ts"],
    // The Docker suites start a real desktop container; each test bounds its own wait.
    testTimeout: 30_000
  }
})));
