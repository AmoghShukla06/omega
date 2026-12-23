import {
  createAgentOrchestrationPlan,
  summarizeAgentOrchestrationPlan,
  type AgentOrchestrationParticipantInput,
  type AgentOrchestrationParticipantRole,
  type AgentOrchestrationWorkItemInput,
  type JsonObject,
  type JsonValue,
  type ModelProvider,
  type ModelResponse,
  type ToolDefinition, withBuiltInToolIdentity,
} from "@omega/core";
import { taskTreePlannerWorkflowRubric } from "./capability-operating-instructions/organism-workflow.js";
import {
  taskTreePlanningIntentPromptLines,
  type TaskTreeOmegaScope, type TaskTreePlanningIntent,
} from "./task-tree-planning-intent.js";
import {
  isRemoteRepoCodingTask,
  REMOTE_REPO_CODING_NEXT_ACTION,
} from "./remote-repo-coding.js";
import { organismEntryPlanWithOrigins as organismEntryFallbackPlan } from "./task-tree-plan-origin.js";
import { hasTaskPlanDependencyCycle } from "./task-tree-graph.js";
import { laneForPlannerNode, withExecutableDirectLanes } from "./task-tree-plan-lanes.js";
import { TASK_TREE_NODE_EVIDENCE_MAX_LENGTH } from "./task-tree-node-evidence.js";
export { laneForRole } from "./task-tree-plan-lanes.js";

export const OMEGA_CHAT_TASK_PLAN_PROTOCOL = "omega-chat-task-plan/v0" as const;

export type ChatTaskPlanRole =
  | "researcher"
  | "coder"
  | "reviewer"
  | "integrator"
  | "memory_steward"
  | "critic"
  | "owner";

export type ChatTaskPlanLane = "direct" | "society" | "researcher" | "coder";

export interface ChatTaskPlanNode {
  readonly id: string;
  readonly title: string;
  readonly objective: string;
  readonly role: ChatTaskPlanRole;
  readonly lane: ChatTaskPlanLane;
  readonly dependsOn: readonly string[];
  readonly successCriteria: readonly string[];
  readonly expectedEvidence: readonly string[];
  /** Paths this node may write; admitted lanes reserve these before launch. */
  readonly writeScope?: readonly string[];
  /** Named resources such as migration:0042 or sequence:invoice; admitted lanes reserve these too. */
  readonly resourceClaims?: readonly string[];
}

export interface ChatTaskPlanTree {
  readonly mode: "tree";
  readonly rationale: string;
  readonly nodes: readonly ChatTaskPlanNode[];
}

export interface ChatTaskPlanSingle {
  readonly mode: "single";
  readonly rationale: string;
}

export type ChatTaskPlan = ChatTaskPlanSingle | ChatTaskPlanTree;

export interface PlanChatTaskTreeInput extends TaskTreeOmegaScope {
  readonly task: string;
  readonly provider: ModelProvider;
  readonly environmentSnapshot?: string;
  readonly complexitySignals?: readonly string[];
  readonly planningIntent?: TaskTreePlanningIntent;
  readonly maxNodes?: number;
  /**
   * The caller's cancel (an interrupted turn or slash command). Forwarded to the planner's model call,
   * and an aborted plan THROWS instead of falling back: a fallback plan would hand the dispatcher work
   * to launch after the user already said stop.
   */
  readonly signal?: AbortSignal;
}

export interface TaskTreePlannerToolInput extends JsonObject {
  readonly task?: JsonValue;
  readonly environmentSnapshot?: JsonValue;
  readonly complexitySignals?: JsonValue;
}

const COORDINATOR_ID = "agent:omega-chat-coordinator";
const DEFAULT_MAX_NODES = 8;
const VALID_ROLES = new Set<ChatTaskPlanRole>([
  "researcher",
  "coder",
  "reviewer",
  "integrator",
  "memory_steward",
  "critic",
  "owner",
]);

function trimString(value: unknown, max = 4000): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed.slice(0, max) : undefined;
}

