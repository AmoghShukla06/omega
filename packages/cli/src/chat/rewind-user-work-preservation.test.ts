// bare `/rewind` must never touch workspace files, file restores must be previewed and
// confirmed first, never revert the user's own edits when the agent's writes are known, and be
// redoable through `/redo`.
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  appendFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Message } from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import { createEditHistorySlashCommands } from "./edit-history-surface.js";
import { createRewindCheckpointMiddleware, createRewindCheckpointStore, type RewindCheckpointStore } from "./rewind-checkpoints.js";
import { createRewindRedoHandler, createRewindSlashCommand } from "./rewind-surface.js";
import type { ChatConfirmRequest, ChatEditDelta } from "./types.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

type WorkspaceKind = "git" | "plain";

function createWorkspace(kind: WorkspaceKind): string {
  const dir = mkdtempSync(path.join(tmpdir(), `omega-ref2316-${kind}-`));
  tempDirs.push(dir);
  writeFileSync(path.join(dir, "palette.txt"), "teal\n");
  writeFileSync(path.join(dir, "todo.txt"), "buy milk\n");
  if (kind === "git") {
    execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
    execFileSync("git", ["config", "user.name", "Omega Test"], { cwd: dir });
    execFileSync("git", ["add", "."], { cwd: dir });
    execFileSync("git", ["commit", "-q", "-m", "seed"], { cwd: dir });
  }
  return dir;
}

function read(dir: string, file: string): string {
  return readFileSync(path.join(dir, file), "utf8");
}

interface Harness {
  readonly dir: string;
  readonly store: RewindCheckpointStore;
  readonly history: Message[];
  readonly confirms: ChatConfirmRequest[];
  readonly out: () => string;
  run(line: string): Promise<void>;
}

function createHarness(dir: string, confirmAnswer: boolean | undefined): Harness {
  const store = createRewindCheckpointStore({ workspaceRoot: dir });
  const history: Message[] = [
    { role: "user", content: "change palette.txt to coral" },
    { role: "assistant", content: "done" },
  ];
  const chunks: string[] = [];
  const confirms: ChatConfirmRequest[] = [];
  const io = {
    stdout: {
      write: (value: string) => {
        chunks.push(value);
        return true;
      },
    },
    ...(confirmAnswer !== undefined
      ? {
          confirm: async (request: ChatConfirmRequest) => {
            confirms.push(request);
            return confirmAnswer;
          },
        }
      : {}),
  };
  const undoStack: ChatEditDelta[] = [];
  const redoStack: ChatEditDelta[] = [];
  const rewind = createRewindSlashCommand<void>({
    io,
    json: false,
    workspaceRoot: dir,
    checkpointStore: store,
    getHistory: () => history,
    afterFilesRestored: () => {
      // Mirrors slash-command-composition: a rewind file restore clears the edit stacks.
      undoStack.length = 0;
      redoStack.length = 0;
    },
    afterRewind: async () => undefined,
  });
  const editHistory = createEditHistorySlashCommands<void>({
    io,
    json: false,
    workspaceRoot: dir,
    sandbox: {
      writeFile: async (file, content) => writeFileSync(path.join(dir, file), content),
      deleteFile: async (file) => rmSync(path.join(dir, file), { force: true }),
    },
    undoStack,
    redoStack,
    redoRewindRestore: createRewindRedoHandler(store),
  });
  const commands = [rewind, ...editHistory];
  return {
    dir,
    store,
    history,
    confirms,
    out: () => chunks.join(""),
    async run(line: string) {
      const command = commands.find((candidate) => candidate.match?.(line) === true);
      if (command === undefined) throw new Error(`no command for ${line}`);
      await command.run(line, undefined as never);
    },
  };
}

/** The agent's turn: checkpoint before the mutating tool, then a native write to palette.txt. */
async function agentNativeWrite(harness: Harness): Promise<void> {
  harness.store.beginTurn();
  await harness.store.ensureCheckpointForActiveTurn({ label: "write_file" });
  harness.store.trackManagedPath("palette.txt");
  writeFileSync(path.join(harness.dir, "palette.txt"), "coral\n");
}

