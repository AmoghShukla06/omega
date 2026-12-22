import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

// sbqc2: `omega chat` loads orchestration-script-outcome before orchestration-script-scan. An import cycle
// (outcome -> network-refusal -> scan -> outcome) left the scan reading ORCHESTRATION_NETWORK_DISABLED_MESSAGE before it
// was initialized, so every chat launch exited with "Cannot access ... before initialization". Each module loads first,
// in a fresh process, as the CLI's own entry order does.
const FIRST_LOADED = [
  "./orchestration-script-outcome.ts",
  "./orchestration-script-network-refusal.ts",
  "./orchestration-script-scan.ts",
  "./orchestration-script-slash.ts",
];

describe("orchestration script modules load in any order", () => {
  for (const module of FIRST_LOADED) {
    it(`${module} loads first in a fresh process`, () => {
      const url = new URL(module, import.meta.url).href;
      const run = spawnSync(
        process.execPath,
        [
          "--import",
          "tsx",
          "--input-type=module",
          "-e",
          `await import(${JSON.stringify(url)}); console.log("loaded");`,
        ],
        {
          encoding: "utf8",
          timeout: 60_000,
        },
      );
      expect(run.stderr).not.toContain("before initialization");
      expect(run.stdout.trim()).toBe("loaded");
      expect(run.status).toBe(0);
    }, 70_000);
  }
});
