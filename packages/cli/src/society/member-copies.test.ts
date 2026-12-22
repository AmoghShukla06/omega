// Opt-in member copies for a society run (`runSociety` with `memberCopies`), on the real core engine. Only the model
// (a mock planner) and the member runner (writes real files in its own folder) are scripted; the workspaces are real
// temporary directories (a git repository where a test says so), removed after each test. Nothing sleeps.
//   - with member copies on, core receives the staging work directory, the members' folder, the width and the
//     integrating mode; with them off (or unset) it receives exactly the options it received before;
//   - members of one wave write in different folders, the one approval card lists what they wrote, approve applies it
//     and removes the run's folder, deny leaves the user's tree as it was and keeps the staging copy;
//   - two members writing one path differently are a conflict: the card says so and names the folder with both
//     versions, and the path keeps its run-start bytes;
//   - each parallel team works in its own folder and does not see the other team's writes.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMockDecompositionProvider, EchoModelProvider } from "@omega/core";
import { createMockEmergenceProvider } from "@omega/core/testing";
import type { ChatConfirmRequest } from "../chat/types.js";

vi.mock("@omega/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@omega/core")>();
  // Core's own tree engine, called through a spy so a test can read the arguments it received.
  return { ...actual, runSocietyTree: vi.fn((...args: Parameters<typeof actual.runSocietyTree>) => actual.runSocietyTree(...args)) };
});

// Imported after the mock, so the adapter reaches core's engine through the spy.
const { runSocietyTree } = await import("@omega/core");
const { runSociety } = await import("./run-society.js");

const scratchDirectories: string[] = [];
function scratch(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "member-copies-")));
  scratchDirectories.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of scratchDirectories.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.mocked(runSocietyTree).mockClear();
});

/** A workspace that is a git repository with one committed file. */
function gitWorkspace(): string {
  const dir = scratch();
  const git = (...args: string[]): void => { execFileSync("git", ["-c", "commit.gpgsign=false", ...args], { cwd: dir, stdio: "ignore" }); };
  git("init", "-q");
  git("config", "user.email", "writer@example.test");
  git("config", "user.name", "Writer");
  writeFileSync(join(dir, "base.txt"), "base content\n");
  git("add", "base.txt");
  git("commit", "-q", "-m", "base");
  return dir;
}

/** Every file of a tree (not `.omega`, not `.git`) as `path -> sha256`, sorted by path. */
function treeHashes(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir).sort()) {
      if (dir === root && (name === ".omega" || name === ".git")) continue;
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else out[relative(root, full)] = createHash("sha256").update(readFileSync(full)).digest("hex");
    }
  };
  walk(root);
  return out;
}

/** The member task a runner is given, as far as these tests read it. */
interface RunnerInput {
  readonly societyId: string;
  readonly subtaskId: string;
  readonly context: { readonly workDirectory?: string };
}

const workerSubtasks = (ids: readonly string[]) => createMockDecompositionProvider(
  ids.map((id) => ({ id, objective: `do ${id}`, role: "researcher", dependsOn: [], successCriterion: "done" })));

/** The options a member-copies run needs, on the mock planner: `ids` are the independent subtasks. */
function baseOptions(ids: readonly string[]) {
  return {
    provider: new EchoModelProvider(),
    emergenceProvider: createMockEmergenceProvider(),
    decompositionProvider: workerSubtasks(ids),
    depth: 0,
    roles: ["researcher", "implementer"],
    maxWallClockMs: 60_000,
  };
}

const lastTreeCall = () => {
  const call = vi.mocked(runSocietyTree).mock.calls.at(-1);
  if (call === undefined) throw new Error("core's tree engine was not called");
  return call[3] as NonNullable<(typeof call)[3]>;
};

