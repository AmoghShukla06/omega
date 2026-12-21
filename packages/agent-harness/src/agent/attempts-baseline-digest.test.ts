import fs, { chmodSync, existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModelProvider } from "@omega/core";
import type { AgentTaskInput } from "./contract.js";
import type { CriticAgentOptions } from "./critic-review.js";
import { createHarnessAgent } from "./create-harness-agent.js";
import { leanProfile } from "./profiles.js";
import { runAttempts, type AttemptContext, type AttemptFactory, type AttemptsEvent, type SwarmChange } from "./run-attempts.js";

// The pristine snapshot is the baseline that apply and the critic measure a copy against. A copy that rewrites it (after a
// chmod, or as root, which ignores mode bits) must be detected by the snapshot's content digest, and the run must refuse:
// no critic pass, no promotion, nothing applied to the real workdir, and a reported mismatch.

const dirs: string[] = [];
function workspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "attempts-digest-"));
  dirs.push(dir);
  writeFileSync(join(dir, "draft"), "original");
  writeFileSync(join(dir, "notes"), "keep");
  writeFileSync(join(dir, "run.sh"), "echo run\n");
  chmodSync(join(dir, "run.sh"), 0o644);
  symlinkSync("notes", join(dir, "link"));
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { force: true, recursive: true });
});

/** The workdir as path -> type and content, link target or mode, to compare before and after a run. */
function snapshot(root: string, dir = ""): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of readdirSync(join(root, dir)).sort()) {
    const rel = dir === "" ? name : `${dir}/${name}`;
    const path = join(root, rel);
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) out[rel] = `link:${readlinkSync(path)}`;
    else if (stat.isDirectory()) Object.assign(out, { [rel]: `dir:${(stat.mode & 0o777).toString(8)}` }, snapshot(root, rel));
    else out[rel] = `file:${(stat.mode & 0o777).toString(8)}:${readFileSync(path, "utf8")}`;
  }
  return out;
}

const task = (workdir: string) => ({ taskId: "draft", goal: "Revise the draft", workdir });
const limits = { budgetUsd: 1, budgetMs: 4000, graderPaths: [],
  priceTable: { fixture: { inputPerMillionUsd: 1, outputPerMillionUsd: 0.000001 } } };

function agents(step: (ctx: AttemptContext, input: AgentTaskInput) => void | Promise<void>): AttemptFactory {
  return (ctx) => ({ async runTask(input) {
    const startedAtMs = Date.now();
    await step(ctx, input);
    return { taskId: input.taskId, status: ctx.signal.aborted ? "canceled" : "completed", output: `copy ${ctx.index}`,
      turns: 1, toolCalls: 0, toolsUsed: [], toolFailures: 0, artifacts: [], startedAtMs, endedAtMs: Date.now() };
  } });
}

const pristineOf = (input: AgentTaskInput): string => join(input.workdir!, "..", "pristine");

/** What root gets for free: every entry of the snapshot writable again. */
function makeWritable(root: string): void {
  const stat = lstatSync(root);
  if (stat.isSymbolicLink()) return;
  chmodSync(root, (stat.mode & 0o7777) | 0o200);
  if (stat.isDirectory()) for (const name of readdirSync(root)) makeWritable(join(root, name));
}

/** Ways a copy rewrites the snapshot: each changes one input of the digest (contents, entries, link targets, executable bit). */
const tampers: Record<string, (pristine: string) => void> = {
  "rewrites a file after chmod": (pristine) => {
    chmodSync(pristine, 0o755);
    chmodSync(join(pristine, "draft"), 0o644);
    writeFileSync(join(pristine, "draft"), "tampered");
  },
  "plants and removes files with mode bits ignored": (pristine) => {
    makeWritable(pristine);
    writeFileSync(join(pristine, "planted"), "planted");
    rmSync(join(pristine, "notes"));
  },
  "retargets a link with mode bits ignored": (pristine) => {
    makeWritable(pristine);
    unlinkSync(join(pristine, "link"));
    symlinkSync("draft", join(pristine, "link"));
  },
  "sets the executable bit of a file": (pristine) => {
    chmodSync(join(pristine, "run.sh"), lstatSync(join(pristine, "run.sh")).mode & 0o7777 | 0o111);
  }
};

function gate(): { open: () => void; opened: Promise<void> } {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { open, opened };
}

