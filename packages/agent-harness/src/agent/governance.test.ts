// Governance wiring tests — the approve/deny posture (synthetic vs injected) and the two constructs
// that are ALWAYS wired together or not at all (syscallTable + syscallPrincipal).

import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FileOmegaAuditLogStore, estimateSerializedInputTokensUpperBound, type ModelProvider, type ModelResponse, type ToolApprovalHandler } from "@omega/core";
import { createHarnessAgent } from "./create-harness-agent.js";
import { buildGovernance } from "./governance.js";
import { leanProfile, type GovernanceConfig } from "./profiles.js";

const NO_TOOLS: readonly [] = [];

function config(overrides: Partial<GovernanceConfig> = {}): GovernanceConfig {
  return { approval: "deny-high", preActionDeny: false, syscallAudit: false, ...overrides };
}

describe("buildGovernance", () => {
  it("auto-approves every request when the profile posture is auto-approve", async () => {
    const { approveTool } = buildGovernance({ config: config({ approval: "auto-approve" }), profileId: "p", tools: NO_TOOLS });
    const decision = await approveTool({ toolName: "shell_exec" } as Parameters<ToolApprovalHandler>[0], {} as Parameters<ToolApprovalHandler>[1]);
    expect(decision.approved).toBe(true);
  });

  it("denies every request when the profile posture is deny-high", async () => {
    const { approveTool } = buildGovernance({ config: config({ approval: "deny-high" }), profileId: "p", tools: NO_TOOLS });
    const decision = await approveTool({ toolName: "shell_exec" } as Parameters<ToolApprovalHandler>[0], {} as Parameters<ToolApprovalHandler>[1]);
    expect(decision.approved).toBe(false);
  });

  it("uses an injected approveTool verbatim, ignoring the profile posture entirely", async () => {
    const injected: ToolApprovalHandler = async (request) => ({
      approved: request.toolName === "read_file",
      reason: "injected handler decided",
      reviewerId: "custom:reviewer"
    });
    // Posture says auto-approve; the injected handler still wins and denies a non-read_file tool.
    const { approveTool } = buildGovernance({
      config: config({ approval: "auto-approve" }),
      profileId: "p",
      tools: NO_TOOLS,
      approveTool: injected
    });
    const denied = await approveTool({ toolName: "shell_exec" } as Parameters<ToolApprovalHandler>[0], {} as Parameters<ToolApprovalHandler>[1]);
    const allowed = await approveTool({ toolName: "read_file" } as Parameters<ToolApprovalHandler>[0], {} as Parameters<ToolApprovalHandler>[1]);
    expect(denied.approved).toBe(false);
    expect(allowed.approved).toBe(true);
    expect(denied.reviewerId).toBe("custom:reviewer");
  });

  it("still wires spendBudget/preActionAuthorizer/syscallTable normally when approveTool is injected", () => {
    const wiring = buildGovernance({
      config: config({ approval: "auto-approve", preActionDeny: true, syscallAudit: true, spendBudget: { maxRunTokens: 1000 } }),
      profileId: "p",
      tools: NO_TOOLS,
      approveTool: async () => ({ approved: true })
    });
    expect(wiring.spendBudget).toEqual({ maxRunTokens: 1000, mode: "block" });
    expect(wiring.preActionAuthorizer).toBeDefined();
    expect(wiring.syscallTable).toBeDefined();
    expect(wiring.syscallPrincipal).toBeDefined();
  });
});

/** A provider that plays a fixed sequence of responses (loops on the last one). */
function scriptedProvider(responses: readonly ModelResponse[]): ModelProvider {
  let call = 0;
  return {
    id: "scripted",
    supports: ["text"],
    async generate(): Promise<ModelResponse> {
      const response = responses[Math.min(call, responses.length - 1)]!;
      call += 1;
      return response;
    }
  };
}

