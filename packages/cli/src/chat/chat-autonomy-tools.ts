import type {
  JsonObject,
  JsonValue,
  ModelProvider,
  ToolDefinition,
  RuntimeToolCallBudget,
} from "@omega/core";
import type { ChatBackgroundRuntime } from "./background-runtime.js";
import {
  createBackgroundMergeRequestTool,
  type BackgroundMergeRequestCoordinator,
} from "./background-merge-request-tool.js";
import { createBackgroundContinueTool } from "./background-continue-tool.js";
import { createBackgroundTaskInspectionTool } from "./background-task-inspection-tool.js";
import { createBackgroundTaskTool } from "./background-task-tool.js";
import { createTaskTreeAdvanceTool } from "./task-tree-advance-tool.js";
import { createTaskTreeContinuationTool } from "./task-tree-continuation-tool.js";
import {
  createTaskTreeDirectTool,
  runTaskTreeDirectWithProvider,
} from "./task-tree-direct-tool.js";
import { createTaskTreeDispatchTool } from "./task-tree-dispatch-tool.js";
import { createTaskTreeDriveTool } from "./task-tree-drive-tool.js";
import { createTaskTreeElasticTool } from "./task-tree-elastic-tool.js";
import {
  createTaskTreeReceiptsTool,
  selectTaskTreeReceipt,
  type ChatTaskTreeReceiptRecord,
} from "./task-tree-receipts-tool.js";
import type { TaskTreePlanObserver } from "./task-tree-plan-origin.js";
import { createTaskTreeRunTool } from "./task-tree-run-tool.js";
import { createTaskTreeSocietyTool } from "./task-tree-society-tool.js";
import { createTaskTreeStatusTool } from "./task-tree-status-tool.js";
import type { ChatTaskPlanNode } from "./task-tree-tool.js";
import type { SocietyLaneTreeHooks } from "./society-lane-tree.js";
import { createDynamicChatModelProvider, resolveChatProviderGetter } from "./provider-ref.js";
import {
  runElasticSocietyChatTurn,
  type ElasticChatTurnInput,
  type ElasticMemberRunner,
} from "../society/elastic-turn.js";
import {
  runSocietyChatTurn,
  type SocietyChatTurnInput,
} from "../society/society-turn.js";
import type { SocietyTree } from "../society/contract.js";
import { elasticToolCallAllowanceAvailable } from "../society/elastic-execution-bound.js";
import type {
  ElasticMemberToolEvent,
  FixedSocietyMemberRunner,
  SocietyMemberToolEvent,
} from "../society/tool-member-runner.js";
import { createChatSessionBudgetedProvider, type ChatSessionSpend } from "./turn-cost.js";
import { FileOmegaDurableTaskJournalStore } from "@omega/core";
import { orchestrationJournalPath } from "./orchestration-script-journal.js";
import { createBackgroundLaneLauncher } from "./orchestration-script-lanes.js";
import { createOrchestrationScriptTool, type CreateOrchestrationScriptToolOptions } from "./orchestration-script-tool.js";
import { createOrchestrationRunRegistry, type OrchestrationRunRegistry } from "./orchestration-script-registry.js";
import type { ChatSubAgentDescriptor } from "./subagents.js";
import { elasticStreamEvents } from "../society/elastic-stream-events.js";
import { createTaskTreeClaimCoordinator } from "./task-tree-claims.js";

type ChatAutonomyBackgroundRuntime = Pick<
  ChatBackgroundRuntime,
  "startBackgroundTaskFromTool" | "getBackgroundTasks" | "waitForRunningBackgroundTasks" | "recordTaskTreeNodeArtifact" | "prepareMergeTask"
> & Partial<Pick<ChatBackgroundRuntime, "waitForBackgroundTask" | "continueBackgroundTask" | "cancelBackgroundTask">>;

