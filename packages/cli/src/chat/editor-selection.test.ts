import { describe, expect, it } from "vitest";
import { resolveFileMentions, type EditorSelectionMention } from "./input-workflow.js";
import type { LocalSandbox } from "@omega/core";

describe("chat editor selection mentions", () => {
  it("injects the bridge selection with its source path and line range", async () => {
    const editorSelection: EditorSelectionMention = {
      activeFile: "/workspace/demo/src/app.ts",
      workspaceRoot: "/workspace/demo",
      selection: { text: "const answer = 42;\nreturn answer;", startLine: 4, endLine: 5 }
    };
    const result = await resolveFileMentions(
      "Explain @selection",
      {} as LocalSandbox,
      { editorSelection }
    );

    expect(result.input).toContain(
      '<selection path="src/app.ts" lines="4-5">\nconst answer = 42;\nreturn answer;\n</selection>'
    );
    expect(result.notices).toContain("  ↳ included editor selection src/app.ts (lines 4-5)");
  });

  it("reports a disconnected bridge without trying to read a local file named selection", async () => {
    const result = await resolveFileMentions(
      "Explain @selection",
      {} as LocalSandbox,
      { editorSelection: { error: "IDE bridge is not connected" } }
    );

    expect(result.input).toBe("Explain @selection");
    expect(result.notices).toEqual(["  ↳ could not include @selection: IDE bridge is not connected"]);
  });
});
