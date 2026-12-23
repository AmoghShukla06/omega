import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createEditHistorySlashCommands } from "./edit-history-surface.js";
import type { ChatEditDelta } from "./types.js";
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

/** A workspace whose files are as Omega left them. The sandboxes below write nothing to it. */
const root = mkdtempSync(path.join(tmpdir(), "omega-edit-history-"));
for (const [name, text] of [["src/example.ts", "after"], ["owned-fixture.txt", "after"]] as const) {
  mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
  writeFileSync(path.join(root, name), text);
}
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("edit history surface", () => {
  it("threads workflow cockpit evidence through undo and redo receipts", async () => {
    const out = capture();
    const writes: Array<{ readonly path: string; readonly content: string }> = [];
    const deletes: string[] = [];
    const undoStack: ChatEditDelta[] = [
      { path: "src/example.ts", before: "before", after: "after" }
    ];
    const redoStack: ChatEditDelta[] = [];
    const commands = createEditHistorySlashCommands({
      workspaceRoot: root,
      io: { stdout: out.stdout },
      json: false,
      sandbox: {
        writeFile: async (path, content) => { writes.push({ path, content }); },
        deleteFile: async (path) => { deletes.push(path); }
      },
      undoStack,
      redoStack,
      getLastWorkflowReceipt: editWorkflowReceipt
    });

    await commands.find((command) => command.name === "/undo")?.run("/undo --json", undefined as never);
    await commands.find((command) => command.name === "/redo")?.run("/redo --json", undefined as never);

    const lines = out.text().split("\n").filter((line) => line.startsWith("{"));
    const undo = JSON.parse(lines[0]!) as {
      undo: {
        path: string;
        action: string;
        workflow: { summary: string; blocker?: string; last: { available: boolean } };
      };
    };
    expect(undo.undo).toMatchObject({
      path: "src/example.ts",
      action: "restored",
      workflow: {
        summary: "needs setup: next action Inspect /undo --json and /redo --json before claiming edit recovery readiness.",
        blocker: "needs setup: next action Inspect /undo --json and /redo --json before claiming edit recovery readiness.",
        last: { available: true }
      }
    });
    const redo = JSON.parse(lines[1]!) as {
      redo: {
        path: string;
        action: string;
        workflow: { summary: string; blocker?: string; last: { available: boolean } };
      };
    };
    expect(redo.redo).toMatchObject({
      path: "src/example.ts",
      action: "reapplied",
      workflow: {
        summary: "needs setup: next action Inspect /undo --json and /redo --json before claiming edit recovery readiness.",
        blocker: "needs setup: next action Inspect /undo --json and /redo --json before claiming edit recovery readiness.",
        last: { available: true }
      }
    });
    expect(writes).toEqual([
      { path: "src/example.ts", content: "before" },
      { path: "src/example.ts", content: "after" }
    ]);
    expect(deletes).toEqual([]);
  });

  it("emits a protocol receipt (not a bare {undo:nothing}) when there is nothing to undo", async () => {
    const out = capture();
    const [undo] = createEditHistorySlashCommands({
      workspaceRoot: root,
      io: { stdout: out.stdout },
      json: true,
      sandbox: {
        writeFile: async () => undefined,
        deleteFile: async () => undefined
      },
      undoStack: [],
      redoStack: []
      // no getLastWorkflowReceipt → workflow-undefined branch
    });

    await undo?.run("/undo --json", undefined as never);

    const receipt = JSON.parse(out.text().trim()) as {
      protocol: string;
      command: string;
      status: string;
      undo: string;
      next: { help: string };
    };
    expect(receipt.protocol).toBe("omega-chat-edit-history/v0");
    expect(receipt.command).toBe("undo");
    expect(receipt.status).toBe("nothing");
    expect(receipt.undo).toBe("nothing"); // back-compat key retained
    expect(receipt.next.help).toBe("/help undo");
  });

  it("threads workflow cockpit evidence through empty undo human output", async () => {
    const out = capture();
    const [undo] = createEditHistorySlashCommands({
      workspaceRoot: root,
      io: { stdout: out.stdout },
      json: false,
      sandbox: {
        writeFile: async () => undefined,
        deleteFile: async () => undefined
      },
      undoStack: [],
      redoStack: [],
      getLastWorkflowReceipt: editWorkflowReceipt
    });

    await undo?.run("/undo", undefined as never);

    expect(out.text()).toContain("Nothing to undo");
    expect(out.text()).toContain("Workflow: needs setup: next action Inspect /undo --json and /redo --json before claiming edit recovery readiness.");
    expect(out.text()).toContain("inspect=/route last --json");
    expect(out.text()).toContain("control=/route elastic|auto|direct|organism|society");
  });
});

