import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Keyless: core's setup removes the Future AGI variables before any test file loads, so no runtime
    // a test builds traces to the real platform with a developer's own keys.
    setupFiles: ["../core/vitest.setup.ts"],
    include: ["src/**/*.test.ts"],
  },
});
