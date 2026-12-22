import { defineConfig } from "vitest/config";
import { withQuarantine } from "../../scripts/lib/test-quarantine.mjs";
export default withQuarantine(import.meta.url, defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    // The home-write guard fails a test that writes Omega's state under the HOME it started with (vitest.home-guard.ts).
    setupFiles: ["./vitest.setup.ts", "./vitest.home-guard.ts"]
  }
}));
