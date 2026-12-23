import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  censusWorkspaceEntries,
  firstTaskLines,
  isDocumentWorkspace,
  readWorkspaceCensus,
} from "./first-task-guide.js";

describe("first-task workspace census", () => {
  it("classifies document and data files without walking directories", () => {
    const census = censusWorkspaceEntries(
      [
        { name: "budget.xlsx", isFile: true },
        { name: "actuals.csv", isFile: true },
        { name: "brief.pdf", isFile: true },
        { name: "notes.md", isFile: true },
        { name: "photos", isFile: false },
        { name: ".hidden.csv", isFile: true },
      ],
      false,
    );

    expect(census).toMatchObject({
      totalFiles: 4,
      pdfs: 1,
      spreadsheets: 2,
      notes: 1,
      images: 0,
      hasGit: false,
    });
    expect(isDocumentWorkspace(census)).toBe(true);
    expect(firstTaskLines(census)).toEqual([
      "1 PDF → compare them in one table — shows the plan first",
      "2 spreadsheets → merge + summary sheet — shows the plan first",
      "1 note → turn them into a weekly report — shows the plan first",
    ]);
  });

  it("describes images as images instead of calling them notes", () => {
    const census = censusWorkspaceEntries(
      [
        { name: "one.png", isFile: true },
        { name: "two.jpg", isFile: true },
      ],
      false,
    );

    expect(firstTaskLines(census)[2]).toBe("2 images → make a visual brief — shows the plan first");
  });

  it("uses the fixture folder only when it has no git marker and is mostly documents", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-first-task-"));
    try {
      await Promise.all([
        writeFile(path.join(root, "one.pdf"), "fixture"),
        writeFile(path.join(root, "two.xlsx"), "fixture"),
        writeFile(path.join(root, "notes.md"), "fixture"),
        mkdir(path.join(root, "nested")),
      ]);
      const census = readWorkspaceCensus(root);
      expect(isDocumentWorkspace(census)).toBe(true);
      expect(firstTaskLines(census!)[0]).toContain("1 PDF");

      await mkdir(path.join(root, ".git"));
      expect(isDocumentWorkspace(readWorkspaceCensus(root))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