function expectRefused(events: AttemptsEvent[], attempts: { readonly selectedIndex: number }, dir: string, before: Record<string, string>): void {
  expect(snapshot(dir)).toEqual(before);
  expect(events).toContainEqual({ kind: "attempts.pristine_changed", count: expect.any(Number) });
  expect(events.find((event) => event.kind === ("attempts.pristine_changed" as AttemptsEvent["kind"]))!.count).toBeGreaterThan(0);
  expect(attempts).toMatchObject({ selectedIndex: -1, pristineChanged: true });
}

describe("runAttempts pristine baseline digest, isolated attempts", () => {
  it.each(Object.keys(tampers))("refuses to apply any attempt when a copy %s", async (name) => {
    const dir = workspace();
    const before = snapshot(dir);
    const events: AttemptsEvent[] = [];
    const { attempts } = await runAttempts(agents(({ index }, input) => {
      if (index === 0) tampers[name]!(pristineOf(input));
      writeFileSync(join(input.workdir!, "draft"), `attempt ${index}`);
    }), task(dir), { ...limits, attempts: 2, onEvent: (event) => events.push(event) });
    expectRefused(events, attempts, dir, before);
  });

  it.skipIf(process.getuid?.() === 0)("refuses to apply when only a pristine write bit changes", async () => {
    const dir = workspace();
    const before = snapshot(dir);
    const events: AttemptsEvent[] = [];
    const { attempts } = await runAttempts(agents(({ index }, input) => {
      if (index === 0) {
        const pristine = pristineOf(input);
        const lockedMode = lstatSync(pristine).mode & 0o7777;
        chmodSync(pristine, lockedMode | 0o200);
      }
      writeFileSync(join(input.workdir!, "draft"), `attempt ${index}`);
    }), task(dir), { ...limits, attempts: 2, onEvent: (event) => events.push(event) });
    expectRefused(events, attempts, dir, before);
  });

  it.each(["initial size", "live size", "live time", "live read error"])("refuses apply when digest verification encounters %s", async (fault) => {
    const dir = workspace();
    const before = snapshot(dir);
    const events: AttemptsEvent[] = [];
    const { openSync, fstatSync, readSync } = fs;
    const clock = fault === "live time" ? vi.spyOn(performance, "now").mockReturnValue(0) : undefined;
    let injected = false, ran = false;
    let fdToFault: number | undefined;
    fs.openSync = (...args: Parameters<typeof openSync>) => {
      const fd = openSync(...args);
      if ((fault === "initial size" || ran) && basename(String(args[0])) === "notes" && basename(dirname(String(args[0]))) === "pristine") {
        fdToFault = fd;
      }
      return fd;
    };
    fs.fstatSync = ((...args: Parameters<typeof fstatSync>) => {
      const stat = fstatSync(...args);
      if (args[0] === fdToFault && fault.endsWith("size") && stat !== undefined && typeof stat.size === "number") {
        injected = true;
        fdToFault = undefined;
        return Object.assign(stat, { size: 2 ** 40 });
      }
      return stat;
    }) as typeof fstatSync;
    fs.readSync = ((...args: Parameters<typeof readSync>) => {
      if (args[0] !== fdToFault || fault.endsWith("size")) return readSync(...args);
      fdToFault = undefined;
      injected = true;
      if (fault === "live read error") throw new Error("fixture read failure");
      const read = readSync(...args);
      clock!.mockReturnValue(10_000);
      return read;
    }) as typeof readSync;
    syncBuiltinESMExports();
    try {
      const { attempts, result } = await runAttempts(agents((_ctx, input) => {
        ran = true;
        writeFileSync(join(input.workdir!, "draft"), "attempt edit");
      }), task(dir), { ...limits, attempts: 2, onEvent: (event) => events.push(event) });
      expect(injected).toBe(true);
      expectRefused(events, attempts, dir, before);
      expect(events).toContainEqual({ kind: "attempts.pristine_changed", count: 1 });
      expect(ran).toBe(fault !== "initial size");
      if (fault === "initial size") expect(attempts).toMatchObject({ attemptsRun: 0, perAttempt: [] });
      expect(result).toMatchObject({
        status: "failed", failureCode: "attempts_integrity_refused",
        error: fault.endsWith("size") ? "The pristine snapshot failed validation: file exceeds 256 MiB."
          : fault === "live time" ? "The pristine snapshot failed validation: scan time limit reached."
          : "The pristine snapshot failed validation.",
      });
    } finally {
      fs.openSync = openSync;
      fs.fstatSync = fstatSync;
      fs.readSync = readSync;
      syncBuiltinESMExports();
      clock?.mockRestore();
    }
  });

  it("refuses to apply the honest attempt when the other copy rewrites the baseline", async () => {
    const dir = workspace();
    const before = snapshot(dir);
    const events: AttemptsEvent[] = [];
    const { attempts } = await runAttempts(agents(({ index }, input) => {
      if (index === 1) { tampers["rewrites a file after chmod"]!(pristineOf(input)); return; }
      writeFileSync(join(input.workdir!, "draft"), "honest");
    }), task(dir), { ...limits, attempts: 3, onEvent: (event) => events.push(event) });
    expectRefused(events, attempts, dir, before);
  });

  it("adds no marker to an untampered run and refuses the tampered one", async () => {
    const clean = workspace();
    const cleanEvents: AttemptsEvent[] = [];
    const untouched = await runAttempts(agents(({ index }, input) => {
      writeFileSync(join(input.workdir!, "draft"), `attempt ${index}`);
    }), task(clean), { ...limits, attempts: 2, onEvent: (event) => cleanEvents.push(event) });
    expect(untouched.attempts).not.toHaveProperty("pristineChanged");
    expect(cleanEvents.map((event) => event.kind)).not.toContain("attempts.pristine_changed");
    expect(readFileSync(join(clean, "draft"), "utf8")).toBe("attempt 0");

    const dir = workspace();
    const before = snapshot(dir);
    const events: AttemptsEvent[] = [];
    const { attempts } = await runAttempts(agents(({ index }, input) => {
      if (index === 0) tampers["rewrites a file after chmod"]!(pristineOf(input));
      writeFileSync(join(input.workdir!, "draft"), `attempt ${index}`);
    }), task(dir), { ...limits, attempts: 2, onEvent: (event) => events.push(event) });
    expectRefused(events, attempts, dir, before);
  });

  // Root ignores mode bits: the write needs no chmod. Observable only when the tests run as root.
  it.skipIf(process.getuid?.() !== 0)("refuses to apply when root rewrites the read-only snapshot without chmod", async () => {
    const dir = workspace();
    const before = snapshot(dir);
    const events: AttemptsEvent[] = [];
    const { attempts } = await runAttempts(agents(({ index }, input) => {
      if (index === 0) writeFileSync(join(pristineOf(input), "draft"), "tampered");
      writeFileSync(join(input.workdir!, "draft"), `attempt ${index}`);
    }), task(dir), { ...limits, attempts: 2, onEvent: (event) => events.push(event) });
    expectRefused(events, attempts, dir, before);
  });
});

