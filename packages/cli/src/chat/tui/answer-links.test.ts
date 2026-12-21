import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { answerLinks, openAnswerLink } from "./answer-links.js";

const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(name: string): string {
  const root = mkdtempSync(path.join(tmpdir(), `omega-${name}-`));
  tempRoots.push(root);
  return root;
}

describe("answer links", () => {
  it("keeps line and column references and resolves the main workspace before a lane", () => {
    const workspace = tempRoot("links-main");
    const lane = tempRoot("links-lane");
    writeFileSync(path.join(workspace, "src.ts"), "main", "utf8");
    writeFileSync(path.join(lane, "src.ts"), "lane", "utf8");
    writeFileSync(path.join(lane, "only-lane.ts"), "lane", "utf8");

    const [link] = answerLinks("Inspect src.ts:42:7", workspace, [lane]);

    expect(link).toMatchObject({
      label: "src.ts:42:7",
      filePath: path.join(workspace, "src.ts"),
      line: 42,
      column: 7,
    });
    expect(answerLinks("Inspect only-lane.ts:8", workspace, [lane])[0]).toMatchObject({
      filePath: path.join(lane, "only-lane.ts"),
      line: 8,
    });
  });

  const link = {
    label: "src/app.ts:42:7",
    href: "file:///repo/src/app.ts",
    filePath: "/repo/src/app.ts",
    line: 42,
    column: 7,
  };

  it("starts VS Code detached with its line-and-column location and never waits for the window", async () => {
    const spawn = vi.fn(() => ({ status: 0 }));
    const spawnDetached = vi.fn(async () => ({ ok: true as const }));

    expect(
      await openAnswerLink(link, { editorCommand: "code --wait -g", spawn, spawnDetached }),
    ).toMatchObject({
      ok: true,
      command: "code",
      args: ["-g", "/repo/src/app.ts:42:7"],
    });
    expect(spawnDetached).toHaveBeenCalledWith("code", ["-g", "/repo/src/app.ts:42:7"]);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("runs a terminal editor only inside the TUI's terminal hand-over, and not while a turn runs", async () => {
    const spawn = vi.fn(() => ({ status: 0 }));
    const order: string[] = [];
    const suspendTerminal = vi.fn((run: () => { status?: number | null }) => {
      order.push("suspend");
      const result = run();
      order.push("resume");
      return result;
    });
    expect(
      await openAnswerLink(link, { editorCommand: "vim", spawn, suspendTerminal }),
    ).toMatchObject({
      ok: true,
      command: "vim",
      args: ["+42", "/repo/src/app.ts"],
    });
    expect(order).toEqual(["suspend", "resume"]);
    expect(spawn).toHaveBeenCalledWith("vim", ["+42", "/repo/src/app.ts"]);

    spawn.mockClear();
    const busy = await openAnswerLink(link, {
      editorCommand: "nvim",
      spawn,
      suspendTerminal: () => undefined,
    });
    expect(busy).toMatchObject({ ok: false });
    expect(busy.ok ? "" : busy.reason).toContain("only while Omega is idle");
    expect(spawn).not.toHaveBeenCalled();

    const noTerminal = await openAnswerLink(link, { editorCommand: "vim", spawn });
    expect(noTerminal).toMatchObject({ ok: false });
    expect(spawn).not.toHaveBeenCalled();
  });

  it("does not send a web URL to an editor", async () => {
    const spawn = vi.fn(() => ({ status: 0 }));
    expect(await openAnswerLink({ label: "docs", href: "https://example.com" }, { spawn })).toEqual(
      {
        ok: false,
        reason: "only workspace file references can be opened in an editor",
      },
    );
    expect(spawn).not.toHaveBeenCalled();
  });
});
