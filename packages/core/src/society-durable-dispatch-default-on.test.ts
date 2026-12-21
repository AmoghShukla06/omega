/**
 * Durable dispatch is on by default in `runSociety` (owner order NOTHING-OFF, 11-19).
 *
 *  - With no option set, each subtask is enqueued, leased and settled on a queue file of its own run under
 *    `<cwd>/.omega/societies/<societyId>/`, and the result carries `durableDispatch`. A completed run removes its
 *    file; a run that does not complete keeps it for `resume`.
 *  - `durableDispatch: false` and `{ enabled: false }` restore the run without a plane: no receipt, no file.
 *  - The same declared `societyId` run twice without `resume` runs every subtask both times, on two files.
 *  - A restart resumes: `resume: true` with no `queueFilePath` reopens the newest file of that `societyId` and
 *    reuses what it shows completed.
 *  - A `societyId` that is not a file name stays one directory under `.omega/societies`.
 *  - A `.omega` that cannot be written leaves the queue in memory, says why, and the run still completes.
 *  - The bound: after a run starts, run files under `.omega/societies` not written for seven days are removed in the background.
 *  - A completion check that names a failing part still gets its one fix round with durable dispatch on, by
 *    default and when enabled explicitly.
 *
 * Zero spend: executor members only; the working directory is a temporary directory (`process.cwd` stubbed).
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createCapabilityScorerProvider,
  createMockDecompositionProvider,
  runSociety,
  type SocietyCandidate,
  type SocietyRuntimeOptions,
} from "./index.js";
import { waitForSocietyDurableQueuePruneForTests } from "./society-durable-queue-file.js";

const CANDIDATES: readonly SocietyCandidate[] = [
  { id: "ana", name: "Ana", capabilities: "gathers facts from primary sources" },
  { id: "cy", name: "Cy", capabilities: "checks claims for errors and gaps" },
];
const ROLES = [
  { name: "researcher", description: "gathers facts from primary sources", required: true },
  { name: "reviewer", description: "checks claims for errors and gaps", required: true },
];
const PLAN = [
  { id: "s1", objective: "step one", role: "explore", dependsOn: [], successCriterion: "x" },
  { id: "s2", objective: "step two", role: "review", dependsOn: ["s1"], successCriterion: "y" },
];

let cwd = "";
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "omega-durable-default-"));
  vi.spyOn(process, "cwd").mockReturnValue(cwd);
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(cwd, { recursive: true, force: true });
});

const societiesDir = (): string => join(cwd, ".omega", "societies");
const runFiles = (societyDir: string): string[] =>
  existsSync(societyDir) ? readdirSync(societyDir).filter((name) => name.endsWith(".jsonl")) : [];

function options(extra: Partial<SocietyRuntimeOptions>): SocietyRuntimeOptions {
  return {
    roles: ROLES,
    emergenceProvider: createCapabilityScorerProvider(),
    decompositionProvider: createMockDecompositionProvider(PLAN),
    maxPeerRounds: 0,
    ...extra,
  };
}

describe("durable dispatch is on by default", () => {
  it("with no option set, every subtask runs under a lease on a queue file under .omega/societies/<societyId>/, and the result carries the receipt", async () => {
    const seenDuringRun: string[][] = [];
    const result = await runSociety("two step goal", CANDIDATES, { societyId: "home-desk" }, options({
      workerExecutor: async ({ subtaskId }) => {
        seenDuringRun.push(runFiles(join(societiesDir(), "home-desk")));
        return `artifact for ${subtaskId}`;
      },
    }));

    expect(result.status).toBe("completed");
    expect(result.durableDispatch).toMatchObject({
      societyId: "home-desk", submitted: 2, leased: 2, completed: 2, failed: 0, drained: true, errors: [],
    });
    const queueFilePath = result.durableDispatch!.queueFilePath!;
    expect(relative(cwd, queueFilePath).split(sep).slice(0, 3)).toEqual([".omega", "societies", "home-desk"]);
    expect(seenDuringRun).toHaveLength(2);
    for (const seen of seenDuringRun) expect(seen).toEqual([queueFilePath.split(sep).at(-1)]);
    // A completed run leaves nothing to resume: its file is removed.
    expect(existsSync(queueFilePath)).toBe(false);
  });

  it("durableDispatch: false and { enabled: false } run the same subtasks with no plane, no receipt and no file", async () => {
    const executor = async ({ subtaskId }: { readonly subtaskId: string }) => `artifact for ${subtaskId}`;
    const on = await runSociety("two step goal", CANDIDATES, { societyId: "opt-out-desk" }, options({ workerExecutor: executor }));
    const offFalse = await runSociety("two step goal", CANDIDATES, { societyId: "opt-out-desk" }, options({
      workerExecutor: executor,
      durableDispatch: false as unknown as SocietyRuntimeOptions["durableDispatch"],
    }));
    const offEnabled = await runSociety("two step goal", CANDIDATES, { societyId: "opt-out-desk" }, options({
      workerExecutor: executor,
      durableDispatch: { enabled: false },
    }));

    expect(on.durableDispatch?.completed).toBe(2);
    for (const off of [offFalse, offEnabled]) {
      expect(off.durableDispatch).toBeUndefined();
      expect(off.status).toBe(on.status);
      expect(off.mergedArtifact).toBe(on.mergedArtifact);
      expect(off.subtaskExecution?.map(({ subtaskId, state, attempts }) => ({ subtaskId, state, attempts })))
        .toEqual(on.subtaskExecution?.map(({ subtaskId, state, attempts }) => ({ subtaskId, state, attempts })));
    }
    expect(runFiles(join(societiesDir(), "opt-out-desk"))).toEqual([]);
  });

  it("the same declared societyId run twice without resume runs every subtask both times, each run on its own file", async () => {
    const executed: string[] = [];
    const paths: string[] = [];
    for (const attempt of [1, 2]) {
      const result = await runSociety("two step goal", CANDIDATES, { societyId: "twice-desk" }, options({
        workerExecutor: async ({ subtaskId }) => {
          executed.push(`${attempt}:${subtaskId}`);
          paths.push(runFiles(join(societiesDir(), "twice-desk")).join(","));
          return `artifact ${attempt} for ${subtaskId}`;
        },
        // The first run's check fails, so the run is not completed and keeps its file.
        completionCheck: () => (attempt === 1 ? { passed: false, reason: "not yet" } : { passed: true }),
      }));
      expect(result.durableDispatch?.errors).toEqual([]);
      if (attempt === 2) expect(result.status).toBe("completed");
    }
    expect(executed).toEqual(["1:s1", "1:s2", "2:s1", "2:s2"]);
    // The first run did not complete, so its file is kept; the second run wrote a file of its own beside it.
    expect(paths.at(-1)?.split(",")).toHaveLength(2);
  });

  it("two completed runs of the same inputs in the same millisecond return the same receipt, its queue file path included", async () => {
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now);
    const run = () => runSociety("two step goal", CANDIDATES, { societyId: "same-desk" }, options({
      workerExecutor: async ({ subtaskId }) => `artifact for ${subtaskId}`,
    }));
    const first = await run();
    const second = await run();

    expect(first.status).toBe("completed");
    expect(second.status).toBe("completed");
    expect(first.durableDispatch?.queueFilePath).toBeDefined();
    expect(second.durableDispatch).toEqual(first.durableDispatch);
    expect(existsSync(first.durableDispatch!.queueFilePath!)).toBe(false);
  });

  it("a run in the same millisecond as a kept file gets a file named after it, so resume reopens the newer run", async () => {
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now);
    const kept: string[] = [];
    for (const attempt of [1, 2]) {
      const result = await runSociety("two step goal", CANDIDATES, { societyId: "same-ms-desk" }, options({
        workerExecutor: async ({ subtaskId }) => `artifact ${attempt} for ${subtaskId}`,
        completionCheck: () => ({ passed: false, reason: "not yet" }),
      }));
      expect(result.status).not.toBe("completed");
      kept.push(result.durableDispatch!.queueFilePath!);
    }
    expect(kept[0]).not.toBe(kept[1]);
    expect(runFiles(join(societiesDir(), "same-ms-desk")).sort()).toEqual(kept.map((file) => file.split(sep).at(-1)));

    const executed: string[] = [];
    const resumed = await runSociety("two step goal", CANDIDATES, { societyId: "same-ms-desk" }, options({
      durableDispatch: { resume: true } as SocietyRuntimeOptions["durableDispatch"],
      workerExecutor: async ({ subtaskId }) => { executed.push(subtaskId); return `artifact 3 for ${subtaskId}`; },
    }));
    expect(resumed.durableDispatch?.queueFilePath).toBe(kept[1]);
    expect(executed).toEqual([]);
  });

  it("a restart resumes: resume: true with no queueFilePath reopens the newest file of the society and reuses what it shows completed", async () => {
    const controller = new AbortController();
    await expect(runSociety("two step goal", CANDIDATES, { societyId: "restart-desk" }, options({
      signal: controller.signal,
      workerExecutor: async ({ subtaskId }) => {
        if (subtaskId === "s2") controller.abort();
        return `run-1 artifact for ${subtaskId}`;
      },
    }))).rejects.toThrow();
    const left = runFiles(join(societiesDir(), "restart-desk"));
    expect(left).toHaveLength(1);

    const executed: string[] = [];
    const resumed = await runSociety("two step goal", CANDIDATES, { societyId: "restart-desk" }, options({
      durableDispatch: { resume: true } as SocietyRuntimeOptions["durableDispatch"],
      workerExecutor: async ({ subtaskId, context }) => {
        executed.push(subtaskId);
        return `run-2 artifact for ${subtaskId} after ${context.dependencyContext.includes("run-1 artifact for s1") ? "s1" : "nothing"}`;
      },
    }));

    expect(executed).toEqual(["s2"]);
    expect(resumed.durableDispatch).toMatchObject({ resumed: 1, resumedSubtaskIds: ["s1"], errors: [] });
    expect(resumed.durableDispatch?.queueFilePath).toBe(join(societiesDir(), "restart-desk", left[0]!));
    expect(resumed.mergedArtifact).toContain("run-2 artifact for s2 after s1");
    expect(resumed.status).toBe("completed");
  });

  it("a societyId that is not a file name stays one directory under .omega/societies", async () => {
    const result = await runSociety("two step goal", CANDIDATES, { societyId: "../escape" }, options({
      workerExecutor: async ({ subtaskId }) => `artifact for ${subtaskId}`,
    }));
    const queueFilePath = result.durableDispatch!.queueFilePath!;
    const parts = relative(cwd, queueFilePath).split(sep);
    expect(parts.slice(0, 2)).toEqual([".omega", "societies"]);
    expect(parts).toHaveLength(4);
    expect(parts[2]).not.toBe("..");
    expect(existsSync(join(cwd, ".omega", "escape"))).toBe(false);
    expect(result.status).toBe("completed");
  });

  it("a .omega that cannot be written leaves the queue in memory, says why, and the run still completes", async () => {
    writeFileSync(join(cwd, ".omega"), "a file where the directory would go");
    const result = await runSociety("two step goal", CANDIDATES, { societyId: "read-only-desk" }, options({
      workerExecutor: async ({ subtaskId }) => `artifact for ${subtaskId}`,
    }));

    expect(result.status).toBe("completed");
    expect(result.durableDispatch).toMatchObject({ submitted: 2, leased: 2, completed: 2, drained: true });
    expect(result.durableDispatch?.queueFilePath).toBeUndefined();
    expect(result.durableDispatch?.errors).toHaveLength(1);
    expect(result.durableDispatch?.errors[0]).toMatch(/^queue-file: .*this run's queue is in memory$/);
  });

  it("is bounded: after a run starts, run files under .omega/societies not written for seven days are removed, recent ones kept", async () => {
    const old = join(societiesDir(), "old-desk");
    const recent = join(societiesDir(), "recent-desk");
    mkdirSync(old, { recursive: true });
    mkdirSync(recent, { recursive: true });
    const oldFile = join(old, "run-001700000000000-0a1b2c3d.jsonl");
    const recentFile = join(recent, "run-001700000000001-0a1b2c3d.jsonl");
    const notOurs = join(old, "notes.txt");
    for (const file of [oldFile, recentFile, notOurs]) writeFileSync(file, "");
    const eightDaysAgo = (Date.now() - 8 * 24 * 60 * 60 * 1000) / 1000;
    utimesSync(oldFile, eightDaysAgo, eightDaysAgo);
    utimesSync(notOurs, eightDaysAgo, eightDaysAgo);

    await runSociety("two step goal", CANDIDATES, { societyId: "bound-desk" }, options({
      workerExecutor: async ({ subtaskId }) => `artifact for ${subtaskId}`,
    }));
    // The removal runs in the background, off the run's start.
    await waitForSocietyDurableQueuePruneForTests(cwd);

    expect(existsSync(oldFile)).toBe(false);
    expect(existsSync(notOurs)).toBe(true);
    expect(existsSync(recentFile)).toBe(true);
  });
});

describe("the fix round with durable dispatch on", () => {
  const THREE = [
    { id: "p1", objective: "Write the notes", role: "explore", dependsOn: [], successCriterion: "notes exist" },
    { id: "p2", objective: "Write the parser", role: "review", dependsOn: [], successCriterion: "the parser exists" },
  ];
  const runWithFix = (societyId: string, extra: Partial<SocietyRuntimeOptions>) => {
    const calls: string[] = [];
    let checks = 0;
    const pending = runSociety("Write notes and a parser", CANDIDATES, { societyId }, options({
      decompositionProvider: createMockDecompositionProvider(THREE),
      decompositionAuthority: "fixed",
      workerExecutor: async ({ subtaskId, context }) => {
        const fix = (context as { readonly fixRound?: unknown }).fixRound;
        calls.push(fix === undefined ? subtaskId : `fix:${subtaskId}`);
        if (fix !== undefined) return "Parser: fixed.";
        return subtaskId === "p2" ? "Parser: broken." : "Notes: written.";
      },
      completionCheck: () => {
        checks += 1;
        return checks === 1
          ? { passed: false, reason: "the parser is broken", failedSubtaskIds: ["p2"] }
          : { passed: true };
      },
      ...extra,
    }));
    return pending.then((result) => ({ result, calls, checks }));
  };

  it("by default, a failed check that names a part gets its one fix round and the run completes", async () => {
    const { result, calls, checks } = await runWithFix("fix-default-desk", {});
    expect(result.durableDispatch).toBeDefined();
    expect(calls).toEqual(["p1", "p2", "fix:p2"]);
    expect(checks).toBe(2);
    expect(result.fixRound).toMatchObject({ outcome: "ran", checkPassed: true });
    expect(result.status).toBe("completed");
  });

  it("with durableDispatch enabled explicitly, the fix round runs the same way", async () => {
    const queueFilePath = join(cwd, "explicit-queue.jsonl");
    const { result, calls, checks } = await runWithFix("fix-explicit-desk", { durableDispatch: { enabled: true, queueFilePath } });
    expect(result.durableDispatch?.queueFilePath).toBe(queueFilePath);
    expect(calls).toEqual(["p1", "p2", "fix:p2"]);
    expect(checks).toBe(2);
    expect(result.fixRound).toMatchObject({ outcome: "ran", checkPassed: true });
    expect(result.fixRound?.reason).toBeUndefined();
    expect(result.status).toBe("completed");
  });
});
