// Guards of a member-copies run, on startSocietyMemberCopies directly with real temporary directories (a git
// repository where a test says so), removed after each test. Nothing sleeps.
//   - the copies hold no repository: git run anywhere under the run's folder stops there, so a member's shell cannot
//     change the user's branches, tags or config;
//   - a team the tree grows after its parent's turn (a helper) settles before the run ends, and its work reaches the
//     card instead of being dropped;
//   - the card names a staged symbolic link with its target and an executable file as executable;
//   - an apply never overwrites a path the user changed during the run.
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatConfirmRequest } from "../chat/types.js";
import { societyFanOutPlan } from "./engagement-gate.js";
import { startSocietyMemberCopies } from "./member-copies.js";

const beforeApply = vi.hoisted(() => ({ run: undefined as (() => void) | undefined }));
vi.mock("@omega/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@omega/core")>();
  return {
    ...actual,
    // Core's own merge, after what a test wants to happen between the approval and the apply.
    mergeSocietyWorkDirectoryCopies: (...args: Parameters<typeof actual.mergeSocietyWorkDirectoryCopies>) => {
      if (args[0].dryRun !== true) beforeApply.run?.();
      return actual.mergeSocietyWorkDirectoryCopies(...args);
    },
  };
});
const scratchDirectories: string[] = [];
function scratch(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "member-copies-guards-")));
  scratchDirectories.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of scratchDirectories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "user.email=writer@example.test", "-c", "user.name=Writer", ...args], { cwd, encoding: "utf8" });

function gitWorkspace(): string {
  const dir = scratch();
  git(dir, "init", "-q");
  writeFileSync(join(dir, "base.txt"), "base content\n");
  git(dir, "add", "base.txt");
  git(dir, "commit", "-q", "-m", "base");
  return dir;
}

describe("member copies hold no repository", () => {
  it("git in the staging copy or a member's folder stops at the run's folder and leaves the user's refs and config as they were", async () => {
    const workspace = gitWorkspace();
    const refsBefore = git(workspace, "for-each-ref");
    const configBefore = readFileSync(join(workspace, ".git", "config"), "utf8");
    const run = await startSocietyMemberCopies({ workspaceRoot: workspace, runId: "run-git" });
    expect(existsSync(join(run.stagingRoot, ".git"))).toBe(false);
    expect(readFileSync(join(run.stagingRoot, "base.txt"), "utf8")).toBe("base content\n");
    for (const cwd of [run.stagingRoot, run.membersDirectory]) {
      for (const args of [["branch", "member-branch"], ["tag", "member-tag"], ["config", "core.fsmonitor", "true"], ["status"]]) {
        const ran = spawnSync("git", args, { cwd, encoding: "utf8" });
        expect(ran.status, `git ${args.join(" ")} in ${cwd}`).not.toBe(0);
        expect(ran.stderr).toMatch(/not a git repository|gitfile does not point to a/i);
      }
    }
    expect(git(workspace, "for-each-ref")).toBe(refsBefore);
    expect(readFileSync(join(workspace, ".git", "config"), "utf8")).toBe(configBefore);
    expect(git(workspace, "worktree", "list").trim().split("\n")).toHaveLength(1);
    const outcome = await run.settle({ reports: [] });
    expect(outcome.asked).toBe(false);
    expect(existsSync(run.runDirectory)).toBe(false);
  });
});

describe("member copies: a team grown after its parent's turn", () => {
  it("a helper team that settles after the root's own turn reaches the card and the tree on approve", async () => {
    const workspace = scratch();
    writeFileSync(join(workspace, "base.txt"), "base\n");
    const run = await startSocietyMemberCopies({ workspaceRoot: workspace, runId: "run-helper" });
    await run.nodeStarted({ runId: "t", nodeId: "root", goal: "g", depth: 0 });
    await run.nodeWorkDirectory({ runId: "t", nodeId: "root", goal: "g", depth: 0 });
    await run.nodeStarted({ runId: "t", nodeId: "helper", parentId: "root", goal: "h", depth: 1 });
    const helperFolder = run.folderOf("helper")!;
    expect(helperFolder).toBe(join(run.teamsDirectory, "helper", "root"));
    writeFileSync(join(helperFolder, "helper.txt"), "from the helper\n");
    run.nodeSettled({ runId: "t", nodeId: "helper", parentId: "root", goal: "h", depth: 1, outcome: "succeeded", evidenceSummary: "" });
    const requests: ChatConfirmRequest[] = [];
    const outcome = await run.settle({ reports: [], confirm: async (request) => { requests.push(request); return true; } });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.detail).toContain("added    helper.txt");
    expect(outcome.applied).toEqual(["helper.txt"]);
    expect(readFileSync(join(workspace, "helper.txt"), "utf8")).toBe("from the helper\n");
    expect(outcome.status).toMatch(/^Merged 1 member copy\. No conflicts\./u);
  });
});

