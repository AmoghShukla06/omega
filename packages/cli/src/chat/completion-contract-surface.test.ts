import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { chatCompletionFileCheck } from "./completion-contract-surface.js";

describe("chatCompletionFileCheck", () => {
  it("returns absolute paths for written files and missing claims", () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-completion-"));
    try {
      writeFileSync(path.join(root, "report.md"), "done\n");
      const check = chatCompletionFileCheck(
        {
          metadata: {
            completionContract: {
              missingOutputs: [],
              missingClaimedFiles: ["missing.md"],
              uncheckedPaths: [],
            },
          },
          toolResults: [],
        },
        root,
        ["report.md"],
      );
      expect(check).toMatchObject({
        written: [path.join(root, "report.md")],
        missing: [path.join(root, "missing.md")],
        unchecked: [],
      });
      expect(check?.notice).toContain(path.join(root, "report.md"));
      expect(check?.notice).toContain(path.join(root, "missing.md"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not report an empty or missing changed file as written", () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-completion-"));
    try {
      writeFileSync(path.join(root, "empty.md"), "");
      const check = chatCompletionFileCheck(
        {
          metadata: {
            completionContract: { missingOutputs: [], missingClaimedFiles: [], uncheckedPaths: [] },
          },
          toolResults: [],
        },
        root,
        ["empty.md", "missing.md"],
      );
      // Nothing was written, missing or unchecked, so the turn carries no file check at all.
      expect(check).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