describe("runSociety with member copies: the options core receives", () => {
  it("runSociety with memberCopies passes core the staging work directory, the members' folder, the width and the integrating mode", async () => {
    const workspace = scratch();
    await runSociety({ text: "write the notes" }, {
      ...baseOptions(["a"]),
      workerExecutor: async () => "done",
      memberCopies: true,
      maxConcurrentSubtasks: 3,
      workspaceRoot: workspace,
      memberCopiesRunId: "run-1",
      confirmMemberCopies: async () => true,
    }, () => {});

    const options = lastTreeCall();
    const runDirectory = join(workspace, ".omega", "society-copies", "run-1");
    expect(options.runtimeOptions?.workDirectory).toBe(join(runDirectory, "root"));
    expect(options.runtimeOptions?.memberWorkDirectories).toStrictEqual({ parentDirectory: join(runDirectory, "members") });
    expect(options.runtimeOptions?.maxConcurrentSubtasks).toBe(3);
    expect(options.runtimeOptions?.integratorMode).toBe("rewrite");
    expect(options.runtimeOptions?.integrate).toBe(true);
    expect(typeof options.nodeWorkDirectory).toBe("function");
  });

  it("runSociety with memberCopies passes the verifier-only integrating mode when it is given", async () => {
    const workspace = scratch();
    await runSociety({ text: "write the notes" }, {
      ...baseOptions(["a"]),
      workerExecutor: async () => "done",
      memberCopies: true,
      maxConcurrentSubtasks: 2,
      integratorMode: "verifier-only",
      workspaceRoot: workspace,
      memberCopiesRunId: "run-2",
      confirmMemberCopies: async () => true,
    }, () => {});

    const options = lastTreeCall();
    expect(options.runtimeOptions?.integratorMode).toBe("verifier-only");
    expect(options.runtimeOptions?.integrate).toBe(true);
    expect(options.runtimeOptions?.maxConcurrentSubtasks).toBe(2);
  });

  it("with memberCopies off the options core receives are as before", async () => {
    // The keys the adapter passed core at the base for these inputs (a worker executor, a wall-clock limit, no emergence provider, no teams),
    // plus durableDispatch, which keeps every CLI run's work queue in memory, and runLimiter, because the width is set on purpose.
    const runtimeKeys = ["askMember", "decompositionProvider", "durableDispatch", "maxConcurrentSubtasks", "roles", "runLimiter", "societyLearning", "termination", "workerExecutor", "workerProvider"];
    const treeKeys = ["maxWallClockMs", "mesh", "onEvent", "onNodeDiagnostic", "runtimeOptions"];
    const forbidden = ["workDirectory", "memberWorkDirectories", "integrate", "integratorMode"];

    for (const memberCopies of [undefined, false] as const) {
      const workspace = scratch();
      vi.mocked(runSocietyTree).mockClear();
      const { emergenceProvider: _emergence, ...options } = baseOptions(["a"]);
      void _emergence;
      const result = await runSociety({ text: "write the notes" }, {
        ...options,
        workerExecutor: async () => "done",
        maxConcurrentSubtasks: 3,
        workspaceRoot: workspace,
        memberCopiesRunId: "run-off",
        ...(memberCopies === false ? { memberCopies } : {}),
        confirmMemberCopies: async () => true,
      }, () => {});

      const received = lastTreeCall();
      expect(Object.keys(received.runtimeOptions ?? {}).sort()).toStrictEqual(runtimeKeys);
      expect(received.runtimeOptions?.durableDispatch).toStrictEqual({ inMemory: true });
      expect(received.runtimeOptions?.runLimiter?.size).toBe(3);
      expect(Object.keys(received).sort()).toStrictEqual(treeKeys);
      for (const key of forbidden) expect(received.runtimeOptions).not.toHaveProperty(key);
      expect(received).not.toHaveProperty("nodeWorkDirectory");
      expect(result.memberCopies).toBeUndefined();
      expect(existsSync(join(workspace, ".omega"))).toBe(false);
    }
  });
});