/** The opt-in `run_orchestration_script` tool (see orchestration-script-tool.ts); absent or disabled, it is not built. */
export interface ChatOrchestrationScriptsOption {
  readonly enabled: boolean;
  /** Reads the live chat mode; only full-access can execute without a card approval. */
  readonly permissionMode?: CreateOrchestrationScriptToolOptions["permissionMode"];
  /** The session's sub-agent roster; only read-only agents can be called from a script. */
  readonly getSubagents: () => readonly ChatSubAgentDescriptor[];
  /** Journals go under `<journalRoot>/.omega/orchestration-scripts/<runId>/journal.json`. */
  readonly journalRoot: string;
  /** Session hook for checking whether a script run's approval was withdrawn. */
  readonly isApprovalRevoked?: CreateOrchestrationScriptToolOptions["isApprovalRevoked"];
  readonly env?: NodeJS.ProcessEnv;
}

export interface ChatAutonomyTools {
  readonly tools: readonly ToolDefinition[];
  readonly attachBackgroundRuntime: (runtime: ChatAutonomyBackgroundRuntime) => void;
  readonly attachTaskTreeReceipts: (getReceipts: () => readonly ChatTaskTreeReceiptRecord[]) => void;
  /** The live orchestration-script runs (progress chip, `/scripts`); absent when the tool is not built. */
  readonly orchestrationRuns?: OrchestrationRunRegistry;
}

export interface CreateChatAutonomyToolsOptions {
  readonly provider: ModelProvider;
  readonly getProvider?: () => ModelProvider;
  /**
   * SOC-S2 — the chat session's spend (`createChatSessionSpend`). The task-tree planner and direct nodes add each
   * model call's usage to it, and a society or elastic node adds each of its calls and checks the session budget
   * before each member call.
   */
  readonly getSessionSpend?: () => Pick<ChatSessionSpend, "add" | "society" | "reserve"> | undefined;
  readonly mergeCoordinator?: BackgroundMergeRequestCoordinator;
  readonly createElasticMemberRunner?: (hooks?: {
    readonly toolCallBudget?: RuntimeToolCallBudget;
    readonly onToolResult?: (event: ElasticMemberToolEvent) => Promise<void> | void;
  }) => ElasticMemberRunner | undefined;
  readonly onElasticMemberToolResult?: (event: ElasticMemberToolEvent) => Promise<void> | void;
  readonly createSocietyMemberRunner?: (hooks?: {
    readonly toolCallBudget?: RuntimeToolCallBudget;
    readonly onToolResult?: (event: SocietyMemberToolEvent) => Promise<void> | void;
  }) => FixedSocietyMemberRunner | undefined;
  readonly onSocietyMemberToolResult?: (event: SocietyMemberToolEvent) => Promise<void> | void;
  readonly getSocietyBrain?: () => SocietyChatTurnInput["brain"] | undefined;
  readonly getSocietySessionId?: () => string | undefined;
  readonly getSocietyVerifyNode?: () => SocietyChatTurnInput["verifyNode"] | undefined;
  /**
   * LOCAL society lane-tree hooks, resolved PER CALL (the controller's identity is mutable across
   * `/resume`). Threading them here is what keeps the ROUTED fan-out and the tool-invoked fan-out
   * recording into the SAME store; the identical split was already a shipped bug once for `onSocietyTree`.
   */
  readonly getSocietyTaskTreeHooks?: () => SocietyLaneTreeHooks | undefined;
  readonly onSocietyTree?: (tree: SocietyTree) => Promise<void> | void;
  /** The canonical events of a society or elastic node, as they happen (Society Watch's board). */
  readonly onSocietyStreamEvent?: SocietyChatTurnInput["onStreamEvent"];
  readonly getElasticBrain?: () => ElasticChatTurnInput["brain"] | undefined;
  readonly getElasticSessionId?: () => string | undefined;
  readonly getElasticVerifyNode?: () => ElasticChatTurnInput["verifyNode"] | undefined;
  /** Capture the actual delegated view of this turn's ledger; checking it never replenishes it. */
  readonly getElasticToolCallBudget?: () => RuntimeToolCallBudget | undefined;
  readonly getElasticRunSignal?: () => AbortSignal | undefined;
  /** Sees the tree `run_task_tree` is about to dispatch, before any lane starts (line-mode chat prints it). */
  readonly onTaskTreePlan?: TaskTreePlanObserver;
  /** The chat's workspace root: `run_task_tree` keeps a call's workstream contract only for a request about Omega there. */
  readonly workspaceRoot?: string | undefined;
  readonly orchestrationScripts?: ChatOrchestrationScriptsOption;
}

