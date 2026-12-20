import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Message } from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import { ChatSlashRegistry } from "../chat-slash-registry.js";
import { createRewindCheckpointStore } from "./rewind-checkpoints.js";
import { createRewindSlashCommand, type RewindResult } from "./rewind-surface.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

function capture(): { readonly stdout: { write(value: string): boolean }; readonly text: () => string } {
  const chunks: string[] = [];
  return {
    stdout: {
      write(value: string): boolean {
        chunks.push(value);
        return true;
      }
    },
    text: () => chunks.join("")
  };
}

describe("rewind slash surface", () => {
  it("routes /checkpoint as a rewind alias with alias-aware errors", async () => {
    const out = capture();
    const history: Message[] = [
      { role: "user", content: "first" },
      { role: "assistant", content: "one" },
      { role: "user", content: "second" },
      { role: "assistant", content: "two" }
    ];
    const rewinds: RewindResult[] = [];
    const registry = new ChatSlashRegistry<void>().register(createRewindSlashCommand<void>({
      io: { stdout: out.stdout },
      json: false,
      getHistory: () => history,
      afterRewind: async (result) => {
        rewinds.push(result);
      }
    }));

    await expect(registry.dispatch("/checkpoint 1 --json", undefined)).resolves.toBe(true);
    await expect(registry.dispatch("/checkpoint nope --json", undefined)).resolves.toBe(true);

    expect(history.map((message) => message.content)).toEqual(["first", "one"]);
    expect(rewinds).toEqual([{ removedTurns: 1, removedMessages: 2, remainingMessages: 2 }]);
    const lines = out.text().split("\n").filter((line) => line.startsWith("{"));
    expect(JSON.parse(lines[0]!) as Record<string, unknown>).toEqual({
      rewind: {
        protocol: "omega-chat-rewind/v0",
        removedTurns: 1,
        removedMessages: 2,
        remainingMessages: 2,
        modelTurn: false
      }
    });
    expect(JSON.parse(lines[1]!) as Record<string, unknown>).toEqual({
      commandError: expect.objectContaining({
        input: "/checkpoint nope --json",
        token: "/checkpoint",
        reason: "invalid-arguments",
        args: "nope --json",
        next: {
          help: "/help checkpoint",
          commandsJson: "/commands checkpoint --json"
        }
      })
    });
  });

  it("backs up a conversation rewind and restores it with /rewind undo", async () => {
    const out = capture();
    const history: Message[] = [
      { role: "user", content: "first" },
      { role: "assistant", content: "one" },
      { role: "user", content: "second" },
      { role: "assistant", content: "two" }
    ];
    let backup: readonly Message[] | undefined;
    const command = createRewindSlashCommand<void>({
      io: { stdout: out.stdout },
      json: false,
      getHistory: () => history,
      beforeRewind: (snapshot) => { backup = snapshot; return true; },
      undoRewind: async () => {
        if (backup === undefined) return undefined;
        history.length = 0;
        history.push(...backup);
        return { restoredTurns: 1, restoredMessages: 2, totalMessages: history.length };
      },
      afterRewind: async () => undefined
    });

    await command.run("/rewind 1", undefined as never);
    history.splice(2);
    await command.run("/rewind undo --json", undefined as never);

    expect(history.map((message) => message.content)).toEqual(["first", "one", "second", "two"]);
    expect(JSON.parse(out.text().split("\n").filter(Boolean).at(-1)!) as { rewind: { undo: { status: string; restoredTurns: number } } }).toMatchObject({
      rewind: { undo: { status: "restored", restoredTurns: 1 } }
    });
  });

  it("threads workflow cockpit evidence through rewind receipts", async () => {
    const out = capture();
    const history: Message[] = [
      { role: "user", content: "first" },
      { role: "assistant", content: "one" },
      { role: "user", content: "second" },
      { role: "assistant", content: "two" }
    ];
    const command = createRewindSlashCommand<void>({
      io: { stdout: out.stdout },
      json: false,
      getHistory: () => history,
      afterRewind: async () => undefined,
      getLastWorkflowReceipt: rewindWorkflowReceipt
    });

    await command.run("/rewind 1 --json", undefined as never);

    const parsed = JSON.parse(out.text()) as {
      rewind: {
        protocol: string;
        modelTurn: boolean;
        removedTurns: number;
        workflowCleared: boolean;
        workflow: { summary: string; blocker?: string; last: { available: boolean } };
      };
    };
    expect(parsed.rewind).toMatchObject({
      protocol: "omega-chat-rewind/v0",
      modelTurn: false,
      removedTurns: 1,
      workflowCleared: true,
      workflow: {
        summary: "needs setup: next action Inspect /rewind --json before claiming rewound context readiness.",
        blocker: "needs setup: next action Inspect /rewind --json before claiming rewound context readiness.",
        last: { available: true }
      }
    });

    const human = capture();
    const humanCommand = createRewindSlashCommand<void>({
      io: { stdout: human.stdout },
      json: false,
      getHistory: () => history,
      afterRewind: async () => undefined,
      getLastWorkflowReceipt: rewindWorkflowReceipt
    });

    await humanCommand.run("/checkpoint 1", undefined as never);

    expect(human.text()).toContain("Prior workflow: needs setup: next action Inspect /rewind --json before claiming rewound context readiness.");
    expect(human.text()).toContain("inspect=/route last --json");
    expect(human.text()).toContain("control=/route elastic|auto|direct|organism|society");
    expect(human.text()).toContain("Workflow receipt cleared after rewind.");
  });
});

function rewindWorkflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "rewind checkpoint integration work",
      signalCount: 3,
      signals: ["rewind", "checkpoint", "workflow"],
      suggestedTool: "run_task_tree"
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status-rewind",
        ok: false,
        fullCapabilityVisible: false,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        nextActions: ["Inspect /rewind --json before claiming rewound context readiness."]
      },
      taskTree: {
        expected: true,
        toolCalled: true,
        toolName: "run_task_tree",
        phase: "drive",
        stopReason: "preflight-blocked",
        organCoverage: {
          externalResearchNodeCount: 1,
          runtimeOrganNodeCount: 1,
          capabilityMapNodeCount: 1,
          coveredNodeCount: 3,
          coveredOrgans: ["external research", "runtime organs", "capability map"],
          fullStackOrganCoverage: true
        }
      }
    }
  };
}

const surfaceTempDirs: string[] = [];

function createTempGitWorkspace(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-rewind-surface-"));
  surfaceTempDirs.push(dir);
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Omega Test"], { cwd: dir });
  writeFileSync(path.join(dir, "app.ts"), "export const value = 'initial';\n");
  execFileSync("git", ["add", "app.ts"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: dir });
  writeFileSync(path.join(dir, "untracked.txt"), "keep-untracked\n");
  return dir;
}