function requiredTask(input: JsonObject): string | undefined {
  return trimString(input["task"], 12000);
}

function optionalString(input: JsonObject, key: string, max = 4000): string | undefined {
  return trimString(input[key], max);
}

function optionalStringArray(input: JsonObject, key: string): readonly string[] | undefined {
  const value = input[key];
  if (!Array.isArray(value)) return undefined;
  const values = value
    .map((item) => trimString(item, 120))
    .filter((item): item is string => item !== undefined)
    .slice(0, 12);
  return values.length > 0 ? values : undefined;
}

function extractText(response: ModelResponse): string {
  const { content } = response;
  if (typeof content === "string") return content;
  return content
    .map((part) => (part.type === "text" ? part.text : ""))
    .join(" ");
}

function extractJsonObject(text: string): unknown | undefined {
  const fenced = /```(?:json)?\s*(?!\s)([\s\S]*?)```/.exec(text);
  const body = (fenced?.[1] ?? text).trim();
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start < 0 || end <= start) return undefined;
  try {
    return JSON.parse(body.slice(start, end + 1)) as unknown;
  } catch {
    return undefined;
  }
}

function roleFromUnknown(value: unknown): ChatTaskPlanRole {
  const raw = typeof value === "string" ? value.toLowerCase().replace(/[\s-]+/g, "_") : "";
  if (VALID_ROLES.has(raw as ChatTaskPlanRole)) return raw as ChatTaskPlanRole;
  if (raw === "explore" || raw === "explorer" || raw === "research") return "researcher";
  if (raw === "implement" || raw === "implementation" || raw === "builder" || raw === "fix" || raw === "fixer") return "coder";
  if (raw === "test" || raw === "tester" || raw === "qa" || raw === "verify" || raw === "verifier") return "reviewer";
  if (raw === "memory" || raw === "memory-steward") return "memory_steward";
  return "owner";
}

function participantRoleForNode(role: ChatTaskPlanRole): AgentOrchestrationParticipantRole {
  switch (role) {
    case "researcher":
      return "researcher";
    case "reviewer":
      return "reviewer";
    case "integrator":
      return "integrator";
    case "memory_steward":
      return "memory_steward";
    case "critic":
      return "critic";
    case "coder":
    case "owner":
      return "owner";
  }
}

function stringArray(value: unknown, max: number): readonly string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => trimString(item, TASK_TREE_NODE_EVIDENCE_MAX_LENGTH))
    .filter((item): item is string => item !== undefined)
    .slice(0, max);
}

function nodeId(value: unknown, index: number): string {
  const raw = trimString(value, 80)?.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  return raw !== undefined && raw.length > 0 ? raw : `step-${index + 1}`;
}

