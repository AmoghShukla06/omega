// The host a command-plan executor runs in. In a managed deployment the daemon supplies this; here a
// durable harness does: a local sandbox workspace, a content-addressed artifact store, a memory
// log, a reality harness whose command oracle checks each produced file, and an approval policy.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  OMEGA_AGENT_TASK_PROTOCOL,
  OMEGA_MANAGED_TASK_LINEAGE_PROTOCOL,
  createManagedAgentSpec,
  createMemoryScopeRef,
  defineHarness,
  packContext,
  type ApprovalOutcome,
  type CommandPlan,
  type CommandPlanStep,
  type ManagedTaskExecutionContext,
  type TaskStepResult
} from "@omega/core";

export interface PlanHostOptions {
  /** Files to put in the workspace before the plan runs: relative path -> content. */
  readonly files: Readonly<Record<string, string>>;
  /** Decide a step the plan marks risky. */
  readonly approve: (step: CommandPlanStep, index: number) => ApprovalOutcome;
}

export async function startPlanHost(options: PlanHostOptions) {
  const harness = await defineHarness({
    name: "plan-host",
    rootDir: mkdtempSync(join(tmpdir(), "plan-host-")),
    now: () => Date.parse("2026-09-27T00:00:00.000Z"),
    sandbox: "local"
  }).start();
  const os = harness.os;
  const workspace = await os.sandbox.createWorkspace({ label: "plan" });
  for (const [path, content] of Object.entries(options.files)) {
    mkdirSync(dirname(join(workspace.rootDir, path)), { recursive: true });
    writeFileSync(join(workspace.rootDir, path), content);
  }
  const scope = createMemoryScopeRef({ id: "tidy-scope", scope: "agent", agentId: "tidy" });
  const spec = createManagedAgentSpec({
    id: "tidy", name: "tidy", purpose: "Tidy the workspace", accountId: "local",
    memoryScope: scope, sandboxPolicy: { kind: "local" },
    approvalPolicy: { riskyActions: "require_approval" }
  });
  const committed: TaskStepResult[] = [];
  const createdAt = "2026-09-27T00:00:00.000Z";

  const context = (plan: CommandPlan): ManagedTaskExecutionContext => ({
    task: {
      protocol: OMEGA_AGENT_TASK_PROTOCOL, id: "task-1", agentId: spec.id, title: "tidy",
      status: "running", input: plan, cursor: 0, approvedStepIndexes: [], stepResults: [],
      approvals: [], spend: { costUsd: 0, tokens: 0 }, createdAt, updatedAt: createdAt,
      lineage: {
        protocol: OMEGA_MANAGED_TASK_LINEAGE_PROTOCOL, treeId: "tree-1", rootTaskId: "task-1",
        nodeId: "root", kind: "root", depth: 0, dependencies: []
      }
    },
    spec,
    workspace,
    sandbox: os.sandbox,
    artifacts: os.artifacts,
    appendMemory: (input) => os.memory.append({
      kind: input.kind ?? "observe",
      scope,
      producer: { id: spec.id, source: "runtime" },
      content: {
        text: input.text ?? "",
        ...(input.data !== undefined ? { data: input.data } : {})
      },
      ...(input.tags !== undefined ? { tags: [...input.tags] } : {})
    }),
    recallMemory: async (input) => packContext(os.memory.list(), {
      tokenBudget: input?.tokenBudget ?? 2000, now: input?.now ?? createdAt, log: os.memory
    }),
    verify: (input) => os.reality.verify({
      subject: {
        kind: "managed-step",
        id: input.subjectId,
        metadata: { command: [...input.command] }
      },
      contract: os.contracts.createGroundTruthContract({
        subjectKind: "managed-step",
        requiredTrustTier: input.requiredTrustTier ?? "strong",
        allowedOracleKinds: ["execution"]
      })
    }),
    requestApproval: async (step, index) => options.approve(step, index),
    commitStep: async (result) => {
      committed.push(result);
    }
  });

  return { harness, workspace, committed, context, stop: () => harness.stop() };
}
