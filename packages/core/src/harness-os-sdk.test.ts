// Omega Agent Harness OS - SDK (`define*`) tests (Phase 8).
//
// Proves the declarative surface over the durable runtime is REAL: composition +
// validation, the one-call governed command loop (real sandbox exec -> reality
// receipt -> promotion decision), the one-file agent lifecycle incl. budget kill
// and scoped memory, the society roster + handoff/descale receipts, durable
// reload (process table + memory + promotion ledger survive a fresh runtime on
// the same rootDir), and the fail-closed / never-throw properties. Local sandbox
// exec is a REAL subprocess; promotions are real `decidePromotion`.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { defineHarness, HarnessSdkError, isHarnessSdkError } from "./harness-os-sdk.js";
import type { AgentProcessContext } from "./harness-os-sdk.js";

const tmpDirs: string[] = [];
function scratchDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-harness-sdk-"));
  tmpDirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of tmpDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const NODE = process.execPath;
// A verified command that succeeds/fails deterministically.
const exit = (code: number) => ({ command: NODE, args: ["-e", `process.exit(${code})`] });

describe("defineHarness composition + validation", () => {
  it("boots a durable runtime and exposes the raw os + planes", async () => {
    const harness = await defineHarness({ name: "compose", rootDir: scratchDir(), sandbox: "local" }).start();
    expect(harness.name).toBe("compose");
    expect(harness.durable).toBe(true);
    expect(typeof harness.os.reality.verify).toBe("function");
    expect(harness.os.artifacts).toBeDefined();
    expect(Object.keys(harness.os.osStateSources)).toContain("promotions");
    await harness.stop();
  });

  it("a non-durable harness has no artifact FS but still runs", async () => {
    const harness = await defineHarness({ name: "ephemeral", sandbox: "local" }).start();
    expect(harness.durable).toBe(false);
    expect(harness.os.artifacts).toBeUndefined();
    await harness.stop();
  });

  it("rejects a malformed config with a typed invalid_config (fail-fast at define time)", () => {
    expect(() => defineHarness({ name: "", sandbox: "local" })).toThrow(HarnessSdkError);
    expect(() => defineHarness({ name: "x", rootDir: "  ", sandbox: "local" })).toThrow(HarnessSdkError);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(() => defineHarness({ name: "x", sandbox: "bogus" as any })).toThrow(HarnessSdkError);
    if (process.platform === "win32") {
      expect(() => defineHarness({ name: "container-windows", sandbox: "container" })).toThrow(HarnessSdkError);
    } else {
      expect(() => defineHarness({ name: "container-portable-default", sandbox: "container" })).not.toThrow();
    }
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      defineHarness({ name: "x", oracles: [{ id: "" } as any], sandbox: "local" });
      throw new Error("should have thrown");
    } catch (error) {
      expect(isHarnessSdkError(error, "invalid_config")).toBe(true);
    }
  });

  it("re-starting a definition throws already_started", async () => {
    const def = defineHarness({ name: "single", sandbox: "local" });
    const harness = await def.start();
    await expect(def.start()).rejects.toMatchObject({ code: "already_started" });
    await harness.stop();
  });
});