export function createChatAutonomyTools(options: CreateChatAutonomyToolsOptions): ChatAutonomyTools {
  let backgroundRuntime: ChatAutonomyBackgroundRuntime | undefined;
  let getTaskTreeReceipts: (() => readonly ChatTaskTreeReceiptRecord[]) | undefined;
  const claims = createTaskTreeClaimCoordinator(options.workspaceRoot, {
    laneRunning: (taskId) => backgroundRuntime?.getBackgroundTasks().some((task) => task.id === taskId && task.status === "running") === true,
  });
  const startBackground = async (spec: import("./background-task-tool.js").BackgroundTaskToolStartSpec) => {
    const admission = await claims?.admit(spec.origin);
    if (admission !== undefined && !admission.ok) {
      return { ok: false, reason: admission.reason ?? "claim_conflict", claim: admission.claim as unknown as JsonObject };
    }
    const claim = admission?.claim;
    let started = false;
    try {
      if (backgroundRuntime === undefined) return { ok: false, reason: "background_runtime_not_ready" };
      const result = await backgroundRuntime.startBackgroundTaskFromTool(spec);
      if (claim === undefined) return result;
      if (result.ok && result.id !== undefined) {
        claims?.hold?.(claim, result.id);
        started = true;
      }
      return { ...result, claim: claim as unknown as JsonObject };
    } finally {
      // A lane that did not start gives its claim back at once instead of holding it for the TTL.
      if (claim !== undefined && !started) await claims?.release?.(claim, "task-tree lane did not start");
    }
  };
  const provider = createDynamicChatModelProvider(resolveChatProviderGetter(options));
  // Price each side call on the provider and route that served it, not the lead's.
  const providerRoute = (): { readonly providerId: string; readonly route?: ModelProvider["route"] } =>
    ({ providerId: provider.id, ...(provider.route !== undefined ? { route: provider.route } : {}) });
  // Society calls release the reservation here because its usage ledger settles and counts them;
  // direct task-tree calls use laneProvider below, which settles into the session itself.
  const budgetedProvider = createChatSessionBudgetedProvider(
    provider,
    () => options.getSessionSpend?.(),
    { countUsage: false },
  );
  // Planner and direct nodes call the model outside any society ledger: count each coordinator lane separately.
  const laneProvider = createChatSessionBudgetedProvider(
    provider,
    () => options.getSessionSpend?.(),
    { child: (request) => ({ id: request.agent.id, model: request.agent.model, ...providerRoute() }) },
  );
  const directLaneProvider = (node: ChatTaskPlanNode): ModelProvider => createChatSessionBudgetedProvider(
    provider,
    () => options.getSessionSpend?.(),
    { child: (request) => ({ id: `task-tree:${node.id}`, model: request.agent.model, ...providerRoute() }) },
  );
  const delegateTaskTreeSociety = async (input: {
    readonly task: string;
    readonly node: ChatTaskPlanNode;
    readonly depth?: number;
    readonly roles?: readonly string[];
    readonly parallelTeams?: readonly string[];
  }): Promise<JsonObject> => {
    // Capture the current delegated view once; a later turn must never replace this run's ledger.
    const toolCallBudget = options.getElasticToolCallBudget?.();
    const getWorkBlockReason = (): string | undefined =>
      elasticToolCallAllowanceAvailable(toolCallBudget) ? undefined : "tool_budget_exhausted";
    const signal = options.getElasticRunSignal?.();
    if (getWorkBlockReason() !== undefined) {
      return {
        ok: false, deliverable: false, protocol: "omega-chat-task-society-run/v0",
        text: "Society work is deferred because this turn has no delegated tool allowance left.",
        deferredReason: "tool_budget_exhausted",
      };
    }
    const brain = options.getSocietyBrain?.() ?? options.getElasticBrain?.();
    const sessionId = options.getSocietySessionId?.() ?? options.getElasticSessionId?.();
    const verifyNode = options.getSocietyVerifyNode?.() ?? options.getElasticVerifyNode?.();
    const workerExecutor = options.createSocietyMemberRunner?.({
      ...(toolCallBudget !== undefined ? { toolCallBudget } : {}),
      ...(options.onSocietyMemberToolResult !== undefined ? { onToolResult: options.onSocietyMemberToolResult } : {}),
    });
    const laneHooks = options.getSocietyTaskTreeHooks?.();
    const spend = options.getSessionSpend?.()?.society({ live: true, childPrefix: `task-tree:${input.node.id}` });
    const result = await runSocietyChatTurn({
      text: input.task,
      successCriteria: input.node.successCriteria,
      provider: budgetedProvider,
      getWorkBlockReason,
      ...(spend !== undefined ? { spend } : {}),
      ...(signal !== undefined ? { signal } : {}),
      ...(input.depth !== undefined ? { depth: input.depth } : {}),
      ...(input.roles !== undefined ? { roles: input.roles } : {}),
      ...(input.parallelTeams !== undefined ? { parallelTeams: input.parallelTeams } : {}),
      ...(brain !== undefined ? { brain } : {}),
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(verifyNode !== undefined ? { verifyNode } : {}),
      ...(workerExecutor !== undefined ? { workerExecutor } : {}), ...(options.getSocietyMemberCopies?.()?.memberCopies === true ? options.getSocietyMemberCopies()! : {}),
      ...(laneHooks !== undefined
        ? {
            beforeNode: laneHooks.beforeNode,
            afterNode: laneHooks.afterNode,
            beforeMemberTask: laneHooks.beforeMemberTask,
            afterMemberTask: laneHooks.afterMemberTask,
          }
        : {}),
      ...(options.onSocietyTree !== undefined ? { onTree: (tree: SocietyTree) => { void options.onSocietyTree?.(tree); } } : {}),
      ...(options.onSocietyStreamEvent !== undefined ? { onStreamEvent: options.onSocietyStreamEvent } : {}),
    });
    await options.onSocietyTree?.(result.tree);
    return {
      ok: result.deliverable !== false && result.text.trim().length > 0,
      deliverable: result.deliverable !== false && result.text.trim().length > 0,
      protocol: "omega-chat-task-society-run/v0",
      text: result.text,
      ...(result.execution !== undefined ? { execution: result.execution } : {}),
      ...(result.planSubstituted === true ? { planSubstituted: true } : {}),
      ...(result.unfinished !== undefined ? { unfinished: result.unfinished.map((part) => ({ ...part })) } : {}),
      ...(result.brainContribution !== undefined
        ? {
            brainContribution: {
              written: result.brainContribution.written,
              ...(result.brainContribution.reason !== undefined ? { reason: result.brainContribution.reason } : {}),
            },
          }
        : {}),
      summary: result.text.slice(0, 500),
      tree: {
        ...(result.tree.rootId !== undefined ? { rootId: result.tree.rootId } : {}),
        totalAgents: result.tree.totalAgents,
        totalTools: result.tree.totalTools,
        ...(result.tree.final !== undefined ? { final: result.tree.final } : {}),
      } as JsonObject,
      usage: {
        inputTokens: result.usage.inputTokens,
        outputTokens: result.usage.outputTokens,
        totalTokens: result.usage.inputTokens + result.usage.outputTokens,
      } as JsonObject,
      // A member answer whose runnable block the execution check did not run: the receipt says so, and why.
      ...(result.tree.unverified !== undefined
        ? { verification: { verified: false, reason: [...new Set(result.tree.unverified.map((entry) => entry.reason))].join("; ") } }
        : {}),
    };
  };
  const runTaskTreeElastic = async (input: {
    readonly text: string;
    readonly maxMembers?: number;
    readonly maxConcurrent?: number;
  }) => {
    const toolCallBudget = options.getElasticToolCallBudget?.();
    if (!elasticToolCallAllowanceAvailable(toolCallBudget)) return {
      text: "Elastic work is deferred: this turn has no delegated tool-call allowance remaining.",
      deliverable: false,
      deferredReason: "tool_budget_exhausted" as const,
    };
    const signal = options.getElasticRunSignal?.();
    const memberRunner = options.createElasticMemberRunner?.({
      ...(toolCallBudget !== undefined ? { toolCallBudget } : {}),
      ...(options.onElasticMemberToolResult !== undefined ? { onToolResult: options.onElasticMemberToolResult } : {}),
    });
    const brain = options.getElasticBrain?.() ?? options.getSocietyBrain?.();
    const sessionId = options.getElasticSessionId?.() ?? options.getSocietySessionId?.();
    const verifyNode = options.getElasticVerifyNode?.() ?? options.getSocietyVerifyNode?.();
    const observeTree = (tree: SocietyTree): void => {
      try { void Promise.resolve(options.onSocietyTree?.(tree)).catch(() => undefined); } catch { /* presentation only */ }
    };
    const spend = options.getSessionSpend?.()?.society({ live: true, childPrefix: "task-tree:elastic" });
    const result = await runElasticSocietyChatTurn({
      text: input.text,
      provider: budgetedProvider,
      ...(spend !== undefined ? { spend } : {}),
      ...(signal !== undefined ? { signal } : {}),
      ...(toolCallBudget !== undefined ? { toolCallBudget } : {}),
      ...(input.maxMembers !== undefined ? { maxMembers: input.maxMembers } : {}),
      ...(input.maxConcurrent !== undefined ? { maxConcurrent: input.maxConcurrent } : {}),
      ...(brain !== undefined ? { brain } : {}),
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(verifyNode !== undefined ? { verifyNode } : {}),
      ...(memberRunner !== undefined ? { memberRunner } : {}),
      // Feed the live tree UI (SocietyActivityPanel / SocietySummaryLine / TodoPanel checklist) on the
      // ELASTIC route too. Previously only the society-delegate route emitted onSocietyTree, so an
      // elastic task-tree run starved the tree state → the user saw only the raw `route=elastic` receipt
      // instead of the dynamic checklist. The elastic turn already streams `onTree`; we just wire it.
      ...(options.onSocietyTree !== undefined
        ? { onTree: observeTree }
        : {}),
      ...(options.onSocietyStreamEvent !== undefined ? { onEvent: elasticStreamEvents(options.onSocietyStreamEvent) } : {}),
    });
    // Final snapshot so the checklist reflects the settled state even if the last onTree was throttled.
    observeTree(result.tree);
    return {
      text: result.text,
      deliverable: result.deliverable === true && result.text.trim().length > 0,
      ...(result.planSubstituted === true ? { planSubstituted: true as const } : {}),
      ...(result.brainContribution !== undefined
        ? {
            brainContribution: {
              written: result.brainContribution.written,
              ...(result.brainContribution.reason !== undefined ? { reason: result.brainContribution.reason } : {}),
            },
          }
        : {}),
      usage: {
        inputTokens: result.usage.inputTokens,
        outputTokens: result.usage.outputTokens,
        totalTokens: result.usage.inputTokens + result.usage.outputTokens,
      },
    };
  };
  const runTaskTreeDirect = async (input: {
    readonly task: string;
    readonly node: ChatTaskPlanNode;
  }) => await runTaskTreeDirectWithProvider({
    provider: directLaneProvider(input.node),
    task: input.task,
    node: input.node,
  });

  let tools: readonly ToolDefinition[] = [];
  tools = [
    createBackgroundTaskTool((spec) => backgroundRuntime === undefined
      ? { ok: false, reason: "background_runtime_not_ready" }
      : backgroundRuntime.startBackgroundTaskFromTool(spec)),
    createBackgroundMergeRequestTool({
      getRuntime: () => backgroundRuntime,
      ...(options.mergeCoordinator !== undefined ? { coordinator: options.mergeCoordinator } : {}),
    }),
    createTaskTreeDispatchTool({
      provider: laneProvider,
      getTools: () => tools,
      start: (spec) => startBackground(spec),
      ...(claims !== undefined ? { claims } : {}),
    }),
    createTaskTreeRunTool({
      provider: laneProvider,
      getTasks: () => backgroundRuntime?.getBackgroundTasks(),
      getTools: () => tools,
      waitForRunningTasks: async (maxMs) => {
        await backgroundRuntime?.waitForRunningBackgroundTasks(maxMs);
      },
      start: (spec) => startBackground(spec),
      delegate: delegateTaskTreeSociety,
      runDirect: runTaskTreeDirect,
      runElastic: runTaskTreeElastic,
      recordArtifact: (artifact) => backgroundRuntime === undefined
        ? { ok: false, reason: "background_runtime_not_ready" }
        : backgroundRuntime.recordTaskTreeNodeArtifact(artifact),
      ...(options.onTaskTreePlan !== undefined ? { onPlan: options.onTaskTreePlan } : {}),
      ...(options.workspaceRoot !== undefined ? { workspaceRoot: options.workspaceRoot } : {}),
    }),
    createTaskTreeReceiptsTool({
      getReceipts: () => getTaskTreeReceipts?.() ?? [],
    }),
    createTaskTreeStatusTool({
      getTasks: () => backgroundRuntime?.getBackgroundTasks(),
      getTools: () => tools,
      waitForRunningTasks: async (maxMs) => {
        await backgroundRuntime?.waitForRunningBackgroundTasks(maxMs);
      },
      resolveDispatch: (selector) => selectTaskTreeReceipt(getTaskTreeReceipts?.() ?? [], selector)?.receipt,
    }),
    createTaskTreeDriveTool({
      getTasks: () => backgroundRuntime?.getBackgroundTasks(),
      getTools: () => tools,
      waitForRunningTasks: async (maxMs) => {
        await backgroundRuntime?.waitForRunningBackgroundTasks(maxMs);
      },
      start: (spec) => startBackground(spec),
      delegate: delegateTaskTreeSociety,
      runDirect: runTaskTreeDirect,
      runElastic: runTaskTreeElastic,
      resolveDispatch: (selector) => selectTaskTreeReceipt(getTaskTreeReceipts?.() ?? [], selector)?.receipt,
      recordArtifact: (artifact) => backgroundRuntime === undefined
        ? { ok: false, reason: "background_runtime_not_ready" }
        : backgroundRuntime.recordTaskTreeNodeArtifact(artifact),
    }),
    createTaskTreeContinuationTool({
      getTasks: () => backgroundRuntime?.getBackgroundTasks(),
      waitForRunningTasks: async (maxMs) => {
        await backgroundRuntime?.waitForRunningBackgroundTasks(maxMs);
      },
      start: (spec) => startBackground(spec),
      resolveDispatch: (selector) => selectTaskTreeReceipt(getTaskTreeReceipts?.() ?? [], selector)?.receipt,
    }),
    createTaskTreeAdvanceTool({
      getTasks: () => backgroundRuntime?.getBackgroundTasks(),
      waitForRunningTasks: async (maxMs) => {
        await backgroundRuntime?.waitForRunningBackgroundTasks(maxMs);
      },
      start: (spec) => startBackground(spec),
      delegate: delegateTaskTreeSociety,
      runDirect: runTaskTreeDirect,
      runElastic: runTaskTreeElastic,
      resolveDispatch: (selector) => selectTaskTreeReceipt(getTaskTreeReceipts?.() ?? [], selector)?.receipt,
      recordArtifact: (artifact) => backgroundRuntime === undefined
        ? { ok: false, reason: "background_runtime_not_ready" }
        : backgroundRuntime.recordTaskTreeNodeArtifact(artifact),
    }),
    createTaskTreeSocietyTool({
      getTasks: () => backgroundRuntime?.getBackgroundTasks(),
      waitForRunningTasks: async (maxMs) => {
        await backgroundRuntime?.waitForRunningBackgroundTasks(maxMs);
      },
      delegate: delegateTaskTreeSociety,
      recordArtifact: (artifact) => backgroundRuntime === undefined
        ? { ok: false, reason: "background_runtime_not_ready" }
        : backgroundRuntime.recordTaskTreeNodeArtifact(artifact),
    }),
    createTaskTreeDirectTool({
      getTasks: () => backgroundRuntime?.getBackgroundTasks(),
      waitForRunningTasks: async (maxMs) => {
        await backgroundRuntime?.waitForRunningBackgroundTasks(maxMs);
      },
      provider: laneProvider,
      providerForNode: directLaneProvider,
      recordArtifact: (artifact) => backgroundRuntime === undefined
        ? { ok: false, reason: "background_runtime_not_ready" }
        : backgroundRuntime.recordTaskTreeNodeArtifact(artifact),
    }),
    createTaskTreeElasticTool({
      getTasks: () => backgroundRuntime?.getBackgroundTasks(),
      waitForRunningTasks: async (maxMs) => {
        await backgroundRuntime?.waitForRunningBackgroundTasks(maxMs);
      },
      runElastic: runTaskTreeElastic,
      recordArtifact: (artifact) => backgroundRuntime === undefined
        ? { ok: false, reason: "background_runtime_not_ready" }
        : backgroundRuntime.recordTaskTreeNodeArtifact(artifact),
    }),
    createBackgroundTaskInspectionTool({
      getTasks: () => backgroundRuntime?.getBackgroundTasks(),
      waitForRunningTasks: async (maxMs) => {
        await backgroundRuntime?.waitForRunningBackgroundTasks(maxMs);
      },
      waitForTask: async (id, maxMs) => {
        await backgroundRuntime?.waitForBackgroundTask?.(id, maxMs);
      },
    }),
    // a model-issued follow-up is always framed as the main chat agent's, never the user's.
    createBackgroundContinueTool(async (request) => {
      const runtime = backgroundRuntime;
      if (runtime?.continueBackgroundTask === undefined) {
        return { ok: false, reason: "background_runtime_not_ready" };
      }
      return await runtime.continueBackgroundTask({ id: request.id, message: request.message, source: "chat-agent" }) as unknown as JsonValue;
    }),
  ];
  const orchestration = options.orchestrationScripts;
  const orchestrationRuns = orchestration?.enabled === true ? createOrchestrationRunRegistry() : undefined;
  if (orchestration?.enabled === true) {
    tools = [...tools, createOrchestrationScriptTool({
      getLauncher: (lanes) => backgroundRuntime === undefined ? undefined : createBackgroundLaneLauncher(backgroundRuntime, lanes),
      ...(orchestrationRuns !== undefined ? { runs: orchestrationRuns } : {}),
      getSubagents: orchestration.getSubagents,
      ...(orchestration.permissionMode !== undefined ? { permissionMode: orchestration.permissionMode } : {}),
      openJournal: (runId) => new FileOmegaDurableTaskJournalStore(orchestrationJournalPath(orchestration.journalRoot, runId)),
      journalPath: (runId) => orchestrationJournalPath(orchestration.journalRoot, runId),
      ...(orchestration.isApprovalRevoked !== undefined ? { isApprovalRevoked: orchestration.isApprovalRevoked } : {}),
      ...(orchestration.env !== undefined ? { env: orchestration.env } : {}),
      ...(orchestration.studioRecorder !== undefined && orchestration.studioRecorder !== null ? { studioRecorder: orchestration.studioRecorder } : {}),
    })];
  }

  return {
    tools,
    ...(orchestrationRuns !== undefined ? { orchestrationRuns } : {}),
    ...(orchestration?.enabled === true && orchestration.studioRecorder !== undefined && orchestration.studioRecorder !== null ? { orchestrationScriptRecorder: orchestration.studioRecorder } : {}),
    attachBackgroundRuntime(runtime) {
      backgroundRuntime = runtime;
    },
    attachTaskTreeReceipts(getReceipts) {
      getTaskTreeReceipts = getReceipts;
    },
  };
}