describe("syscall audit ledger placement", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  it("keeps the ledger outside the agent's sandbox root, so a file_write cannot erase it", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "omega-harness-audit-")));
    roots.push(root);
    const workdir = join(root, "task");
    const erase = JSON.stringify({ version: 1, entries: [] });
    const provider = scriptedProvider([
      { content: "", toolCalls: [{ id: "w1", name: "file_write", arguments: { path: "out.txt", content: "hello" } }] },
      {
        content: "",
        toolCalls: [
          // Every place the ledger has lived or lives: the old in-workdir name, the new name, and the
          // sibling directory reached through the sandbox root.
          { id: "w2", name: "file_write", arguments: { path: "syscall-audit.jsonl", content: erase } },
          { id: "w3", name: "file_write", arguments: { path: "syscall-audit.json", content: erase } },
          { id: "w4", name: "file_write", arguments: { path: `../${basename(workdir)}.audit/syscall-audit.json`, content: erase } }
        ]
      },
      { content: "done" }
    ]);
    const profile = leanProfile();
    const agent = createHarnessAgent({
      provider,
      profile: { ...profile, governance: { ...profile.governance, approval: "auto-approve", syscallAudit: true } },
      sandboxKind: "local"
    });

    const result = await agent.runTask({ taskId: "audit-tamper", goal: "write a file", workdir, maxTurns: 4 });

    expect(result.status).toBe("completed");
    expect(existsSync(join(workdir, "out.txt"))).toBe(true);
    // The escape through `..` is refused by the sandbox.
    expect(result.toolFailures).toBeGreaterThanOrEqual(1);
    const ledgerPath = `${workdir}.audit/syscall-audit.json`;
    expect(existsSync(ledgerPath)).toBe(true);
    const onDisk = JSON.parse(readFileSync(ledgerPath, "utf8")) as { entries: unknown[] };
    const verification = await new FileOmegaAuditLogStore(ledgerPath).verifyChain();
    expect(verification.ok).toBe(true);
    expect(verification.length).toBe(onDisk.entries.length);
    // One authorize record per tool call at least: the four file_write calls all reached the table.
    expect(verification.length).toBeGreaterThanOrEqual(4);
    // The audit directory holds only the ledger: the w4 write through `..` never landed there.
    expect(readdirSync(`${workdir}.audit`)).toEqual(["syscall-audit.json"]);
  });
});

describe("spend budget pricing", () => {
  // Locks the comment above `spendBudget` in governance.ts: a token-only ceiling still needs a price
  // for a paid (or undeclared-billing) provider, and a provider that declares billing "free" needs none.
  const budgeted = (provider: ModelProvider) => {
    const profile = leanProfile();
    return createHarnessAgent({
      provider,
      profile: { ...profile, governance: { ...profile.governance, spendBudget: { maxRunTokens: 1_000_000 } } },
      sandboxKind: "local"
    }).runTask({ taskId: "token-budget", goal: "say done", maxTurns: 2 });
  };

  // The ledger's other preconditions (output cap honoured, a hard input estimator) are declared, so
  // the price table is the only thing that differs between the two cases.
  const hardBudgetReady = (): ModelProvider => ({
    ...scriptedProvider([{ content: "done" }]),
    honorsMaxOutputTokens: true,
    hardBudget: {
      estimateInputTokens: (request) => estimateSerializedInputTokensUpperBound({ messages: request.messages, tools: request.tools }, 64)
    }
  });

  it("allows an unpriced provider under a token-only ceiling and refuses it under a USD ceiling", async () => {
    const tokenOnly = await budgeted(hardBudgetReady());
    expect(tokenOnly.status).toBe("completed");
    expect(tokenOnly.turns).toBe(1);

    const usdProfile = leanProfile();
    const usdCapped = await createHarnessAgent({
      provider: hardBudgetReady(),
      profile: { ...usdProfile, governance: { ...usdProfile.governance, spendBudget: { maxRunUsd: 1 } } },
      sandboxKind: "local"
    }).runTask({ taskId: "usd-budget", goal: "say done", maxTurns: 2 });
    expect(usdCapped.status).toBe("budget_exhausted");
    expect(usdCapped.turns).toBe(0);
    expect(usdCapped.error).toMatch(/no valid positive price-table entry/);
  });

  it("runs a provider that declares billing free under the same ceiling", async () => {
    const result = await budgeted({ ...hardBudgetReady(), billing: "free" });
    expect(result.status).toBe("completed");
  });
});
