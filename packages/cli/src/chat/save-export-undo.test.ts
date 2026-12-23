import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LocalSandbox } from "@omega/core";
import { createContextSlashCommands } from "./context-surface.js";
import { createEditHistorySlashCommands } from "./edit-history-surface.js";
import { createSessionLifecycleSlashCommands } from "./session-lifecycle-surface.js";
import { chatSandboxPolicy } from "./sandbox-policy.js";
import type { ChatCommandIo, ChatEditDelta } from "./types.js";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

function makeCaptureIo() {
  const chunks: string[] = [];
  const io: ChatCommandIo = {
    stdout: { write: (text: string) => { chunks.push(text); return true; } }
  };
  return { io, text: () => chunks.join(""), clear: () => { chunks.length = 0; } };
}

describe("/save and /export refuse silent overwrite and support /undo after --force", () => {
  it("refuses overwriting an existing file on /save, allows --force, and restores original bytes on /undo", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-save-undo-"));
    roots.push(root);
    const saveTarget = path.join(root, "scratch-save.md");
    await writeFile(saveTarget, "ORIGINAL SAVE NOTES\n", "utf8");

    const sandbox = new LocalSandbox(chatSandboxPolicy(root, { confineShell: "off" }));
    const cap = makeCaptureIo();
    const undoStack: ChatEditDelta[] = [];
    const redoStack: ChatEditDelta[] = [];
    const recordFileUndo = (delta: ChatEditDelta) => {
      undoStack.push(delta);
      redoStack.length = 0;
    };

    const ctxCmds = createContextSlashCommands({
      io: cap.io,
      json: false,
      sandbox,
      pinnedContexts: [],
      getSnapshot: () => ({} as never),
      getLatestAssistantMessage: () => "NEW ASSISTANT REPLY",
      recordFileUndo
    });
    const editCmds = createEditHistorySlashCommands({
      workspaceRoot: root,
      io: cap.io,
      json: false,
      sandbox,
      undoStack,
      redoStack
    });
    const saveCmd = ctxCmds.find((c) => c.name === "/save")!;
    const undoCmd = editCmds.find((c) => c.name === "/undo")!;
    const redoCmd = editCmds.find((c) => c.name === "/redo")!;

    await saveCmd.run("/save scratch-save.md", undefined as never);
    expect(cap.text()).toContain("--force");
    expect(await readFile(saveTarget, "utf8")).toBe("ORIGINAL SAVE NOTES\n");

    cap.clear();
    await saveCmd.run("/save brand-new.md", undefined as never);
    expect(await readFile(path.join(root, "brand-new.md"), "utf8")).toBe("NEW ASSISTANT REPLY");

    cap.clear();
    await saveCmd.run("/save scratch-save.md --json --force", undefined as never);
    const jsonReceipt = JSON.parse(cap.text().trim()) as { save: { ok: boolean; replaced?: boolean; undoAvailable?: boolean } };
    expect(jsonReceipt.save.ok).toBe(true);
    expect(jsonReceipt.save.replaced).toBe(true);
    expect(jsonReceipt.save.undoAvailable).toBe(true);
    expect(await readFile(saveTarget, "utf8")).toBe("NEW ASSISTANT REPLY");

    cap.clear();
    await undoCmd.run("/undo", undefined as never);
    expect(await readFile(saveTarget, "utf8")).toBe("ORIGINAL SAVE NOTES\n");
    await redoCmd.run("/redo", undefined as never);
    expect(await readFile(saveTarget, "utf8")).toBe("NEW ASSISTANT REPLY");
  });

  it("refuses overwriting an existing file on /export (naming --force), allows --force, and restores original bytes on /undo", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-export-undo-"));
    roots.push(root);
    const exportTarget = path.join(root, "scratch-export.md");
    await writeFile(exportTarget, "ORIGINAL EXPORT NOTES\n", "utf8");

    const sandbox = new LocalSandbox(chatSandboxPolicy(root, { confineShell: "off" }));
    const cap = makeCaptureIo();
    const undoStack: ChatEditDelta[] = [];
    const redoStack: ChatEditDelta[] = [];
    const recordFileUndo = (delta: ChatEditDelta) => {
      undoStack.push(delta);
      redoStack.length = 0;
    };

    const lifecycleCmds = createSessionLifecycleSlashCommands({
      io: cap.io,
      json: false,
      sessionStore: { list: async () => [], get: async () => undefined, put: async () => {}, delete: async () => {} } as never,
      agent: { id: "chat", name: "chat", instructions: "", model: "echo" } as never,
      sessionId: "sess-1",
      projectId: "proj-1",
      workspaceRoot: root,
      sessionRecordId: "sess-1",
      history: [
        { role: "user", content: "hello" },
        { role: "assistant", content: "echo: hello" }
      ],
      recordFileUndo,
      afterArchive: async () => {},
      afterDelete: async () => {},
      afterResume: async () => {}
    });
    const editCmds = createEditHistorySlashCommands({
      workspaceRoot: root,
      io: cap.io,
      json: false,
      sandbox,
      undoStack,
      redoStack
    });
    const exportCmd = lifecycleCmds.find((c) => c.name === "/export")!;
    const undoCmd = editCmds.find((c) => c.name === "/undo")!;
    const redoCmd = editCmds.find((c) => c.name === "/redo")!;

    await exportCmd.run("/export scratch-export.md", undefined as never);
    expect(cap.text()).toContain("EEXIST");
    expect(cap.text()).toContain("--force");
    expect(await readFile(exportTarget, "utf8")).toBe("ORIGINAL EXPORT NOTES\n");

    cap.clear();
    await exportCmd.run("/export brand-new-export.md", undefined as never);
    expect(await readFile(path.join(root, "brand-new-export.md"), "utf8")).toContain("echo: hello");

    cap.clear();
    await exportCmd.run("/export scratch-export.md --force", undefined as never);
    const exportedContent = await readFile(exportTarget, "utf8");
    expect(exportedContent).toContain("echo: hello");

    await undoCmd.run("/undo", undefined as never);
    expect(await readFile(exportTarget, "utf8")).toBe("ORIGINAL EXPORT NOTES\n");
    await redoCmd.run("/redo", undefined as never);
    expect(await readFile(exportTarget, "utf8")).toBe(exportedContent);
  });
});
