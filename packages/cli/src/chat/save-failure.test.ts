import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { memoryWriteFailureReason, saveFailureReason } from "./save-failure.js";
import {
  cleanSessionSaveFixtures,
  openWindow,
  printed,
  runLineChat,
  ScriptedModel,
  sessionWorkspace,
} from "./session-save-fixture.test-helper.js";

afterEach(cleanSessionSaveFixtures);

/** A folder where `.omega` cannot be created. A file in its place fails for every user, root included. */
function unwritableWorkspace(): string {
  const workspace = sessionWorkspace();
  writeFileSync(path.join(workspace, ".omega"), "not a folder");
  return workspace;
}

describe("a folder the chat cannot save in", () => {
  it("names the cause, the code and the path", () => {
    expect(
      saveFailureReason(Object.assign(new Error("x"), { code: "EACCES", path: "/work/.omega" })),
    ).toBe("permission denied (EACCES) at /work/.omega");
    expect(saveFailureReason("EROFS: read-only file system, mkdir '/work/.omega'")).toBe(
      "read-only file system (EROFS) at /work/.omega",
    );
    expect(saveFailureReason(new Error("boom"))).toBe("write failed");
    expect(saveFailureReason(Object.assign(new Error("x"), { code: "MEMORY_SCOPE" }))).toBe(
      "write failed",
    );
    const events = (error: string) => [{ data: { scope: "session", error } }];
    expect(memoryWriteFailureReason(events("Timed out acquiring memory lock"))).toBe(
      "the project is busy",
    );
    expect(
      memoryWriteFailureReason(
        events("EACCES: permission denied, mkdir '/work/.omega/x.lock.stage'"),
      ),
    ).toBe("permission denied (EACCES) at /work/.omega/x.lock.stage");
  });

  it("line mode says before the first turn that nothing will be saved, where and how to fix it", async () => {
    const workspace = unwritableWorkspace();
    const { out } = await runLineChat(workspace, new ScriptedModel(() => "hello"), ["hi", "/exit"]);
    const beforeReply = out.slice(0, out.indexOf("hello"));
    expect(beforeReply).toContain("This chat will not be saved and cannot be resumed:");
    expect(beforeReply).toContain(path.join(workspace, ".omega"));
    expect(beforeReply).toContain("--session-store <file>");
    expect(out).not.toContain("resume later with /resume");
    expect(out).toMatch(/not saved to session transcript: [^\n]+\(E[A-Z]+\) at /u);
    expect(out).toMatch(
      /session not saved — [^\n]+\(E[A-Z]+\) at [^\n]+, so there is nothing to resume/u,
    );
    expect(out).not.toContain("session saved");
  });

  it("--json --events reports it on the event stream before the run ends", async () => {
    const { out } = await runLineChat(
      unwritableWorkspace(),
      new ScriptedModel(() => "hello"),
      ["hi"],
      ["--json", "--events"],
    );
    const events = out
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { type: string; code?: string; message?: string });
    const warnings = events.filter((event) => event.type === "run.warning");
    expect(warnings).toEqual([
      expect.objectContaining({
        code: "session_not_saved",
        message: expect.stringContaining("--session-store"),
      }),
    ]);
    expect(events.at(-1)?.type).toBe("run.finished");
  });

  it("--events stays free of warnings when the session is saved", async () => {
    const { out } = await runLineChat(
      sessionWorkspace(),
      new ScriptedModel(() => "hello"),
      ["hi"],
      ["--json", "--events"],
    );
    expect(out).toContain("run.finished");
    expect(out).not.toContain("run.warning");
  });

  it("--continue says the saved sessions could not be opened, not that there are none", async () => {
    const { out } = await runLineChat(
      unwritableWorkspace(),
      new ScriptedModel(() => "hello"),
      ["hi"],
      ["--continue"],
    );
    expect(out).toMatch(/saved sessions in this project could not be opened \([^\n]+\(E[A-Z]+\)/u);
    expect(out).not.toContain("no saved sessions in this project yet");
  });

  it("the full-screen chat says it at launch", async () => {
    const window = await openWindow(unwritableWorkspace(), new ScriptedModel(() => "hello"));
    expect(printed(window.seen)).toContain("This chat will not be saved and cannot be resumed:");
  });

  it.skipIf(process.getuid?.() === 0)(
    "a read-only folder reads as a permission problem",
    async () => {
      const workspace = path.join(sessionWorkspace(), "locked");
      mkdirSync(workspace);
      chmodSync(workspace, 0o555);
      try {
        const { out } = await runLineChat(workspace, new ScriptedModel(() => "hello"), [
          "hi",
          "/exit",
        ]);
        expect(out).toContain(`permission denied (EACCES) at ${path.join(workspace, ".omega")}`);
      } finally {
        chmodSync(workspace, 0o755);
      }
    },
  );
});