/** The agent's turn: a shell command whose written paths are unknown creates build.log. */
async function agentShellWrite(harness: Harness): Promise<void> {
  harness.store.beginTurn();
  await harness.store.ensureCheckpointForActiveTurn({ label: "shell" });
  harness.store.noteUntrackedMutation?.();
  writeFileSync(path.join(harness.dir, "build.log"), "built\n");
}

/** Outside Omega, the user edits a file the agent never touched and creates a new one. */
function userEdits(dir: string): void {
  appendFileSync(path.join(dir, "todo.txt"), "call mom\n");
  writeFileSync(path.join(dir, "notes.txt"), "my notes\n");
}

describe.each<WorkspaceKind>(["plain", "git"])(
  "rewind preserves user work (%s workspace)",
  (kind) => {
    it("bare /rewind 1 is conversation-only after a native agent write and leaves every file untouched", async () => {
      const harness = createHarness(createWorkspace(kind), true);
      await agentNativeWrite(harness);
      userEdits(harness.dir);

      await harness.run("/rewind 1");

      expect(harness.history).toEqual([]);
      expect(harness.confirms).toEqual([]);
      expect(read(harness.dir, "palette.txt")).toBe("coral\n");
      expect(read(harness.dir, "todo.txt")).toBe("buy milk\ncall mom\n");
      expect(read(harness.dir, "notes.txt")).toBe("my notes\n");
      expect(harness.out()).toContain("File edits are unchanged");
    });

    it("bare /rewind 1 leaves a shell-created file and user files untouched", async () => {
      const harness = createHarness(createWorkspace(kind), true);
      await agentShellWrite(harness);
      userEdits(harness.dir);

      await harness.run("/rewind 1");

      expect(harness.confirms).toEqual([]);
      expect(read(harness.dir, "build.log")).toBe("built\n");
      expect(read(harness.dir, "todo.txt")).toBe("buy milk\ncall mom\n");
      expect(read(harness.dir, "notes.txt")).toBe("my notes\n");
    });

    it("/rewind 1 --files previews and confirms, restores only the agent-written path, and /redo re-applies it", async () => {
      const harness = createHarness(createWorkspace(kind), true);
      await agentNativeWrite(harness);
      userEdits(harness.dir);

      await harness.run("/rewind 1 --files");

      expect(harness.confirms).toHaveLength(1);
      expect(harness.confirms[0]).toMatchObject({ risk: "high", factor: "rewind_file_restore" });
      expect(harness.confirms[0]!.detail).toContain("palette.txt");
      expect(harness.confirms[0]!.detail).not.toContain("todo.txt");
      expect(harness.confirms[0]!.detail).not.toContain("notes.txt");
      expect(read(harness.dir, "palette.txt")).toBe("teal\n");
      expect(read(harness.dir, "todo.txt")).toBe("buy milk\ncall mom\n");
      expect(read(harness.dir, "notes.txt")).toBe("my notes\n");

      await harness.run("/redo");

      expect(read(harness.dir, "palette.txt")).toBe("coral\n");
      expect(harness.out()).toContain("redid edit");
      expect(harness.out()).toContain("palette.txt");

      await harness.run("/redo");
      expect(harness.out()).toContain("Nothing to redo.");
    });

    it("declining the confirmation leaves the conversation and every file untouched", async () => {
      const harness = createHarness(createWorkspace(kind), false);
      await agentNativeWrite(harness);
      userEdits(harness.dir);

      await harness.run("/rewind 1 --both");

      expect(harness.confirms).toHaveLength(1);
      expect(harness.history).toHaveLength(2);
      expect(read(harness.dir, "palette.txt")).toBe("coral\n");
      expect(read(harness.dir, "todo.txt")).toBe("buy milk\ncall mom\n");
      expect(read(harness.dir, "notes.txt")).toBe("my notes\n");
      expect(harness.out()).toContain("Rewind cancelled");
    });

    it("after a shell write, --both asks first, lists every other change and leaves it alone", async () => {
      const harness = createHarness(createWorkspace(kind), true);
      await agentShellWrite(harness);
      userEdits(harness.dir);
      rmSync(path.join(harness.dir, "palette.txt"));

      await harness.run("/rewind 1 --both");

      // The agent's shell writes are unknown, so the prompt and the receipt both say what is left behind.
      expect(harness.confirms).toHaveLength(1);
      const heldBack = "build.log, notes.txt, palette.txt, todo.txt";
      expect(harness.confirms[0]!.detail).toContain("Not restored by default (4;");
      expect(harness.confirms[0]!.detail).toContain(heldBack);
      expect(harness.out()).toContain(heldBack);
      expect(harness.history).toEqual([]);
      expect(read(harness.dir, "build.log")).toBe("built\n");
      expect(read(harness.dir, "todo.txt")).toBe("buy milk\ncall mom\n");
      expect(read(harness.dir, "notes.txt")).toBe("my notes\n");
      expect(existsSync(path.join(harness.dir, "palette.txt"))).toBe(false);
    });

    it.each([false, undefined])("after a shell write, --both without approval (%s) changes nothing", async (answer) => {
      const harness = createHarness(createWorkspace(kind), answer);
      await agentShellWrite(harness);
      userEdits(harness.dir);

      await harness.run("/rewind 1 --both");

      expect(harness.history).toHaveLength(2);
      expect(harness.store.listCheckpoints()).toHaveLength(1);
      expect(read(harness.dir, "build.log")).toBe("built\n");
      expect(read(harness.dir, "todo.txt")).toBe("buy milk\ncall mom\n");
      expect(read(harness.dir, "notes.txt")).toBe("my notes\n");
    });

    it("after a native and a shell write, --files and /redo touch only the path the agent named", async () => {
      const harness = createHarness(createWorkspace(kind), true);
      await agentNativeWrite(harness);
      harness.store.noteUntrackedMutation?.();
      writeFileSync(path.join(harness.dir, "build.log"), "built\n");
      userEdits(harness.dir);
      for (let index = 0; index < 30; index += 1) writeFileSync(path.join(harness.dir, `out-${index}.txt`), "");

      await harness.run("/rewind 1 --files");

      // The diff to approve comes first, and a long list of untouched files stays short.
      expect(harness.confirms[0]!.detail).toMatch(/^--- a\/palette\.txt[\s\S]*Not restored by default \(33;.*, and 13 more$/u);
      expect(read(harness.dir, "palette.txt")).toBe("teal\n");
      expect(read(harness.dir, "build.log")).toBe("built\n");
      expect(read(harness.dir, "todo.txt")).toBe("buy milk\ncall mom\n");
      expect(read(harness.dir, "notes.txt")).toBe("my notes\n");

      writeFileSync(path.join(harness.dir, "notes.txt"), "later notes\n");
      await harness.run("/redo");

      expect(read(harness.dir, "palette.txt")).toBe("coral\n");
      expect(read(harness.dir, "todo.txt")).toBe("buy milk\ncall mom\n");
      expect(read(harness.dir, "notes.txt")).toBe("later notes\n");
    });

    it("--include-unscoped previews and confirms the full restore, and /redo brings every file back", async () => {
      const harness = createHarness(createWorkspace(kind), true);
      await agentShellWrite(harness);
      userEdits(harness.dir);

      await harness.run("/rewind 1 --both --include-unscoped");

      expect(harness.confirms).toHaveLength(1);
      expect(harness.confirms[0]!.command).toBe("/rewind 1 --both --include-unscoped");
      const detail = harness.confirms[0]!.detail ?? "";
      expect(detail).toContain("build.log");
      expect(detail).toContain("todo.txt");
      expect(detail).toContain("notes.txt");
      expect(existsSync(path.join(harness.dir, "build.log"))).toBe(false);
      expect(read(harness.dir, "todo.txt")).toBe("buy milk\n");
      expect(existsSync(path.join(harness.dir, "notes.txt"))).toBe(false);

      await harness.run("/redo");

      expect(read(harness.dir, "build.log")).toBe("built\n");
      expect(read(harness.dir, "todo.txt")).toBe("buy milk\ncall mom\n");
      expect(read(harness.dir, "notes.txt")).toBe("my notes\n");
    });

    it("--include-unscoped does not reach user files when every agent write was named", async () => {
      const harness = createHarness(createWorkspace(kind), true);
      await agentNativeWrite(harness);
      userEdits(harness.dir);

      await harness.run("/rewind 1 --files --include-unscoped --yes");

      expect(read(harness.dir, "palette.txt")).toBe("teal\n");
      expect(read(harness.dir, "todo.txt")).toBe("buy milk\ncall mom\n");
      expect(read(harness.dir, "notes.txt")).toBe("my notes\n");
    });

    it("--include-unscoped without --files or --both is refused and keeps the conversation", async () => {
      const harness = createHarness(createWorkspace(kind), true);
      await agentShellWrite(harness);

      await harness.run("/rewind 1 --include-unscoped");

      expect(harness.out()).toContain("Command not run");
      expect(harness.history).toHaveLength(2);
      expect(read(harness.dir, "build.log")).toBe("built\n");
    });

    it("an agent write outside the workspace does not widen --files to the user's edits", async () => {
      const harness = createHarness(createWorkspace(kind), true);
      harness.store.beginTurn();
      await harness.store.ensureCheckpointForActiveTurn({ label: "write_file" });
      harness.store.trackManagedPath(path.join(tmpdir(), "outside-the-workspace.txt"));
      userEdits(harness.dir);

      await harness.run("/rewind 1 --files --yes");

      expect(read(harness.dir, "todo.txt")).toBe("buy milk\ncall mom\n");
      expect(read(harness.dir, "notes.txt")).toBe("my notes\n");
    });

    it("a second --files with nothing left to restore keeps the /redo backup", async () => {
      const harness = createHarness(createWorkspace(kind), true);
      await agentNativeWrite(harness);

      await harness.run("/rewind 1 --files");
      await harness.run("/rewind 1 --files");
      expect(harness.out()).toContain("No file changes to restore");
      expect(read(harness.dir, "palette.txt")).toBe("teal\n");

      await harness.run("/redo");
      expect(read(harness.dir, "palette.txt")).toBe("coral\n");
    });

    it("a new agent turn invalidates the rewind redo backup so /redo cannot clobber newer work", async () => {
      const harness = createHarness(createWorkspace(kind), true);
      await agentNativeWrite(harness);

      await harness.run("/rewind 1 --files");
      expect(read(harness.dir, "palette.txt")).toBe("teal\n");

      harness.store.beginTurn();
      writeFileSync(path.join(harness.dir, "palette.txt"), "navy\n");

      await harness.run("/redo");

      expect(read(harness.dir, "palette.txt")).toBe("navy\n");
      expect(harness.out()).toContain("Nothing to redo.");
    });

    it("with no confirmation prompt a file restore is refused (fail-closed) until --yes is given", async () => {
      const harness = createHarness(createWorkspace(kind), undefined);
      await agentNativeWrite(harness);

      await harness.run("/rewind 1 --both");

      expect(harness.history).toHaveLength(2);
      expect(read(harness.dir, "palette.txt")).toBe("coral\n");
      expect(harness.out()).toContain("Rewind not applied");
      expect(harness.out()).toContain("palette.txt");
      expect(harness.out()).toContain("/rewind 1 --both --yes");

      await harness.run("/rewind 1 --both --yes");

      expect(harness.history).toEqual([]);
      expect(read(harness.dir, "palette.txt")).toBe("teal\n");
    });

    it("--json does not skip the confirmation", async () => {
      const harness = createHarness(createWorkspace(kind), false);
      await agentNativeWrite(harness);

      await harness.run("/rewind 1 --files --json");

      expect(harness.confirms).toHaveLength(1);
      expect(read(harness.dir, "palette.txt")).toBe("coral\n");
      expect(JSON.parse(harness.out().trim())).toMatchObject({
        rewind: { status: "cancelled", filesUntouched: true },
      });
    });

    it("bare /rewind 1 --dry-run previews a conversation-only rewind, matching bare /rewind 1", async () => {
      const harness = createHarness(createWorkspace(kind), true);
      await agentNativeWrite(harness);

      await harness.run("/rewind 1 --dry-run");

      expect(harness.out()).toContain("mode: conversation");
      expect(harness.out()).not.toContain("palette.txt");
    });

    it("/redo refuses, and changes nothing, when files changed after the rewind", async () => {
      const harness = createHarness(createWorkspace(kind), true);
      await agentShellWrite(harness);

      await harness.run("/rewind 1 --files --include-unscoped");
      expect(existsSync(path.join(harness.dir, "build.log"))).toBe(false);

      userEdits(harness.dir);
      await harness.run("/redo");

      expect(harness.out()).toContain("could not redo");
      expect(harness.out()).toContain("files changed since /rewind");
      expect(existsSync(path.join(harness.dir, "build.log"))).toBe(false);
      expect(read(harness.dir, "todo.txt")).toBe("buy milk\ncall mom\n");
      expect(read(harness.dir, "notes.txt")).toBe("my notes\n");
    });
  },
);

describe("rewind after a named write and a write no checkpoint holds", () => {
  const unheldPaths = [
    ["a file untracked before the session", "draft.txt"],
    ["a file outside the workspace", path.join(tmpdir(), "outside-the-workspace.txt")],
  ] as const;

  it.each(
    unheldPaths.flatMap(([label, unheld]) => (["--files", "--both"] as const).map((mode) => [label, mode, unheld] as const)),
  )("%s: %s restores the named file and keeps the user's edit, in a repository with a tracked symlink", async (_label, mode, unheld) => {
    const dir = createWorkspace("git");
    symlinkSync("todo.txt", path.join(dir, "link.txt"));
    execFileSync("git", ["add", "link.txt"], { cwd: dir });
    execFileSync("git", ["commit", "-q", "-m", "link"], { cwd: dir });
    writeFileSync(path.join(dir, "draft.txt"), "my draft\n");

    const harness = createHarness(dir, undefined);
    const middleware = createRewindCheckpointMiddleware({ store: harness.store, tools: [] });
    const context = { agent: { id: "chat" } } as never;
    await middleware.beforeAgent?.({ agentId: "chat" } as never);
    await middleware.beforeTool?.({ id: "call-1", name: "edit_file", arguments: { path: "palette.txt" } }, context);
    writeFileSync(path.join(dir, "palette.txt"), "coral\n");
    await middleware.beforeTool?.({ id: "call-2", name: "edit_file", arguments: { path: unheld } }, context);
    userEdits(dir);

    await harness.run(`/rewind 1 ${mode} --yes`);

    expect(harness.out()).not.toContain("Rewind aborted");
    expect(read(dir, "palette.txt")).toBe("teal\n");
    expect(read(dir, "todo.txt")).toBe("buy milk\ncall mom\n");
    expect(read(dir, "notes.txt")).toBe("my notes\n");
    expect(read(dir, "draft.txt")).toBe("my draft\n");
    expect(harness.history).toHaveLength(mode === "--both" ? 0 : 2);
  });
});

describe("calls that run together", () => {
  it.each<WorkspaceKind>(["git", "plain"])("share the checkpoint of their turn in a %s workspace, so none replaces it with files another call wrote", async (kind) => {
    const dir = createWorkspace(kind);
    const store = createRewindCheckpointStore({ workspaceRoot: dir });
    store.beginTurn();
    const first = store.ensureCheckpointForActiveTurn({ label: "first" });
    const second = store.ensureCheckpointForActiveTurn({ label: "second" });
    const kept = await first;
    writeFileSync(path.join(dir, "palette.txt"), "coral\n");
    expect((await second)?.id).toBe(kept?.id);
    expect(store.listCheckpoints().map((checkpoint) => checkpoint.id)).toEqual([kept?.id]);
  });
});
