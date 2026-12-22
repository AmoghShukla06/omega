import childProcess from "node:child_process";
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModelProvider, ModelRequest } from "@omega/core";
import type { CriticAgentOptions } from "./critic-review.js";
import type { AgentTaskInput } from "./contract.js";
import { createHarnessAgent } from "./create-harness-agent.js";
import { leanProfile } from "./profiles.js";
import { runAttempts, type AttemptContext, type AttemptFactory, type AttemptsEvent } from "./run-attempts.js";

const dirs: string[] = [];
function workspace() {
  const dir = mkdtempSync(join(tmpdir(), "swarm-fixture-"));
  dirs.push(dir);
  writeFileSync(join(dir, "draft"), "original");
  return dir;
}
function snapshotFiles(dir: string) {
  return readdirSync(dir).sort().map((name) => [name, readFileSync(join(dir, name))] as const);
}
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { force: true, recursive: true });
});
const task = (workdir: string) => ({ taskId: "draft", goal: "Revise the draft", workdir });
const limits = { attempts: 2, budgetUsd: 1, budgetMs: 4000, graderPaths: [],
  priceTable: { fixture: { inputPerMillionUsd: 1, outputPerMillionUsd: 0.000001 } } };
const decline = async () => ({ pass: false, failures: ["incomplete"] });

function agents(step: (ctx: AttemptContext, input: AgentTaskInput) => void | Promise<void>): AttemptFactory {
  return (ctx) => ({ async runTask(input) {
    const startedAtMs = Date.now();
    await step(ctx, input);
    return { taskId: input.taskId, status: ctx.signal.aborted ? "canceled" : "completed", output: `copy ${ctx.index}`,
      turns: 1, toolCalls: 0, toolsUsed: [], toolFailures: 0, artifacts: [], startedAtMs, endedAtMs: Date.now() };
  } });
}

/** A peer in the middle of its task. Give it a finite script even if promotion is broken. */
function pauseForStop(signal: AbortSignal, timeoutMs = 1500): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    function finish() { clearTimeout(timer); signal.removeEventListener("abort", finish); resolve(); }
    const timer = setTimeout(finish, timeoutMs);
    signal.addEventListener("abort", finish, { once: true });
  });
}