function parsePlannerReply(text: string, maxNodes: number): ChatTaskPlan {
  const parsed = extractJsonObject(text);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { mode: "single", rationale: "Planner returned no valid JSON object; keep the task on the direct path." };
  }
  const obj = parsed as Record<string, unknown>;
  if (obj["mode"] === "single") {
    return {
      mode: "single",
      rationale: trimString(obj["rationale"], 1000) ?? "Planner chose the direct path.",
    };
  }
  if (obj["mode"] !== "tree") {
    return { mode: "single", rationale: "Planner did not choose tree mode; keep the task on the direct path." };
  }

  const rawNodes = obj["nodes"];
  if (!Array.isArray(rawNodes) || rawNodes.length < 2) {
    return { mode: "single", rationale: "Planner produced fewer than two usable nodes; tree overhead is not justified." };
  }

  const ids = new Set<string>();
  const nodes: ChatTaskPlanNode[] = [];
  for (let index = 0; index < rawNodes.length && nodes.length < maxNodes; index += 1) {
    const raw = rawNodes[index];
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      return { mode: "single", rationale: "Planner returned a malformed node; fail closed to the direct path." };
    }
    const item = raw as Record<string, unknown>;
    const id = nodeId(item["id"], index);
    const objective = trimString(item["objective"] ?? item["goal"] ?? item["task"], 2000);
    if (objective === undefined || ids.has(id)) {
      return { mode: "single", rationale: "Planner returned duplicate ids or an empty objective; fail closed to the direct path." };
    }
    ids.add(id);
    const role = roleFromUnknown(item["role"]);
    const lane = laneForPlannerNode({ lane: item["lane"], role });
    const successCriteria = stringArray(item["successCriteria"] ?? item["success_criteria"] ?? item["doneWhen"], 4);
    const expectedEvidence = stringArray(item["expectedEvidence"] ?? item["expected_evidence"] ?? item["evidence"], 4);
    const scope = item["worktreeScope"] && typeof item["worktreeScope"] === "object" && !Array.isArray(item["worktreeScope"])
      ? item["worktreeScope"] as Record<string, unknown>
      : undefined;
    const writeScope = stringArray(item["writeScope"] ?? scope?.["writeScope"] ?? scope?.["paths"], 16);
    const resourceClaims = stringArray(item["resourceClaims"] ?? item["resources"] ?? item["reservations"], 16);
    nodes.push({
      id,
      title: trimString(item["title"], 120) ?? objective.slice(0, 80),
      objective,
      role,
      lane,
      dependsOn: stringArray(item["dependsOn"] ?? item["depends_on"] ?? item["dependencies"], 8),
      successCriteria: successCriteria.length > 0 ? successCriteria : [`${id} satisfies its objective.`],
      expectedEvidence: expectedEvidence.length > 0 ? expectedEvidence : [`evidence:${id}`],
      ...(writeScope.length > 0 ? { writeScope } : {}),
      ...(resourceClaims.length > 0 ? { resourceClaims } : {}),
    });
  }

  for (const node of nodes) {
    for (const dependency of node.dependsOn) {
      if (!ids.has(dependency)) {
        return { mode: "single", rationale: `Planner referenced unknown dependency ${dependency}; fail closed to the direct path.` };
      }
    }
  }
  if (hasTaskPlanDependencyCycle(nodes)) {
    return { mode: "single", rationale: "Planner returned cyclic dependencies; fail closed to the direct path." };
  }

  return {
    mode: "tree",
    rationale: trimString(obj["rationale"], 1000) ?? `Planned ${nodes.length} dependent work nodes.`,
    nodes,
  };
}

export function computeTaskPlanWaves(nodes: readonly ChatTaskPlanNode[]): readonly (readonly string[])[] {
  const done = new Set<string>();
  let remaining = [...nodes];
  const waves: string[][] = [];
  while (remaining.length > 0) {
    const ready = remaining.filter((node) => node.dependsOn.every((id) => done.has(id)));
    if (ready.length === 0) {
      waves.push(remaining.map((node) => node.id));
      break;
    }
    waves.push(ready.map((node) => node.id));
    for (const node of ready) done.add(node.id);
    const readyIds = new Set(ready.map((node) => node.id));
    remaining = remaining.filter((node) => !readyIds.has(node.id));
  }
  return waves;
}

export function orchestrationForTaskPlan(task: string, plan: ChatTaskPlanTree) {
  const participants: AgentOrchestrationParticipantInput[] = [
    {
      endpoint: { id: COORDINATOR_ID, kind: "agent", agentId: "omega-chat-coordinator", name: "Omega Chat Coordinator" },
      role: "integrator",
      required: true,
    },
    ...plan.nodes.map((node): AgentOrchestrationParticipantInput => ({
      endpoint: { id: `agent:${node.id}`, kind: "agent", agentId: node.id, name: `${node.role} (${node.id})` },
      role: participantRoleForNode(node.role),
      required: true,
      capabilities: [node.role, node.lane],
      metadata: { planNodeId: node.id, lane: node.lane } as JsonObject,
    })),
  ];
  const workItems: AgentOrchestrationWorkItemInput[] = plan.nodes.map((node) => ({
    id: node.id,
    title: node.title,
    objective: node.objective,
    ownerId: `agent:${node.id}`,
    dependsOn: node.dependsOn,
    successCriteria: node.successCriteria,
    expectedEvidence: node.expectedEvidence,
    priority: "normal",
    metadata: {
      protocol: OMEGA_CHAT_TASK_PLAN_PROTOCOL,
      role: node.role,
      lane: node.lane,
      executes: false,
      verified: false,
    } as JsonObject,
  }));
  return createAgentOrchestrationPlan({
    objective: task,
    initiator: { id: COORDINATOR_ID, kind: "agent", agentId: "omega-chat-coordinator", name: "Omega Chat Coordinator" },
    participants,
    workItems,
    mergeStrategy: "owner_integrates",
    learningLoop: { mode: "off" },
    metadata: {
      protocol: OMEGA_CHAT_TASK_PLAN_PROTOCOL,
      planner: "omega-chat",
      executes: false,
      verified: false,
    } as JsonObject,
  });
}

