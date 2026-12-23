import type { JsonObject, ModelProvider, ToolDefinition } from "@omega/core";
import {
  planChatTaskTree,
  type ChatTaskPlanTree,
} from "../task-tree-tool.js";
import {
  workstreamContractForRequest,
  type OrganismEntryWorkstreamContract,
  type TaskTreePlanningIntent,
} from "../task-tree-planning-intent.js";
import type { TaskTreePlanObserver } from "../task-tree-plan-origin.js";
import {
  allowedDispatchAgents,
  boundedDispatchLaunches,
} from "./input.js";
import {
  backgroundLaneForNode,
  deferredNode,
  deferredReason,
  failedNode,
  firstWaveIds,
  nodeBackgroundTask,
  originForTaskPlanNode,
  singleDispatchResult,
  startedNode,
  treeDispatchResult,
} from "./receipts.js";
import {
  isRemoteRepoBootstrapNodeText,
  isRemoteRepoCodingTask,
} from "../remote-repo-coding.js";
import type {
  BackgroundLane,
  DispatchLimits,
  TaskTreeDispatchPlanningContext,
  TaskTreeDispatchStarter,
} from "./types.js";
import type { TaskTreeClaimCoordinator } from "../task-tree-claims.js";

export async function dispatchTaskPlanTree(input: {
  readonly rootTask: string;
  readonly plan: ChatTaskPlanTree;
  readonly limits: DispatchLimits;
  readonly start: TaskTreeDispatchStarter;
  readonly planningContext?: TaskTreeDispatchPlanningContext;
  readonly tools?: readonly ToolDefinition[];
  readonly claims?: TaskTreeClaimCoordinator;
  /** Once it fires, no further lane starts: the remaining nodes are deferred as `interrupted`. */
  readonly signal?: AbortSignal;
}): Promise<JsonObject> {
  const readyIds = firstWaveIds(input.plan);
  const started: JsonObject[] = [];
  const failed: JsonObject[] = [];
  const deferred: JsonObject[] = [];

  for (const node of input.plan.nodes) {
    const launchLimitReached = started.length + failed.length >= input.limits.maxLaunches;
    const lane = backgroundLaneForNode(node);
    // A cancelled turn must not start background lanes after the user stopped it; lanes that already
    // started stay what they are (governed background work, listed in /tasks).
    const reason = (input.signal?.aborted === true ? "interrupted" : undefined) ??
      remoteRepoBootstrapDeferReason(input.rootTask, node) ??
      deferredReason(node, readyIds, input.limits, launchLimitReached);
    if (reason !== undefined || lane === undefined) {
      deferred.push(deferredNode(node, reason ?? "not_background_lane"));
      continue;
    }
    try {
      const origin = originForTaskPlanNode(input.rootTask, node);
      const admission = await input.claims?.admit(origin);
      if (admission !== undefined && !admission.ok) {
        failed.push(failedNode(node, admission.reason ?? "claim_conflict", admission.claim as unknown as JsonObject));
        continue;
      }
      const result = await input.start({
        agentId: lane,
        task: nodeBackgroundTask(input.rootTask, node),
        origin,
        ...(node.writeScope !== undefined || node.resourceClaims !== undefined
          ? { worktreeScope: {
              ...(node.writeScope !== undefined ? { writeScope: [...node.writeScope] } : {}),
              ...(node.resourceClaims !== undefined ? { resourceClaims: [...node.resourceClaims] } : {}),
            } }
          : {}),
      });
      const resultWithClaim = admission?.claim === undefined
        ? result
        : { ...result, claim: admission.claim as unknown as JsonObject };
      if (result.ok) {
        started.push(startedNode(node, resultWithClaim));
      } else if (result.deferred === true) {
        deferred.push(deferredNode(node, result.reason ?? "background_start_deferred"));
      } else {
        failed.push(failedNode(node, result.reason ?? "background_start_failed", result.claim));
      }
    } catch (err) {
      failed.push(failedNode(node, err instanceof Error ? err.message : String(err)));
    }
  }

  return treeDispatchResult({
    task: input.rootTask,
    plan: input.plan,
    limits: input.limits,
    started,
    failed,
    deferred,
    ...(input.planningContext !== undefined ? { planningContext: input.planningContext } : {}),
    ...(input.tools !== undefined ? { tools: input.tools } : {}),
  });
}