describe("runAttempts swarm", () => {
  it("shares typed posts, recency filters and live peer state between work copies", async () => {
    const observed: unknown[] = [];
    let announce!: () => void;
    const announced = new Promise<void>((resolve) => { announce = resolve; });
    const result = await runAttempts(agents(async ({ index, swarm }) => {
      if (index === 0) {
        observed.push(swarm?.post("failed_approach", "missing build script"), swarm?.post("environment_fact", "python available"));
        announce();
      } else {
        await announced;
        observed.push(swarm?.read("environment_fact"), swarm?.read(undefined, Number.MAX_SAFE_INTEGER),
          swarm?.peers().find((peer) => peer.index === 0), swarm?.tools.length);
      }
    }), task(workspace()), { ...limits, swarm: true, critic: decline });
    expect(observed.slice(0, 2)).toEqual([true, true]);
    expect(observed[2]).toEqual([expect.objectContaining({ kind: "environment_fact", text: "python available", index: 0,
      step: expect.any(Number), atMs: expect.any(Number) })]);
    expect(observed[3]).toEqual([]);
    expect(observed[4]).toMatchObject({ index: 0, status: "running", lastPost: expect.objectContaining({ text: "python available" }) });
    expect(observed[5]).toBeGreaterThan(0);
    expect(result.attempts.swarm?.boardTotals).toMatchObject({ environment_fact: 1, failed_approach: 1, partial_result: 0 });
    expect(result.attempts.swarm?.perAttempt.map((item) => item.posts)).toEqual([2, 0]);
    expect(JSON.stringify(result.attempts)).not.toContain("python available");
  });

  it("mounts the board tools in the real harness and returns a peer's post to the next turn", async () => {
    let published!: () => void;
    const ready = new Promise<void>((resolve) => { published = resolve; });
    const peerToolOutputs: string[] = [];
    const factory: AttemptFactory = (ctx) => {
      let first = true;
      const provider: ModelProvider = { id: "fixture", supports: ["text"], billing: "paid", honorsMaxOutputTokens: true,
        hardBudget: { estimateInputTokens: () => 100 }, async generate(request) {
          const usage = { inputTokens: 100, outputTokens: 0, totalTokens: 100 };
          if (first) {
            first = false;
            if (ctx.index === 1) await ready;
            return { usage, content: "", toolCalls: [ctx.index === 0
              ? { id: "post", name: "swarm_post", arguments: { kind: "partial_result", text: "parser accepts empty input" } }
              : { id: "read", name: "swarm_read", arguments: { kind: "partial_result" } }] };
          }
          if (ctx.index === 0) published();
          else peerToolOutputs.push(JSON.stringify(request.messages.filter((message) => message.role === "tool")));
          return { usage, content: "done" };
        } };
      return createHarnessAgent({ profile: leanProfile(), provider: ctx.wrapProvider(provider), traceSinks: ctx.traceSinks,
        extraTools: ctx.swarm!.tools,
        sandboxKind: "local" });
    };
    const { attempts } = await runAttempts(factory, task(workspace()), { ...limits, swarm: true, critic: decline });
    expect(peerToolOutputs.join("")).toContain("parser accepts empty input");
    expect(attempts.swarm?.boardTotals.partial_result).toBe(1);
  });

  it("refuses grader references and credentials, bounds board storage, and starts the next run empty", async () => {
    const custom = join(workspace(), "private-checks");
    const refused: unknown[] = [];
    const ordinary: boolean[] = [];
    let accepted = 0;
    let retained: readonly { text: string }[] = [];
    const result = await runAttempts(agents(({ swarm, index }) => {
      if (!swarm || index !== 0) return;
      for (const text of ["see /tests/check", "see /solution/ref", `see ${custom}/check`, `token ghp_${"a".repeat(36)}`]) {
        refused.push(swarm.post("partial_result", text));
      }
      for (const path of ["/testsuite", "/project/tests/unit.py", "project/tests/unit.py"]) {
        const ok = swarm.post("partial_result", `inspect ${path}`);
        ordinary.push(ok);
        if (ok) accepted++;
      }
      const huge = "x".repeat(1024 * 1024);
      if (swarm.post("partial_result", huge)) accepted++;
      for (let i = 0; i < 4096; i++) if (swarm.post("partial_result", `note ${i}`)) accepted++;
      retained = swarm.read();
    }), task(workspace()), { ...limits, graderPaths: [custom], swarm: true, critic: decline });
    expect(refused).toEqual([false, false, false, false]);
    expect(ordinary).toEqual([true, true, true]);
    expect(accepted).toBeGreaterThan(0);
    expect(accepted).toBeLessThan(4096);
    expect(retained).toHaveLength(accepted);
    expect(retained.every(({ text }) => text.length < 1024 * 1024)).toBe(true);
    expect(result.attempts.swarm?.boardTotals.partial_result).toBe(accepted);
    const fresh: unknown[] = [];
    await runAttempts(agents(({ swarm }) => { fresh.push(swarm?.read()); }), task(workspace()), { ...limits, swarm: true, critic: decline });
    expect(fresh).toEqual([[], []]);
  });

  it.skipIf(process.platform !== "linux" || process.getuid?.() === 0).each([0o700, 0o100])(
    "reviews and promotes a copy below a scratch ancestor with mode %i", async (mode) => {
      const dir = workspace();
      const fixture = mkdtempSync(join(tmpdir(), "swarm-scratch-"));
      dirs.push(fixture);
      const ancestor = join(fixture, "ancestor");
      const tempRoot = join(ancestor, "scratch");
      mkdirSync(tempRoot, { recursive: true });
      chmodSync(ancestor, mode);
      try {
        const critic = vi.fn(async () => ({ pass: true, failures: [] }));
        const result = await runAttempts(agents(({ index }, input) => {
          writeFileSync(join(input.workdir!, "draft"), `copy ${index}`);
        }), task(dir), { ...limits, tempRoot, swarm: true, critic });
        expect(result.attempts.swarm?.criticChecksRun).toBeGreaterThan(0);
        const promoted = result.attempts.swarm?.promotedIndex;
        expect([0, 1]).toContain(promoted);
        expect(critic).toHaveBeenCalledWith(task(dir).goal, [{ path: "draft", before: "original", after: `copy ${promoted}` }]);
        expect(result.attempts.selectedIndex).toBe(promoted);
        expect(readFileSync(join(dir, "draft"), "utf8")).toBe(`copy ${promoted}`);
      } finally {
        chmodSync(ancestor, 0o700);
      }
    });

  it("promotes a verified copy and signals unfinished peers before they finish their scripts", async () => {
    const dir = workspace();
    writeFileSync(join(dir, "obsolete"), "drop");
    const interrupted: number[] = [];
    const pristineAtCheck: string[][] = [];
    const critic = vi.fn(async (_goal: string, changes: readonly { path: string; before: string | null; after: string | null }[]) => {
      pristineAtCheck.push(readdirSync(dir).sort());
      return { pass: changes.some((c) => c.path === "draft" && c.after === "ready"), failures: [] };
    });
    const result = await runAttempts(agents(async (ctx, input) => {
      if (ctx.index !== 1) {
        writeFileSync(join(input.workdir!, `unfinished-${ctx.index}`), "partial");
        await pauseForStop(ctx.signal);
        if (ctx.signal.aborted) interrupted.push(ctx.index);
      } else {
        writeFileSync(join(input.workdir!, "draft"), "ready");
        writeFileSync(join(input.workdir!, "addition"), "new");
        rmSync(join(input.workdir!, "obsolete"));
      }
    }), task(dir), { ...limits, attempts: 3, swarm: true, critic });
    expect(interrupted.sort()).toEqual([0, 2]);
    expect(critic).toHaveBeenCalledTimes(1);
    const [goal, changes] = critic.mock.calls[0]!;
    expect(goal).toBe(task(dir).goal);
    expect([...changes].sort((a, b) => a.path.localeCompare(b.path))).toEqual([
      { path: "addition", before: null, after: "new" }, { path: "draft", before: "original", after: "ready" },
      { path: "obsolete", before: "drop", after: null }
    ]);
    expect(critic.mock.calls[0]).toHaveLength(2);
    expect(pristineAtCheck).toEqual([["draft", "obsolete"]]);
    expect(readdirSync(dir).sort()).toEqual(["addition", "draft"]);
    expect(readFileSync(join(dir, "draft"), "utf8")).toBe("ready");
    expect(result.result.output).toBe("copy 1");
    expect(result.attempts).toMatchObject({ selectedIndex: 1, budgetStops: 0, swarm: { mode: "swarm", promotedIndex: 1,
      promotedAtMs: expect.any(Number), stoppedByPromotion: 2, criticChecksRun: 1 } });
    expect(result.attempts.swarm?.perAttempt.map((a) => a.status)).toEqual(["stopped", "passed-critic", "stopped"]);
    expect(result.attempts.swarm?.perAttempt.map((a) => a.stoppedByPromotion)).toEqual([true, false, true]);
    result.attempts.swarm?.perAttempt.forEach((a, i) => {
      expect(a).toMatchObject({ costUsd: result.attempts.perAttempt[i]!.costUsd, posts: 0, ms: expect.any(Number) });
      expect(a.ms).toBeGreaterThanOrEqual(0);
    });
  });

  it("refuses to replace a promoted copy whose apply plan cannot be built", async () => {
    const dir = workspace();
    const before = snapshotFiles(dir);
    const events: AttemptsEvent[] = [];
    let promotedDraft: string | undefined;
    let planFailures = 0;
    const access = fs.accessSync;
    fs.accessSync = (path, mode) => {
      if (path === promotedDraft && mode === fs.constants.R_OK) {
        planFailures++;
        throw Object.assign(new Error("copy cannot be read during planning"), { code: "EACCES" });
      }
      return access(path, mode);
    };
    syncBuiltinESMExports();
    try {
      const { attempts } = await runAttempts(agents(async ({ index, signal }, input) => {
        const draft = join(input.workdir!, "draft");
        if (index === 0) promotedDraft = draft;
        writeFileSync(draft, `candidate ${index}`);
        if (index === 2) await pauseForStop(signal);
      }), task(dir), { ...limits, attempts: 3, swarm: true,
        critic: async (_goal, changes) => ({ pass: changes.some((change) => change.after === "candidate 0"), failures: [] }),
        onEvent: (event) => events.push(event)
      });
      expect(planFailures).toBe(1);
      expect(attempts).toMatchObject({ selectedIndex: -1, swarm: { promotedIndex: -1, promotedAtMs: null,
        stoppedByPromotion: 1, criticChecksRun: 2, perAttempt: [{ status: "failed" }, { status: "failed" },
          { status: "stopped", stoppedByPromotion: true }] } });
      expect(events).toContainEqual({ kind: "attempts.apply_skipped", count: 1 });
      expect(snapshotFiles(dir)).toEqual(before);
    } finally {
      fs.accessSync = access;
      syncBuiltinESMExports();
    }
  });

  it.each(["review", "own-check"])("refuses a promoted %s copy changed before apply", async (mode) => {
    const dir = workspace();
    writeFileSync(join(dir, "test_draft.sh"), "exit 0\n");
    const before = snapshotFiles(dir);
    const events: AttemptsEvent[] = [];
    let draft: string;
    let peerObservedPromotion = false;
    const winner = mode === "review" ? agents((_ctx, input) => {
      writeFileSync(join(input.workdir!, "draft"), "candidate");
    }) : scriptedChecks({ 0: ["printf candidate > draft", "bash test_draft.sh"] });
    const peer = agents(async ({ signal }) => {
      signal.addEventListener("abort", () => {
        if (signal.reason?.message !== "peer promoted") return;
        peerObservedPromotion = true;
        writeFileSync(draft, "edited after promotion");
      }, { once: true });
      await pauseForStop(signal, 6000);
    });
    const { result, attempts } = await runAttempts((ctx) => {
      if (ctx.index === 1) return peer(ctx);
      const worker = winner(ctx);
      return { runTask(input) { draft = join(input.workdir!, "draft"); return worker.runTask(input); } };
    }, task(dir), { ...limits, budgetMs: 8000, swarm: true,
      ...(mode === "review" ? { critic: async () => ({ pass: true, failures: [] }) } : {}),
      onEvent: (event) => events.push(event)
    });
    expect(peerObservedPromotion).toBe(true);
    expect(attempts).toMatchObject({ selectedIndex: -1, swarm: { promotedIndex: -1, promotedAtMs: null,
      stoppedByPromotion: 1, perAttempt: [{ status: "changed-after-critic" }, { status: "stopped", stoppedByPromotion: true }] } });
    expect(events).toContainEqual({ kind: "attempts.apply_skipped", count: 1 });
    expect(snapshotFiles(dir)).toEqual(before);
    expect(result).toMatchObject({ status: "failed", failureCode: "attempts_integrity_refused" });
  });

  it.each([["review", "mode"], ["review", "omit"], ["own-check", "mode"], ["own-check", "omit"]] as const)(
    "refuses an inconsistent %s apply capture (%s)", async (selector, fault) => {
      const dir = workspace();
      writeFileSync(join(dir, "test_draft.sh"), "exit 0\n");
      const before = snapshotFiles(dir);
      const events: AttemptsEvent[] = [];
      const intents: string[] = [];
      const raw = { lstatSync: fs.lstatSync, rmSync: fs.rmSync, cpSync: fs.cpSync, writeFileSync: fs.writeFileSync };
      let source: string | undefined;
      let promoted = false, injected = false;
      fs.lstatSync = ((path: fs.PathLike, options?: Parameters<typeof raw.lstatSync>[1]) => {
        const stat = raw.lstatSync(path, options);
        if (!promoted || injected || source === undefined || path !== source || typeof stat?.mode !== "number") return stat;
        injected = true;
        return fault === "omit" ? undefined : Object.assign(stat, { mode: (stat.mode & ~0o7777) | 0o600 });
      }) as typeof fs.lstatSync;
      fs.rmSync = (path, options) => {
        if (String(path).startsWith(dir + "/")) { intents.push("remove"); return; }
        raw.rmSync(path, options);
      };
      fs.cpSync = (from, to, options) => {
        if (String(to).startsWith(dir + "/")) { intents.push("copy"); return; }
        raw.cpSync(from, to, options);
      };
      fs.writeFileSync = (path, ...args) => {
        if (typeof path === "string" && path.startsWith(dir + "/")) { intents.push("write"); return; }
        raw.writeFileSync(path, ...args);
      };
      syncBuiltinESMExports();
      const winner = selector === "review" ? agents((_ctx, input) => {
        writeFileSync(join(input.workdir!, "addition"), "approved");
      }) : scriptedChecks({ 0: ["printf approved > addition", "bash test_draft.sh"] });
      const peer = agents(async ({ signal }) => {
        signal.addEventListener("abort", () => { promoted = signal.reason?.message === "peer promoted"; }, { once: true });
        await pauseForStop(signal);
      });
      try {
        const { attempts, result } = await runAttempts((ctx) => {
          if (ctx.index === 1) return peer(ctx);
          const worker = winner(ctx);
          return { runTask(input) { source = join(input.workdir!, "addition"); return worker.runTask(input); } };
        }, task(dir), { ...limits, swarm: true, ...(selector === "review" ? { critic: async () => ({ pass: true, failures: [] }) } : {}),
          onEvent: (event) => events.push(event) });
        expect(injected).toBe(true);
        expect(result).toMatchObject({ status: "failed", failureCode: "attempts_integrity_refused" });
        expect(attempts).toMatchObject({ selectedIndex: -1, swarm: { promotedIndex: -1 } });
        expect(events.filter(({ kind }) => kind === "attempts.apply_skipped")).toEqual([{ kind: "attempts.apply_skipped", count: 1 }]);
        expect(intents).toEqual([]);
        expect(snapshotFiles(dir)).toEqual(before);
      } finally {
        Object.assign(fs, raw);
        syncBuiltinESMExports();
      }
    });

  it.each(["chmod", "unlink", "write"] as const)("rejects a coherent %s change to the approved tree after nomination", async (edit) => {
    const dir = workspace();
    writeFileSync(join(dir, "test_draft.sh"), "exit 0\n");
    const before = snapshotFiles(dir);
    const events: AttemptsEvent[] = [];
    const scripted = scriptedChecks({ 0: ["printf candidate > draft && printf approved > addition", "bash test_draft.sh"] });
    let source: string | undefined;
    let changed = false;
    const peer = agents(async ({ signal }) => {
      signal.addEventListener("abort", () => {
        if (signal.reason?.message !== "peer promoted" || source === undefined) return;
        if (edit === "chmod") chmodSync(source, (fs.statSync(source).mode & 0o7777) ^ 0o100);
        else if (edit === "unlink") fs.unlinkSync(source);
        else writeFileSync(source, "modified");
        changed = true;
      }, { once: true });
      await pauseForStop(signal);
    });
    const { result, attempts } = await runAttempts((ctx) => {
      if (ctx.index === 1) return peer(ctx);
      const worker = scripted(ctx);
      return { runTask(input) { source = join(input.workdir!, "addition"); return worker.runTask(input); } };
    }, task(dir), { ...limits, budgetMs: 8000, swarm: true, onEvent: (event) => events.push(event) });
    expect(changed).toBe(true);
    expect(result).toMatchObject({ status: "failed", failureCode: "attempts_integrity_refused" });
    expect(attempts).toMatchObject({ selectedIndex: -1, swarm: { promotedIndex: -1,
      perAttempt: [{ status: "changed-after-critic" }, { status: "stopped", stoppedByPromotion: true }] } });
    expect(events.filter(({ kind }) => kind === "attempts.apply_skipped")).toEqual([{ kind: "attempts.apply_skipped", count: 1 }]);
    expect(snapshotFiles(dir)).toEqual(before);
  });

  it("materializes captured files and new directories without broader temporary modes", async () => {
    const dir = workspace();
    writeFileSync(join(dir, "test_draft.sh"), "exit 0\n");
    const draft = join(dir, "draft"), tree = join(dir, "private"), note = join(tree, "note");
    const stagedModes = new Map<string, number>();
    const modeOf = (path: string) => fs.statSync(path).mode & 0o7777;
    const chmod = fs.chmodSync;
    const spy = vi.spyOn(fs, "chmodSync").mockImplementation((path, mode) => {
      if (path === draft || path === tree || path === note) stagedModes.set(path, modeOf(path));
      return chmod(path, mode);
    });
    syncBuiltinESMExports();
    const mask = process.umask(0o022);
    try {
      const { result, attempts } = await runAttempts(scriptedChecks({ 0: [
        "printf approved > draft && chmod 600 draft && mkdir -m 700 private && printf note > private/note && chmod 600 private/note",
        "bash test_draft.sh"
      ] }), task(dir), { ...limits, budgetMs: 8000, swarm: true });
      expect(result.status).toBe("completed");
      expect(attempts.swarm?.promotedIndex).toBe(0);
      expect(Object.fromEntries(stagedModes)).toEqual({ [draft]: 0o600, [note]: 0o600, [tree]: 0o700 });
      expect([modeOf(draft), modeOf(note), modeOf(tree)]).toEqual([0o600, 0o600, 0o700]);
    } finally {
      process.umask(mask);
      spy.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it("preserves modification times for captured files in replacements and new trees", async () => {
    const dir = workspace();
    writeFileSync(join(dir, "test_draft.sh"), "exit 0\n");
    const { result, attempts } = await runAttempts(scriptedChecks({ 0: [
      "printf approved > draft && mkdir added && printf note > added/note",
      "TZ=UTC touch -t 200101010000.00 draft && TZ=UTC touch -t 200201010000.00 added/note",
      "bash test_draft.sh"
    ] }), task(dir), { ...limits, budgetMs: 8000, swarm: true });
    expect(result.status).toBe("completed");
    expect(attempts.swarm?.promotedIndex).toBe(0);
    expect([fs.statSync(join(dir, "draft")).mtimeMs, fs.statSync(join(dir, "added", "note")).mtimeMs]).toEqual([
      Date.UTC(2001, 0, 1), Date.UTC(2002, 0, 1)
    ]);
  });

  it("reports host cancellation for an approved empty plan", async () => {
    const dir = workspace();
    const before = snapshotFiles(dir);
    const controller = new AbortController();
    const run = await runAttempts(agents(async ({ index, signal }) => {
      if (index === 0) return;
      signal.addEventListener("abort", () => {
        if (signal.reason?.message === "peer promoted") controller.abort(new Error("host stop"));
      }, { once: true });
      await pauseForStop(signal);
    }), { ...task(dir), signal: controller.signal }, { ...limits, swarm: true,
      critic: async (_goal, changes) => ({ pass: changes.length === 0, failures: [] }) });
    expect(controller.signal.aborted).toBe(true);
    expect(run.attempts).toMatchObject({ selectedIndex: 0, swarm: { promotedIndex: 0 } });
    expect(snapshotFiles(dir)).toEqual(before);
    expect(run.result).toMatchObject({ status: "canceled", failureCode: "aborted", output: "" });
  });

  it("writes the captured file bytes even if the worker copy changes after validation", async () => {
    const dir = workspace();
    writeFileSync(join(dir, "test_draft.sh"), "exit 0\n");
    const scripted = scriptedChecks({ 0: ["printf approved > draft", "bash test_draft.sh"] });
    const { rmSync } = fs;
    let source: string | undefined;
    let intervened = false;
    fs.rmSync = (path, options) => {
      if (path === join(dir, "draft") && source !== undefined) {
        intervened = true;
        writeFileSync(source, "later copy contents");
      }
      rmSync(path, options);
    };
    syncBuiltinESMExports();
    try {
      const { attempts } = await runAttempts((ctx) => {
        const worker = scripted(ctx);
        return { runTask(input) {
          if (ctx.index === 0) source = join(input.workdir!, "draft");
          return worker.runTask(input);
        } };
      }, task(dir), limits);
      expect(intervened).toBe(true);
      expect(attempts).toMatchObject({ selectedIndex: 0, attemptsPassedOwnCheck: 1 });
      expect(readFileSync(join(dir, "draft"), "utf8")).toBe("approved");
    } finally {
      fs.rmSync = rmSync;
      syncBuiltinESMExports();
    }
  });

  it("applies only captured bytes when real-target planning changes the verified copy", async () => {
    const dir = workspace();
    writeFileSync(join(dir, "test_draft.sh"), "exit 0\n");
    const events: AttemptsEvent[] = [];
    const scripted = scriptedChecks({ 0: ["printf candidate > draft", "bash test_draft.sh"] });
    let draft: string | undefined;
    let changed = false;
    const access = fs.accessSync;
    fs.accessSync = (path, mode) => {
      access(path, mode);
      if (!changed && draft !== undefined && path === dir && mode === (fs.constants.W_OK | fs.constants.X_OK)) {
        writeFileSync(draft, "edited during real-target planning");
        changed = true;
      }
    };
    syncBuiltinESMExports();
    try {
      const { result, attempts } = await runAttempts((ctx) => {
        const worker = scripted(ctx);
        return { runTask(input) {
          if (ctx.index === 0) draft = join(input.workdir!, "draft");
          return worker.runTask(input);
        } };
      }, task(dir), { ...limits, budgetMs: 8000, onEvent: (event) => events.push(event) });
      expect(changed).toBe(true);
      expect(attempts).toMatchObject({ selectedIndex: 0, attemptsPassedOwnCheck: 1 });
      expect(events.some(({ kind }) => kind === "attempts.apply_skipped")).toBe(false);
      expect(readFileSync(join(dir, "draft"), "utf8")).toBe("candidate");
      expect(result.status).toBe("completed");
    } finally {
      fs.accessSync = access;
      syncBuiltinESMExports();
    }
  });

  it("breaks simultaneous verified completions by index rather than critic resolution order", async () => {
    vi.spyOn(performance, "now").mockReturnValue(10000);
    const pending: (() => void)[] = [];
    const result = await runAttempts(agents(({ index }, input) => { writeFileSync(join(input.workdir!, "draft"), String(index)); }),
      task(workspace()), { ...limits, swarm: true, critic: async (_goal, changes) => {
        const index = Number(changes.find((c) => c.path === "draft")!.after);
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 500);
          pending[index] = () => { clearTimeout(timer); resolve(); };
          if (pending[0] && pending[1]) { pending[1](); pending[0](); }
        });
        return { pass: true, failures: [] };
      } });
    expect(result.attempts.swarm?.promotedIndex).toBe(0);
    expect(result.attempts.selectedIndex).toBe(0);
  });

  it.each(["grader path", "critic deadline"])("does not record a verified copy when promotion is blocked by %s", async (blocker) => {
    const marker = join(workspace(), "grader-marker");
    const clock = Date.now;
    let offset = 0;
    vi.spyOn(Date, "now").mockImplementation(() => clock() + offset);
    const critic = vi.fn(async () => {
      // The verdict is returned before this callback, which runs before the promotion decision's check phase.
      setImmediate(() => {
        if (blocker === "grader path") writeFileSync(marker, "fixture");
        else offset = limits.budgetMs;
      });
      return { pass: true, failures: [] };
    });
    const { attempts } = await runAttempts(agents((_ctx, input) => {
      writeFileSync(join(input.workdir!, "draft"), "candidate");
    }), task(workspace()), { ...limits, attempts: 1, swarm: true, graderPaths: [marker], critic });
    expect(critic).toHaveBeenCalledTimes(1);
    expect(blocker === "grader path" ? existsSync(marker) : offset).toBeTruthy();
    expect(attempts.swarm).toMatchObject({ promotedIndex: -1, criticChecksRun: 1, perAttempt: [{ status: "failed" }] });
  });

  it("uses the same selector and bytes as isolated attempts when both critics decline", async () => {
    const selected = [];
    for (const enabled of [false, true]) {
      const dir = workspace();
      const result = await runAttempts(ownCheckFactory, task(dir), { ...limits, ...(enabled ? { swarm: true, critic: decline } : {}) });
      expect(result.attempts.selectedIndex).toBe(1);
      expect(result.attempts.attemptsPassedOwnCheck).toBe(1);
      if (enabled) expect(result.attempts.swarm).toMatchObject({ promotedIndex: -1, stoppedByPromotion: 0, criticChecksRun: 2 });
      selected.push({ index: result.attempts.selectedIndex, entries: readdirSync(dir).sort().map((n) => [n, readFileSync(join(dir, n))]) });
    }
    expect(selected[0]!.index).toBe(1);
    expect(selected[1]).toEqual(selected[0]);
  });

  it("keeps the earlier pass when two different milliseconds share a decision batch", async () => {
    let tick = 10;
    vi.spyOn(performance, "now").mockImplementation(() => tick);
    const pending: (() => void)[] = [];
    let prepared!: () => void;
    const ready = new Promise<void>((resolve) => { prepared = resolve; });
    const run = runAttempts(agents(({ index }, input) => { writeFileSync(join(input.workdir!, "draft"), String(index)); }),
      task(workspace()), { ...limits, swarm: true, critic: async (_goal, changes) => {
        const index = Number(changes[0]!.after);
        await new Promise<void>((resolve) => { pending[index] = resolve; if (pending[0] && pending[1]) prepared(); });
        return { pass: true, failures: [] };
      } });
    await ready;
    pending[1]!();
    await new Promise<void>((resolve) => process.nextTick(resolve));
    tick += 25;
    pending[0]!();
    expect((await run).attempts.swarm?.promotedIndex).toBe(1);
  });

  it("reserves fallback check time when a custom critic does not resolve", async () => {
    const { attempts } = await runAttempts(ownCheckFactory, task(workspace()), { ...limits, swarm: true,
      budgetMs: 3000, selectionReserveMs: 1250, critic: () => new Promise(() => {}) });
    expect(attempts).toMatchObject({ selectedIndex: 1, attemptsPassedOwnCheck: 1, swarm: { promotedIndex: -1, criticChecksRun: 2 } });
  });

  it("verifies a private copy created under a symlinked temporary root", async () => {
    const alias = join(workspace(), "scratch");
    symlinkSync(workspace(), alias, "dir");
    const { attempts } = await runAttempts(agents(() => {}), task(workspace()), { ...limits, swarm: true, attempts: 1,
      tempRoot: alias, critic: async () => ({ pass: true, failures: [] }) });
    expect(attempts.swarm).toMatchObject({ promotedIndex: 0, criticChecksRun: 1 });
  });

  it("promotes a reviewed PASS and records review usage on the winning attempt", async () => {
    const dir = workspace();
    const review = scriptedReview(() => "pass");
    const { attempts } = await runAttempts(review.factory, task(dir), { ...limits, attempts: 1, swarm: { critic: "review" } });
    expect(review.requests[0]?.[0]).toContain("candidate 0");
    expect(attempts.swarm).toMatchObject({ promotedIndex: 0, criticChecksRun: 1,
      perAttempt: [{ status: "passed-critic", criticMode: expect.stringMatching(/^(isolated|readonly-fallback)$/),
        criticTurns: 1, criticTokens: 7, criticMs: expect.any(Number) }] });
    expect(attempts.swarm!.perAttempt[0]!.criticMs).toBeGreaterThanOrEqual(0);
    expect(readFileSync(join(dir, "draft"), "utf8")).toBe("candidate 0");
  });

  it("does not promote a probe-supported FAIL or an inconclusive review", async () => {
    const review = scriptedReview(index => index === 0 ? "fail" : "inconclusive");
    const { attempts } = await runAttempts(review.factory, task(workspace()), { ...limits, swarm: { critic: "review" } });
    expect(review.requests[0]?.[1]).toContain("candidate 0"); // observed shell output, not the diff in the goal
    expect(review.requests[1]).toHaveLength(1);
    expect(attempts.swarm).toMatchObject({ promotedIndex: -1, criticChecksRun: 2, stoppedByPromotion: 0,
      perAttempt: [{ criticTurns: 2, criticTokens: 14 }, { criticTurns: 1, criticTokens: 7 }] });
    expect(JSON.stringify(attempts.swarm)).not.toContain("candidate 0");
  });

  it("resolves a disjoint relative TEST_DIR against the original, not the attempt's pristine sibling", async () => {
    const parent = workspace();
    const original = mkdtempSync(join(parent, "project-"));
    writeFileSync(join(original, "draft"), "original");
    const review = scriptedReview(() => "pass");
    try {
      vi.stubEnv("TEST_DIR", "../pristine");
      const { attempts } = await runAttempts(review.factory, task(original), { ...limits, attempts: 1, swarm: { critic: "review" } });
      expect(review.requests[0]).toHaveLength(1);
      expect(attempts.swarm).toMatchObject({ promotedIndex: 0, perAttempt: [{ status: "passed-critic", criticTurns: 1,
        criticMode: expect.stringMatching(/^(isolated|readonly-fallback)$/) }] });
    } finally { vi.unstubAllEnvs(); }
  });

  it.each(["graderPaths", "relative TEST_DIR"])("rejects %s overlapping the original workspace before creating attempts", async source => {
    const dir = workspace();
    const grader = mkdtempSync(join(dir, "assessment-"));
    writeFileSync(join(grader, "answer"), "private fixture");
    const factory = vi.fn(scriptedReview(() => "pass").factory);
    try {
      if (source === "relative TEST_DIR") vi.stubEnv("TEST_DIR", grader.slice(dir.length + 1));
      await expect(runAttempts(factory, task(dir), { ...limits, swarm: { critic: "review" },
        graderPaths: source === "graderPaths" ? [grader] : [] })).rejects.toThrow(/grader|TEST_DIR/i);
      expect(factory).not.toHaveBeenCalled();
    } finally { vi.unstubAllEnvs(); }
  });

  it.each([true, { critic: "own-check" }] as const)("uses the copy's own check without creating a reviewer for swarm %j", async swarm => {
    const dir = workspace();
    const createCriticAgent = vi.fn(() => { throw new Error("unexpected review"); });
    const factory: AttemptFactory = ctx => ({ ...ownCheckFactory(ctx), createCriticAgent });
    const { attempts } = await runAttempts(factory, task(dir), { ...limits, swarm });
    expect(attempts.swarm?.promotedIndex).toBe(1);
    expect(createCriticAgent).not.toHaveBeenCalled();
    expect(existsSync(join(dir, "test_draft.sh"))).toBe(true);
  });

  it("keeps isolated K selection when a factory also offers a reviewer", async () => {
    const review = scriptedReview(() => "pass");
    const dir = workspace();
    const { attempts } = await runAttempts(review.factory, task(dir), limits);
    expect(review.requests).toEqual([]);
    expect(attempts).not.toHaveProperty("swarm");
    expect(attempts.selectedIndex).toBe(0);
    expect(readFileSync(join(dir, "draft"), "utf8")).toBe("candidate 0");
  });

  it("counts deadline stops separately from promotion and skips critic checks on canceled tasks", async () => {
    const interrupted: number[] = [];
    const settled: Promise<void>[] = [];
    const critic = vi.fn(async () => ({ pass: true, failures: [] }));
    const result = await runAttempts(agents(async ({ signal, index }) => {
      let done!: () => void;
      settled.push(new Promise<void>((resolve) => { done = resolve; }));
      try {
        await pauseForStop(signal);
        if (signal.aborted) interrupted.push(index);
      } finally {
        done();
      }
    }), task(workspace()), { ...limits, budgetMs: 500, selectionReserveMs: 250, swarm: true, critic });
    await Promise.all(settled);
    expect(interrupted.sort()).toEqual([0, 1]);
    expect(result.attempts).toMatchObject({ budgetStops: 2, swarm: { promotedIndex: -1, stoppedByPromotion: 0, criticChecksRun: 0 } });
    expect(critic).not.toHaveBeenCalled();
  });

  it.each([
    { stop: "blocked reservation", inputEstimate: 20, reviewerCalls: 0, reviewerTokens: 0, costUsd: 0.000001 },
    { stop: "charged response", inputEstimate: 1, reviewerCalls: 1, reviewerTokens: 11, costUsd: 0.000011000001 }
  ])("counts a shared-dollar stop during review: $stop", async ({ inputEstimate, reviewerCalls, reviewerTokens, costUsd }) => {
    const workerResponse = vi.fn(async () => ({ content: "finished", usage: { inputTokens: 1, outputTokens: 0, totalTokens: 1 } }));
    const reviewResponse = vi.fn(async () => ({ content: '{"verdict":"PASS","failures":[]}',
      usage: { inputTokens: 10, outputTokens: 1, totalTokens: 11 } }));
    const fixture = (estimate: number, generate: ModelProvider["generate"]): ModelProvider => ({
      id: "fixture", supports: ["text"], billing: "paid", honorsMaxOutputTokens: true,
      hardBudget: { estimateInputTokens: () => estimate }, generate
    });
    const factory: AttemptFactory = ctx => {
      const profile = { ...leanProfile(), webSearch: false };
      const worker = createHarnessAgent({ profile, provider: ctx.wrapProvider(fixture(1, workerResponse)), traceSinks: ctx.traceSinks, sandboxKind: "local" });
      return { runTask(input) {
        writeFileSync(join(input.workdir!, "draft"), "candidate");
        return worker.runTask(input);
      }, createCriticAgent(caps) {
        return createHarnessAgent({ profile, provider: ctx.wrapProvider(fixture(inputEstimate, reviewResponse)),
          traceSinks: caps.traceSinks, sandboxFor: caps.sandboxFor });
      } };
    };
    // The worker uses $0.000001, leaving $0.00001 for review. A settled response crosses
    // the limit before model.responded is delivered; a declined reservation is not usage.
    const { attempts } = await runAttempts(factory, task(workspace()), { ...limits, attempts: 1, budgetUsd: 0.000011,
      swarm: { critic: "review" } });
    expect(workerResponse).toHaveBeenCalledTimes(1);
    expect(reviewResponse).toHaveBeenCalledTimes(reviewerCalls);
    expect(attempts.perAttempt[0]!.costUsd).toBeCloseTo(costUsd, 14);
    expect(attempts).toMatchObject({ selectedIndex: 0, budgetStops: 1, swarm: { promotedIndex: -1, criticChecksRun: 1, stoppedByPromotion: 0,
      perAttempt: [{ status: "failed", stoppedByPromotion: false, criticTurns: reviewerCalls, criticTokens: reviewerTokens }] } });
  });

  it("stops on a refused spend reservation without treating it as a promotion", async () => {
    const critic = vi.fn(async () => ({ pass: true, failures: [] }));
    const result = await runAttempts(ownCheckFactory, task(workspace()), { ...limits, swarm: true, critic, budgetUsd: 0.000001 });
    expect(result.attempts.budgetStops).toBe(2);
    expect(result.attempts.swarm).toMatchObject({ promotedIndex: -1, stoppedByPromotion: 0, criticChecksRun: 0 });
    expect(critic).not.toHaveBeenCalled();
  });

  it("distinguishes a completed copy with an interrupted critic from its budget-stopped peer", async () => {
    const dir = workspace();
    let startPeer!: () => void;
    const reviewStarted = new Promise<void>((resolve) => { startPeer = resolve; });
    const chargedReply = vi.fn(async () => ({ content: "done", usage: { inputTokens: 1_000_000, outputTokens: 0, totalTokens: 1_000_000 } }));
    const paid: ModelProvider = { id: "fixture", supports: ["text"], billing: "paid", honorsMaxOutputTokens: true,
      hardBudget: { estimateInputTokens: () => 1 }, generate: chargedReply };
    const { result, attempts } = await runAttempts(agents(async ({ index, wrapProvider }, input) => {
      writeFileSync(join(input.workdir!, "draft"), `candidate ${index}`);
      if (index === 1) {
        await reviewStarted;
        await wrapProvider(paid).generate({ agent: { id: "peer", instructions: "" }, messages: [], tools: [], modalities: ["text"] } as unknown as ModelRequest)
          .catch(() => undefined);
      }
    }), task(dir), { ...limits, swarm: true, critic: () => {
      startPeer();
      return new Promise(() => {});
    } });
    expect(chargedReply).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ status: "completed", usage: { costUsd: 1 } });
    expect(readFileSync(join(dir, "draft"), "utf8")).toBe("candidate 0");
    expect(attempts).toMatchObject({ selectedIndex: 0, budgetStops: 1, swarm: { promotedIndex: -1, criticChecksRun: 1,
      perAttempt: [{ status: "failed", stoppedByPromotion: false }, { status: "stopped", stoppedByPromotion: false }] } });
  });

  it("keeps a finished copy's own checks running when a peer's late reply crosses the shared dollar limit", async () => {
    const outcomes = [];
    let swarmReceipt: unknown;
    for (const enabled of [false, true]) {
      const dir = workspace();
      const slow = slowCheckFactory(dir, "cross");
      const result = await runAttempts(slow.factory, task(dir), { ...limits, budgetMs: 8000, ...(enabled ? { swarm: true } : {}) });
      slow.release();
      expect(slow.crossed()).toBe(true);
      outcomes.push({ selected: result.attempts.selectedIndex, passed: result.attempts.attemptsPassedOwnCheck,
        stops: result.attempts.budgetStops, draft: readFileSync(join(dir, "draft"), "utf8") });
      if (enabled) swarmReceipt = result.attempts.swarm;
    }
    expect(outcomes[0]).toEqual({ selected: 0, passed: 1, stops: 0, draft: "good" });
    expect(outcomes[1]).toEqual(outcomes[0]);
    expect(swarmReceipt).toMatchObject({ promotedIndex: -1, stoppedByPromotion: 0,
      perAttempt: [{ status: "passed-critic", stoppedByPromotion: false }, { status: "failed", stoppedByPromotion: false }] });
  });

  it("keeps the partial own-check credit of a copy whose slow test is cut at the time limit", async () => {
    const dir = workspace();
    writeFileSync(join(dir, "check_a.sh"), "exit 0\n");
    writeFileSync(join(dir, "check_b.sh"), "exit 0\n");
    writeFileSync(join(dir, "test_slow.sh"), "if [ -f ran ]; then sleep 30; fi\ntouch ran\n");
    writeFileSync(join(dir, "test_bad.sh"), "exit 1\n");
    const result = await runAttempts(scriptedChecks({
      0: ["printf good > draft", "bash check_a.sh", "bash check_b.sh", "bash test_slow.sh"],
      1: ["printf bad > draft", "bash check_a.sh", "bash test_bad.sh"]
    }), task(dir), { ...limits, budgetMs: 3000, selectionReserveMs: 1000, swarm: true });
    expect(result.attempts.selectedIndex).toBe(0);
    expect(readFileSync(join(dir, "draft"), "utf8")).toBe("good");
  }, 60_000);

  it.skipIf(process.getuid?.() === 0)("returns a result when a finished copy's own checks cannot read its copy", async () => {
    const dir = workspace();
    writeFileSync(join(dir, "test_draft.sh"), "exit 0\n");
    writeFileSync(join(dir, "check_ok.sh"), "exit 0\n");
    writeFileSync(join(dir, "test_fail.sh"), "exit 1\n");
    const result = await runAttempts(scriptedChecks({
      0: ["printf good > draft", "mkdir -p sealed/inner && chmod 000 sealed", "bash test_draft.sh"],
      1: ["printf bad > draft", "bash check_ok.sh", "bash test_fail.sh"]
    }), task(dir), { ...limits, budgetMs: 4000, swarm: true });
    if (existsSync(join(dir, "sealed"))) chmodSync(join(dir, "sealed"), 0o755);
    expect(result.attempts).toMatchObject({ attemptsRun: 2, selectedIndex: 1 });
  }, 60_000);

  it("refuses to apply an unverified copy after host abort cuts an own check, without retrying it", async () => {
    const dir = workspace();
    const controller = new AbortController();
    const events: AttemptsEvent[] = [];
    const slow = slowCheckFactory(dir, () => controller.abort(new Error("host stop")));
    const before = snapshotFiles(dir);
    const result = await runAttempts(slow.factory, { ...task(dir), signal: controller.signal }, {
      ...limits, budgetMs: 8000, swarm: true, onEvent: (event) => events.push(event)
    });
    slow.release();
    expect(controller.signal.aborted).toBe(true);
    expect(slow.runs()).toBe(2);
    expect(result.attempts).toMatchObject({ selectedIndex: -1, attemptsPassedOwnCheck: 0, swarm: { promotedIndex: -1 } });
    expect(events.some(({ kind, count }) => kind === "attempts.apply_skipped" && count > 0)).toBe(true);
    expect(snapshotFiles(dir)).toEqual(before);
  });

  it.each([{ outcome: "failing", code: 1 }, { outcome: "passing", code: 0 }])(
    "selects only a verified copy when the host aborts after a $outcome own check finishes", async ({ code }) => {
      const dir = workspace();
      writeFileSync(join(dir, "test_draft.sh"), `exit ${code}\n`);
      const before = snapshotFiles(dir);
      const controller = new AbortController();
      const events: AttemptsEvent[] = [];
      const checks: Array<number | null> = [];
      const scripted = scriptedChecks({ 0: ["printf candidate > draft", "touch addition", "bash test_draft.sh"] });
      const peer = agents(({ signal }) => pauseForStop(signal));
      const spawn = childProcess.spawn;
      childProcess.spawn = ((...args: Parameters<typeof spawn>) => {
        const child = spawn(...args);
        const [command, words, options] = args;
        if (command === "bash" && Array.isArray(words) && words[1] === "bash test_draft.sh" && options?.stdio === "ignore") {
          child.once("close", (exitCode) => {
            checks.push(exitCode);
            // The check's close handler and its awaiting verifier settle before this callback. The peer keeps selection open.
            setImmediate(() => controller.abort(new Error("host stop")));
          });
        }
        return child;
      }) as typeof spawn;
      syncBuiltinESMExports();
      try {
        const { attempts } = await runAttempts((ctx) => ctx.index === 0 ? scripted(ctx) : peer(ctx),
          { ...task(dir), signal: controller.signal }, { ...limits, swarm: true, onEvent: (event) => events.push(event) });
        expect(checks).toEqual([code]);
        expect(controller.signal.aborted).toBe(true);
        if (code === 0) {
          expect(attempts).toMatchObject({ selectedIndex: 0, attemptsPassedOwnCheck: 1 });
          expect(readFileSync(join(dir, "draft"), "utf8")).toBe("candidate");
          expect(existsSync(join(dir, "addition"))).toBe(true);
        } else {
          expect(attempts).toMatchObject({ selectedIndex: -1, attemptsPassedOwnCheck: 0, swarm: { promotedIndex: -1 } });
          expect(events.some(({ kind, count }) => kind === "attempts.apply_skipped" && count > 0)).toBe(true);
          expect(snapshotFiles(dir)).toEqual(before);
        }
      } finally {
        childProcess.spawn = spawn;
        syncBuiltinESMExports();
      }
    });

  it.each(["check completion", "apply scan"] as const)("enforces the approval deadline at %s", async (phase) => {
    const dir = workspace();
    writeFileSync(join(dir, "test_draft.sh"), "exit 0\n");
    const before = snapshotFiles(dir);
    const events: AttemptsEvent[] = [];
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const { spawn } = childProcess;
    const { openSync } = fs;
    let checkExit: number | null | undefined;
    let scans = 0;
    childProcess.spawn = ((...args: Parameters<typeof spawn>) => {
      const child = spawn(...args);
      const [command, words, options] = args;
      if (command === "bash" && Array.isArray(words) && words[1] === "bash test_draft.sh" && options?.stdio === "ignore") {
        child.once("close", (code) => {
          checkExit = code;
          if (phase === "check completion") clock.mockReturnValue(start + 3_900);
        });
      }
      return child;
    }) as typeof spawn;
    fs.openSync = (...args: Parameters<typeof openSync>) => {
      const fd = openSync(...args);
      if (String(args[0]).endsWith("/attempt-1/addition") && typeof args[1] === "number" && (args[1] & fs.constants.O_NOFOLLOW)) {
        scans++;
        if (phase === "apply scan" && scans === 2) clock.mockReturnValue(start + 4_001);
      }
      return fd;
    };
    syncBuiltinESMExports();
    try {
      const { attempts, result } = await runAttempts(scriptedChecks({
        0: ["printf other > draft"],
        1: ["printf candidate > draft", "touch addition", "bash test_draft.sh"],
      }), task(dir), { ...limits, selectionReserveMs: 1_000, onEvent: (event) => events.push(event) });
      expect(checkExit).toBe(0);
      if (phase === "check completion") {
        // Copy 1 has partial check credit, outranking copy 0 without a full pass.
        expect(attempts).toMatchObject({ selectedIndex: 1, attemptsPassedOwnCheck: 0, selectorRanTests: true });
        expect(readFileSync(join(dir, "draft"), "utf8")).toBe("candidate");
      } else {
        expect(scans).toBe(2);
        expect(result).toMatchObject({ status: "failed", failureCode: "attempts_integrity_refused" });
        expect(attempts).toMatchObject({ selectedIndex: -1, attemptsPassedOwnCheck: 1 });
        expect(events).toContainEqual({ kind: "attempts.apply_skipped", count: 1 });
        expect(snapshotFiles(dir)).toEqual(before);
      }
    } finally {
      childProcess.spawn = spawn;
      fs.openSync = openSync;
      syncBuiltinESMExports();
    }
  });

  it.each([1, 2])("keeps the ordinary %i-attempt context, workspace, and receipt without swarm", async (attempts) => {
    const dir = workspace();
    const real: boolean[] = [];
    const exposed: boolean[] = [];
    const result = await runAttempts(agents((ctx, input) => {
      exposed.push("swarm" in ctx);
      real.push(input.workdir === dir);
      writeFileSync(join(input.workdir!, "draft"), `attempt ${ctx.index}`);
    }), task(dir), { ...limits, attempts });
    expect(exposed).toEqual(Array(attempts).fill(false));
    expect(real).toEqual(Array(attempts).fill(attempts === 1));
    expect(result.attempts).not.toHaveProperty("swarm");
    expect(readFileSync(join(dir, "draft"), "utf8")).toBe("attempt 0");
  });
});

