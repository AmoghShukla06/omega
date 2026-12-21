// Evidence hygiene reaches harness decisions (known issue "allowBenchmarkGold and allowPrivateData
// change nothing through the harness"): runGovernedCommand and ctx.verify can declare that their
// evidence used benchmark gold answers or private data, and the policy switches then decide.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { defineHarness, type HarnessPromotionPolicy } from "./harness-os-sdk.js";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
function scratchDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-evidence-hygiene-"));
  dirs.push(dir);
  return dir;
}
const PASS = { command: process.execPath, args: ["-e", "process.exit(0)"] };
const codesOf = (decision: { metadata?: Record<string, unknown> }) =>
  (decision.metadata?.promotionPolicy as { reasonCodes: string[] }).reasonCodes;

async function governed(policy: HarnessPromotionPolicy, evidenceHygiene?: { benchmarkGoldUsed?: boolean; privateDataUsed?: boolean }) {
  const harness = await defineHarness({ name: "hygiene", rootDir: scratchDir(), promotionPolicy: policy, sandbox: "local" }).start();
  try {
    return (await harness.runGovernedCommand({ ...PASS, ...(evidenceHygiene !== undefined ? { evidenceHygiene } : {}) })).decision;
  } finally {
    await harness.stop();
  }
}

describe("evidence hygiene through the harness", () => {
  it("runGovernedCommand: declared benchmark gold rejects unless allowBenchmarkGold", async () => {
    const strict = await governed({}, { benchmarkGoldUsed: true });
    expect(strict.decision).toBe("reject");
    expect(codesOf(strict)).toEqual(["benchmark_gold_used"]);
    expect((await governed({ allowBenchmarkGold: true }, { benchmarkGoldUsed: true })).decision).toBe("promote");
    expect((await governed({}, undefined)).decision).toBe("promote");
  });

  it("runGovernedCommand: declared private data rejects unless allowPrivateData", async () => {
    const strict = await governed({}, { privateDataUsed: true });
    expect(codesOf(strict)).toEqual(["private_data_used"]);
    expect((await governed({ allowPrivateData: true }, { privateDataUsed: true })).decision).toBe("promote");
  });

  it("ctx.verify forwards a declaration to the decision", async () => {
    const harness = await defineHarness({ name: "hygiene-agent", rootDir: scratchDir(), sandbox: "local" }).start();
    try {
      const run = await harness
        .defineAgentProcess({
          name: "grader",
          main: async (ctx) => {
            await ctx.verify({ ...PASS, evidenceHygiene: { benchmarkGoldUsed: true } });
            await ctx.verify({ ...PASS });
          }
        })
        .start();
      expect(run.promotions.map((decision) => decision.decision)).toEqual(["reject", "promote"]);
      expect(codesOf(run.promotions[0]!)).toEqual(["benchmark_gold_used"]);
    } finally {
      await harness.stop();
    }
  });
});