export interface ChatOrchestrationScriptsOption {
  /** Records each script run as a Studio script run; absent or null records nothing (orchestration-script-studio-recorder.ts). */
  readonly studioRecorder?: OrchestrationScriptStudioRecorder | null;
}

export interface ChatAutonomyTools {
  /** The session's Studio recorder for script runs, for the approval gate to record declines and refusals. */
  readonly orchestrationScriptRecorder?: OrchestrationScriptStudioRecorder;
}

// Imports for the recording seam, kept at the end so the line numbers above stay as cited.
import type { OrchestrationScriptStudioRecorder } from "./orchestration-script-studio-recorder.js";

/** The opt-in member copies, merged into the `CreateChatAutonomyToolsOptions` declared above (declared here so the cited lines keep their numbers). */
export interface CreateChatAutonomyToolsOptions {
  /**
   * The chat's `memberCopies` society setting, read per call. Forwarded to the society turn only when it says
   * `memberCopies: true` (then members work in their own copies and one approval card guards the user's tree); absent
   * or off, the turn's options are as without it. `delegate_to_society` does not read it.
   */
  readonly getSocietyMemberCopies?: () => Pick<SocietyChatTurnInput, "memberCopies" | "maxConcurrentSubtasks" | "integratorMode" | "workspaceRoot" | "confirmMemberCopies"> | undefined;
}
