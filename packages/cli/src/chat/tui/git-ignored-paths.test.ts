import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { gitCheckIgnoredPaths } from "./live-controller.js";

const folder = mkdtempSync(path.join(tmpdir(), "omega-git-ignored-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

describe("the ignored files of the @ file list", () => {
  it("a folder without git has none, also when git ends before it has read all names", async () => {
    const names = Array.from({ length: 20_000 }, (_, i) => `a-file-with-a-long-name-${i}.txt`);
    await expect(gitCheckIgnoredPaths(folder, names)).resolves.toEqual(new Set());
  });
});
