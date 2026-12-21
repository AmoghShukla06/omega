// Stopping a running governed process through the process table reaches its `main` (F-L10-01, L10-M4).
// Each stop verb (kill, stop, requestStop, fail, the two tree cascades and a preemption) ends a `main`
// blocked in `ctx.exec` of a 30-second child: the child is gone and `start()` has resolved within 1 s, with
// a typed error naming the verb. A paused process's governed calls wait for `resume`; a stopping one's are
// refused. Reproduces the audit's `v01-governed-stop-depth.mjs` and `v-killcode.mjs` probes. The repair
// cases (verifier R1-core-harness-os): each paused gate (verify, artifacts.store, artifacts.put),
// hibernation, recordSpend while paused, `maxWallMs` after `main` catches its own budget kill, no abort
// when `main` returns, and a workspace failure after a stop request. A process table without
// `onTransition` (optional, ruling 109 a) still has its kill, pause and budget kill reach `main`, and a
// stop that lands just before `main` returns or throws is still what `start()` reports.

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";

import {
  killAgentProcessTree,
  requestStopAgentProcessTree,
  type AgentProcessKernel,
  type AgentProcessRecord
} from "./harness-os-process-kernel.js";
import { preemptProcess } from "./harness-os-runtime.js";
import type { SandboxProvider } from "./harness-os-sandbox.js";
import {
  defineAgentProcess,
  defineHarness,
  HarnessSdkError,
  type AgentProcessContext,
  type AgentProcessDefinition,
  type AgentProcessHandle,
  type AgentProcessResult,
  type HarnessHandle
} from "./harness-os-sdk.js";

const node = process.execPath;
// Writes its pid next to it, then sleeps 30 s: the command a stop must cut short.
const SLEEPER = 'require("fs").writeFileSync("child.pid", String(process.pid)); setTimeout(() => {}, 30000);';

const dirs: string[] = [];
const pids: number[] = [];
const harnesses: HarnessHandle[] = [];
afterEach(async () => {
  for (const pid of pids.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
  for (const harness of harnesses.splice(0)) await harness.stop();
});
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function scratchDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-process-stop-"));
  dirs.push(dir);
  return dir;
}

async function startHarness(name: string, rootDir?: string): Promise<HarnessHandle> {
  const harness = await defineHarness({
    name,
    sandboxOptions: { baseDir: scratchDir() },
    ...(rootDir !== undefined ? { rootDir } : {}),
    sandbox: "local"
  }).start();
  harnesses.push(harness);
  return harness;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor<T>(read: () => T | undefined, ms = 5_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await sleep(10);
  }
}

/** Resolve with the settled value, or "pending" when `promise` has not settled within `ms`. */
async function within<T>(promise: Promise<T>, ms: number): Promise<T | "pending"> {
  return Promise.race([promise, sleep(ms).then(() => "pending" as const)]);
}

type Define = <T>(definition: AgentProcessDefinition<T>) => AgentProcessHandle<T>;

/** A kernel written by hand: the harness's process table seen through a view that has no `onTransition`. */
function withoutOnTransition(kernel: AgentProcessKernel): AgentProcessKernel {
  return new Proxy(kernel, {
    get: (target, key) => {
      if (key === "onTransition") return undefined;
      const value: unknown = Reflect.get(target, key);
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    }
  });
}

/** `defineAgentProcess` bound to the harness's runtime, but over its process table without `onTransition`. */
function definePolled(harness: HarnessHandle): Define {
  const os = { ...harness.os, processes: withoutOnTransition(harness.os.processes) };
  return (definition) => defineAgentProcess({ os, provider: harness.os.sandbox, harnessName: "polled", assertLive: () => undefined }, definition);
}

