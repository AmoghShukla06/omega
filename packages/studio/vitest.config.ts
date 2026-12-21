import { configDefaults, defineConfig } from "vitest/config";
import { withQuarantine } from "../../scripts/lib/test-quarantine.mjs";
import { withWorkspaceDist } from "../../scripts/lib/vitest-workspace-deps.mjs";

const SERIAL = ["src/worker/observation-carrier.test.ts"];

// Keyless and sign-in-free: core's setup removes the Future AGI variables and installs the sign-in guard
// before any test file loads (core's sign-in-guard.test.ts checks every vitest package does this).
export default withWorkspaceDist(import.meta.url, withQuarantine(import.meta.url, defineConfig({
  test: {
    exclude: [...configDefaults.exclude, "**/*.live.test.ts"],
    maxWorkers: "50%",
    minWorkers: 1,
    setupFiles: ["../core/vitest.setup.ts"],
    projects: [
      { extends: true, test: { name: "studio", exclude: [...configDefaults.exclude, "**/*.live.test.ts", ...SERIAL] } },
      { extends: true, test: { name: "studio-serial", include: SERIAL, poolOptions: { forks: { singleFork: true } }, sequence: { groupOrder: 1 } } }
    ]
  }
})));
