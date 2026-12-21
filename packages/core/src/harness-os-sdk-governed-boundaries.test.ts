// Boundaries of a governed agent process: spend exactly at the cost limit is within budget, and ctx.exec is refused
// once the process is killed by its budget (the same guard every governed ctx call takes).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createAgentProcessKernel } from "./harness-os-process-kernel.js";
import { defineHarness, HarnessSdkError } from "./harness-os-sdk.js";

const dirs: string[] = [];
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });
const scratch = (): string => { const dir = mkdtempSync(path.join(tmpdir(), "omega-gov-bound-")); dirs.push(dir); return dir; };

describe("cost budget boundary", () => {
  it("keeps a process running at exactly maxCostUsd and kills it one cent over", () => {
    const kernel = createAgentProcessKernel();
    kernel.spawn({ id: "p", identity: { role: "spender" }, budget: { maxCostUsd: 1 }, policy: { killOnBudgetExceeded: true } });
    kernel.start("p");
    expect(kernel.recordSpend("p", { costUsd: 1 }).status).toBe("running");
    expect(kernel.recordSpend("p", { costUsd: 0.01 }).status).toBe("killed");
  });
});

describe("ctx.exec on a stopped process", () => {
  it("runs while the process is live and throws budget_exceeded after a budget kill", async () => {
    const harness = await defineHarness({ name: "gov", rootDir: scratch(), sandboxOptions: { baseDir: scratch() }, sandbox: "local" }).start();
    let before: { exitCode?: number | null } | undefined;
    let after: unknown;
    const run = await harness
      .defineAgentProcess({
        name: "execs",
        budget: { maxTokens: 10 },
        main: async (ctx) => {
          before = await ctx.exec({ command: process.execPath, args: ["-e", "0"] });
          try { ctx.recordSpend({ tokens: 11 }); } catch { /* the kill may surface here */ }
          try { await ctx.exec({ command: process.execPath, args: ["-e", "0"] }); } catch (error) { after = error; }
        }
      })
      .start();
    expect(before?.exitCode).toBe(0);
    expect(run.record.status).toBe("killed");
    expect(after).toBeInstanceOf(HarnessSdkError);
    expect((after as HarnessSdkError).code).toBe("budget_exceeded");
    await harness.stop();
  });
});
