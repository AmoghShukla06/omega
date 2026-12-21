import { defineConfig } from "vitest/config";
import { withQuarantine } from "../../scripts/lib/test-quarantine.mjs";
import { withWorkspaceDist } from "../../scripts/lib/vitest-workspace-deps.mjs";

export default withWorkspaceDist(import.meta.url, withQuarantine(import.meta.url, defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    // The home-write guard fails a test that writes Omega's state under the HOME it started with (vitest.home-guard.ts).
    setupFiles: ["./vitest.setup.ts", "./vitest.home-guard.ts"]
  }
})));