describe("runGovernedCommand - the one-call loop", () => {
  it("runs setup, verifies a passing command, collects an artifact, and promotes it", async () => {
    const harness = await defineHarness({ name: "gov", rootDir: scratchDir(), sandbox: "local" }).start();
    const result = await harness.runGovernedCommand({
      setup: [{ command: NODE, args: ["-e", "require('fs').writeFileSync('out.txt','ok')"] }],
      command: NODE,
      args: ["-e", "process.exit(require('fs').existsSync('out.txt') ? 0 : 1)"],
      collect: ["out.txt"],
      label: "gov-demo"
    });
    expect(result.receipt.status).toBe("passed");
    expect(result.receipt.verifier.trustTier).toBe("strong");
    expect(result.decision.decision).toBe("promote");
    expect(result.artifacts).toHaveLength(1);
    // the decision was recorded into the durable ledger
    expect(harness.os.promotion.ledger.size()).toBeGreaterThanOrEqual(1);
    await harness.stop();
  });

  it("declared evidence hygiene reaches the promotion rules: gold/private evidence is rejected unless the policy allows it", async () => {
    const strict = await defineHarness({ name: "gov-hygiene", rootDir: scratchDir(), sandbox: "local" }).start();
    const gold = await strict.runGovernedCommand({ ...exit(0), evidenceHygiene: { benchmarkGoldUsed: true } });
    expect(gold.receipt.status).toBe("passed");
    expect(gold.decision.decision).toBe("reject");
    expect(gold.decision.reason).toMatch(/codes=\[benchmark_gold_used\]/);
    const privateData = await strict.runGovernedCommand({ ...exit(0), evidenceHygiene: { privateDataUsed: true } });
    expect(privateData.decision.decision).toBe("reject");
    expect(privateData.decision.reason).toMatch(/codes=\[private_data_used\]/);
    expect((await strict.runGovernedCommand({ ...exit(0) })).decision.decision).toBe("promote");
    await strict.stop();

    const lenient = await defineHarness({
      name: "gov-hygiene-allowed",
      rootDir: scratchDir(),
      promotionPolicy: { allowBenchmarkGold: true, allowPrivateData: true },
      sandbox: "local"
    }).start();
    const allowed = await lenient.runGovernedCommand({ ...exit(0), evidenceHygiene: { benchmarkGoldUsed: true, privateDataUsed: true } });
    expect(allowed.decision.decision).toBe("promote");
    await lenient.stop();
  });

  it("fails closed on a non-zero exit: a failed receipt and a NON-promote decision, no throw", async () => {
    const harness = await defineHarness({ name: "gov-fail", rootDir: scratchDir(), sandbox: "local" }).start();
    const result = await harness.runGovernedCommand({ ...exit(1) });
    expect(result.receipt.status).toBe("failed");
    expect(result.decision.decision).not.toBe("promote");
    await harness.stop();
  });

  it("stamps the command's label on every collected artifact", async () => {
    const harness = await defineHarness({ name: "labelled", rootDir: scratchDir(), sandbox: "local" }).start();
    const result = await harness.runGovernedCommand({
      command: NODE,
      args: ["-e", "0"],
      files: { "a.txt": "first", "b.txt": "second" },
      collect: ["*.txt"],
      label: "nightly-report"
    });
    expect(result.artifacts).toHaveLength(2);
    for (const ref of result.artifacts) {
      expect(ref.metadata?.sourceLabel).toBe("nightly-report");
    }
    await harness.stop();
  });

  it("fails closed when artifacts are requested without a rootDir (typed artifacts_unavailable)", async () => {
    const harness = await defineHarness({ name: "no-root", sandbox: "local" }).start();
    await expect(harness.runGovernedCommand({ ...exit(0), collect: ["*.txt"] })).rejects.toMatchObject({
      code: "artifacts_unavailable"
    });
    await harness.stop();
  });

  it("refuses governed calls after stop() with a typed stopped error", async () => {
    const harness = await defineHarness({ name: "sealed", rootDir: scratchDir(), sandbox: "local" }).start();
    await harness.stop();
    expect(() => harness.runGovernedCommand({ ...exit(0) })).toThrow(HarnessSdkError);
    try {
      harness.runGovernedCommand({ ...exit(0) });
    } catch (error) {
      expect(isHarnessSdkError(error, "stopped")).toBe(true);
    }
  });
});

