import { defineConfig } from "vitest/config";
import { withQuarantine } from "../../scripts/lib/test-quarantine.mjs";
import { withWorkspaceDist } from "../../scripts/lib/vitest-workspace-deps.mjs";

export default withWorkspaceDist(import.meta.url, withQuarantine(import.meta.url, defineConfig({
  test: {
    // Keyless: core's setup removes the Future AGI variables before any test file loads, so no runtime
    // a test builds traces to the real platform with a developer's own keys.
    // vitest.umask.setup.ts: the fixtures are written as under CI's umask 022, whatever the developer's umask is.
    setupFiles: ["../core/vitest.setup.ts", "./vitest.umask.setup.ts"],
    include: ["src/**/*.test.ts"]
  }
})));