/** Start a process whose `main` is blocked in `ctx.exec` of the 30-second sleeper (no signal passed). */
async function blockedInExec(harness: HarnessHandle, define: Define = (definition) => harness.defineAgentProcess(definition)) {
  let workspaceDir: string | undefined;
  let mainOutcome: string | undefined;
  let abortedWith: unknown;
  const started = define({
      name: "blocked",
      main: async (ctx) => {
        workspaceDir = ctx.workspace.rootDir;
        ctx.signal.addEventListener("abort", () => (abortedWith = ctx.signal.reason));
        try {
          const result = await ctx.exec({ command: node, args: ["-e", SLEEPER], timeoutMs: 60_000 });
          mainOutcome = `exec returned ${result.exitCode}`;
        } catch (error) {
          mainOutcome = `exec threw ${(error as HarnessSdkError).code}`;
        }
        return "main finished";
      }
    }).start();
  const pid = await waitFor(() => {
    const file = workspaceDir === undefined ? undefined : path.join(workspaceDir, "child.pid");
    return file !== undefined && existsSync(file) ? Number(readFileSync(file, "utf8")) : undefined;
  });
  pids.push(pid);
  const id = harness.os.processes.listProcesses({ status: "running" })[0]!.ref.id;
  return { started, pid, id, mainOutcome: () => mainOutcome, abortedWith: () => abortedWith };
}

type Verb = (harness: HarnessHandle, id: string) => unknown;
const VERBS: ReadonlyArray<readonly [string, Verb, string, AgentProcessRecord["status"]]> = [
  ["kill", (h, id) => h.os.processes.kill(id, { reason: "operator kill" }), "killed", "killed"],
  ["stop", (h, id) => h.os.processes.stop(id, { reason: "operator stop" }), "stopped", "stopped"],
  ["requestStop", (h, id) => h.os.processes.requestStop(id, { reason: "drain" }), "stop_requested", "stopped"],
  ["fail", (h, id) => h.os.processes.fail(id, "operator fail"), "process_failed", "failed"],
  ["killAgentProcessTree", (h, id) => killAgentProcessTree(h.os.processes, id, { reason: "tree kill" }), "killed", "killed"],
  ["requestStopAgentProcessTree", (h, id) => requestStopAgentProcessTree(h.os.processes, id), "stop_requested", "stopped"],
  ["preempt", (h, id) => preemptProcess(h.os.processes, id, "a critical item is starving"), "preempted", "paused"]
];

describe("a stop verb ends a main blocked in ctx.exec and its child within 1 s", () => {
  for (const [name, verb, code, status] of VERBS) {
    it(name, async () => {
      const harness = await startHarness(`stop-${name}`);
      const run = await blockedInExec(harness);
      const t0 = Date.now();
      verb(harness, run.id);
      const result = await within(run.started, 1_500);
      expect(result).not.toBe("pending");
      const settled = result as AgentProcessResult<string>;
      expect(Date.now() - t0).toBeLessThan(1_000);
      await waitFor(() => (alive(run.pid) ? undefined : true), Math.max(0, 1_000 - (Date.now() - t0)));
      expect(alive(run.pid)).toBe(false);
      expect((settled.error as HarnessSdkError | undefined)?.code).toBe(code);
      expect(settled.value).toBeUndefined();
      expect(settled.record.status).toBe(status);
      expect((run.abortedWith() as HarnessSdkError | undefined)?.code).toBe(code);
      await waitFor(() => run.mainOutcome());
      expect(run.mainOutcome()).toBe(`exec threw ${code}`);
    });
  }
});