describe("member copies: the one change card decides", () => {
  it("a declined card leaves the workspace as it was, even with no member reports", async () => {
    const workspace = scratch();
    writeFileSync(join(workspace, "base.txt"), "base\n");
    const run = await startSocietyMemberCopies({ workspaceRoot: workspace, runId: "run-declined" });
    writeFileSync(join(run.stagingRoot, "new.txt"), "staged\n");
    let asked = 0;
    const outcome = await run.settle({ reports: [], confirm: async () => { asked += 1; return false; } });
    expect(asked).toBe(1);
    expect(outcome).toMatchObject({ asked: true, approved: false, applied: [] });
    expect(existsSync(join(workspace, "new.txt"))).toBe(false);
  });

  it("a run that changed nothing shows no card", async () => {
    const workspace = scratch();
    writeFileSync(join(workspace, "base.txt"), "base\n");
    const run = await startSocietyMemberCopies({ workspaceRoot: workspace, runId: "run-unchanged" });
    let asked = 0;
    const outcome = await run.settle({ reports: [], confirm: async () => { asked += 1; return true; } });
    expect(asked).toBe(0);
    expect(outcome).toMatchObject({ asked: false, approved: false, applied: [] });
  });
});

describe("member copies: what the card shows and what an apply does", () => {
  it("names a staged symbolic link with its target and an executable file as executable", async () => {
    const workspace = scratch();
    const outside = scratch();
    writeFileSync(join(workspace, "base.txt"), "base\n");
    const run = await startSocietyMemberCopies({ workspaceRoot: workspace, runId: "run-kinds" });
    symlinkSync(join(outside, "target.txt"), join(run.stagingRoot, "link"));
    writeFileSync(join(run.stagingRoot, "run.sh"), "#!/bin/sh\n");
    chmodSync(join(run.stagingRoot, "run.sh"), 0o755);
    const requests: ChatConfirmRequest[] = [];
    await run.settle({ reports: [], confirm: async (request) => { requests.push(request); return false; } });
    expect(requests[0]!.detail).toContain(`added    link (symbolic link to ${join(outside, "target.txt")})`);
    expect(requests[0]!.detail).toContain("added    run.sh (executable)");
    expect(existsSync(join(workspace, "link"))).toBe(false);
  });

  it("an approve holds back a path the user changed during the run and keeps the staged copy", async () => {
    const workspace = scratch();
    writeFileSync(join(workspace, "a.txt"), "start\n");
    const run = await startSocietyMemberCopies({ workspaceRoot: workspace, runId: "run-held" });
    writeFileSync(join(run.stagingRoot, "a.txt"), "from the team\n");
    writeFileSync(join(run.stagingRoot, "b.txt"), "new\n");
    writeFileSync(join(workspace, "a.txt"), "the user's edit\n");
    const outcome = await run.settle({ reports: [], confirm: async () => true });
    expect(readFileSync(join(workspace, "a.txt"), "utf8")).toBe("the user's edit\n");
    expect(readFileSync(join(workspace, "b.txt"), "utf8")).toBe("new\n");
    expect(outcome.heldBack).toEqual(["a.txt"]);
    expect(outcome.kept).toBe(run.runDirectory);
    expect(outcome.status).toContain(run.stagingRoot);
  });
});