describe("line-mode empty edit-history guidance", () => {
  it.each([
    ["undo", false], ["redo", false], ["undo", true], ["redo", true]
  ] as const)("gives ordered %s recovery steps with workflow=%s without applying an edit", async (command, workflow) => {
    const out = capture();
    const otherEntry: ChatEditDelta = { path: "untouched.txt", before: "before", after: "after" };
    const undoStack = command === "redo" ? [otherEntry] : [];
    const redoStack = command === "undo" ? [otherEntry] : [];
    const mutations: string[] = [];
    const commands = createEditHistorySlashCommands({
      workspaceRoot: root,
      io: { stdout: out.stdout }, json: false, undoStack, redoStack,
      sandbox: {
        writeFile: async () => { mutations.push("write"); },
        deleteFile: async () => { mutations.push("delete"); }
      },
      ...(workflow ? { getLastWorkflowReceipt: editWorkflowReceipt } : {})
    });

    await commands.find((entry) => entry.name === `/${command}`)!.run(`/${command}`, undefined as never);

    const why = command === "undo" ? "Nothing to undo (no edits applied this session)." : "Nothing to redo.";
    expect(out.text()).toContain(`\n  ${why}\n`);
    expect(out.text()).toContain(command === "undo"
      ? "  next: /diff -> /redo -> Ask: make a file change -> /undo\n"
      : "  next: /diff -> /undo -> /redo\n");
    if (workflow) {
      expect(out.text()).toContain("Workflow: needs setup: next action Inspect /undo --json and /redo --json before claiming edit recovery readiness.");
      expect(out.text()).toContain("inspect=/route last --json");
      expect(out.text()).toContain("control=/route elastic|auto|direct|organism|society");
    } else {
      expect(out.text()).not.toContain("Workflow:");
    }
    expect(mutations).toEqual([]);
    expect(undoStack).toEqual(command === "redo" ? [otherEntry] : []);
    expect(redoStack).toEqual(command === "undo" ? [otherEntry] : []);
  });

  it.each([
    ["undo", false], ["redo", false], ["undo", true], ["redo", true]
  ] as const)("preserves the %s JSON receipt with workflow=%s", async (command, workflow) => {
    const out = capture();
    const commands = createEditHistorySlashCommands({
      workspaceRoot: root,
      io: { stdout: out.stdout }, json: false, undoStack: [], redoStack: [],
      sandbox: { writeFile: async () => { throw new Error("Unexpected write"); }, deleteFile: async () => { throw new Error("Unexpected delete"); } },
      ...(workflow ? { getLastWorkflowReceipt: editWorkflowReceipt } : {})
    });

    await commands.find((entry) => entry.name === `/${command}`)!.run(`/${command} --json`, undefined as never);

    const receipt = JSON.parse(out.text());
    if (workflow) {
      expect(Object.keys(receipt)).toEqual([command]);
      expect(Object.keys(receipt[command])).toEqual(["status", "workflow"]);
      expect(receipt[command]).toMatchObject({ status: "nothing", workflow: { last: { available: true } } });
    } else {
      expect(out.text()).toBe(`${JSON.stringify({ protocol: "omega-chat-edit-history/v0", command, status: "nothing", [command]: "nothing", next: { help: `/help ${command}` } })}\n`);
    }
    expect(out.text()).not.toContain("  next:");
  });

  it.each([
    ["undo", "before", false], ["undo", null, false], ["redo", "before", false],
    ["undo", "before", true], ["undo", null, true], ["redo", "before", true]
  ] as const)("preserves %s mutation and stack semantics before=%s failure=%s", async (command, before, fail) => {
    const out = capture();
    const entry: ChatEditDelta = { path: "owned-fixture.txt", before, after: "after" };
    const undoStack = command === "undo" ? [entry] : [];
    const redoStack = command === "redo" ? [entry] : [];
    const mutations: unknown[] = [];
    const commands = createEditHistorySlashCommands({
      workspaceRoot: root,
      io: { stdout: out.stdout }, json: false, undoStack, redoStack,
      sandbox: {
        writeFile: async (path, content) => { mutations.push({ path, content }); if (fail) throw new Error("fixture refusal"); },
        deleteFile: async (path) => { mutations.push({ path, deleted: true }); if (fail) throw new Error("fixture refusal"); }
      }
    });

    await commands.find((item) => item.name === `/${command}`)!.run(`/${command}`, undefined as never);

    expect(mutations).toEqual([command === "undo" && before === null
      ? { path: entry.path, deleted: true }
      : { path: entry.path, content: command === "undo" ? before : "after" }]);
    expect(undoStack).toEqual((command === "undo") === fail ? [entry] : []);
    expect(redoStack).toEqual((command === "redo") === fail ? [entry] : []);
    expect(out.text()).not.toContain("Nothing to");
    expect(out.text()).not.toContain("next:");
    if (fail) expect(out.text()).toContain(`could not ${command} owned-fixture.txt: fixture refusal`);
    else expect(out.text()).toContain(command === "undo" ? "undid edit" : "redid edit");
  });
});

function editWorkflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "edit recovery integration work",
      signalCount: 3,
      signals: ["undo", "redo", "edit recovery"],
      suggestedTool: "run_task_tree"
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status-edit-history",
        ok: false,
        fullCapabilityVisible: false,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        nextActions: ["Inspect /undo --json and /redo --json before claiming edit recovery readiness."]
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
