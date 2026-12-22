import type { OrganismWorkflowChoice } from "../organism-workflow-choice.js";
import { hasAttachmentRefs } from "../image-input.js";
import {
  workflowStatusForRoute,
  type ChatWorkflowStatus,
} from "../workflow-route-status.js";
import { resolveChatWorkflowTaskTreeRoute } from "../workflow-task-tree-routing.js";
import {
  chatWorkflowTurnRouteControlMessage,
  type ChatWorkflowTaskTreeRoute,
  type ChatWorkflowTurnRoute,
  type ChatWorkflowTurnRouteControlMessage,
} from "../workflow-turn-route.js";
import {
  chatWorkflowTaskTreeContinuationControlMessageFromPrompt,
  type ChatWorkflowTaskTreeContinuationControlMessage,
} from "../workflow-task-tree-continuation-control.js";
import {
  chatWorkflowStatusInspectionControlMessage,
  type ChatWorkflowStatusInspectionControlMessage,
} from "../workflow-status-inspection-control.js";

export interface TuiWorkflowTaskTreeEntry {
  readonly taskTreeRoute: ChatWorkflowTaskTreeRoute;
  readonly statusLabel: string;
  readonly workflow: ChatWorkflowStatus;
  readonly routeControl: ChatWorkflowTurnRouteControlMessage;
}

export function resolveTuiWorkflowTaskTreeEntry(input: {
  readonly route: ChatWorkflowTurnRoute;
  readonly choice: OrganismWorkflowChoice;
  readonly multimodalInput?: boolean;
  readonly preferredOrganismTaskTreeRoute?: ChatWorkflowTaskTreeRoute;
}): TuiWorkflowTaskTreeEntry | undefined {
  // Under an operator society/elastic route the TUI already runs an in-process team, and "use the
  // team" is that lane's escape hatch (the fan-out floor notice tells users to say it). Only a
  // request that names the task tree, background lanes or sub-agents takes the governed task tree.
  if (
    (input.route.routeMode === "society" || input.route.routeMode === "elastic") &&
    input.choice.explicitRequestKind === "team"
  ) {
    return undefined;
  }
  const taskTreeRoute = resolveChatWorkflowTaskTreeRoute({
    route: input.route,
    choice: input.choice,
    societyRoutesViaTaskTree: true,
    requireOrganismChoice: true,
    ...(input.multimodalInput !== undefined ? { multimodalInput: input.multimodalInput } : {}),
    ...(input.preferredOrganismTaskTreeRoute !== undefined ? { preferredOrganismTaskTreeRoute: input.preferredOrganismTaskTreeRoute } : {}),
  });
  if (taskTreeRoute === undefined) {
    return undefined;
  }
  const routeControl = chatWorkflowTurnRouteControlMessage(
    { routeMode: "organism", source: input.route.source },
    input.choice,
    { forceTaskTree: true, taskTreeRoute },
  );
  if (routeControl === undefined) {
    return undefined;
  }
  const workflow = workflowStatusForRoute({
    routeMode: "organism",
    choice: input.choice,
    source: input.route.source,
  });
  return {
    taskTreeRoute,
    statusLabel: `workflow: ${taskTreeRoute} task-tree route`,
    workflow: taskTreeRoute === "auto"
      ? workflow
      : {
          ...workflow,
          label: `${taskTreeRoute} task-tree route`,
          detail: taskTreeRoute === "elastic"
            ? "elastic society route through run_task_tree"
            : "fixed society route through run_task_tree",
        },
    routeControl,
  };
}

export function resolveTuiWorkflowRouteControl(input: {
  readonly route: ChatWorkflowTurnRoute;
  readonly choice: OrganismWorkflowChoice;
  readonly taskTreeEntry: TuiWorkflowTaskTreeEntry | undefined;
  readonly multimodalInput?: boolean;
  readonly text?: string;
  /** The chat's workspace root: in Omega's own repository, naming one of its modules is about Omega. */
  readonly workspaceRoot?: string | undefined;
}): ChatWorkflowTurnRouteControlMessage | ChatWorkflowTaskTreeContinuationControlMessage | undefined {
  if (input.route.source === "continuation") return undefined;
  const continuationControl = input.text !== undefined
    ? chatWorkflowTaskTreeContinuationControlMessageFromPrompt(input.text)
    : undefined;
  const multimodalInput = input.multimodalInput ?? (input.text !== undefined && hasAttachmentRefs(input.text));
  // With the turn's text, the control carries Omega's workstream contract only for a turn about Omega.
  const textOption = input.text !== undefined ? { text: input.text, workspaceRoot: input.workspaceRoot } : {};
  const entryControl = input.taskTreeEntry === undefined || input.text === undefined
    ? input.taskTreeEntry?.routeControl
    : chatWorkflowTurnRouteControlMessage(
      { routeMode: "organism", source: input.route.source },
      input.choice,
      { forceTaskTree: true, taskTreeRoute: input.taskTreeEntry.taskTreeRoute, ...textOption },
    ) ?? input.taskTreeEntry.routeControl;
  return continuationControl ?? entryControl ?? (
    multimodalInput ? undefined : chatWorkflowTurnRouteControlMessage(input.route, input.choice, textOption)
  );
}

export function resolveTuiWorkflowStatusControl(input: {
  readonly routeControl: ChatWorkflowTurnRouteControlMessage | ChatWorkflowTaskTreeContinuationControlMessage | undefined;
  readonly text?: string;
}): ChatWorkflowStatusInspectionControlMessage | undefined {
  if (input.routeControl !== undefined || input.text === undefined) {
    return undefined;
  }
  return chatWorkflowStatusInspectionControlMessage(input.text);
}
