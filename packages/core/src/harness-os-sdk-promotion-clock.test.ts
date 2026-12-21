// The harness clock dates both the receipt and the promotion decision (known issue: "Promotion
// decisions ignore the harness clock"). A harness whose injected `now` runs an hour behind the wall
// clock, with `maxReceiptAgeMs` set, must still promote a fresh passing receipt.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { defineHarness } from "./harness-os-sdk.js";

const tmpDirs: string[] = [];
afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

describe("promotion decisions use the harness clock", () => {
  it("runGovernedCommand promotes a fresh receipt when the injected clock runs an hour behind", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "omega-promotion-clock-"));
    tmpDirs.push(rootDir);
    const behind = Date.now() - 3_600_000;
    const harness = await defineHarness({
      name: "clock",
      rootDir,
      now: () => behind,
      promotionPolicy: { maxReceiptAgeMs: 60_000 },
      sandbox: "local"
    }).start();
    try {
      const result = await harness.runGovernedCommand({
        command: process.execPath,
        args: ["-e", "process.exit(0)"]
      });
      expect(result.receipt.status).toBe("passed");
      expect(result.decision.decision).toBe("promote");
      // The receipt-age check ran on the harness clock (decidedAt stays the wall-clock time of the decision).
      const policy = result.decision.metadata?.promotionPolicy as { evaluatedAt: string };
      expect(Date.parse(policy.evaluatedAt)).toBe(behind);
    } finally {
      await harness.stop();
    }
  });
});
