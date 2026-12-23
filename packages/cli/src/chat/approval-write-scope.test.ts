import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { LocalSandbox, ToolApprovalRequest } from "@omega/core";
import { makeChatApproveTool } from "./approval-gate.js";
import { writeTargetInsideWorkspace } from "./approval-write-scope.js";
import type { ChatConfirmRequest } from "./types.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";

/**
 * `workspaceContained` is the ONLY input that lets the TUI open an edit card on "once"
 * (approval-default-tier.ts), so it must be computed from the resolved path — never assumed.
 */
describe("writeTargetInsideWorkspace", () => {
  const root = mkdtempSync(path.join(tmpdir(), "omega-write-scope-"));
  mkdirSync(path.join(root, "src"));
  writeFileSync(path.join(root, "src", "a.ts"), "x");
  const outside = mkdtempSync(path.join(tmpdir(), "omega-write-scope-out-"));
  symlinkSync(outside, path.join(root, "escape"));
  symlinkSync(path.join(outside, "not-there"), path.join(root, "nowhere"));

  it.each([
    ["a new file at the root", "notes.txt", true],
    ["an existing nested file", "src/a.ts", true],
    ["a new file in a new directory", "src/deep/new.ts", true],
    ["an absolute path inside", path.join(root, "src", "a.ts"), true],
    ["a parent escape", "../elsewhere.txt", false],
    ["an absolute path outside", path.join(outside, "x.txt"), false],
    ["a symlink inside that points outside", "escape/x.txt", false],
    ["a link that leads nowhere", "nowhere", false],
    ["a file below a link that leads nowhere", "nowhere/x.txt", false],
    ["the root itself", ".", false],
    ["an empty path", "", false]
  ])("%s → %s", (_name, target, expected) => {
    expect(writeTargetInsideWorkspace(root, target)).toBe(expected);
  });

  it("no known root is never inside", () => {
    expect(writeTargetInsideWorkspace(undefined, "notes.txt")).toBe(false);
    expect(writeTargetInsideWorkspace("  ", "notes.txt")).toBe(false);
  });

  it("the gate stamps it on the edit card it raises", async () => {
    const prompts: ChatConfirmRequest[] = [];
    const sandbox = { root, async readFile() { return "before"; } } as unknown as LocalSandbox;
    const approve = makeChatApproveTool({ confirm: async (request) => { prompts.push(request); return false; } }, false, sandbox, true, () => []);
    const request = (target: string): ToolApprovalRequest => asBuiltInCall({
      id: `a-${target}`,
      toolName: "edit_file" as ToolApprovalRequest["toolName"],
      callId: `c-${target}`,
      arguments: { path: target, oldString: "before", newString: "after" },
      reason: "test"
    });
    await approve(request("src/a.ts"));
    await approve(request("../elsewhere.txt"));
    expect(prompts.map((prompt) => [prompt.command, prompt.workspaceContained])).toEqual([
      ["edit src/a.ts", true],
      ["edit ../elsewhere.txt", false]
    ]);
  });
});
