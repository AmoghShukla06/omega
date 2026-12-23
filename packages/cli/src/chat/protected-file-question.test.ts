import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { LocalSandbox, type ToolApprovalRequest } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createWebApprovalHandler } from "../web-approval-gate.js";
import { inspectBeforeApproval, makeChatApproveTool } from "./approval-gate.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";
import { chatSandboxPolicy } from "./sandbox-policy.js";
import type { ChatConfirmRequest } from "./types.js";

let root: string;
let sandbox: LocalSandbox;
beforeEach(() => {
  vi.stubEnv("OMEGA_SHELL", "bash");
  root = mkdtempSync(path.join(tmpdir(), "omega-protected-question-"));
  writeFileSync(path.join(root, ".env.local"), "text\n");
  sandbox = new LocalSandbox(chatSandboxPolicy(root, { confineShell: "off" }));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const shell = (command: string): ToolApprovalRequest =>
  asBuiltInCall({
    id: "approval-shell",
    toolName: "shell" as ToolApprovalRequest["toolName"],
    callId: "call-shell",
    arguments: { command },
    reason: "test approval",
  });

const chat = async (command: string, mode: "default" | "full-access") => {
  const cards: ChatConfirmRequest[] = [];
  const approve = makeChatApproveTool(
    {
      stdout: { write: () => true } as never,
      confirm: async (request) => {
        cards.push(request);
        return true;
      },
    },
    true,
    sandbox,
    false,
    () => [],
    undefined,
    undefined,
    () => mode,
    undefined,
    () => true,
  );
  return { decision: await approve(shell(command)), cards };
};

describe.each([
  "node --env-file=.env.local app.js",
  "docker run --env-file .env.local image",
  "git log --oneline -- .env.local",
  "git diff --name-only -- .env.local",
])("%s", (command) => {
  it("asks in chat, and the card names the protected file", async () => {
    const { decision, cards } = await chat(command, "default");
    expect(decision.approved).toBe(true);
    expect(cards).toHaveLength(1);
    expect(JSON.stringify(cards[0])).toContain("protected path: .env.local (");
  });

  it("runs in full access without a question", async () => {
    const { decision, cards } = await chat(command, "full-access");
    expect(decision.approved).toBe(true);
    expect(cards).toHaveLength(0);
    expect((await sandbox.inspectCommand({ command: "bash", args: ["-c", command] })).refusal).toBe(
      undefined,
    );
  });

  it("is declined in the web chat, which says what to do instead", async () => {
    const gate = createWebApprovalHandler({
      trustAllowsAutoApprovals: () => true,
      inspect: (request) => inspectBeforeApproval(sandbox, request),
    });
    const decision = await gate(shell(command));
    expect(decision).toMatchObject({ approved: false });
    expect(JSON.stringify(decision)).toContain("Denied: .env.local is protected (");
    expect(JSON.stringify(decision)).toContain("Run the command in `omega chat`");
  });
});

it("a refused diff says what to do instead", async () => {
  const { decision, cards } = await chat("git diff -- '.env*'", "default");
  expect(decision.approved).toBe(false);
  expect(decision.reason).toContain("use `git diff --name-only`");
  expect(cards).toHaveLength(0);
});