function remoteRepoBootstrapDeferReason(
  rootTask: string,
  node: {
    readonly title: string;
    readonly objective: string;
    readonly successCriteria: readonly string[];
    readonly expectedEvidence: readonly string[];
  },
): string | undefined {
  if (!isRemoteRepoCodingTask(rootTask)) {
    return undefined;
  }
  const nodeText = [
    node.title,
    node.objective,
    ...node.successCriteria,
    ...node.expectedEvidence,
  ].join("\n");
  return isRemoteRepoBootstrapNodeText(nodeText)
    ? "remote_repo_clone_requires_foreground_bootstrap"
    : undefined;
}

export async function dispatchChatTaskTree(input: {
  readonly task: string;
  readonly provider: ModelProvider;
  readonly start: TaskTreeDispatchStarter;
  readonly environmentSnapshot?: string;
  readonly complexitySignals?: readonly string[];
  readonly planningIntent?: TaskTreePlanningIntent;
  readonly workstreamContract?: OrganismEntryWorkstreamContract;
  readonly tools?: readonly ToolDefinition[];
  readonly claims?: TaskTreeClaimCoordinator;
  readonly maxLaunches?: number;
  readonly allowedAgents?: ReadonlySet<BackgroundLane>;
  /** The caller's cancel: aborts planning and stops any further lane launch. */
  readonly signal?: AbortSignal;
  /** Sees the tree this dispatch launches, after planning and before any lane starts. */
  readonly onPlan?: TaskTreePlanObserver;
  /** The chat's workspace root, for whether the task is about Omega's own repository. */
  readonly workspaceRoot?: string | undefined;
}): Promise<JsonObject> {
  // Omega's workstream contract is kept only when this task is about Omega itself: the request decides,
  // never the caller's claim, so the plan and the dispatch receipt carry it only then.
  const workstreamContract = input.workstreamContract !== undefined
    ? workstreamContractForRequest(input.workstreamContract, input.task, input.workspaceRoot)
    : undefined;
  const planningContext = planningContextFromDispatchInput({ ...input, workstreamContract });
  const plan = await planChatTaskTree({
    task: input.task,
    provider: input.provider,
    ...(input.signal !== undefined ? { signal: input.signal } : {}),
    ...(input.environmentSnapshot !== undefined ? { environmentSnapshot: input.environmentSnapshot } : {}),
    ...(input.complexitySignals !== undefined ? { complexitySignals: input.complexitySignals } : {}),
    ...(input.planningIntent !== undefined ? { planningIntent: input.planningIntent } : {}),
    ...(workstreamContract !== undefined ? { workstreamContract } : {}),
  });
  if (plan.mode === "single") {
    return singleDispatchResult(input.task, plan, planningContext, input.tools);
  }
  try {
    input.onPlan?.(plan);
  } catch {
    // Showing the plan never blocks its dispatch.
  }
  return dispatchTaskPlanTree({
    rootTask: input.task,
    plan,
    limits: {
      maxLaunches: boundedDispatchLaunches(input.maxLaunches, 3),
      allowedAgents: input.allowedAgents ?? allowedDispatchAgents(undefined),
    },
    start: input.start,
    ...(planningContext !== undefined ? { planningContext } : {}),
    ...(input.tools !== undefined ? { tools: input.tools } : {}),
    ...(input.claims !== undefined ? { claims: input.claims } : {}),
    ...(input.signal !== undefined ? { signal: input.signal } : {}),
  });
}

function planningContextFromDispatchInput(input: {
  readonly environmentSnapshot?: string;
  readonly complexitySignals?: readonly string[];
  readonly planningIntent?: TaskTreePlanningIntent;
  readonly workstreamContract?: OrganismEntryWorkstreamContract | undefined;
}): TaskTreeDispatchPlanningContext | undefined {
  if (
    input.environmentSnapshot === undefined &&
    input.planningIntent === undefined &&
    input.workstreamContract === undefined &&
    (input.complexitySignals === undefined || input.complexitySignals.length === 0)
  ) {
    return undefined;
  }
  return {
    ...(input.planningIntent !== undefined ? { planningIntent: input.planningIntent } : {}),
    ...(input.complexitySignals !== undefined && input.complexitySignals.length > 0
      ? { complexitySignals: [...input.complexitySignals] }
      : {}),
    ...(input.environmentSnapshot !== undefined ? { environmentSnapshot: input.environmentSnapshot } : {}),
    ...(input.workstreamContract !== undefined ? { workstreamContract: input.workstreamContract } : {}),
  };
}
