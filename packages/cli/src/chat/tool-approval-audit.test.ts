import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  FileOmegaAuditLogStore,
  type LocalSandbox,
  type RuntimeContext,
  type ToolApprovalRequest,
} from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import { createRunMcpApprovalHandler } from "../run-mcp.js";
import { makeChatApproveTool } from "./approval-gate.js";
import { setManagedSettingsSystemPathForTests } from "./managed-settings.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";

const dirs: string[] = [];

afterEach(async () => {
  setManagedSettingsSystemPathForTests(undefined);
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

function request(
  toolName: string,
  arguments_: ToolApprovalRequest["arguments"],
): ToolApprovalRequest {
  return asBuiltInCall({
    id: `approval-${toolName}`,
    toolName: toolName as ToolApprovalRequest["toolName"],
    callId: `call-${toolName}`,
    arguments: arguments_,
    reason: "test approval",
  });
}

function sandbox(): LocalSandbox {
  return { readFile: async () => "" } as unknown as LocalSandbox;
}

function context(): RuntimeContext {
  return {
    runId: "run-1",
    traceId: "trace-1",
    sessionId: "session-1",
    userId: "operator-1",
    agent: {
      id: "agent-1",
      name: "test",
      description: "test",
      instructions: "test",
      model: "test",
    },
  };
}

describe("tool approval governance", () => {
  it("writes chat approval decisions to the durable audit ledger without argument values", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "omega-tool-approval-audit-"));
    dirs.push(dir);
    const approve = makeChatApproveTool(
      { workspace: dir },
      false,
      sandbox(),
      true,
      () => [],
      undefined,
      undefined,
      undefined,
      undefined,
      () => true,
    );

    const decision = await approve(
      request("terminal_exec", { command: "cat secret.txt" }),
      context(),
    );
    expect(decision.approved).toBe(true);

    const entries = await new FileOmegaAuditLogStore(
      path.join(dir, ".omega", "audit-log.json"),
    ).list();
    expect(entries).toHaveLength(1);
    expect(entries[0]?.authorization).toMatchObject({
      principalId: "user:operator-1",
      action: "tool_approval",
      resource: "tool",
      resourceId: "terminal_exec",
      decision: "allow",
    });
    expect(entries[0]?.authorization.metadata).toMatchObject({
      approval: "tool",
      sessionId: "session-1",
      runId: "run-1",
      traceId: "trace-1",
    });
    expect(JSON.stringify(entries[0])).not.toContain("secret.txt");
    expect(JSON.stringify(entries[0])).toContain("argumentDigest");
  });

  it("applies the managed deny rule in chat and omega run --review", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "omega-managed-approval-"));
    dirs.push(dir);
    const policy = path.join(dir, "managed-settings.json");
    await writeFile(policy, JSON.stringify({ tools: { deny: ["terminal_exec"] } }), "utf8");
    setManagedSettingsSystemPathForTests(policy);

    const chatDecision = await makeChatApproveTool(
      {},
      false,
      sandbox(),
      true,
      () => [],
      undefined,
      undefined,
      undefined,
      undefined,
      () => true,
    )(request("terminal_exec", { command: "cat" }));
    const runDecision = await createRunMcpApprovalHandler({
      storePath: path.join(dir, "permissions.json"),
      trustAllowsAutoApprovals: () => true,
      env: { ...process.env, HOME: dir },
    })(request("terminal_exec", { command: "cat" }), context());

    expect(chatDecision.approved).toBe(false);
    expect(runDecision.approved).toBe(false);
    expect(chatDecision.reason).toContain("managed settings");
    expect(runDecision.reason).toContain("managed settings");
  });
});