describe.skipIf(process.getuid?.() === 0)("member copies: removing the run's folder after the apply", () => {
  it("removes a read-only folder a member left", async () => {
    const workspace = scratch();
    const run = await startSocietyMemberCopies({ workspaceRoot: workspace, runId: "run-read-only-folder" });
    mkdirSync(join(run.stagingRoot, "cache"));
    writeFileSync(join(run.stagingRoot, "cache", "x"), "x");
    chmodSync(join(run.stagingRoot, "cache"), 0o555);
    const outcome = await run.settle({ reports: [], confirm: async () => true });
    expect(outcome).toMatchObject({ approved: true, applied: ["cache", "cache/x"] });
    expect(outcome.kept).toBeUndefined();
    expect(existsSync(run.runDirectory)).toBe(false);
  });
  it.each([true, false])("names a folder it cannot remove, and still says what was applied (changes: %s)", async (changes) => {
    const workspace = scratch();
    const run = await startSocietyMemberCopies({ workspaceRoot: workspace, runId: "run-stuck" });
    const copies = dirname(run.runDirectory);
    if (changes) writeFileSync(join(run.stagingRoot, "new.txt"), "new\n");
    chmodSync(copies, 0o555);
    try {
      const outcome = await run.settle({ reports: [], confirm: async () => true });
      expect(outcome).toMatchObject({ approved: changes, applied: changes ? ["new.txt"] : [] });
      expect(outcome.status).toContain(changes ? "Applied 1 file to your tree." : "No file changed, so nothing was applied.");
      expect(outcome.status).toContain(`The run's folder could not be removed, so it is left at ${run.runDirectory}`);
      expect(existsSync(join(workspace, "new.txt"))).toBe(changes);
    } finally {
      chmodSync(copies, 0o755);
    }
  });
});
describe("member copies: a staged copy that changes after the approval", () => {
  it("is not applied, whatever the card did not list", async () => {
    const workspace = scratch();
    writeFileSync(join(workspace, "a.txt"), "start\n");
    const run = await startSocietyMemberCopies({ workspaceRoot: workspace, runId: "run-late" });
    writeFileSync(join(run.stagingRoot, "a.txt"), "listed\n");
    beforeApply.run = () => writeFileSync(join(run.stagingRoot, "a.txt"), "not listed\n");
    try {
      const outcome = await run.settle({ reports: [], confirm: async () => true });
      expect(readFileSync(join(workspace, "a.txt"), "utf8")).toBe("start\n");
      expect(outcome).toMatchObject({ approved: false, applied: [], kept: run.runDirectory });
    } finally {
      beforeApply.run = undefined;
    }
  });
});
describe.skipIf(process.getuid?.() === 0)("member copies: changes that cannot be applied", () => {
  it("are on the card with their reasons, not among the files to apply, and in the status line", async () => {
    const workspace = scratch();
    writeFileSync(join(workspace, "locked.txt"), "start\n", { mode: 0o444 });
    const run = await startSocietyMemberCopies({ workspaceRoot: workspace, runId: "run-blocked" });
    chmodSync(join(run.stagingRoot, "locked.txt"), 0o644);
    writeFileSync(join(run.stagingRoot, "locked.txt"), "from the team\n");
    writeFileSync(join(run.stagingRoot, "built.txt"), `prefix=${run.stagingRoot}\n`);
    writeFileSync(join(run.stagingRoot, "new.txt"), "new\n");
    const lost = { waveIndex: 0, subtaskId: "part", memberId: "alpha", merged: [], conflicted: [], failed: [{ path: "lost.txt", reason: "permission denied" }] };
    const requests: ChatConfirmRequest[] = [];
    const outcome = await run.settle({
      reports: [{ path: run.stagingRoot, merges: [lost], conflicts: [], sequentialWaves: [] }],
      confirm: async (request) => { requests.push(request); return true; },
    });
    const card = requests[0]!.detail!;
    expect(requests[0]!.command).toContain("apply 1 staged file change ");
    expect(card).toContain("(1 file):\n  added    new.txt\nCannot be applied (2)");
    expect(card).toContain("  blocked  locked.txt: the file in the work directory cannot be written: permission denied");
    expect(card).toContain("  blocked  built.txt: it holds the path of the member's copy");
    expect(card).toContain("Left out (1)");
    expect(card).toContain("  left out lost.txt: permission denied; changed by alpha (part)");
    expect(outcome.applied).toEqual(["new.txt"]);
    for (const named of ["locked.txt (", "built.txt (", "Left out, as they could not be merged: lost.txt (permission denied; changed by alpha (part))."])
      expect(outcome.status).toContain(named);
  });
  it("need no card when nothing else changed: the status line names them and the staged copy is kept", async () => {
    const workspace = scratch();
    writeFileSync(join(workspace, "mine.txt"), "start\n");
    const run = await startSocietyMemberCopies({ workspaceRoot: workspace, runId: "run-all-blocked" });
    writeFileSync(join(run.stagingRoot, "mine.txt"), "from the team\n");
    writeFileSync(join(workspace, "mine.txt"), "the user's edit\n");
    const outcome = await run.settle({ reports: [], confirm: async () => { throw new Error("no card is needed"); } });
    expect(outcome).toMatchObject({ asked: false, approved: false, applied: [], kept: run.runDirectory });
    expect(outcome.status).toContain("Not applied: mine.txt (it changed in your tree during the run); your tree is as it was");
  });
});
describe("member copies: an approved path that cannot be written", () => {
  it.skipIf(process.getuid?.() === 0)("keeps its content, and is named with its own reason, not as a change of the user's", async () => {
    const workspace = scratch();
    writeFileSync(join(workspace, "locked.txt"), "start\n");
    chmodSync(join(workspace, "locked.txt"), 0o444);
    writeFileSync(join(workspace, "mine.txt"), "start\n");
    const run = await startSocietyMemberCopies({ workspaceRoot: workspace, runId: "run-read-only" });
    chmodSync(join(run.stagingRoot, "locked.txt"), 0o644);
    writeFileSync(join(run.stagingRoot, "locked.txt"), "from the team\n");
    writeFileSync(join(run.stagingRoot, "mine.txt"), "from the team\n");
    writeFileSync(join(workspace, "mine.txt"), "the user's edit\n");
    writeFileSync(join(run.stagingRoot, "new.txt"), "new\n");
    mkdirSync(join(run.stagingRoot, "part"));
    writeFileSync(join(run.stagingRoot, "part", "x.txt"), "from the team\n");
    writeFileSync(join(workspace, "part"), "the user's file\n");
    const outcome = await run.settle({ reports: [], confirm: async () => true });
    expect(readFileSync(join(workspace, "locked.txt"), "utf8")).toBe("start\n");
    expect(outcome).toMatchObject({
      applied: ["new.txt"],
      heldBack: ["mine.txt", "part"],
      notApplied: [
        { path: "part/x.txt", reason: "it is under part, which changed in your tree during the run" },
        { path: "locked.txt", reason: "the file in the work directory cannot be written: permission denied" },
      ],
      kept: run.runDirectory,
    });
    expect(outcome.status).toContain(
      `Applied 1 file to your tree; mine.txt, part changed in your tree during the run, so they were not applied; 2 files could not be applied: part/x.txt (it is under part, which changed in your tree during the run), locked.txt (the file in the work directory cannot be written: permission denied). The staged copy is kept at ${run.stagingRoot}.`,
    );
  });
});
describe("member copies: fan-out route keeps workspace-change turns on fixed society", () => {
  it("routes parallel edit requests to fixed society when memberCopies is on, keeps the floor when off, and keeps elastic for read-only parallel work", () => {
    const editPrompt = "refactor 3 files in parallel: a.ts, b.ts, c.ts";
    const withCopies = societyFanOutPlan({ text: editPrompt, requestText: editPrompt, memberCopies: true });
    expect(withCopies.engage).toBe(true);
    expect(withCopies.route).toBe("fixed");

    const withoutCopies = societyFanOutPlan({ text: editPrompt, requestText: editPrompt });
    expect(withoutCopies.engage).toBe(false);
    expect(withoutCopies.readOnlyFloored).toBe(true);

    const readOnlyPrompt = "compare 3 architectures in parallel: alpha, beta, gamma";
    const readOnly = societyFanOutPlan({ text: readOnlyPrompt, requestText: readOnlyPrompt, memberCopies: true });
    expect(readOnly.engage).toBe(true);
    expect(readOnly.route).toBe("elastic");
  });
});
