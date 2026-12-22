/**
 * The managed agent-loop executor's own `toolConcurrency` default (4): it applies when the agent spec
 * that `buildAgentSpec` returns sets no `toolConcurrency` of its own. A model is scripted; nothing else is.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { CanonicalAgentControllerReceipt } from "../../../canonical-agent-controller.js";
import type { ModelProvider, ModelResponse, ToolDefinition } from "../../../index.js";
import { createManagedAgentSpec } from "../spec.js";
import {
  OMEGA_AGENT_TASK_PROTOCOL,
  OMEGA_MANAGED_TASK_LINEAGE_PROTOCOL,
  type ManagedTaskExecutionContext,
  type ManagedTaskRecord,
} from "../types.js";
import {
  createAgentLoopExecutor,
  defaultBuildAgentSpec,
  type AgentLoopExecutorOptions,
} from "./executor.js";

const scratchDirs: string[] = [];
afterEach(async () => {
  await Promise.all(scratchDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const usage = { inputTokens: 4, outputTokens: 2, totalTokens: 6 };

function threeLookupsThenAnswer(): ModelProvider {
  let calls = 0;
  return {
    id: "executor-default-concurrency-model",
    supports: ["text"],
    async generate(): Promise<ModelResponse> {
      calls += 1;
      if (calls === 1) {
        return {
          content: "",
          toolCalls: ["A-1", "A-2", "A-3"].map((orderId, n) => ({
            id: `c${n}`,
            name: "lookup_order",
            arguments: { orderId },
          })),
          usage,
        };
      }
      return { content: "All three orders are packed.", usage };
    },
  };
}

/** A read-only tool that records how many calls run at once; it waits for all three, or 100 ms. */
function lookupTool() {
  const state = { running: 0, peak: 0 };
  let releaseAll = (): void => {};
  const allThreeRunning = new Promise<void>((resolve) => {
    releaseAll = resolve;
  });
  const tool: ToolDefinition = {
    name: "lookup_order",
    description: "Look up an order.",
    inputSchema: { type: "object", properties: { orderId: { type: "string" } } },
    annotations: { readOnly: true, approval: { mode: "never" } },
    execute: async () => {
      state.running += 1;
      state.peak = Math.max(state.peak, state.running);
      if (state.running === 3) releaseAll();
      await Promise.race([allThreeRunning, new Promise((resolve) => setTimeout(resolve, 100))]);
      state.running -= 1;
      return { status: "packed" };
    },
  };
  return { tool, state };
}

const noAgentOverride: AgentLoopExecutorOptions["buildAgentSpec"] = (spec, provider, tools) => {
  const { toolConcurrency: _ignored, ...agent } = defaultBuildAgentSpec(spec, provider, tools);
  return agent;
};

async function drive(
  settings: Pick<AgentLoopExecutorOptions, "toolConcurrency" | "buildAgentSpec">,
) {
  const lookup = lookupTool();
  const receipts: CanonicalAgentControllerReceipt[] = [];
  const outcome = await createAgentLoopExecutor({
    provider: threeLookupsThenAnswer(),
    buildTools: () => [lookup.tool],
    onControllerReceipt: (receipt) => receipts.push(receipt),
    ...settings,
  }).executeTask(await context());
  return { outcome, peak: lookup.state.peak, receipts };
}

describe("managed agent-loop executor: default toolConcurrency", () => {
  it("runs a turn's read-only calls together when the agent spec sets no toolConcurrency", async () => {
    const { outcome, peak, receipts } = await drive({ buildAgentSpec: noAgentOverride });
    expect(outcome.kind).toBe("completed");
    expect(peak).toBe(3);
    expect(receipts[0]!.identity.scheduling.tools.defaultConcurrency).toBe(4);
  });

  it("keeps them one at a time with an explicit toolConcurrency of 1", async () => {
    const { outcome, peak, receipts } = await drive({
      buildAgentSpec: noAgentOverride,
      toolConcurrency: 1,
    });
    expect(outcome.kind).toBe("completed");
    expect(peak).toBe(1);
    expect(receipts[0]!.identity.scheduling.tools.defaultConcurrency).toBe(1);
  });

  it("leaves the default agent spec's own value of 4 in charge", async () => {
    const { peak, receipts } = await drive({ toolConcurrency: 1 });
    expect(peak).toBe(3);
    expect(receipts[0]!.identity.scheduling.tools.defaultConcurrency).toBe(1);
  });
});

async function context(): Promise<ManagedTaskExecutionContext> {
  const rootDir = await mkdtemp(path.join(tmpdir(), "omega-executor-default-concurrency-"));
  scratchDirs.push(rootDir);
  const createdAt = "2026-07-23T00:00:00.000Z";
  const task = {
    protocol: OMEGA_AGENT_TASK_PROTOCOL,
    id: "task-concurrency",
    agentId: "concurrency-agent",
    ownerAccountId: "account-concurrency",
    title: "Concurrency",
    status: "running",
    input: { kind: "agent-goal", goal: "Are orders A-1, A-2 and A-3 on time?" },
    lineage: {
      protocol: OMEGA_MANAGED_TASK_LINEAGE_PROTOCOL,
      treeId: "tree-concurrency",
      rootTaskId: "task-concurrency",
      nodeId: "root",
      kind: "root",
      depth: 0,
      childOrdinal: 0,
      path: ["root"],
    },
    createdAt,
    updatedAt: createdAt,
    stepResults: [],
    spend: { costUsd: 0, tokens: 0 },
  } as unknown as ManagedTaskRecord;
  const spec = createManagedAgentSpec({
    id: task.agentId,
    name: "Concurrency",
    purpose: "Hermetic fixture.",
    accountId: "account-concurrency",
    memoryScope: {
      protocol: "omega-memory-scope-ref/v0",
      id: "scope-concurrency",
      scope: "process",
      agentId: task.agentId,
    },
    sandboxPolicy: { kind: "local" },
    approvalPolicy: { riskyActions: "deny" },
  });
  let memorySequence = 0;
  return {
    task,
    spec,
    deployment: { processId: "process-concurrency", version: 1 },
    workspace: { id: "workspace-concurrency", rootDir, providerId: "local-fixture", createdAt },
    sandbox: {
      kind: "local",
      supportsHostWorkspaceFilesystem: true,
      createWorkspace: async () => {
        throw new Error("unexpected workspace creation");
      },
      destroyWorkspace: async () => {},
      exec: async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false, durationMs: 0 }),
      collectArtifacts: async () => [],
    },
    artifacts: undefined,
    appendMemory: () => ({ id: `memory-${++memorySequence}` }),
    recallMemory: async (input: { tokenBudget?: number } | undefined) => ({
      protocol: "omega-memory-pack/v0",
      packedAt: createdAt,
      tokenBudget: input?.tokenBudget ?? 1024,
      tokensUsed: 0,
      items: [],
      dropped: [],
    }),
    verify: async () => {
      throw new Error("unexpected verification");
    },
    requestApproval: async () => ({ status: "approved" }),
    commitStep: async () => {},
    recordModelAttempt: async () => "created",
    recordModelUsage: async () => "created",
  } as unknown as ManagedTaskExecutionContext;
}
