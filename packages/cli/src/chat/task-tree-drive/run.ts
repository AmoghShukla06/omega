import type { JsonObject } from "@omega/core";
import type { ChatBackgroundTask } from "../background-tasks.js";
import { advanceTaskTree } from "../task-tree-advance-tool.js";
import { inspectTaskTreeStatus } from "../task-tree-status-tool.js";
import { TaskTreeCancelledError } from "../task-tree-tool.js";
import type {
  CreateTaskTreeDriveToolOptions,
  TaskTreeDriveRequest,
  TaskTreeDriveRun,
  TaskTreeDriveStopReason,
  TaskTreeDriveStep,
} from "./types.js";

export async function driveTaskTree(input: {
  readonly request: TaskTreeDriveRequest;
  readonly tasks: readonly ChatBackgroundTask[];
  readonly getTasks: () => readonly ChatBackgroundTask[] | undefined;
  readonly start: CreateTaskTreeDriveToolOptions["start"];
  readonly runDirect?: CreateTaskTreeDriveToolOptions["runDirect"];
  readonly runElastic: CreateTaskTreeDriveToolOptions["runElastic"];
  readonly delegate: CreateTaskTreeDriveToolOptions["delegate"];
  readonly recordArtifact?: CreateTaskTreeDriveToolOptions["recordArtifact"];
  /** The caller's stop: checked at every step boundary, so no further lane or run starts after it. */
  readonly signal?: AbortSignal;
}): Promise<TaskTreeDriveRun> {
  let tasks = input.tasks;
  let current = inspectTaskTreeStatus({
    dispatch: input.request.continuation.dispatch,
    tasks,
  });
  const initialStatus = current;
  const steps: TaskTreeDriveStep[] = [];

  for (let index = 0; index < input.request.maxSteps; index += 1) {
    if (input.signal?.aborted === true) {
      // The step already in flight finished; nothing further is taken. Lanes this tree still has
      // running are governed background work, so the stop names them instead of implying "none".
      tasks = input.getTasks() ?? tasks;
      const running = inspectTaskTreeStatus({ dispatch: input.request.continuation.dispatch, tasks }).runningNodes
        .flatMap((node) => typeof node.taskId === "string" && node.taskId.length > 0 ? [node.taskId] : []);
      throw new TaskTreeCancelledError("drive", running);
    }
    const stopBefore = stopReasonBeforeAdvance(current);
    if (stopBefore !== undefined) {
      return driveRun(input.request, initialStatus, current, steps, stopBefore);
    }

    const result = await advanceTaskTree({
      request: {
        continuation: {
          ...input.request.continuation,
          waitMs: 0,
        },
        route: input.request.route,
        ...(input.request.nodeId !== undefined ? { nodeId: input.request.nodeId } : {}),
        ...(input.request.maxMembers !== undefined ? { maxMembers: input.request.maxMembers } : {}),
        ...(input.request.maxConcurrent !== undefined ? { maxConcurrent: input.request.maxConcurrent } : {}),
        ...(input.request.depth !== undefined ? { depth: input.request.depth } : {}),
        ...(input.request.roles !== undefined ? { roles: input.request.roles } : {}),
        ...(input.request.parallelTeams !== undefined ? { parallelTeams: input.request.parallelTeams } : {}),
      },
      tasks,
      start: input.start,
      ...(input.runDirect !== undefined ? { runDirect: input.runDirect } : {}),
      runElastic: input.runElastic,
      delegate: input.delegate,
      ...(input.recordArtifact !== undefined ? { recordArtifact: input.recordArtifact } : {}),
    });

    tasks = input.getTasks() ?? tasks;
    const after = inspectTaskTreeStatus({
      dispatch: input.request.continuation.dispatch,
      tasks,
    });
    const phase = phaseField(result);
    steps.push({
      index: index + 1,
      phase,
      route: input.request.route,
      before: current,
      result,
      after,
    });
    current = after;

    const stopAfter = stopReasonAfterAdvance(result, phase, after);
    if (stopAfter !== undefined) {
      return driveRun(input.request, initialStatus, current, steps, stopAfter);
    }
  }

  return driveRun(input.request, initialStatus, current, steps, stopReasonBeforeAdvance(current) ?? "step_limit");
}

function driveRun(
  request: TaskTreeDriveRequest,
  initialStatus: TaskTreeDriveRun["initialStatus"],
  finalStatus: TaskTreeDriveRun["finalStatus"],
  steps: readonly TaskTreeDriveStep[],
  stopReason: TaskTreeDriveStopReason,
): TaskTreeDriveRun {
  return {
    request,
    initialStatus,
    finalStatus,
    steps: [...steps],
    stopReason,
  };
}

function stopReasonBeforeAdvance(
  status: TaskTreeDriveRun["finalStatus"],
): TaskTreeDriveStopReason | undefined {
  if (status.complete) {
    return "complete";
  }
  if (status.readyBackgroundNodes.length > 0 || status.readyDirectNodes.length > 0 || status.readySocietyNodes.length > 0) {
    return undefined;
  }
  // Nodes that wait for a lane merged in part start only after its /merge-task: waiting longer changes nothing.
  if (status.runningNodes.length === 0 && status.waitingNodes.every((node) => node.taskId === undefined) &&
    status.mergePendingNodes.some((node) => node.mergeReceiptStatus === "applied_in_part")) {
    return "merge_pending";
  }
  if (status.runningNodes.length > 0 || status.waitingNodes.length > 0) {
    return "waiting_or_running";
  }
  if (status.blockedNodes.length > 0) {
    return "blocked";
  }
  if (status.mergePendingNodes.length > 0) {
    return "merge_pending";
  }
  return "idle";
}

function stopReasonAfterAdvance(
  result: JsonObject,
  phase: TaskTreeDriveStep["phase"],
  after: TaskTreeDriveRun["finalStatus"],
): TaskTreeDriveStopReason | undefined {
  if (result.ok === false) {
    const blockedNodeId = directCoordinatorBlockedNodeId(result, phase);
    if (blockedNodeId === undefined) {
      return "step_failed";
    }
    // A coordinator that validly decided "blocked" (naming the missing evidence) did its job: that
    // node is blocked, the drive is not broken. Failing the drive here reported drive_step_failed
    // while background lanes were still running. Keep driving other ready work, so running lanes
    // read as waiting_or_running, unless the same node would simply be selected again.
    return after.readyDirectNodes.some((node) => node.id === blockedNodeId) ? "blocked" : undefined;
  }
  if (phase === "background") {
    return "background_started";
  }
  if (phase === "idle") {
    return "idle";
  }
  return undefined;
}

function directCoordinatorBlockedNodeId(result: JsonObject, phase: TaskTreeDriveStep["phase"]): string | undefined {
  if (phase !== "direct") {
    return undefined;
  }
  const direct = result.result;
  if (typeof direct !== "object" || direct === null || Array.isArray(direct) || direct.reason !== "coordinator_blocked") {
    return undefined;
  }
  const node = direct.node;
  return typeof node === "object" && node !== null && !Array.isArray(node) && typeof node.id === "string"
    ? node.id
    : undefined;
}

function phaseField(value: JsonObject): TaskTreeDriveStep["phase"] {
  const raw = value.phase;
  return raw === "background" || raw === "direct" || raw === "elastic" || raw === "society" ? raw : "idle";
}
