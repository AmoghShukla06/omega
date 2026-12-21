// An agent process's maxWallMs is enforced by a timer (known issue "Budgets of an agent process have
// no timer"): a main that never calls ctx.recordSpend is still killed at its deadline, its
// ctx.signal aborts, and later governed calls throw budget_exceeded.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { defineHarness, HarnessSdkError } from "./harness-os-sdk.js";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
function scratchDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-wall-clock-"));
  dirs.push(dir);
  return dir;
}

describe("wall-clock budget timer", () => {
  it("kills a main that never records spend once maxWallMs passes", async () => {
    const harness = await defineHarness({ name: "wall", rootDir: scratchDir(), sandbox: "local" }).start();
    let aborted = false;
    let lateCall: unknown;
    let release: () => void = () => {};
    const stuck = new Promise<void>((resolve) => (release = resolve));
    const started = Date.now();
    const run = await harness
      .defineAgentProcess({
        name: "stuck",
        budget: { maxWallMs: 50 },
        main: async (ctx) => {
          ctx.signal.addEventListener("abort", () => (aborted = true));
          await stuck; // never records spend, never returns on its own
          try {
            ctx.recordSpend({ tokens: 1 });
          } catch (error) {
            lateCall = error;
          }
        }
      })
      .start();
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(run.record.status).toBe("killed");
    expect(run.error).toBeInstanceOf(HarnessSdkError);
    expect((run.error as HarnessSdkError).code).toBe("budget_exceeded");
    expect(aborted).toBe(true);
    // The body keeps running in the background until it notices; its next governed call is refused.
    release();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect((lateCall as HarnessSdkError)?.code).toBe("budget_exceeded");
    await harness.stop();
  });

  it("records no promotion for a check that finishes after the deadline killed the process", async () => {
    const harness = await defineHarness({ name: "wall-verify", rootDir: scratchDir(), sandboxOptions: { baseDir: scratchDir() }, sandbox: "local" }).start();
    let lateVerify: unknown;
    let settled!: () => void;
    const mainDone = new Promise<void>((resolve) => (settled = resolve));
    const run = await harness
      .defineAgentProcess({
        name: "slow-check",
        budget: { maxWallMs: 100 },
        main: async (ctx) => {
          try {
            await ctx.verify([process.execPath, "-e", "setTimeout(() => {}, 700)"]);
          } catch (error) {
            lateVerify = error;
          } finally {
            settled();
          }
        }
      })
      .start();
    expect(run.record.status).toBe("killed");
    await mainDone;
    expect((lateVerify as HarnessSdkError)?.code).toBe("budget_exceeded");
    const processId = run.record.ref.id;
    const decided = harness.os.promotion.ledger
      .list()
      .filter((entry) => entry.decision.subject.id.startsWith(`${processId}-`));
    expect(decided).toEqual([]);
    expect(run.promotions).toEqual([]);
    await harness.stop();
  }, 15_000);

  it("does not touch a main that finishes in time", async () => {
    const harness = await defineHarness({ name: "wall-ok", rootDir: scratchDir(), sandbox: "local" }).start();
    const run = await harness
      .defineAgentProcess({ name: "quick", budget: { maxWallMs: 5_000 }, main: async (ctx) => (ctx.signal.aborted ? "aborted" : "done") })
      .start();
    expect(run.record.status).toBe("stopped");
    expect(run.value).toBe("done");
    await harness.stop();
  });

  it("with killOnExceeded false the timer does not kill", async () => {
    const harness = await defineHarness({ name: "wall-flag", rootDir: scratchDir(), sandbox: "local" }).start();
    const run = await harness
      .defineAgentProcess({
        name: "flag-only",
        budget: { maxWallMs: 20, killOnExceeded: false },
        main: async () => {
          await new Promise((resolve) => setTimeout(resolve, 60));
          return "finished";
        }
      })
      .start();
    expect(run.record.status).toBe("stopped");
    expect(run.value).toBe("finished");
    await harness.stop();
  });
});