afterEach(() => {
  for (const dir of surfaceTempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("rewind slash surface file-checkpoint modes", () => {
  it("supports --dry-run preview with --json and human output without mutating files or conversation", async () => {
    const repo = createTempGitWorkspace();
    const store = createRewindCheckpointStore({ workspaceRoot: repo });
    await store.captureCheckpoint({ label: "turn-1" });
    writeFileSync(path.join(repo, "app.ts"), "export const value = 'edited';\n");
    writeFileSync(path.join(repo, "added.ts"), "export const extra = 1;\n");

    const history: Message[] = [
      { role: "user", content: "edit app" },
      { role: "assistant", content: "updated app" }
    ];
    let afterRewindCalls = 0;

    const jsonOut = capture();
    const jsonCmd = createRewindSlashCommand<void>({
      io: { stdout: jsonOut.stdout },
      json: false,
      workspaceRoot: repo,
      checkpointStore: store,
      getHistory: () => history,
      afterRewind: async () => { afterRewindCalls += 1; }
    });
    await jsonCmd.run("/rewind 1 --both --dry-run --json", undefined as never);

    expect(afterRewindCalls).toBe(0);
    expect(history).toHaveLength(2);
    expect(readFileSync(path.join(repo, "app.ts"), "utf8")).toContain("edited");
    expect(existsSync(path.join(repo, "added.ts"))).toBe(true);

    const parsed = JSON.parse(jsonOut.text()) as {
      rewind: {
        mode: string;
        dryRun: boolean;
        removedTurns: number;
        filesUntouched: boolean;
        checkpoint: { backend: string; treeOid?: string };
        diff: { modified: string[]; deleted: string[]; preservedUntracked: string[]; unifiedDiff: string };
      };
    };
    expect(parsed.rewind).toMatchObject({
      mode: "both",
      dryRun: true,
      removedTurns: 1,
      filesUntouched: true,
      checkpoint: { backend: "git" },
      diff: {
        modified: ["app.ts"],
        deleted: ["added.ts"],
        preservedUntracked: ["untracked.txt"]
      }
    });
    expect(parsed.rewind.diff.unifiedDiff).toContain("--- a/app.ts");
    expect(parsed.rewind.diff.unifiedDiff).toContain("+export const value = 'initial';");

    const humanOut = capture();
    const humanCmd = createRewindSlashCommand<void>({
      io: { stdout: humanOut.stdout },
      json: false,
      workspaceRoot: repo,
      checkpointStore: store,
      getHistory: () => history,
      afterRewind: async () => { afterRewindCalls += 1; }
    });
    await humanCmd.run("/rewind 1 --files --dry-run", undefined as never);
    expect(humanOut.text()).toContain("Rewind dry run (mode: files");
    expect(humanOut.text()).toContain("M app.ts");
    expect(humanOut.text()).toContain("D added.ts");
    expect(humanOut.text()).toContain("Diff preview:");
    expect(afterRewindCalls).toBe(0);
  });

  it("restores workspace files with --files without discarding conversation history", async () => {
    const repo = createTempGitWorkspace();
    const store = createRewindCheckpointStore({ workspaceRoot: repo });
    await store.captureCheckpoint({ label: "turn-1" });
    writeFileSync(path.join(repo, "app.ts"), "export const value = 'mutated';\n");
    writeFileSync(path.join(repo, "created.ts"), "export const temp = true;\n");

    const history: Message[] = [
      { role: "user", content: "edit app" },
      { role: "assistant", content: "done" }
    ];
    let afterRewindCalls = 0;
    const out = capture();
    const cmd = createRewindSlashCommand<void>({
      io: { stdout: out.stdout },
      json: false,
      workspaceRoot: repo,
      checkpointStore: store,
      getHistory: () => history,
      afterRewind: async () => { afterRewindCalls += 1; }
    });

    await cmd.run("/rewind 1 --files --yes --json", undefined as never);

    expect(afterRewindCalls).toBe(0);
    expect(history).toHaveLength(2);
    expect(readFileSync(path.join(repo, "app.ts"), "utf8")).toBe("export const value = 'initial';\n");
    expect(existsSync(path.join(repo, "created.ts"))).toBe(false);
    expect(readFileSync(path.join(repo, "untracked.txt"), "utf8")).toBe("keep-untracked\n");

    const parsed = JSON.parse(out.text()) as { rewind: { mode: string; dryRun: boolean; removedTurns: number; filesUntouched: boolean; files: { applied: boolean } } };
    expect(parsed.rewind).toMatchObject({
      mode: "files",
      dryRun: false,
      removedTurns: 0,
      filesUntouched: false,
      files: { applied: true }
    });
  });

  it("rewinds both conversation and files with --both, while --conversation leaves files untouched", async () => {
    const repo = createTempGitWorkspace();
    const store = createRewindCheckpointStore({ workspaceRoot: repo });
    await store.captureCheckpoint({ label: "turn-1" });
    writeFileSync(path.join(repo, "app.ts"), "export const value = 'turn-1-edit';\n");

    await store.captureCheckpoint({ label: "turn-2" });
    writeFileSync(path.join(repo, "app.ts"), "export const value = 'turn-2-edit';\n");

    const history: Message[] = [
      { role: "user", content: "turn 1" },
      { role: "assistant", content: "ok 1" },
      { role: "user", content: "turn 2" },
      { role: "assistant", content: "ok 2" }
    ];
    const rewinds: RewindResult[] = [];
    const out = capture();
    const cmd = createRewindSlashCommand<void>({
      io: { stdout: out.stdout },
      json: false,
      workspaceRoot: repo,
      checkpointStore: store,
      getHistory: () => history,
      afterRewind: async (result) => { rewinds.push(result); }
    });

    // --conversation leaves files untouched.
    await cmd.run("/rewind 1 --conversation --json", undefined as never);
    expect(history).toHaveLength(2);
    expect(readFileSync(path.join(repo, "app.ts"), "utf8")).toBe("export const value = 'turn-2-edit';\n");
    expect(rewinds).toHaveLength(1);

    // --both rewinds remaining conversation turn AND restores file to turn-1 checkpoint.
    const bothOut = capture();
    const bothCmd = createRewindSlashCommand<void>({
      io: { stdout: bothOut.stdout },
      json: false,
      workspaceRoot: repo,
      checkpointStore: store,
      getHistory: () => history,
      afterRewind: async (result) => { rewinds.push(result); }
    });
    await bothCmd.run("/rewind 1 --both --yes --json", undefined as never);
    expect(history).toHaveLength(0);
    expect(readFileSync(path.join(repo, "app.ts"), "utf8")).toBe("export const value = 'initial';\n");
    expect(readFileSync(path.join(repo, "untracked.txt"), "utf8")).toBe("keep-untracked\n");

    const parsedBoth = JSON.parse(bothOut.text()) as { rewind: { mode: string; removedTurns: number; filesUntouched: boolean } };
    expect(parsedBoth.rewind).toMatchObject({ mode: "both", removedTurns: 1, filesUntouched: false });
  });

  it("rejects conflicting mode flags with invalid-arguments", async () => {
    const out = capture();
    const cmd = createRewindSlashCommand<void>({
      io: { stdout: out.stdout },
      json: false,
      getHistory: () => [],
      afterRewind: async () => undefined
    });

    await cmd.run("/rewind --files --both --json", undefined as never);
    const parsed = JSON.parse(out.text()) as { commandError: { reason: string; token: string } };
    expect(parsed.commandError).toMatchObject({ reason: "invalid-arguments", token: "/rewind" });
  });
});
