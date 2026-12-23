import { withBuiltInToolIdentity, type JsonValue, type ToolDefinition } from "@omega/core";
import { parseTaskTreeAdvanceInput } from "./input.js";
import {
  taskTreeAdvanceRuntimeUnavailableReceipt,
} from "./receipts.js";
import { advanceTaskTree } from "./run.js";
import {
  TASK_TREE_ROUTE_CHOICES,
  taskTreeRouteSchemaDescription,
} from "../task-tree-route-schema.js";
import type {
  CreateTaskTreeAdvanceToolOptions,
  TaskTreeAdvanceToolInput,
} from "./types.js";

export function createTaskTreeAdvanceTool(
  options: CreateTaskTreeAdvanceToolOptions,
): ToolDefinition<TaskTreeAdvanceToolInput, JsonValue> {
  return {
    name: "advance_task_tree",
    description:
      "Advance a prior dispatch_task_tree receipt by one governed step. Starts newly unblocked background lanes " +
      "first; if none start, runs ready direct coordinator nodes through the direct path before society nodes, " +
      "uses delegated fixed society for contracted workstream nodes with parallelTeams, and otherwise uses " +
      "elastic/delegated society when requested. Supply retryTaskId to explicitly rerun one failed node through its original lane: a settled researcher/coder execution, or a direct/elastic/society artifact. Ordinary retries use the active user turn's shared budget; an exhausted turn must wait for a new user turn. Does not re-plan, merge, or claim verification.",
    inputSchema: {
      type: "object",
      properties: {
        dispatch: { type: "object", description: "The prior dispatch_task_tree tree receipt. Optional when receiptId or latest is supplied." },
        receiptId: { type: "string", description: "Optional durable task-tree receipt id to recover for this advance step." },
        latest: { type: "boolean", description: "When true and dispatch is omitted, use the latest durable task-tree receipt in this session." },
        waitMs: { type: "number", description: "Optional bounded wait for running lanes, capped at 2000ms." },
        maxLaunches: { type: "number", description: "Maximum newly unblocked background lanes to start now. Defaults to 3, capped at 4." },
        allowedAgents: {
          type: "array",
          items: { type: "string", enum: ["researcher", "coder"] },
          description: "Optional background lane allowlist. Defaults to researcher and coder.",
        },
        route: {
          type: "string",
          enum: [...TASK_TREE_ROUTE_CHOICES],
          description: taskTreeRouteSchemaDescription("advance"),
        },
        nodeId: { type: "string", description: "Optional node id matching the selected route: direct coordinator, elastic/society, or the original background node when explicitly retrying." },
        retryTaskId: { type: "string", description: "Explicitly retry this failed durable task-tree execution (bg-N), through its original lane only. Researcher/coder require a settled native execution receipt and the active user turn's shared budget; direct/elastic/society require their failed artifact. Requires the original dispatch receipt or receiptId/latest; preserves the failed record and appends a new attempt. No automatic retries." },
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
      additionalProperties: false,
    },
    annotations: withBuiltInToolIdentity("advance_task_tree", {
      title: "Advance task tree",
      readOnly: false,
      destructive: false,
      idempotent: false,
      openWorld: false,
      risk: "high",
      approval: {
        mode: "on-risk",
        reason: "May start background lanes or run society members.",
      },
      provenance: { kind: "local", source: "@omega/cli/chat/task-tree-advance-tool" },
    }),
    async execute(rawInput): Promise<JsonValue> {
      const parsed = parseTaskTreeAdvanceInput(rawInput, options.defaultMaxLaunches, options.resolveDispatch);
      if (!parsed.ok) {
        return { ok: false, error: parsed.error };
      }
      const tasks = options.getTasks();
      if (tasks === undefined) {
        return taskTreeAdvanceRuntimeUnavailableReceipt() as JsonValue;
      }
      if (parsed.request.continuation.waitMs > 0) {
        await options.waitForRunningTasks?.(parsed.request.continuation.waitMs);
      }
      const freshTasks = options.getTasks();
      if (freshTasks === undefined) {
        return taskTreeAdvanceRuntimeUnavailableReceipt() as JsonValue;
      }
      return await advanceTaskTree({
        request: parsed.request,
        tasks: freshTasks,
        start: options.start,
        ...(options.runDirect !== undefined ? { runDirect: options.runDirect } : {}),
        runElastic: options.runElastic,
        delegate: options.delegate,
        ...(options.recordArtifact !== undefined ? { recordArtifact: options.recordArtifact } : {}),
      }) as JsonValue;
    },
  };
}