describe("governed calls after a stop verb", () => {
  async function heldProcess(
    harness: HarnessHandle,
    body: (ctx: AgentProcessContext) => Promise<unknown>,
    define: Define = (definition) => harness.defineAgentProcess(definition)
  ) {
    let ready!: () => void;
    const isReady = new Promise<void>((resolve) => (ready = resolve));
    let release!: () => void;
    const hold = new Promise<void>((resolve) => (release = resolve));
    let mainDone!: (value: unknown) => void;
    const mainResult = new Promise<unknown>((resolve) => (mainDone = resolve));
    const started = define({
      name: "held",
      main: async (ctx) => {
        ready();
        await hold;
        const value = await body(ctx);
        mainDone(value);
        return value;
      }
    }).start();
    await isReady;
    const id = harness.os.processes.listProcesses({ status: "running" })[0]!.ref.id;
    return { started, id, release, mainResult };
  }

  const codeOf = async (call: () => unknown): Promise<string> => {
    try {
      await call();
      return "ran";
    } catch (error) {
      return (error as HarnessSdkError).code ?? String(error);
    }
  };

  it("an operator kill is reported as killed, not budget_exceeded", async () => {
    const harness = await startHarness("killcode");
    const run = await heldProcess(harness, (ctx) => codeOf(() => ctx.exec({ command: node, args: ["-e", "0"] })));
    harness.os.processes.kill(run.id, { reason: "operator: wrong customer" });
    run.release();
    const result = await run.started;
    expect(await run.mainResult).toBe("killed");
    expect((result.error as HarnessSdkError).code).toBe("killed");
  });

  it("after requestStop, exec and memory.append are refused and nothing is written", async () => {
    const harness = await startHarness("stopping-gate");
    const run = await heldProcess(harness, async (ctx) => ({
      exec: await codeOf(() => ctx.exec({ command: node, args: ["-e", "process.stdout.write('ran')"] })),
      append: await codeOf(() => ctx.memory.append({ text: "written after the stop request" }))
    }));
    harness.os.processes.requestStop(run.id, { reason: "drain" });
    run.release();
    await run.started;
    expect(await run.mainResult).toEqual({ exec: "stop_requested", append: "stop_requested" });
    expect(harness.os.memory.list().filter((event) => event.producer.processId === run.id)).toEqual([]);
  });

  it("while paused, exec waits for resume and memory.append is refused", async () => {
    const harness = await startHarness("paused-gate");
    const run = await heldProcess(harness, async (ctx) => {
      const append = await codeOf(() => ctx.memory.append({ text: "written while paused" }));
      const t0 = Date.now();
      const exec = await ctx.exec({ command: node, args: ["-e", "process.stdout.write('ran')"] });
      return { append, stdout: exec.stdout, waitedMs: Date.now() - t0 };
    });
    harness.os.processes.pause(run.id, { reason: "operator pause" });
    run.release();
    expect(await within(run.started, 300)).toBe("pending");
    harness.os.processes.resume(run.id, { reason: "operator resume" });
    const result = await run.started;
    const value = result.value as { append: string; stdout: string; waitedMs: number };
    expect(value.append).toBe("paused");
    expect(value.stdout).toBe("ran");
    expect(value.waitedMs).toBeGreaterThanOrEqual(250);
    expect(result.record.status).toBe("stopped");
  });

  it("with a rootDir, harness.stop() after a kill does not wait for a main that ignores the signal", async () => {
    const harness = await defineHarness({ name: "root-stop", rootDir: scratchDir(), sandboxOptions: { baseDir: scratchDir() }, sandbox: "local" }).start();
    const started = harness.defineAgentProcess({ name: "ignores-kill", main: async () => sleep(2_000).then(() => "done") }).start();
    const id = await waitFor(() => harness.os.processes.listProcesses({ status: "running" })[0]?.ref.id);
    harness.os.processes.kill(id, { reason: "operator kill" });
    const t0 = Date.now();
    await harness.stop();
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect((await started).record.status).toBe("killed");
  });

  it("with a rootDir, harness.stop() wakes a call waiting out a pause, which throws stopped", async () => {
    const harness = await defineHarness({ name: "root-pause", rootDir: scratchDir(), sandboxOptions: { baseDir: scratchDir() }, sandbox: "local" }).start();
    const run = await heldProcess(harness, (ctx) => codeOf(() => ctx.exec({ command: node, args: ["-e", "0"] })));
    harness.os.processes.pause(run.id, { reason: "operator pause" });
    run.release();
    expect(await within(run.mainResult, 200)).toBe("pending");
    const t0 = Date.now();
    expect(await within(harness.stop(), 1_000)).not.toBe("pending");
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(await run.mainResult).toBe("stopped");
  });

  it("a check running when the process is killed is cut short and decides nothing", async () => {
    const harness = await startHarness("verify-cut");
    let workspaceDir: string | undefined;
    const started = harness
      .defineAgentProcess({
        name: "slow-check",
        main: async (ctx) => {
          workspaceDir = ctx.workspace.rootDir;
          await ctx.verify([node, "-e", SLEEPER]);
          return "checked";
        }
      })
      .start();
    const pid = await waitFor(() => {
      const file = workspaceDir === undefined ? undefined : path.join(workspaceDir, "child.pid");
      return file !== undefined && existsSync(file) ? Number(readFileSync(file, "utf8")) : undefined;
    });
    pids.push(pid);
    const id = harness.os.processes.listProcesses({ status: "running" })[0]!.ref.id;
    const t0 = Date.now();
    harness.os.processes.kill(id, { reason: "operator kill" });
    const result = await within(started, 1_500);
    expect(result).not.toBe("pending");
    await waitFor(() => (alive(pid) ? undefined : true), Math.max(0, 1_000 - (Date.now() - t0)));
    expect(alive(pid)).toBe(false);
    expect((result as AgentProcessResult).promotions).toEqual([]);
    expect(harness.os.promotion.ledger.list().filter((entry) => entry.decision.subject.id.startsWith(`${id}-`))).toEqual([]);
  });

  /** Pause (or hibernate) a held process, let its body run, and resume (or wake) it after 300 ms. */
  async function gated<T>(harness: HarnessHandle, gate: "pause" | "hibernate", body: (ctx: AgentProcessContext) => Promise<T>) {
    const run = await heldProcess(harness, async (ctx) => {
      const t0 = Date.now();
      const value = await body(ctx);
      return { value, waitedMs: Date.now() - t0 };
    });
    harness.os.processes[gate](run.id, { reason: `operator ${gate}` });
    run.release();
    expect(await within(run.started, 300)).toBe("pending");
    harness.os.processes[gate === "pause" ? "resume" : "wake"](run.id, { reason: "operator" });
    const result = await run.started;
    expect(result.record.status).toBe("stopped");
    return result.value as { value: T; waitedMs: number };
  }

  it("while paused, ctx.verify waits for resume and then checks", async () => {
    const harness = await startHarness("paused-verify");
    const run = await gated(harness, "pause", async (ctx) => (await ctx.verify([node, "-e", "0"])).status);
    expect(run.value).toBe("passed");
    expect(run.waitedMs).toBeGreaterThanOrEqual(250);
  });

  it("while paused, ctx.artifacts.store waits for resume and then stores", async () => {
    const harness = await startHarness("paused-store", scratchDir());
    const run = await gated(harness, "pause", async (ctx) => {
      writeFileSync(path.join(ctx.workspace.rootDir, "note.txt"), "ok");
      return (await ctx.artifacts.store(["note.txt"])).length;
    });
    expect(run.value).toBe(1);
    expect(run.waitedMs).toBeGreaterThanOrEqual(250);
  });

  it("while paused, ctx.artifacts.put waits for resume and then writes", async () => {
    const harness = await startHarness("paused-put", scratchDir());
    const run = await gated(harness, "pause", async (ctx) => (await ctx.artifacts.put("ok", { kind: "text" })).id);
    expect(typeof run.value).toBe("string");
    expect(run.waitedMs).toBeGreaterThanOrEqual(250);
  });

  it("while hibernating, exec waits for wake and memory.append is refused", async () => {
    const harness = await startHarness("hibernating-gate");
    const run = await gated(harness, "hibernate", async (ctx) => {
      const append = await codeOf(() => ctx.memory.append({ text: "written while hibernating" }));
      const exec = await ctx.exec({ command: node, args: ["-e", "process.stdout.write('ran')"] });
      return { append, stdout: exec.stdout };
    });
    expect(run.value).toEqual({ append: "paused", stdout: "ran" });
    expect(run.waitedMs).toBeGreaterThanOrEqual(250);
  });

  it("while paused, recordSpend still records", async () => {
    const harness = await startHarness("paused-spend");
    const run = await heldProcess(harness, async (ctx) => codeOf(() => ctx.recordSpend({ tokens: 7 })));
    harness.os.processes.pause(run.id, { reason: "operator pause" });
    run.release();
    expect(await run.mainResult).toBe("ran");
    expect((await run.started).record.spend.tokens).toBe(7);
  });

  it("a main that catches its own budget kill and runs on is still bounded by maxWallMs", async () => {
    const harness = await startHarness("own-kill-wall");
    let caught: string | undefined;
    const started = harness
      .defineAgentProcess({
        name: "runs-on",
        budget: { maxTokens: 10, maxWallMs: 300 },
        main: async (ctx) => {
          caught = await codeOf(() => ctx.recordSpend({ tokens: 50 }));
          return new Promise<string>(() => {});
        }
      })
      .start();
    const result = await within(started, 1_500);
    expect(result).not.toBe("pending");
    expect(caught).toBe("budget_exceeded");
    expect(((result as AgentProcessResult).error as HarnessSdkError).code).toBe("budget_exceeded");
    expect((result as AgentProcessResult).record.status).toBe("killed");
  });

  it("a main that catches its own budget kill and then throws reports its own error, not budget_exceeded", async () => {
    const harness = await startHarness("own-kill-throws");
    const result = await harness
      .defineAgentProcess({
        name: "catches-then-throws",
        budget: { maxTokens: 10 },
        main: async (ctx) => {
          await codeOf(() => ctx.recordSpend({ tokens: 50 }));
          throw new Error("main failed after its own budget kill");
        }
      })
      .start();
    expect(result.error?.message).toBe("main failed after its own budget kill");
    expect(result.record.status).toBe("killed");
  });

  it("ctx.signal is not aborted when main returns", async () => {
    const harness = await startHarness("signal-on-return");
    let signal: AbortSignal | undefined;
    const result = await harness
      .defineAgentProcess({
        name: "returns",
        main: async (ctx) => {
          signal = ctx.signal;
          return "done";
        }
      })
      .start();
    expect(result.record.status).toBe("stopped");
    expect(signal?.aborted).toBe(false);
  });

  it("a stop request while the workspace is created, then a failed workspace, records failed", async () => {
    let fail!: () => void;
    const failing = new Promise<void>((resolve) => (fail = resolve));
    let creating!: () => void;
    const isCreating = new Promise<void>((resolve) => (creating = resolve));
    const unused = async (): Promise<never> => {
      throw new Error("unused");
    };
    const provider = {
      kind: "local",
      createWorkspace: async () => {
        creating();
        await failing;
        throw new Error("disk full");
      },
      exec: unused,
      collectArtifacts: unused,
      destroyWorkspace: async () => undefined
    } as unknown as SandboxProvider;
    const harness = await defineHarness({ name: "workspace-fails", sandbox: provider }).start();
    harnesses.push(harness);
    const started = harness.defineAgentProcess({ name: "never-ran", main: async () => "ran" }).start();
    await isCreating;
    const id = harness.os.processes.listProcesses({ status: "running" })[0]!.ref.id;
    harness.os.processes.requestStop(id, { reason: "drain" });
    fail();
    await expect(started).rejects.toThrow("disk full");
    expect(harness.os.processes.getProcess(id)?.status).toBe("failed");
  });

  describe("on a process table without onTransition (a kernel written by hand)", () => {
    it("a kill still ends a main blocked in ctx.exec and its child within 1 s", async () => {
      const harness = await startHarness("polled-kill");
      const run = await blockedInExec(harness, definePolled(harness));
      const t0 = Date.now();
      harness.os.processes.kill(run.id, { reason: "operator kill" });
      const result = await within(run.started, 1_500);
      expect(result).not.toBe("pending");
      expect(Date.now() - t0).toBeLessThan(1_000);
      await waitFor(() => (alive(run.pid) ? undefined : true), Math.max(0, 1_000 - (Date.now() - t0)));
      expect(alive(run.pid)).toBe(false);
      expect(((result as AgentProcessResult).error as HarnessSdkError).code).toBe("killed");
      expect((run.abortedWith() as HarnessSdkError | undefined)?.code).toBe("killed");
    });

    it("a paused exec waits for resume and then runs", async () => {
      const harness = await startHarness("polled-pause");
      const exec = async (ctx: AgentProcessContext) => (await ctx.exec({ command: node, args: ["-e", "process.stdout.write('ran')"] })).stdout;
      const run = await heldProcess(harness, exec, definePolled(harness));
      harness.os.processes.pause(run.id, { reason: "operator pause" });
      run.release();
      expect(await within(run.started, 300)).toBe("pending");
      harness.os.processes.resume(run.id, { reason: "operator resume" });
      const result = await within(run.started, 1_000);
      expect(result).not.toBe("pending");
      expect((result as AgentProcessResult).value).toBe("ran");
      expect((result as AgentProcessResult).record.status).toBe("stopped");
    });

    it("a budget kill main's own recordSpend causes is thrown into main, and start() waits for main to return", async () => {
      const harness = await startHarness("polled-own-kill");
      const result = await definePolled(harness)({
        name: "catches",
        budget: { maxTokens: 10 },
        main: async (ctx) => {
          const caught = await codeOf(() => ctx.recordSpend({ tokens: 50 }));
          await sleep(300);
          return caught;
        }
      }).start();
      expect(result.error).toBeUndefined();
      expect(result.value).toBe("budget_exceeded");
      expect(result.record.status).toBe("killed");
    });

    it("a main that catches its own budget kill and then throws reports its own error", async () => {
      const harness = await startHarness("polled-own-kill-throws");
      const result = await definePolled(harness)({
        name: "catches-then-throws",
        budget: { maxTokens: 10 },
        main: async (ctx) => {
          await codeOf(() => ctx.recordSpend({ tokens: 50 }));
          throw new Error("main failed after its own budget kill");
        }
      }).start();
      expect(result.error?.message).toBe("main failed after its own budget kill");
      expect(result.record.status).toBe("killed");
    });

    // The verb, the release of `main` and its return or throw run in one tick, so no 100 ms read falls
    // between the stop and the end of `main`: only the read at that end can hear it (verifier HIGH-1).
    for (const [name, verb, code, status] of VERBS) {
      it(`${name} just before main returns is the outcome: ${code}, no value, ctx.signal aborted`, async () => {
        const harness = await startHarness(`polled-late-${name}`);
        let signal: AbortSignal | undefined;
        const body = async (ctx: AgentProcessContext) => {
          signal = ctx.signal;
          return "main finished";
        };
        const run = await heldProcess(harness, body, definePolled(harness));
        verb(harness, run.id);
        run.release();
        const result = await run.started;
        expect(await run.mainResult).toBe("main finished");
        expect((result.error as HarnessSdkError | undefined)?.code).toBe(code);
        expect(result.value).toBeUndefined();
        expect(result.record.status).toBe(status);
        expect(harness.os.processes.getProcess(run.id)?.status).toBe(status);
        expect((signal?.reason as HarnessSdkError | undefined)?.code).toBe(code);
      });

      it(`${name} just before main throws is the outcome: ${code}, not main's own error`, async () => {
        const harness = await startHarness(`polled-late-throw-${name}`);
        const body = async (): Promise<never> => {
          throw new Error("main's own failure");
        };
        const run = await heldProcess(harness, body, definePolled(harness));
        verb(harness, run.id);
        run.release();
        const result = await run.started;
        expect((result.error as HarnessSdkError | undefined)?.code).toBe(code);
        expect(result.record.status).toBe(status);
        expect(harness.os.processes.getProcess(run.id)?.status).toBe(status);
      });
    }
  });
});
