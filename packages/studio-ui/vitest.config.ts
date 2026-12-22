import { defineConfig } from "vitest/config";
import { withQuarantine } from "../../scripts/lib/test-quarantine.mjs";
// Unit tests (src) run in Node; the three-engine browser suite (e2e) drives the built omega dev with Playwright.
// A hook may take longer than vitest's 10 s: an e2e block's afterAll closes a browser, which under load can take more.
export default withQuarantine(import.meta.url, defineConfig({
  esbuild: { jsx: "automatic" },
  test: { setupFiles: ["../core/vitest.setup.ts", "./vitest.setup.ts"], hookTimeout: 60_000 }
}));