function scriptedReview(outcome: (index: number) => "pass" | "fail" | "inconclusive") {
  const requests: string[][] = [];
  const worker = agents(({ index }, input) => { writeFileSync(join(input.workdir!, "draft"), `candidate ${index}`); });
  const factory: AttemptFactory = ctx => ({ ...worker(ctx), createCriticAgent(caps: CriticAgentOptions) {
    const messages: string[] = requests[ctx.index] = [];
    const verdict = outcome(ctx.index);
    const finding = { claim: "Draft is still a candidate", command: "cat draft", evidence: `candidate ${ctx.index}` };
    const provider: ModelProvider = { id: "fixture", supports: ["text"], billing: "paid", honorsMaxOutputTokens: true,
      hardBudget: { estimateInputTokens: () => 5 }, async generate(request) {
        messages.push(JSON.stringify(messages.length ? request.messages.filter(m => m.role === "tool") : request.messages));
        const usage = { inputTokens: 5, outputTokens: 2, totalTokens: 7 };
        if (verdict === "fail" && messages.length === 1) return { content: "", usage,
          toolCalls: [{ id: "probe", name: "shell", arguments: { command: finding.command } }] };
        return { content: JSON.stringify(verdict === "pass" ? { verdict: "PASS", failures: [] } : { verdict: "FAIL", failures: [finding] }), usage };
      } };
    return createHarnessAgent({ profile: { ...leanProfile(), webSearch: false }, sandboxFor: caps.sandboxFor,
      traceSinks: caps.traceSinks, provider: ctx.wrapProvider(provider) });
  } });
  return { factory, requests };
}

