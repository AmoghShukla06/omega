import type { JsonObject, MemoryRecord, MemoryStore } from "@omega/core";
import type { SocietyBrain } from "../../society/brain.js";
import { inspectChatMemoryTransparencyStatus } from "../memory-transparency-surface.js";
import { latestWorkflowStatusBase, workflowReceiptSignals } from "../workflow-status-evidence.js";
import type { ChatWorkflowTurnReceipt } from "../workflow-turn-receipt.js";
import { CHAT_MEMORY_STATUS_TOOL_PROTOCOL, type MemoryStatusToolResult } from "./types.js";

interface MemoryStatusReceiptInput {
  readonly memory: MemoryStore;
  readonly projectId: string;
  readonly sessionId: string;
  readonly agentId: string;
  readonly userId?: string;
  readonly brain?: SocietyBrain;
  readonly lastWorkflowReceipt?: ChatWorkflowTurnReceipt;
}

export async function memoryStatusReceipt(input: MemoryStatusReceiptInput): Promise<MemoryStatusToolResult> {
  const { records, status } = await inspectChatMemoryTransparencyStatus(input);
  return {
    ok: true,
    protocol: CHAT_MEMORY_STATUS_TOOL_PROTOCOL,
    capability: "memory/learning status",
    memory: {
      summary: status.summary,
      recordCount: status.recordCount,
      learnedCount: status.learnedCount,
      scopes: {
        visible: [...status.scopes.visible],
        labels: {
          workspace: status.scopes.labels.workspace,
          session: status.scopes.labels.session,
        },
        counts: {
          workspace: status.scopes.counts.workspace,
          session: status.scopes.counts.session,
        },
        projectId: status.scopes.projectId,
        sessionId: status.scopes.sessionId,
        isolation: status.scopes.isolation,
      },
      ...(status.backends !== undefined
        ? {
            backends: status.backends.map((backend) => ({
              type: backend.type,
              path: backend.path,
              scopes: [...backend.scopes],
              kinds: [...backend.kinds],
              embedder: backend.embedder,
            })),
          }
        : {}),
      capabilities: {
        searchSupported: status.capabilities.searchSupported,
        opsSupported: status.capabilities.opsSupported,
        rollbackSupported: status.capabilities.rollbackSupported,
        rollbackMode: status.capabilities.rollbackMode,
        safety: {
          noSecretReads: status.capabilities.safety.noSecretReads,
          noModelTurn: status.capabilities.safety.noModelTurn,
          noNetwork: status.capabilities.safety.noNetwork,
          noServerStart: status.capabilities.safety.noServerStart,
          contentBehavior: status.capabilities.safety.contentBehavior,
        },
      },
      recentRecords: records.slice(0, 5).map(memoryRecordMetadata),
    },
    sharedBrain: brainStatus(input.brain),
    latestWorkflow: latestWorkflowMemoryStatus(input.lastWorkflowReceipt),
    commands: {
      memory: "/memory --json",
      search: "/memory search <query> --json",
      learned: "/learned --json",
      conflicts: "/memory conflicts --json",
      conflictPolicy: "/memory conflict policy --json",
      audit: "/audit <id> --json",
      rollbackDryRun: "/rollback <id> --dry-run --json",
      rememberTool: "remember",
      recallTool: "recall",
      forgetTool: "forget",
    },
    nextActions: memoryNextActions({
      recordCount: status.recordCount,
      learnedCount: status.learnedCount,
      ...(input.brain !== undefined ? { brain: input.brain } : {}),
    }),
    safety: {
      readOnly: true,
      noImplicitNetwork: true,
      liveNetwork: false,
      writes: false,
      searchesMemory: false,
      deletesMemory: false,
      startsServer: false,
      readsSecrets: false,
      startsModelTurn: false,
      contentIncluded: false,
    },
  } satisfies MemoryStatusToolResult;
}

function memoryNextActions(input: {
  readonly recordCount: number;
  readonly learnedCount: number;
  readonly brain?: SocietyBrain;
}): string[] {
  const actions: string[] = [];
  if (input.recordCount === 0) {
    actions.push("No scoped memory records are visible; do not claim project/session memory evidence until recall or memory records prove it.");
  } else {
    actions.push("Use recall before claiming remembered project/session context; memory_status reports posture and record metadata only.");
  }
  if (input.learnedCount === 0) {
    actions.push("No stored conventions are visible; storage alone does not prove later use or improved behavior.");
  }
  if (input.brain === undefined) {
    actions.push("Shared society brain is not attached; do not claim cross-society memory recall or contribution.");
  }
  return actions;
}

function latestWorkflowMemoryStatus(receipt: ChatWorkflowTurnReceipt | undefined): JsonObject {
  if (receipt === undefined) {
    return latestWorkflowStatusBase(receipt);
  }
  const taskTree = receipt.execution.taskTree;
  const workflowSignals = workflowReceiptSignals(receipt, /memory|learn|recall|remember|brain/iu);
  return {
    ...latestWorkflowStatusBase(receipt),
    memoryEvidence: {
      workflowSignals,
      planningContextMentionsMemory: workflowSignals.length > 0,
      sharedBrainAvailableInReceipt: taskTree.planningContext?.environmentCapabilities?.some((capability) =>
        /memory|brain/iu.test(capability),
      ) ?? false,
      contentIncluded: false,
    },
  };
}

function memoryRecordMetadata(record: MemoryRecord): JsonObject {
  return {
    id: record.id,
    scope: record.scope,
    ...(record.kind !== undefined ? { kind: record.kind } : {}),
    ...(record.workspaceId !== undefined ? { projectId: record.workspaceId } : {}),
    ...(record.sessionId !== undefined ? { sessionId: record.sessionId } : {}),
    ...(record.agentId !== undefined ? { agentId: record.agentId } : {}),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    learned: record.tags.includes("convention") || record.metadata?.learned === true,
    importance: record.importance,
    tagCount: record.tags.length,
    tags: record.tags.slice(0, 8),
    contentIncluded: false,
  };
}

function brainStatus(brain: SocietyBrain | undefined): JsonObject {
  if (brain === undefined) {
    return {
      attached: false,
      recallAvailable: false,
      contributeAvailable: false,
      contentIncluded: false,
    };
  }
  return {
    attached: true,
    dir: brain.dir,
    shared: brain.shared,
    mode: brain.shared ? "machine-wide" : "private",
    recallAvailable: true,
    contributeAvailable: true,
    contentIncluded: false,
  };
}
