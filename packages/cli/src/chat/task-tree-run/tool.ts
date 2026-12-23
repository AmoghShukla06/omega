import { withBuiltInToolIdentity, type JsonValue, type ToolDefinition } from "@omega/core";
import { parseTaskTreeRunInput } from "./input.js";
import {
  taskTreeRunResult,
  taskTreeRunRuntimeUnavailableReceipt,
} from "./receipts.js";
import { runTaskTree } from "./run.js";
import {
  TASK_TREE_ROUTE_CHOICES,
  taskTreeRouteSchemaDescription,
} from "../task-tree-route-schema.js";
import type {
  CreateTaskTreeRunToolOptions,
  TaskTreeRunToolInput,
} from "./types.js";

export function createTaskTreeRunTool(
  options: CreateTaskTreeRunToolOptions,
): ToolDefinition<TaskTreeRunToolInput, JsonValue> {
  return {
    name: "run_task_tree",
    description:
      "One-call path for a new complex Omega chat task: plan a generic dependency tree, dispatch ready " +
      "background lanes, optionally wait briefly for fast lanes, and drive ready direct coordinator nodes and " +
      "society nodes through the bounded task-tree driver when possible. Returns preflightAudit from organism_entry snapshots when " +
      "present. Does not re-plan, merge, or claim verification.",
    inputSchema: {
      type: "object",
      properties: {
        task: { type: "string", description: "The user task to plan, dispatch, and drive." },
        environmentSnapshot: { type: "string", description: "Optional local context summary relevant to planning." },
        complexitySignals: {
          type: "array",
          items: { type: "string" },
          description: "Optional signals such as multi-file, parallel research, implementation, review, or time-based work.",
        },
        planningIntent: {
          type: "string",
          enum: ["auto", "organism_entry"],
          description: "Optional workflow-routing intent. Usually omitted except for deterministic organism entry.",
        },
        workstreamContract: {
          type: "object",
          description: "Optional organism-entry workstream contract from workflow route control; kept only when the task itself is about Omega.",
        },
        waitMs: { type: "number", description: "Optional bounded wait after dispatching background lanes, capped at 2000ms." },
        maxSteps: { type: "number", description: "Maximum drive steps after dispatch. Defaults to 3, capped at 6." },
        maxLaunches: { type: "number", description: "Maximum newly unblocked background lanes to start. Defaults to 3, capped at 4." },
        allowedAgents: {
          type: "array",
          items: { type: "string", enum: ["researcher", "coder"] },
          description: "Optional background lane allowlist. Defaults to researcher and coder.",
        },
        route: {
          type: "string",
          enum: [...TASK_TREE_ROUTE_CHOICES],
          description: taskTreeRouteSchemaDescription("drive"),
        },
        nodeId: { type: "string", description: "Optional node id matching the selected route: direct for direct coordinator nodes, elastic/society for society nodes." },
        maxMembers: { type: "number", description: "Maximum elastic members: any number, 6 unless set." },
        maxConcurrent: { type: "number", description: "Maximum concurrent elastic members: 3 unless set, at most the host's width (6 unless the host raised it)." },
        depth: { type: "number", description: "Optional delegated-society recursion depth, up to delegate_to_society's own limit." },
        roles: {
          type: "array",
          items: { type: "string" },
          description: "Optional delegated-society role roster.",
        },
        parallelTeams: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional delegated-society independent root teams to seed in parallel. " +
            "Use for isolated or merge-gated branches. Every named team runs.",
        },
      },
      required: ["task"],
      additionalProperties: false,
    },
    annotations: withBuiltInToolIdentity("run_task_tree", {
      title: "Run task tree",
      readOnly: false,
      destructive: false,
      idempotent: false,
      openWorld: false,
      risk: "high",
      approval: {
        mode: "on-risk",
        reason: "May plan work, start background lanes, or run society members.",
      },
      provenance: { kind: "local", source: "@omega/cli/chat/task-tree-run-tool" },
    }),
    async execute(rawInput, context): Promise<JsonValue> {
      const parsed = parseTaskTreeRunInput(rawInput, options.defaultMaxLaunches, options.workspaceRoot);
      if (!parsed.ok) {
        return { ok: false, error: parsed.error };
      }
      const tasks = options.getTasks();
      if (tasks === undefined) {
        return taskTreeRunRuntimeUnavailableReceipt() as JsonValue;
      }
      const run = await runTaskTree({
        request: parsed.request,
        getTasks: options.getTasks,
        provider: options.provider,
        start: options.start,
        ...(options.runDirect !== undefined ? { runDirect: options.runDirect } : {}),
        runElastic: options.runElastic,
        delegate: options.delegate,
        ...(options.waitForRunningTasks !== undefined ? { waitForRunningTasks: options.waitForRunningTasks } : {}),
        ...(options.recordArtifact !== undefined ? { recordArtifact: options.recordArtifact } : {}),
        ...(context?.signal !== undefined ? { signal: context.signal } : {}),
        ...(options.onPlan !== undefined ? { onPlan: options.onPlan } : {}),
        ...(options.workspaceRoot !== undefined ? { workspaceRoot: options.workspaceRoot } : {}),
      });
      return taskTreeRunResult(run, {
        ...(options.getTools !== undefined ? { tools: options.getTools() } : {}),
      }) as JsonValue;
    },
  };
}