function buildPlannerPrompt(input: PlanChatTaskTreeInput): string {
  const parts = [
    "Plan this Omega chat task using generic Omega work primitives.",
    "Return JSON only.",
    "Use mode \"single\" when a direct answer or a single tool call is enough.",
    "Use mode \"tree\" only when an explicit dependency tree helps route work across society, background lanes, tools, memory, or review.",
    "For remote repository coding tasks that name owner/repo or a GitHub URL and require cloning, do not plan a read-only researcher node to acquire or clone the repo; foreground shell/file/edit tools must clone the target checkout before background lanes inspect or modify it.",
    ...taskTreePlannerWorkflowRubric(),
    ...taskTreePlanningIntentPromptLines(input.planningIntent, input.task, input.workstreamContract !== undefined),
    "Do not claim the work is done. This planner only plans; it does not execute or verify.",
    "",
    "JSON shapes:",
    "{\"mode\":\"single\",\"rationale\":\"why direct is enough\"}",
    "{\"mode\":\"tree\",\"rationale\":\"why a tree helps\",\"nodes\":[{\"id\":\"step-1\",\"title\":\"short name\",\"objective\":\"concrete work to do\",\"role\":\"researcher|coder|reviewer|integrator|memory_steward|critic|owner\",\"lane\":\"researcher|coder|society|direct\",\"dependsOn\":[],\"successCriteria\":[\"falsifiable done condition\"],\"expectedEvidence\":[\"evidence expected from this step\"],\"writeScope\":[\"packages/example/src/file.ts\"],\"resourceClaims\":[\"migration:0042\"]}]}",
    "Lane is optional. When supplied, use researcher/coder for background work, society for governed synthesis, and direct for a user-facing coordinator decision that should still be receipt-visible.",
    "A direct node has no tools and only decides from the task and its dependencies' evidence; never put executable work (running, editing, testing, researching) on a direct node — use researcher/coder lanes for it.",
    "",
    "Dependency rules: ids must be unique; dependencies must reference prior or peer node ids; the dependency graph must be acyclic; keep 2-8 nodes.",
    `Task:\n${input.task}`,
  ];
  if (input.environmentSnapshot !== undefined) {
    parts.push(`Environment snapshot:\n${input.environmentSnapshot}`);
  }
  if (input.complexitySignals !== undefined && input.complexitySignals.length > 0) {
    parts.push(`Complexity signals: ${input.complexitySignals.join(", ")}`);
  }
  return parts.join("\n\n");
}

/**
 * Thrown when the caller cancelled a task-tree operation: nothing further may be planned, launched or
 * driven after it. Named `AbortError` so every abort classifier treats it as a cancel, not a failure.
 *
 * A stop after dispatch does NOT stop lanes that had already started: they are governed background
 * work. The error names them (`startedTaskIds` + the message), so a stopped `/task-tree run` never
 * reads as "nothing is running" while lanes still spend.
 */
export class TaskTreeCancelledError extends Error {
  /** Background lanes that had already started when the stop landed; they keep running. */
  readonly startedTaskIds: readonly string[];
  constructor(stage: "planning" | "dispatch" | "drive" = "planning", startedTaskIds: readonly string[] = []) {
    super(taskTreeCancelledMessage(stage, startedTaskIds));
    this.name = "AbortError";
    this.startedTaskIds = [...startedTaskIds];
  }
}

