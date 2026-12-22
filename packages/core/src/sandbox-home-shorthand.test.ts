import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LocalSandbox, sandboxHomeShorthandRefusal } from "./sandbox.js";

describe("sandbox paths that start with ~", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const workspace = (): string => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "omega-tilde-"));
    dirs.push(dir);
    return dir;
  };

  it("refuses a ~/ path instead of writing into a folder named ~ in the workspace", async () => {
    const root = workspace();
    const sandbox = new LocalSandbox(root);
    await expect(sandbox.writeFile("~/probe.txt", "x")).rejects.toThrow(
      /"~" is not expanded: ~\/probe\.txt/,
    );
    expect(existsSync(path.join(root, "~"))).toBe(false);
    await expect(sandbox.readFile("~/probe.txt")).rejects.toThrow(/"~" is not expanded/);
    await expect(sandbox.readFileBytes("~/probe.txt")).rejects.toThrow(/"~" is not expanded/);
    await expect(sandbox.deleteFile("~")).rejects.toThrow(/"~" is not expanded/);
  });

  it("names only a leading ~ segment", () => {
    expect(sandboxHomeShorthandRefusal("~")).toBeDefined();
    expect(sandboxHomeShorthandRefusal("~/a/b.txt")).toBeDefined();
    expect(sandboxHomeShorthandRefusal("~\\a.txt")).toBeDefined();
    expect(sandboxHomeShorthandRefusal("~$report.docx")).toBeUndefined();
    expect(sandboxHomeShorthandRefusal("./~/a.txt")).toBeUndefined();
    expect(sandboxHomeShorthandRefusal("notes/~draft.md")).toBeUndefined();
  });
});
