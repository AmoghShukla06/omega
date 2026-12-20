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
  it("keeps line and column references and resolves a lane before the main workspace", () => {
    const workspace = tempRoot("links-main");
    const lane = tempRoot("links-lane");
    writeFileSync(path.join(workspace, "src.ts"), "main", "utf8");
    writeFileSync(path.join(workspace, "only-main.ts"), "main", "utf8");
    writeFileSync(path.join(lane, "src.ts"), "lane", "utf8");

    const [link] = answerLinks("Inspect src.ts:42:7", workspace, [lane]);

    expect(link).toMatchObject({
      label: "src.ts:42:7",
      filePath: path.join(lane, "src.ts"),
      line: 42,
      column: 7,
    });
    expect(answerLinks("Inspect only-main.ts:8", workspace, [lane])[0]).toMatchObject({
      filePath: path.join(workspace, "only-main.ts"),
      line: 8,
    });
  });

  it("opens a local reference with VS Code's line-and-column location", () => {
    const spawn = vi.fn(() => ({ status: 0 }));
    const link = {
      label: "src/app.ts:42:7",
      href: "file:///repo/src/app.ts",
      filePath: "/repo/src/app.ts",
      line: 42,
      column: 7,
    };

    expect(openAnswerLink(link, { editorCommand: "code -g", spawn })).toMatchObject({
      ok: true,
      command: "code",
      args: ["-g", "/repo/src/app.ts:42:7"],
    });
    expect(spawn).toHaveBeenCalledWith("code", ["-g", "/repo/src/app.ts:42:7"]);
  });

  it("does not send a web URL to an editor", () => {
    const spawn = vi.fn(() => ({ status: 0 }));
    expect(openAnswerLink({ label: "docs", href: "https://example.com" }, { spawn })).toEqual({
      ok: false,
      reason: "only workspace file references can be opened in an editor",
    });
    expect(spawn).not.toHaveBeenCalled();
  });
});