function taskTreeCancelledMessage(stage: "planning" | "dispatch" | "drive", startedTaskIds: readonly string[]): string {
  if (stage === "planning") return "Task-tree planning was cancelled before a plan was produced.";
  const count = startedTaskIds.length;
  if (stage === "dispatch" && count === 0) {
    return "The task tree was cancelled after dispatch; no lane had started, so nothing is running.";
  }
  const head = stage === "dispatch"
    ? "The task tree was cancelled after dispatch; nothing further was driven."
    : "The task tree drive was stopped; no further step was taken.";
  if (count === 0) return `${head} Nothing it started is still running.`;
  const lanes = count === 1 ? "1 lane that had already started keeps" : `${count} lanes that had already started keep`;
  const stop = count === 1 ? "stop it" : "stop one";
  return `${head} ${lanes} running in the background (${startedTaskIds.join(", ")}) — see /tasks, or ${stop} with /cancel-task <id>.`;
}

function throwIfPlanningCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw new TaskTreeCancelledError("planning");
}

/**
 * Settle with the cancel even when the provider ignores `request.signal`: the plan is thrown away
 * either way, and the caller must be free to stop waiting the moment the user said stop.
 */
function untilPlanningCancelled<T>(operation: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return operation;
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new TaskTreeCancelledError("planning"));
    // Always observe the operation, even when the stop already won, so its late rejection is handled.
    operation.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export async function planChatTaskTree(input: PlanChatTaskTreeInput): Promise<ChatTaskPlan> {
  throwIfPlanningCancelled(input.signal);
  const withOrganismFallback = (plan: ChatTaskPlan): ChatTaskPlan => {
    const planned = organismEntryFallbackPlan({
      task: input.task,
      plan, workstreamContract: input.workstreamContract,
      ...(input.planningIntent !== undefined ? { planningIntent: input.planningIntent } : {}),
      ...(input.environmentSnapshot !== undefined ? { environmentSnapshot: input.environmentSnapshot } : {}),
      ...(input.complexitySignals !== undefined ? { complexitySignals: input.complexitySignals } : {}),
    });
    // After every repair: a lane repair may also mark a final node direct.
    return planned.mode === "tree" ? { ...planned, nodes: withExecutableDirectLanes(planned.nodes) } : planned;
  };
  try {
    const maxNodes = Math.max(2, Math.min(input.maxNodes ?? DEFAULT_MAX_NODES, DEFAULT_MAX_NODES));
    const response = await untilPlanningCancelled(input.provider.generate({
      agent: {
        id: "omega-chat-task-planner",
        name: "Omega Chat Task Planner",
        instructions:
          "You produce generic dependency plans for Omega Chat. You never use domain-specific assumptions, " +
          "and you never claim execution or verification happened.",
        model: input.provider.id,
      },
      messages: [{ role: "user", content: buildPlannerPrompt(input) }],
      tools: [],
      modalities: ["text"],
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
    }), input.signal);
    throwIfPlanningCancelled(input.signal);
    const plan = parsePlannerReply(extractText(response), maxNodes);
    return withOrganismFallback(plan);
  } catch {
    // Cancellation is not a planner failure: never substitute a fallback plan for a stopped one.
    throwIfPlanningCancelled(input.signal);
    return withOrganismFallback({
      mode: "single",
      rationale: "Planner model failed; deterministic fallback is required.",
    });
  }
}

