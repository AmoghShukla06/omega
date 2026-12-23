import { describe, expect, it } from "vitest";
import { createCoreAgentToolkit } from "./baseline-bash-tools.js";
import {
  applyFileEdits,
  applyFileEditsForReview,
  type FileEditRequest,
} from "./file-edit-apply.js";
import type { JsonObject, ToolExecutionContext } from "./types.js";

// A model batching several hunks often repeats one it already wrote. That no-op used to fail the
// whole batch, the model resent it unchanged, and after a few rounds it edited through the shell.
const raw = "one\ntwo\nthree\n";
const batch: FileEditRequest[] = [
  { oldString: "one", newString: "1" },
  { oldString: "two", newString: "two" },
  { oldString: "three", newString: "3" },
];

describe("edit batches with a no-op edit", () => {
  it("applies the real edits and reports the no-op by index", () => {
    const outcome = applyFileEdits(raw, batch);
    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.updated).toBe("1\ntwo\n3\n");
    expect(outcome.applied.map((edit) => edit.index)).toEqual([0, 2]);
    expect(outcome.skipped).toEqual([1]);
  });

  it("still refuses a batch where every edit is a no-op", () => {
    const outcome = applyFileEdits(raw, [
      { oldString: "one", newString: "one" },
      { oldString: "two", newString: "two" },
    ]);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error).toContain("identical");
  });

  it("keeps a skipped edit out of the review without making the review unavailable", () => {
    const reviewed = applyFileEditsForReview(raw, batch);
    expect(reviewed.outcome.ok).toBe(true);
    expect(reviewed.display.status).toBe("complete");
    expect(reviewed.replacements.map((replacement) => replacement.editIndex)).toEqual([0, 2]);
  });

  it("edit_file writes the real edits and names the skipped one", async () => {
    const writes: string[] = [];
    const context = {
      sandbox: {
        mode: "docker",
        readFile: async () => raw,
        writeFile: async (_path: string, after: string) => {
          writes.push(after);
        },
      },
    } as unknown as ToolExecutionContext;
    const tool = createCoreAgentToolkit({ permissionEnforcement: false, allowNetwork: false }).find(
      (candidate) => candidate.name === "edit_file",
    )!;
    const result = (await tool.execute(
      { path: "/app/list.txt", edits: batch } as unknown as JsonObject,
      context,
    )) as JsonObject;
    expect(result.ok).toBe(true);
    expect(writes).toEqual(["1\ntwo\n3\n"]);
    expect(result.edits).toBe(2);
    expect(result.skippedEdits).toEqual(["edit 2 skipped: oldString and newString are identical"]);
  });
});