describe("runSociety with member copies: a git workspace and two members", () => {
  /** Runs two independent members; `work` says what each writes in its own folder. */
  async function runTwo(workspace: string, work: Record<string, (dir: string) => void>, confirm: (request: ChatConfirmRequest) => Promise<boolean>) {
    const calls: { subtaskId: string; workDirectory: string | undefined }[] = [];
    const result = await runSociety({ text: "write two files" }, {
      ...baseOptions(["left", "right"]),
      workerExecutor: async (input: RunnerInput) => {
        const dir = input.context.workDirectory;
        calls.push({ subtaskId: input.subtaskId, workDirectory: dir });
        if (dir !== undefined) work[input.subtaskId]?.(dir);
        return `${input.subtaskId} done`;
      },
      memberCopies: true,
      maxConcurrentSubtasks: 2,
      workspaceRoot: workspace,
      memberCopiesRunId: "run-git",
      confirmMemberCopies: confirm,
    }, () => {});
    return { result, calls };
  }

  it("two members writing different files: the card lists both, approve applies both", async () => {
    const workspace = gitWorkspace();
    const requests: ChatConfirmRequest[] = [];
    const { result, calls } = await runTwo(workspace, {
      left: (dir) => writeFileSync(join(dir, "left.txt"), "left content\n"),
      right: (dir) => writeFileSync(join(dir, "right.txt"), "right content\n"),
    }, async (request) => { requests.push(request); return true; });

    const members = join(workspace, ".omega", "society-copies", "run-git", "members");
    const parts = calls.filter((call) => ["left", "right"].includes(call.subtaskId));
    expect(parts).toHaveLength(2);
    expect(new Set(parts.map((call) => call.workDirectory)).size).toBe(2);
    for (const call of parts) expect(dirname(call.workDirectory!)).toBe(members);

    expect(requests).toHaveLength(1);
    expect(requests[0]!.kind).toBe("file_edit");
    expect(requests[0]!.tool).toBe("society_member_copies");
    expect(requests[0]!.detail).toContain("added    left.txt");
    expect(requests[0]!.detail).toContain("added    right.txt");

    expect(readFileSync(join(workspace, "left.txt"), "utf8")).toBe("left content\n");
    expect(readFileSync(join(workspace, "right.txt"), "utf8")).toBe("right content\n");
    expect(readFileSync(join(workspace, "base.txt"), "utf8")).toBe("base content\n");
    expect(existsSync(join(workspace, ".omega", "society-copies", "run-git"))).toBe(false);
    expect(result.memberCopies?.approved).toBe(true);
    expect(result.memberCopies?.status.startsWith("Merged 2 member copies. No conflicts.")).toBe(true);
  }, 60_000);

  it("deny leaves the user's tree exactly as at run start and keeps the staging copy", async () => {
    const workspace = gitWorkspace();
    const before = treeHashes(workspace);
    const { result } = await runTwo(workspace, {
      left: (dir) => writeFileSync(join(dir, "left.txt"), "left content\n"),
      right: (dir) => writeFileSync(join(dir, "right.txt"), "right content\n"),
    }, async () => false);

    expect(treeHashes(workspace)).toStrictEqual(before);
    const outcome = result.memberCopies!;
    expect(outcome.approved).toBe(false);
    const staging = join(workspace, ".omega", "society-copies", "run-git", "root");
    expect(outcome.stagingRoot).toBe(staging);
    expect(existsSync(outcome.kept!)).toBe(true);
    expect(existsSync(outcome.stagingRoot!)).toBe(true);
    expect(readFileSync(join(staging, "left.txt"), "utf8")).toBe("left content\n");
    expect(outcome.status).toContain(staging);
  }, 60_000);

  it("two members writing the same file: the card lists the conflict and the folder with both versions; the tree is untouched until approve", async () => {
    const workspace = gitWorkspace();
    const seenInCard: string[] = [];
    const requests: ChatConfirmRequest[] = [];
    const { result } = await runTwo(workspace, {
      left: (dir) => writeFileSync(join(dir, "base.txt"), "left version\n"),
      right: (dir) => writeFileSync(join(dir, "base.txt"), "right version\n"),
    }, async (request) => {
      requests.push(request);
      seenInCard.push(readFileSync(join(workspace, "base.txt"), "utf8"));
      return true;
    });

    expect(seenInCard).toStrictEqual(["base content\n"]);
    expect(requests).toHaveLength(1);
    const detail = requests[0]!.detail;
    expect(detail).toContain("conflict");
    expect(detail).toContain("base.txt");
    expect(detail).toContain("Both versions are saved in");

    // Core keeps the bytes the path had before the wave, so approving changes nothing for it.
    expect(readFileSync(join(workspace, "base.txt"), "utf8")).toBe("base content\n");
    const outcome = result.memberCopies!;
    expect(outcome.conflicts.map((conflict) => conflict.path)).toStrictEqual(["base.txt"]);
    expect(outcome.kept).toBe(join(workspace, ".omega", "society-copies", "run-git"));
    expect(existsSync(outcome.kept!)).toBe(true);
    expect(outcome.status).toContain("1 file had conflicts, kept at");
  }, 60_000);
});

describe("runSociety with member copies: parallel teams", () => {
  it("parallelTeams with memberCopies: each child team works in its own folder and neither sees the other's writes before the card", async () => {
    const workspace = scratch();
    writeFileSync(join(workspace, "base.txt"), "base content\n");
    const runDirectory = join(workspace, ".omega", "society-copies", "run-teams");
    const calls: { societyId: string; directory: string; othersFile: boolean }[] = [];
    const requests: ChatConfirmRequest[] = [];

    await runSociety({ text: "two teams" }, {
      ...baseOptions(["part"]),
      depth: 2,
      budget: { maxDepth: 2 },
      parallelTeams: ["alpha team", "beta team"],
      workerExecutor: async (input: RunnerInput) => {
        const dir = input.context.workDirectory;
        if (dir === undefined) return "no directory";
        calls.push({ societyId: input.societyId, directory: dir, othersFile: false });
        const own = join(dir, `${input.societyId}.txt`);
        const others = readdirSync(dir).filter((name) => name.endsWith(".txt") && name !== "base.txt" && name !== `${input.societyId}.txt`);
        calls.at(-1)!.othersFile = others.length > 0;
        writeFileSync(own, `${input.societyId}\n`);
        return "done";
      },
      memberCopies: true,
      maxConcurrentSubtasks: 2,
      workspaceRoot: workspace,
      memberCopiesRunId: "run-teams",
      confirmMemberCopies: async (request) => { requests.push(request); return false; },
    }, () => {});

    expect(requests).toHaveLength(1);
    const childCalls = calls.filter((call) => call.directory.startsWith(join(runDirectory, "teams") + "/"));
    // Each child team's members work under that team's own folder, and two different team folders were used.
    expect(childCalls.length).toBeGreaterThanOrEqual(2);
    const teamFolders = new Set(childCalls.map((call) => relative(join(runDirectory, "teams"), call.directory).split("/")[0]));
    expect(teamFolders.size).toBe(2);
    // No member of a child team saw a file written by the other team.
    for (const call of childCalls) expect(call.othersFile).toBe(false);
    // Nobody worked in the user's tree.
    for (const call of calls) expect(call.directory.startsWith(workspace + "/")).toBe(true);
    for (const call of calls) expect(call.directory.startsWith(runDirectory + "/")).toBe(true);
  }, 60_000);
});