/** Only copy 1 records a passing shell check through the real harness trace sink. */
const ownCheckFactory: AttemptFactory = (ctx) => {
  const commands = ctx.index === 0 ? ["printf unfinished > draft"] : ["printf 'exit 0\\n' > test_draft.sh", "bash test_draft.sh"];
  const script: ModelProvider = { id: "fixture", supports: ["text"], billing: "paid", honorsMaxOutputTokens: true,
    hardBudget: { estimateInputTokens: () => 100 }, async generate() {
      const command = commands.shift();
      const usage = { inputTokens: 100, outputTokens: 0, totalTokens: 100 };
      return command === undefined ? { content: "done", usage } : { content: "", usage,
        toolCalls: [{ id: `call-${commands.length}`, name: "shell", arguments: { command } }] };
    } };
  return createHarnessAgent({ profile: leanProfile(), provider: ctx.wrapProvider(script), traceSinks: ctx.traceSinks, sandboxKind: "local" });
};

/**
 * Copy 0 writes a good draft and runs a slow test; copy 1 writes a worse draft, passes one of its two checks, and ends. When the
 * slow test starts its second run (the re-run of copy 0's own check), `cross` makes copy 1's late reply settle past the dollar
 * limit, or a callback runs instead.
 */
function slowCheckFactory(dir: string, onRerun: "cross" | (() => void)) {
  const marker = join(dir, "..", `${dir.split("/").pop()}-runs`);
  dirs.push(marker);
  writeFileSync(join(dir, "test_draft.sh"), `grep -q good draft || exit 1\necho run >> ${marker}\nsleep 0.6\n`);
  writeFileSync(join(dir, "check_ok.sh"), "exit 0\n");
  const runs = (): number => existsSync(marker) ? readFileSync(marker, "utf8").split("\n").filter(Boolean).length : 0;
  let crossed = false;
  let released = false;
  const waitForRerun = async (): Promise<void> => {
    for (let tries = 0; !released && runs() < 2 && tries < 500; tries++) await new Promise((done) => setTimeout(done, 10));
  };
  const factory: AttemptFactory = (ctx) => {
    const commands = ctx.index === 0 ? ["printf good > draft", "bash test_draft.sh"] : ["printf bad > draft", "bash check_ok.sh", "bash test_draft.sh"];
    let late = false;
    const script: ModelProvider = { id: "fixture", supports: ["text"], billing: "paid", honorsMaxOutputTokens: true,
      hardBudget: { estimateInputTokens: () => 100 }, async generate() {
        if (late) {
          await waitForRerun();
          crossed = runs() >= 2;
          return { content: "late", usage: { inputTokens: 2_000_000, outputTokens: 0, totalTokens: 2_000_000 } };
        }
        const command = commands.shift();
        const usage = { inputTokens: 100, outputTokens: 0, totalTokens: 100 };
        return command === undefined ? { content: "done", usage } : { content: "", usage,
          toolCalls: [{ id: `call-${commands.length}`, name: "shell", arguments: { command } }] };
      } };
    const metered = ctx.wrapProvider(script);
    const agent = createHarnessAgent({ profile: leanProfile(), provider: metered, traceSinks: ctx.traceSinks, sandboxKind: "local" });
    return { async runTask(input) {
      const result = await agent.runTask(input);
      if (ctx.index === 1) {
        if (onRerun === "cross") {
          late = true;
          void metered.generate({ agent: { id: "late", instructions: "" }, messages: [], tools: [], modalities: ["text"] } as unknown as ModelRequest).catch(() => undefined);
        } else void waitForRerun().then(() => { if (runs() >= 2) onRerun(); });
      }
      return result;
    } };
  };
  return { factory, runs, crossed: () => crossed, release: () => { released = true; } };
}

/** Each copy runs its listed shell commands, one per model turn, then ends. */
function scriptedChecks(byIndex: Record<number, string[]>): AttemptFactory {
  return (ctx) => {
    const commands = [...(byIndex[ctx.index] ?? [])];
    const script: ModelProvider = { id: "fixture", supports: ["text"], billing: "paid", honorsMaxOutputTokens: true,
      hardBudget: { estimateInputTokens: () => 100 }, async generate() {
        const command = commands.shift();
        const usage = { inputTokens: 100, outputTokens: 0, totalTokens: 100 };
        return command === undefined ? { content: "done", usage } : { content: "", usage,
          toolCalls: [{ id: `call-${commands.length}`, name: "shell", arguments: { command } }] };
      } };
    return createHarnessAgent({ profile: leanProfile(), provider: ctx.wrapProvider(script), traceSinks: ctx.traceSinks, sandboxKind: "local" });
  };
}
