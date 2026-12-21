/**
 * The chat shell is `bash -lc`, which expands braces and globs before `omega` reads its words, so a deploy
 * spelled through either one must reach the same approval card as `omega deploy --yes`.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LocalSandbox, type ToolApprovalRequest } from "@omega/core";
import { makeChatApproveTool } from "./approval-gate.js";
import type { ChatPermissionMode } from "./operator-state.js";
import { chatSandboxPolicy } from "./sandbox-policy.js";
import type { ChatConfirmRequest } from "./types.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function shell(command: string): ToolApprovalRequest {
  return asBuiltInCall({
    id: "approval-shell",
    toolName: "shell" as ToolApprovalRequest["toolName"],
    callId: "call-shell",
    arguments: { command },
    reason: "test approval",
  });
}

function gate(mode: ChatPermissionMode): {
  approve: ReturnType<typeof makeChatApproveTool>;
  prompts: ChatConfirmRequest[];
} {
  const ws = mkdtempSync(path.join(tmpdir(), "omega-deploy-spellings-"));
  dirs.push(ws);
  // A file named deploy makes `dep?oy` expand to it.
  writeFileSync(path.join(ws, "deploy"), "");
  const prompts: ChatConfirmRequest[] = [];
  const approve = makeChatApproveTool(
    {
      confirm: async (request) => {
        prompts.push(request);
        return false;
      },
      workspace: ws,
    },
    false,
    new LocalSandbox(chatSandboxPolicy(ws, { confineShell: "off" })),
    true,
    () => [],
    undefined,
    undefined,
    () => mode,
    undefined,
    () => true,
  );
  return { approve, prompts };
}

describe("chat deploy approval through bash expansions", () => {
  it.each(["default", "auto-edit"] as const)(
    "asks before a brace or glob spelling of omega deploy runs (%s mode)",
    async (mode) => {
      const { approve, prompts } = gate(mode);
      const control = await approve(shell("ls -la"));
      expect(control.approved).toBe(true);
      expect(prompts).toHaveLength(0);
      for (const command of [
        "omega {deploy,} --yes",
        "omega d{e,}ploy --yes",
        "omega {deploy,x} --yes",
        "{omega,} deploy --yes",
        "{omega,deploy} --yes",
        "omega dep?oy --yes",
        "omega de{p..p}loy --yes",
      ]) {
        const before = prompts.length;
        const decision = await approve(shell(command));
        expect(decision.approved, command).toBe(false);
        expect(prompts.length, command).toBe(before + 1);
      }
    },
  );
});