function nextActionsForPlan(task: string, plan: ChatTaskPlan): readonly string[] {
  if (plan.mode === "single") {
    return [
      ...(isRemoteRepoCodingTask(task) ? [REMOTE_REPO_CODING_NEXT_ACTION] : []),
      "Answer directly or use the ordinary Omega tool needed for the task.",
    ];
  }
  const hasResearcher = plan.nodes.some((node) => node.lane === "researcher");
  const hasCoder = plan.nodes.some((node) => node.lane === "coder");
  return [
    ...(isRemoteRepoCodingTask(task) ? [REMOTE_REPO_CODING_NEXT_ACTION] : []),
    "Use delegate_to_society when you want Omega to execute the whole planned tree as a society turn.",
    ...(hasResearcher ? ["Use start_background_task with agent=researcher for independent read-only research nodes."] : []),
    ...(hasCoder ? ["Use start_background_task with agent=coder for implementation or test nodes that should run in an isolated worktree."] : []),
    "Use schedule_task only when a planned node should run later or under a future condition.",
    "Treat this as a plan until execution tools and verification receipts actually run.",
  ];
}

function resultForPlan(task: string, plan: ChatTaskPlan): JsonValue {
  if (plan.mode === "single") {
    return {
      ok: true,
      protocol: OMEGA_CHAT_TASK_PLAN_PROTOCOL,
      mode: "single",
      executes: false,
      verified: false,
      rationale: plan.rationale,
      task,
      nextActions: [...nextActionsForPlan(task, plan)],
    };
  }
  const orchestrationPlan = orchestrationForTaskPlan(task, plan);
  const waves = computeTaskPlanWaves(plan.nodes);
  return {
    ok: true,
    protocol: OMEGA_CHAT_TASK_PLAN_PROTOCOL,
    mode: "tree",
    executes: false,
    verified: false,
    rationale: plan.rationale,
    task,
    root: {
      id: "root",
      objective: task,
      children: plan.nodes.map((node) => node.id),
    },
    nodes: plan.nodes as unknown as JsonValue,
    waves: waves as unknown as JsonValue,
    orchestration: {
      summary: summarizeAgentOrchestrationPlan(orchestrationPlan),
      workItemIds: orchestrationPlan.workItems.map((item) => item.id),
    },
    nextActions: [...nextActionsForPlan(task, plan)],
  };
}

export function createTaskTreePlannerTool(provider: ModelProvider): ToolDefinition<TaskTreePlannerToolInput, JsonValue> {
  return {
    name: "plan_task_tree",
    description:
      "Plan a generic dependency tree for a complex Omega chat task without executing it. " +
      "Use before society/background/scheduled distribution when you need explicit nodes, dependencies, waves, and lane hints. " +
      "This is planning-only: it does not verify or run subtasks.",
    inputSchema: {
      type: "object",
      properties: {
        task: { type: "string", description: "The user task to plan." },
        environmentSnapshot: { type: "string", description: "Optional local context summary relevant to planning." },
        complexitySignals: {
          type: "array",
          items: { type: "string" },
          description: "Optional signals such as multi-file, parallel research, implementation, review, or time-based work.",
        },
      },
      required: ["task"],
      additionalProperties: false,
    },
    annotations: withBuiltInToolIdentity("plan_task_tree", {
      title: "Plan task tree",
      readOnly: true,
      destructive: false,
      idempotent: false,
      openWorld: false,
      risk: "low",
      approval: { mode: "never", reason: "Planning only; no workspace mutation, execution, scheduling, or external side effects." },
      provenance: { kind: "local", source: "@omega/cli/chat/task-tree-tool" },
    }),
    async execute(rawInput, context): Promise<JsonValue> {
      const task = requiredTask(rawInput);
      if (task === undefined) {
        return { ok: false, error: "plan_task_tree needs a non-empty `task`." };
      }
      const signal = context?.signal;
      const environmentSnapshot = optionalString(rawInput, "environmentSnapshot", 4000);
      const complexitySignals = optionalStringArray(rawInput, "complexitySignals");
      const input: PlanChatTaskTreeInput = {
        task,
        provider,
        ...(environmentSnapshot !== undefined ? { environmentSnapshot } : {}),
        ...(complexitySignals !== undefined ? { complexitySignals } : {}),
        ...(signal !== undefined ? { signal } : {}),
      };
      const plan = await planChatTaskTree(input);
      return resultForPlan(task, plan);
    },
  };
}
