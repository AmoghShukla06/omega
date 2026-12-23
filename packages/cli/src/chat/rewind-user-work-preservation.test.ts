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
import { InMemoryDurableRunStore, InMemoryMemoryStore, type Message, type ToolCall } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createEditHistorySlashCommands } from "./edit-history-surface.js";
import { createRewindCheckpointMiddleware, createRewindCheckpointStore, type RewindCheckpointStore } from "./rewind-checkpoints.js";
import { createRewindRedoHandler, createRewindSlashCommand } from "./rewind-surface.js";
import type { ChatConfirmRequest, ChatEditDelta } from "./types.js";
import { chatCommand } from "../chat-command.js";
import { gitWorkspace, LaneMergeProvider } from "./background-merge.test-helper.js";
import { createLiveTuiController } from "./tui/live-controller.js";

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
  await harness.store.noteOutsideChanges?.();
  writeFileSync(path.join(harness.dir, "palette.txt"), "coral\n");
  await harness.store.acceptOwnChanges?.();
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

describe("a restore that would also remove a change from outside this chat says so", () => {
  const edit = (from: string, to: string, file = "faq.md") => ({ name: "edit_file", arguments: { path: file, oldString: from, newString: to } });

  type Call = Omit<ToolCall, "id">;

  /**
   * Each prompt's tool calls, one or several; `outside` runs while the n-th approval card is open, as a second window
   * would, and declines the call by returning false. A step that is a function runs between two turns.
   */
  async function chat(steps: readonly (string | ((file: string) => void))[], turns: readonly (Call | readonly Call[])[], outside: (file: string, card: number) => void | false) {
    const workspace = gitWorkspace({ "faq.md": "# FAQ\nOpen Settings.\n", "intro.md": "Welcome.\n" });
    tempDirs.push(workspace);
    const file = path.join(workspace, "faq.md");
    let turn = 0;
    let cards = 0;
    let output = "";
    const restores: ChatConfirmRequest[] = [];
    await chatCommand(["--model", "fixture", "--session", "rewind-outside"], {
      stdout: { write: (value) => { output += value; return true; } },
      isTty: false,
      provider: new LaneMergeProvider({ lane: () => {}, other: () => [turns[turn++] ?? []].flat() }),
      workspace,
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore(),
      stdin: (async function* () {
        for (const step of steps) {
          if (typeof step === "string") yield step;
          else step(file);
        }
        yield "/exit";
      })(),
      confirm: async (request) => {
        if (request.factor === "rewind_file_restore") restores.push(request);
        else return outside(file, cards++) !== false;
        return true;
      }
    });
    return { text: readFileSync(file, "utf8"), output, restores };
  }

  it("names the file in the dry run, on the approval card and in the receipt", async () => {
    const { text, output, restores } = await chat(
      ["rename it", "/rewind 1 --both --dry-run", "/rewind 1 --both"],
      [edit("Settings", "Preferences")],
      (file) => appendFileSync(file, "Is there a free plan?\n")
    );
    expect(text).toBe("# FAQ\nOpen Settings.\n");
    expect(output).toContain("This also removes changes that this chat did not make (another window or an editor): faq.md");
    expect(restores[0]?.detail).toMatch(/^This also removes changes that this chat did not make \(another window or an editor\): faq\.md\n/);
    expect(output).toContain("This also removed changes that this chat did not make (another window or an editor): faq.md. /redo brings them back.");
  }, 60_000);

  it("names a file that was changed from outside before this chat first wrote it", async () => {
    const { text, output, restores } = await chat(
      ["one", (file) => appendFileSync(file, "MY LINE\n"), "two", "/rewind 2 --both --dry-run", "/rewind 2 --both"],
      [edit("Welcome", "Hello", "intro.md"), edit("Settings", "Preferences")],
      () => {}
    );
    expect(text).toBe("# FAQ\nOpen Settings.\n");
    expect(output).toContain("This also removes changes that this chat did not make (another window or an editor): faq.md");
    expect(restores[0]?.detail).toMatch(/^This also removes changes that this chat did not make \(another window or an editor\): faq\.md\n/);
    expect(output).toContain("This also removed changes that this chat did not make (another window or an editor): faq.md. /redo brings them back.");
  }, 60_000);

  const NAMED = "changes that this chat did not make (another window or an editor): faq.md";
  const shell = { name: "shell", arguments: { command: "echo hi > build.log" } };

  it("names a change made during a turn that ran no shell command, when an earlier turn ran one", async () => {
    const { text, output, restores } = await chat(
      ["build", "greet and rename", "/rewind 1 --both --dry-run", "/rewind 1 --both"],
      [shell, [edit("Welcome", "Hello", "intro.md"), edit("Settings", "Preferences")]],
      (file, card) => { if (card === 1) appendFileSync(file, "MY LINE\n"); }
    );
    expect(text).toBe("# FAQ\nOpen Settings.\n");
    expect(output).toContain(`This also removes ${NAMED}`);
    expect(restores[0]?.detail).toContain(`This also removes ${NAMED}`);
    expect(output).toContain(`This also removed ${NAMED}. /redo brings them back.`);
  }, 60_000);

  it.each([
    ["", []],
    [" after a shell command", [shell]],
  ])("names a change made after a declined edit of the file%s", async (_name, before) => {
    const { text, output } = await chat(
      [...before.map(() => "build"), "rename it", (file) => appendFileSync(file, "MY LINE\n"), "do rename it", "/rewind 2 --both"],
      [...before, edit("Settings", "Preferences"), edit("Settings", "Preferences")],
      (_file, card) => card === before.length ? false : undefined
    );
    expect(text).toBe("# FAQ\nOpen Settings.\n");
    expect(output).toContain(`This also removed ${NAMED}. /redo brings them back.`);
  }, 60_000);

  it.each([
    ["brings the removed change back", false],
    ["is refused when the file changed since, and says so", true],
  ])("full-screen chat: /redo after the restore %s", async (_name, changedSince) => {
    const workspace = gitWorkspace({ "faq.md": "# FAQ\nOpen Settings.\n" });
    tempDirs.push(workspace);
    const file = path.join(workspace, "faq.md");
    const messages: string[] = [];
    let busy: boolean | undefined;
    const controller = createLiveTuiController({
      io: { provider: new LaneMergeProvider({ lane: () => {}, other: () => [edit("Settings", "Preferences")] }), memory: new InMemoryMemoryStore(), workspace },
      args: ["--model", "fixture", "--no-society-auto", "--lean"],
      workspaceRoot: workspace
    });
    const idleWith = (text: string): Promise<void> => vi.waitFor(() => {
      expect(messages.some((message) => message.includes(text))).toBe(true);
      expect(busy).toBe(false);
    }, { timeout: 15_000 });
    try {
      await controller.start({
        onMessage: (message) => { messages.push(message.text); },
        onStreamDelta: () => {},
        onStreamEnd: () => {},
        onTool: () => {},
        onThinking: () => {},
        onStatus: (status) => { busy = status.busy ?? busy; },
        onApproval: (request) => {
          // Another window adds a line while this chat's edit card is open.
          if (!readFileSync(file, "utf8").includes("MY LINE")) appendFileSync(file, "MY LINE\n");
          controller.resolveApproval(request.id, "once");
        },
        onModelOptions: () => {},
        onSocietyTree: () => {},
        onExit: () => {}
      });
      controller.setWorkflowMode?.("direct");
      controller.submit("rename it");
      await vi.waitFor(() => {
        expect(readFileSync(file, "utf8")).toBe("# FAQ\nOpen Preferences.\nMY LINE\n");
        expect(busy).toBe(false);
      }, { timeout: 15_000 });
      controller.dispatchSlash!("/rewind 1 --both");
      await idleWith(`This also removed ${NAMED}. /redo brings them back.`);
      expect(readFileSync(file, "utf8")).toBe("# FAQ\nOpen Settings.\n");
      if (changedSince) appendFileSync(file, "LATER\n");
      controller.redoEdits!();
      if (changedSince) {
        await idleWith("files changed since /rewind (faq.md)");
        expect(readFileSync(file, "utf8")).toBe("# FAQ\nOpen Settings.\nLATER\n");
        return;
      }
      await idleWith("put back faq.md as before /rewind");
      expect(readFileSync(file, "utf8")).toBe("# FAQ\nOpen Preferences.\nMY LINE\n");
      controller.redoEdits!();
      await idleWith("nothing to redo");
    } finally {
      await controller.shutdown?.();
    }
  }, 60_000);

  describe.each<WorkspaceKind>(["plain", "git"])("across several checkpoints (%s workspace)", (kind) => {
    const MINE = "this chat did not make (another window or an editor): todo.txt";
    /** One turn that writes with a file tool, or with a shell command, whose files are not known. */
    async function turn(harness: Harness, tool: "file" | "shell", file: string, content: string): Promise<void> {
      harness.store.beginTurn();
      await harness.store.noteOutsideChanges?.();
      await harness.store.ensureCheckpointForActiveTurn({ label: tool });
      if (tool === "file") harness.store.trackManagedPath(file);
      else harness.store.noteUntrackedMutation?.();
      await harness.store.noteOutsideChanges?.();
      writeFileSync(path.join(harness.dir, file), content);
      await harness.store.acceptOwnChanges?.();
    }
    const userEdit = (harness: Harness) => appendFileSync(path.join(harness.dir, "todo.txt"), "mine\n");
    async function preview(harness: Harness, turns: number, flags = ""): Promise<string> {
      const before = harness.out().length;
      await harness.run(`/rewind ${turns} --files --dry-run${flags}`);
      return harness.out().slice(before);
    }

    it("still tells the change apart when an earlier turn ran a shell command", async () => {
      const harness = createHarness(createWorkspace(kind), true);
      await turn(harness, "shell", "build.log", "built\n");
      await turn(harness, "file", "palette.txt", "coral\n");
      userEdit(harness);
      await turn(harness, "file", "todo.txt", "buy bread\nmine\n");
      expect(await preview(harness, 1)).not.toContain("this chat did not make");
      expect(await preview(harness, 2)).toContain(MINE);
      expect(await preview(harness, 3)).toContain(MINE);
    });

    it("names a change made before this chat first wrote the file in the same turn", async () => {
      for (const same of [false, true]) {
        const harness = createHarness(createWorkspace(kind), true);
        await turn(harness, "shell", "build.log", "built\n");
        await turn(harness, same ? "shell" : "file", "palette.txt", "coral\n");
        userEdit(harness);
        harness.store.trackManagedPath("todo.txt");
        await harness.store.noteOutsideChanges?.();
        writeFileSync(path.join(harness.dir, "todo.txt"), "buy bread\nmine\n");
        await harness.store.acceptOwnChanges?.();
        // A shell command in this same turn may have made the change, so then it is not named.
        expect((await preview(harness, 1)).includes(MINE)).toBe(!same);
      }
    });

    it("names a changed file this chat never wrote, when the restore puts that back too", async () => {
      const harness = createHarness(createWorkspace(kind), true);
      await turn(harness, "shell", "build.log", "built\n");
      await turn(harness, "file", "palette.txt", "coral\n");
      userEdit(harness);
      expect(await preview(harness, 1)).not.toContain("this chat did not make");
      expect(await preview(harness, 1, " --include-unscoped")).toContain(MINE);
      await turn(harness, "file", "palette.txt", "navy\n");
      expect(await preview(harness, 1, " --include-unscoped")).not.toContain("this chat did not make");
      expect(await preview(harness, 2, " --include-unscoped")).toContain(MINE);
    });

    it("does not blame another window for what this chat's shell command wrote", async () => {
      const harness = createHarness(createWorkspace(kind), true);
      await turn(harness, "shell", "todo.txt", "from the shell\n");
      await turn(harness, "file", "todo.txt", "from the file tool\n");
      expect(await preview(harness, 2)).not.toContain("this chat did not make");
    });

    it("nor when the conversation was rewound past that command", async () => {
      const harness = createHarness(createWorkspace(kind), true);
      await turn(harness, "file", "palette.txt", "coral\n");
      await turn(harness, "shell", "todo.txt", "from the shell\n");
      harness.store.dropRecentTurns(1);
      await turn(harness, "file", "todo.txt", "from the file tool\n");
      expect(await preview(harness, 2)).not.toContain("this chat did not make");
    });

    it("nor for what an earlier rewind put back", async () => {
      const harness = createHarness(createWorkspace(kind), true);
      await turn(harness, "shell", "todo.txt", "from the shell\n");
      await turn(harness, "file", "palette.txt", "coral\n");
      await harness.run("/rewind 2 --files --include-unscoped");
      expect(read(harness.dir, "todo.txt")).toBe("buy milk\n");
      await turn(harness, "file", "todo.txt", "from the file tool\n");
      expect(await preview(harness, 2)).not.toContain("this chat did not make");

      const other = createHarness(createWorkspace(kind), true);
      await turn(other, "file", "palette.txt", "coral\n");
      userEdit(other);
      await turn(other, "file", "todo.txt", "buy bread\nmine\n");
      await other.run("/rewind 2 --files");
      expect(other.out()).toContain("/redo brings them back");
      await turn(other, "file", "todo.txt", "buy eggs\n");
      expect(await preview(other, 1)).not.toContain("this chat did not make");
    });
  });

  it("still names a change made after a restore that left the other files alone", async () => {
    const harness = createHarness(createWorkspace("git"), true);
    const step = async (tool: "file" | "shell", file: string, content: string): Promise<void> => {
      harness.store.beginTurn();
      await harness.store.noteOutsideChanges?.();
      await harness.store.ensureCheckpointForActiveTurn({ label: tool });
      if (tool === "file") harness.store.trackManagedPath(file);
      else harness.store.noteUntrackedMutation?.();
      writeFileSync(path.join(harness.dir, file), content);
      await harness.store.acceptOwnChanges?.();
    };
    await step("shell", "build.log", "built\n");
    await step("file", "palette.txt", "coral\n");
    await harness.run("/rewind 1 --files");
    expect(read(harness.dir, "palette.txt")).toBe("teal\n");
    appendFileSync(path.join(harness.dir, "todo.txt"), "mine\n");
    await step("file", "todo.txt", "buy bread\nmine\n");
    await harness.run("/rewind 2 --files --dry-run");
    expect(harness.out()).toContain("this chat did not make (another window or an editor): todo.txt");
  });

  it("sees a change made after this chat's last edit", async () => {
    const workspace = createWorkspace("git");
    const harness = createHarness(workspace, true);
    await agentNativeWrite(harness);
    appendFileSync(path.join(workspace, "palette.txt"), "mine\n");
    await harness.run("/rewind 1 --files --dry-run");
    expect(harness.out()).toContain("this chat did not make (another window or an editor): palette.txt");
  });

  it("says nothing when only this chat changed the file, or when the checkpoint already holds the other change", async () => {
    const own = await chat(["one", "two", "/rewind 2 --both"], [edit("Settings", "Preferences"), edit("Open", "See")], () => {});
    expect(own.restores).toHaveLength(1);
    expect(own.output).not.toContain("this chat did not make");

    const earlier = await chat(
      ["one", "two", "/rewind 1 --both"],
      [edit("Settings", "Preferences"), edit("Open", "See")],
      (file, made) => { if (made === 0) appendFileSync(file, "Is there a free plan?\n"); }
    );
    expect(earlier.text).toContain("Is there a free plan?");
    expect(earlier.output).not.toContain("this chat did not make");
  }, 60_000);
});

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