describe("defineAgentProcess - the one-file agent", () => {
  it("spawns, runs a governed main (write -> store -> verify), promotes, and stops", async () => {
    const harness = await defineHarness({ name: "agent", rootDir: scratchDir(), sandbox: "local" }).start();
    const agent = harness.defineAgentProcess({
      name: "reporter",
      duty: "produce a verified report",
      main: async (ctx: AgentProcessContext) => {
        await ctx.exec({ command: NODE, args: ["-e", "require('fs').writeFileSync('report.txt','omega works')"] });
        const [artifact] = await ctx.artifacts.store(["report.txt"]);
        ctx.memory.append({ text: "wrote report.txt", data: { artifactId: artifact?.id } });
        const receipt = await ctx.verify([
          NODE,
          "-e",
          "process.exit(require('fs').readFileSync('report.txt','utf8').includes('omega works') ? 0 : 1)"
        ]);
        ctx.recordSpend({ costUsd: 0.02, tokens: 128 });
        return { verified: receipt.status };
      }
    });
    const run = await agent.start();
    expect(run.error).toBeUndefined();
    expect(run.value).toEqual({ verified: "passed" });
    expect(run.record.status).toBe("stopped");
    expect(run.receipts).toHaveLength(1);
    expect(run.receipts[0]?.status).toBe("passed");
    expect(run.promotions).toHaveLength(1);
    expect(run.promotions[0]?.decision).toBe("promote");
    await harness.stop();
  });

  it("ctx.verify passes declared evidence hygiene to the promotion", async () => {
    const harness = await defineHarness({ name: "agent-hygiene", rootDir: scratchDir(), sandbox: "local" }).start();
    const run = await harness.defineAgentProcess({
      name: "gold-user",
      duty: "verify with benchmark gold",
      main: async (ctx: AgentProcessContext) => {
        await ctx.verify({ ...exit(0), evidenceHygiene: { benchmarkGoldUsed: true } });
        await ctx.verify({ ...exit(0) });
      }
    }).start();
    expect(run.promotions.map((decision) => decision.decision)).toEqual(["reject", "promote"]);
    await harness.stop();
  });

  it("kills a budget-breaching agent AND unwinds main (budget_exceeded)", async () => {
    const harness = await defineHarness({ name: "budget", budgetDefaults: { maxCostUsd: 0.01 }, sandbox: "local" }).start();
    let reachedAfterSpend = false;
    const agent = harness.defineAgentProcess({
      name: "spender",
      main: (ctx) => {
        ctx.recordSpend({ costUsd: 1.0 }); // breaches the 0.01 ceiling -> kill -> throw
        reachedAfterSpend = true; // must NOT run
        return "unreachable";
      }
    });
    const run = await agent.start();
    expect(reachedAfterSpend).toBe(false);
    expect(run.value).toBeUndefined();
    expect(isHarnessSdkError(run.error, "budget_exceeded")).toBe(true);
    expect(run.record.status).toBe("killed");
    expect(run.record.endReasonCategory).toBe("budget");
    await harness.stop();
  });

  it("scopes memory: a sibling agent does not see another agent's notes", async () => {
    const harness = await defineHarness({ name: "mem", rootDir: scratchDir(), sandbox: "local" }).start();
    const a = await harness
      .defineAgentProcess({
        name: "noter-a",
        main: (ctx) => {
          ctx.memory.append({ text: "a-first" });
          ctx.memory.append({ text: "a-second", data: { n: 2 } });
          return ctx.memory.read().map((e) => e.text);
        }
      })
      .start();
    const b = await harness
      .defineAgentProcess({
        name: "noter-b",
        main: (ctx) => {
          ctx.memory.append({ text: "b-only" });
          return ctx.memory.read().map((e) => e.text);
        }
      })
      .start();
    // A sees its own two notes; B sees only its own - sibling process scopes are not contained.
    expect(a.value).toEqual(["a-first", "a-second"]);
    expect(b.value).toEqual(["b-only"]);
    await harness.stop();
  });

  it("records a non-budget throw as a failed process, no exception to the caller", async () => {
    const harness = await defineHarness({ name: "throwing", sandbox: "local" }).start();
    const agent = harness.defineAgentProcess({
      name: "breaker",
      main: () => {
        throw new Error("boom");
      }
    });
    const run = await agent.start();
    expect(run.record.status).toBe("failed");
    expect(run.error?.message).toContain("boom");
    await harness.stop();
  });

  // W-033: the process was spawned and started before the sandbox workspace was created, outside
  // the try/finally, so a createWorkspace error rejected start() and left the row `running` forever.
  it("records a workspace-creation failure as a failed process, then rejects start()", async () => {
    const failingProvider = {
      kind: "local",
      createWorkspace: async () => {
        throw new Error("sandbox disk full");
      },
      exec: async () => {
        throw new Error("exec must not run without a workspace");
      },
      collectArtifacts: async () => [],
      destroyWorkspace: async () => undefined
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const harness = await defineHarness({ name: "ws-fail", sandbox: failingProvider as any }).start();
    let mainRan = false;
    const agent = harness.defineAgentProcess({
      name: "no-workspace",
      main: () => {
        mainRan = true;
        return "unreachable";
      }
    });
    await expect(agent.start()).rejects.toThrow("sandbox disk full");
    expect(mainRan).toBe(false);
    const rows = harness.os.processes.listProcesses().filter((p) => p.identity.role === "no-workspace");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe("failed");
    expect(rows[0]?.endReason).toBe("workspace creation failed: sandbox disk full");
    await harness.stop();
  });

  // W-061: budgets are checked in ctx.recordSpend. A main that catches budget_exceeded and returns
  // yields a `killed` record that carries its return value and no error, and the process refuses
  // further governed work.
  it("a main that catches budget_exceeded returns a value on a killed record, with no error", async () => {
    const harness = await defineHarness({ name: "budget-caught", budgetDefaults: { maxCostUsd: 0.01 }, sandbox: "local" }).start();
    let laterCallCode: string | undefined;
    const agent = harness.defineAgentProcess({
      name: "catcher",
      main: (ctx) => {
        try {
          ctx.recordSpend({ costUsd: 1.0 });
        } catch (error) {
          if (!isHarnessSdkError(error, "budget_exceeded")) throw error;
        }
        try {
          ctx.memory.append({ text: "after the kill" });
        } catch (error) {
          laterCallCode = isHarnessSdkError(error) ? error.code : "other";
        }
        return "caught";
      }
    });
    const run = await agent.start();
    expect(run.record.status).toBe("killed");
    expect(run.value).toBe("caught");
    expect(run.error).toBeUndefined();
    expect(laterCallCode).toBe("budget_exceeded");
    await harness.stop();
  });
});

describe("defineSociety - roster + handoff/descale receipts", () => {
  it("admits members as real processes AND a scheduler roster", async () => {
    const harness = await defineHarness({ name: "soc", rootDir: scratchDir(), sandbox: "local" }).start();
    const society = harness.defineSociety({
      name: "builders",
      members: [
        { name: "alpha", capacity: 1 },
        { name: "beta", capacity: 1 },
        { name: "gamma", capacity: 1 }
      ]
    });
    expect(society.roster()).toHaveLength(3);
    // each roster member is backed by a real process-table row (filterable by societyId)
    const procs = harness.os.processes.listProcesses().filter((p) => p.ref.societyId === "builders");
    expect(procs).toHaveLength(3);
    expect(procs.every((p) => p.status === "running")).toBe(true);
    await harness.stop();
  });

  it("rebalance surfaces the handoff receipts the scheduler mints", async () => {
    const harness = await defineHarness({ name: "soc-hand", rootDir: scratchDir(), sandbox: "local" }).start();
    const society = harness.defineSociety({
      name: "movers",
      members: [
        { name: "a", capacity: 1 },
        { name: "b", capacity: 1 }
      ]
    });
    const a = society.roster()[0]!.process.id;
    // overload member a beyond its capacity of 1, then rebalance moves the excess via a handoff.
    society.assign({ description: "task-1" }, { memberId: a });
    society.assign({ description: "task-2" }, { memberId: a, withinCapacity: false });
    const handoffs = society.rebalance();
    expect(handoffs.length).toBeGreaterThanOrEqual(1);
    expect(handoffs[0]?.workItem).toBeDefined();
    await harness.stop();
  });

  it("descale returns removal results (with reassignment receipts)", async () => {
    const harness = await defineHarness({ name: "soc-descale", rootDir: scratchDir(), sandbox: "local" }).start();
    const society = harness.defineSociety({
      name: "shrink",
      members: [{ name: "x" }, { name: "y" }, { name: "z" }]
    });
    const removals = society.descale(1);
    expect(removals).toHaveLength(1);
    expect(removals[0]?.processId).toBeTruthy();
    expect(society.roster().length).toBe(2);
    await harness.stop();
  });
});

describe("durable reload - a fresh runtime on the same rootDir", () => {
  it("rehydrates the process table, memory, and promotion ledger across a hard boot", async () => {
    const rootDir = scratchDir();

    // Session 1: promote a governed command + run an agent that records memory.
    const h1 = await defineHarness({ name: "durable", rootDir, sandbox: "local" }).start();
    await h1.runGovernedCommand({
      setup: [{ command: NODE, args: ["-e", "require('fs').writeFileSync('a.txt','x')"] }],
      command: NODE,
      args: ["-e", "process.exit(0)"],
      collect: ["a.txt"]
    });
    await h1
      .defineAgentProcess({
        name: "persister",
        main: (ctx) => {
          ctx.memory.append({ text: "durable note" });
          return "done";
        }
      })
      .start();
    const ledgerBefore = h1.os.promotion.ledger.size();
    const procsBefore = h1.os.processes.listProcesses().length;
    const memBefore = h1.os.memory.list().length;
    await h1.stop();

    // Session 2: a brand-new runtime object on the SAME dir rehydrates from disk.
    const h2 = await defineHarness({ name: "durable", rootDir, sandbox: "local" }).start();
    expect(h2.os.processes.listProcesses().length).toBe(procsBefore);
    expect(h2.os.promotion.ledger.size()).toBe(ledgerBefore);
    expect(h2.os.memory.list().length).toBe(memBefore);
    // the agent process row survived with its terminal status
    const persister = h2.os.processes.listProcesses().find((p) => p.identity.role === "persister");
    expect(persister).toBeDefined();
    await h2.stop();
  });
});

describe("one live harness per rootDir", () => {
  it("drains an old task before handing its root to a replacement, whose state survives restart", async () => {
    const rootDir = scratchDir();
    const first = await defineHarness({ name: "old", rootDir, sandbox: "local" }).start();
    let finish!: () => void;
    let entered!: () => void;
    const ready = new Promise<void>((resolve) => { entered = resolve; });
    const blocked = new Promise<void>((resolve) => { finish = resolve; });
    const task = first.defineAgentProcess({ name: "old-task", main: async () => { entered(); await blocked; } }).start();
    await ready;
    const stopping = first.stop();
    try {
      await expect(defineHarness({ name: "replacement", rootDir, sandbox: "local" }).start()).rejects.toMatchObject({ code: "invalid_options" });
    } finally {
      finish();
      await task;
      await stopping;
    }
    const replacement = await defineHarness({ name: "replacement", rootDir, sandbox: "local" }).start();
    const completed = await replacement.defineAgentProcess({ name: "new-task", main: () => "done" }).start();
    await replacement.stop();
    const restarted = await defineHarness({ name: "restarted", rootDir, sandbox: "local" }).start();
    try {
      expect(restarted.os.processes.getProcess(completed.record.ref.id)).toMatchObject({ status: "stopped", identity: { role: "new-task" } });
    } finally { await restarted.stop(); }
  });

  it("releases the root after oracle registration fails and allows corrected initialization", async () => {
    const rootDir = scratchDir();
    const oracle = { id: "invalid", kind: "invalid", trustTier: "strong", run: async () => ({}) };
    await expect(defineHarness({ name: "invalid", rootDir, oracles: [oracle as any], sandbox: "local" }).start()).rejects.toThrow();
    const corrected = await defineHarness({ name: "corrected", rootDir, sandbox: "local" }).start();
    await corrected.stop();
  });

  it("refuses a second live harness on the same rootDir, whatever its name, until the first stops", async () => {
    const rootDir = scratchDir();
    const first = await defineHarness({ name: "owner", rootDir, sandbox: "local" }).start();
    await expect(defineHarness({ name: "owner", rootDir, sandbox: "local" }).start()).rejects.toMatchObject({ code: "invalid_options" });
    await expect(defineHarness({ name: "other", rootDir, sandbox: "local" }).start()).rejects.toMatchObject({ code: "invalid_options" });
    // A different root is unaffected, and so is a harness with no rootDir.
    const elsewhere = await defineHarness({ name: "owner", rootDir: scratchDir(), sandbox: "local" }).start();
    const ephemeral = await defineHarness({ name: "owner", sandbox: "local" }).start();
    await elsewhere.stop();
    await ephemeral.stop();

    await first.stop();
    const next = await defineHarness({ name: "other", rootDir, sandbox: "local" }).start();
    await next.stop();
  });

  it("without a rootDir, stop() seals the harness and resolves at once: there is no root to hand over", async () => {
    const harness = await defineHarness({ name: "ephemeral", sandbox: "local" }).start();
    let entered!: () => void;
    const ready = new Promise<void>((resolve) => { entered = resolve; });
    // A main that never returns, such as one waiting on a model call that hangs.
    const task = harness.defineAgentProcess({ name: "stuck", main: () => { entered(); return new Promise<never>(() => {}); } }).start();
    void task;
    await ready;
    const outcome = await Promise.race([
      harness.stop().then(() => "stopped"),
      new Promise((resolve) => setTimeout(() => resolve("still waiting"), 1_000))
    ]);
    expect(outcome).toBe("stopped");
    expect(() => harness.runGovernedCommand({ command: process.execPath, args: ["-e", "0"] })).toThrow(
      expect.objectContaining({ code: "stopped" })
    );
  });
});