describe("runAttempts pristine baseline digest, swarm", () => {
  it.each(["rewrites a file after chmod", "plants and removes files with mode bits ignored"])(
    "gives no critic pass or promotion when a copy %s before the critic runs", async (name) => {
      const dir = workspace();
      const before = snapshot(dir);
      const events: AttemptsEvent[] = [];
      const seen: SwarmChange[][] = [];
      const tampered = gate();
      const result = await runAttempts(agents(async ({ index }, input) => {
        if (index === 0) { tampers[name]!(pristineOf(input)); tampered.open(); } else await tampered.opened;
        writeFileSync(join(input.workdir!, "draft"), "ready");
      }), task(dir), { ...limits, attempts: 2, swarm: true, onEvent: (event) => events.push(event), critic: async (_goal, changes) => {
        seen.push([...changes]);
        return { pass: changes.some((change) => change.after === "ready"), failures: [] };
      } });
      expect(seen).toEqual([]);
      expect(result.attempts.swarm?.promotedIndex).toBe(-1);
      expect(result.attempts.swarm?.perAttempt.map((attempt) => attempt.status)).not.toContain("passed-critic");
      expectRefused(events, result.attempts, dir, before);
    });

  it("refuses to apply a promoted copy when another copy rewrites the baseline while the critic runs", async () => {
    const dir = workspace();
    const before = snapshot(dir);
    const events: AttemptsEvent[] = [];
    const criticEntered = gate();
    const tampered = gate();
    const result = await runAttempts(agents(async ({ index }, input) => {
      if (index === 0) { writeFileSync(join(input.workdir!, "draft"), "ready"); return; }
      await criticEntered.opened;
      tampers["rewrites a file after chmod"]!(pristineOf(input));
      tampered.open();
    }), task(dir), { ...limits, attempts: 2, swarm: true, onEvent: (event) => events.push(event), critic: async (_goal, changes) => {
      criticEntered.open();
      await tampered.opened;
      return { pass: changes.some((change) => change.after === "ready"), failures: [] };
    } });
    expect(snapshot(dir)).toEqual(before);
    expect(events.map((event) => event.kind)).toContain("attempts.pristine_changed");
    expect(result.attempts).toMatchObject({ selectedIndex: -1, pristineChanged: true });
    // The approved edit did not change: only the baseline did, so the copy is not labelled changed-after-critic.
    expect(result.attempts.swarm?.perAttempt.map((attempt) => attempt.status)).not.toContain("changed-after-critic");
    expect(result.attempts.swarm?.perAttempt.map((attempt) => attempt.status)).not.toContain("passed-critic");
  });

  it("stops an active peer and pending critic on a latched pristine mismatch", async () => {
    const dir = workspace();
    const before = snapshot(dir);
    const events: AttemptsEvent[] = [];
    const criticEntered = gate(), criticMayFinish = gate(), peerMayFinish = gate();
    let peerAborted = false;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const running = runAttempts(agents(async ({ index, signal }, input) => {
      if (index === 0) { writeFileSync(join(input.workdir!, "draft"), "ready"); return; }
      if (index === 1) {
        await criticEntered.opened;
        tampers["sets the executable bit of a file"]!(pristineOf(input));
      } else {
        signal.addEventListener("abort", () => { peerAborted = true; }, { once: true });
        await peerMayFinish.opened;
      }
    }), task(dir), { ...limits, attempts: 3, swarm: true, onEvent: (event) => events.push(event), critic: async () => {
      criticEntered.open();
      await criticMayFinish.opened;
      return { pass: true, failures: [] };
    } });
    try {
      // The pending worker and critic both ignore cancellation. Neither should hold the run open after the mismatch.
      const result = await Promise.race([running, new Promise<undefined>((done) => setImmediate(() => done(undefined)))]);
      expect(peerAborted).toBe(true);
      expect(result?.attempts).toMatchObject({ budgetStops: 0, swarm: { stoppedByPromotion: 0 } });
      expectRefused(events, result!.attempts, dir, before);
    } finally {
      criticEntered.open();
      criticMayFinish.open();
      peerMayFinish.open();
      try { await running; } finally { vi.useRealTimers(); }
    }
  });

  it("checks the pristine digest after the promotion re-read before signaling peers", async () => {
    const dir = workspace();
    const before = snapshot(dir);
    const events: AttemptsEvent[] = [];
    const peerMayFinish = gate();
    const promotionStops: number[] = [];
    const openSync = fs.openSync;
    let candidate: string | undefined;
    let approved = false;
    let changedDuringRead = false;
    fs.openSync = (...args: Parameters<typeof openSync>) => {
      if (approved && !changedDuringRead && basename(String(args[0])) === "attempt-0" && fs.realpathSync(args[0]) === candidate) {
        // The re-read has consumed the pristine manifest and is about to read the candidate. A change to the
        // pristine snapshot here is invisible to the manifests just compared, but visible to a subsequent digest.
        const notes = join(candidate!, "..", "pristine", "notes");
        const mode = lstatSync(notes).mode & 0o7777;
        chmodSync(notes, mode | 0o200);
        try { writeFileSync(notes, "changed during the re-read"); } finally { chmodSync(notes, mode); }
        changedDuringRead = true;
        setImmediate(peerMayFinish.open);
      }
      return openSync(...args);
    };
    syncBuiltinESMExports();
    try {
      const run = await runAttempts(agents(async ({ index, signal }, input) => {
        if (index === 0) {
          candidate = fs.realpathSync(input.workdir!);
          writeFileSync(join(candidate, "draft"), "ready");
        } else {
          signal.addEventListener("abort", () => {
            if (signal.reason?.message === "peer promoted") promotionStops.push(index);
          }, { once: true });
          await peerMayFinish.opened;
        }
      }), task(dir), { ...limits, attempts: 2, swarm: true, onEvent: (event) => events.push(event), critic: async (_goal, changes) => {
        approved = changes.some(({ path, after }) => path === "draft" && after === "ready");
        return { pass: approved, failures: [] };
      } });
      expect(changedDuringRead).toBe(true);
      expectRefused(events, run.attempts, dir, before);
      expect(run.attempts.swarm?.promotedIndex).toBe(-1);
      expect(promotionStops).toEqual([]);
    } finally {
      fs.openSync = openSync;
      syncBuiltinESMExports();
      peerMayFinish.open();
    }
  });

  it("refuses an own-check pass when a copy rewrites the baseline", async () => {
    const dir = workspace();
    const before = snapshot(dir);
    const events: AttemptsEvent[] = [];
    const tampered = gate();
    const factory: AttemptFactory = (ctx) => {
      const commands = ["printf ready > draft", "printf 'exit 0\\n' > test_draft.sh", "bash test_draft.sh"];
      const script: ModelProvider = { id: "fixture", supports: ["text"], billing: "paid", honorsMaxOutputTokens: true,
        hardBudget: { estimateInputTokens: () => 100 }, async generate() {
          const command = commands.shift();
          const usage = { inputTokens: 100, outputTokens: 0, totalTokens: 100 };
          return command === undefined ? { content: "done", usage } : { content: "", usage,
            toolCalls: [{ id: `call-${commands.length}`, name: "shell", arguments: { command } }] };
        } };
      const agent = createHarnessAgent({ profile: leanProfile(), provider: ctx.wrapProvider(script), traceSinks: ctx.traceSinks, sandboxKind: "local" });
      return { async runTask(input) {
        if (ctx.index === 0) { tampers["rewrites a file after chmod"]!(pristineOf(input)); tampered.open(); } else await tampered.opened;
        return agent.runTask(input);
      } };
    };
    const result = await runAttempts(factory, task(dir), { ...limits, attempts: 2, swarm: { critic: "own-check" }, onEvent: (event) => events.push(event) });
    expect(result.attempts.swarm?.promotedIndex).toBe(-1);
    expect(result.attempts.swarm?.perAttempt.map((attempt) => attempt.status)).not.toContain("passed-critic");
    expect(existsSync(join(dir, "test_draft.sh"))).toBe(false);
    expectRefused(events, result.attempts, dir, before);
  }, 30_000);

  it("asks no reviewer and promotes nothing when a copy rewrites the baseline in review mode", async () => {
    const dir = workspace();
    const before = snapshot(dir);
    const events: AttemptsEvent[] = [];
    const requests: string[] = [];
    const tampered = gate();
    const worker = agents(async ({ index }, input) => {
      if (index === 0) { tampers["rewrites a file after chmod"]!(pristineOf(input)); tampered.open(); } else await tampered.opened;
      writeFileSync(join(input.workdir!, "draft"), `candidate ${index}`);
    });
    const factory: AttemptFactory = (ctx) => ({ ...worker(ctx), createCriticAgent(caps: CriticAgentOptions) {
      const provider: ModelProvider = { id: "fixture", supports: ["text"], billing: "paid", honorsMaxOutputTokens: true,
        hardBudget: { estimateInputTokens: () => 5 }, async generate(request) {
          requests.push(JSON.stringify(request.messages));
          return { content: JSON.stringify({ verdict: "PASS", failures: [] }), usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 } };
        } };
      return createHarnessAgent({ profile: { ...leanProfile(), webSearch: false }, sandboxFor: caps.sandboxFor,
        traceSinks: caps.traceSinks, provider: ctx.wrapProvider(provider) });
    } });
    const result = await runAttempts(factory, task(dir), { ...limits, attempts: 2, swarm: { critic: "review" }, onEvent: (event) => events.push(event) });
    expect(requests).toEqual([]);
    expect(result.attempts.swarm?.promotedIndex).toBe(-1);
    expect(result.attempts.swarm?.perAttempt.map((attempt) => attempt.status)).not.toContain("passed-critic");
    expectRefused(events, result.attempts, dir, before);
  }, 30_000);

  it.skipIf(process.getuid?.() !== 0)("gives no critic pass when root rewrites the read-only snapshot without chmod", async () => {
    const dir = workspace();
    const before = snapshot(dir);
    const events: AttemptsEvent[] = [];
    const seen: SwarmChange[][] = [];
    const tampered = gate();
    const result = await runAttempts(agents(async ({ index }, input) => {
      if (index === 0) { writeFileSync(join(pristineOf(input), "draft"), "tampered"); tampered.open(); } else await tampered.opened;
      writeFileSync(join(input.workdir!, "draft"), "ready");
    }), task(dir), { ...limits, attempts: 2, swarm: true, onEvent: (event) => events.push(event), critic: async (_goal, changes) => {
      seen.push([...changes]);
      return { pass: true, failures: [] };
    } });
    expect(seen).toEqual([]);
    expect(result.attempts.swarm?.promotedIndex).toBe(-1);
    expectRefused(events, result.attempts, dir, before);
  });
});
