import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { validateToolArguments, type ToolArgumentValidator } from "./tool-argument-validators.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function pathRule(pathGlob: string): ToolArgumentValidator[] {
  return [
    {
      toolPattern: "read_secret",
      schema: { type: "object", properties: { path: { type: "string", pathGlob } } },
      rule: "toolValidators.read_secret",
    },
  ];
}

describe("pathGlob argument validators", () => {
  it("judges a path by where it really points", () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-path-glob-"));
    roots.push(root);
    mkdirSync(path.join(root, "src"));
    symlinkSync("/etc", path.join(root, "src", "outside"));
    const check = (value: string, glob = "src/*", platform: NodeJS.Platform = "linux") =>
      validateToolArguments("read_secret", { path: value }, pathRule(glob), {
        workspaceRoot: root,
        platform,
      }) === undefined;

    expect(check("src/a.ts")).toBe(true);
    expect(check(path.join(root, "src", "a.ts"))).toBe(true);
    expect(check("src/../../etc/passwd")).toBe(false);
    expect(check("/etc/passwd")).toBe(false);
    expect(check("src/outside/passwd", "src/**")).toBe(false);
    // A `..` after a symlink leaves the link's target, not `src` (Windows reads it by spelling).
    if (process.platform !== "win32") expect(check("src/outside/../passwd")).toBe(false);
    // `*` stays in one segment; `**` crosses them.
    expect(check("src/deep/a.ts")).toBe(false);
    expect(check("src/deep/a.ts", "src/**")).toBe(true);
    // Case folds only where the filesystem folds it.
    expect(check("SRC/a.ts", "src/*", "linux")).toBe(false);
    expect(check("SRC/a.ts", "src/*", "darwin")).toBe(true);
  });
});
