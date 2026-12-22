import { withBuiltInToolIdentity, type JsonValue, type ToolDefinition } from "@omega/core";
import { parseTaskTreeDriveInput } from "./input.js";
import {
  taskTreeDriveResult,
  taskTreeDriveRuntimeUnavailableReceipt,
} from "./receipts.js";
import { driveTaskTree } from "./run.js";
import {
  TASK_TREE_ROUTE_CHOICES,
  taskTreeRouteSchemaDescription,
} from "../task-tree-route-schema.js";
import type {
  CreateTaskTreeDriveToolOptions,
  TaskTreeDriveToolInput,
} from "./types.js";

export function createTaskTreeDriveTool(
  options: CreateTaskTreeDriveToolOptions,
): ToolDefinition<TaskTreeDriveToolInput, JsonValue> {
  return {
    name: "drive_task_tree",
    description:
      "Drive a prior dispatch_task_tree receipt through a bounded sequence of governed steps. It inspects " +
      "whole-tree status, advances ready background, direct, or society nodes, refreshes evidence, and stops on " +
      "completion, running background lanes, blocked state, idle state, or maxSteps. Does not re-plan, merge, or " +
      "claim verification; carries preflightAudit from organism_entry planning snapshots when present.",
    inputSchema: {
      type: "object",
      properties: {
        dispatch: { type: "object", description: "The prior dispatch_task_tree tree receipt. Optional when receiptId/latest/default latest is used." },
        receiptId: { type: "string", description: "Optional durable task-tree receipt id to drive." },
        latest: { type: "boolean", description: "When true and dispatch is omitted, drive the latest durable task-tree receipt in this session." },
        waitMs: { type: "number", description: "Optional bounded wait for running lanes before driving, capped at 2000ms." },
        maxSteps: { type: "number", description: "Maximum advance steps to run in this call. Defaults to 3, capped at 6." },
        maxLaunches: { type: "number", description: "Maximum newly unblocked background lanes to start in a background step. Defaults to 3, capped at 4." },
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
      additionalProperties: false,
    },
    annotations: withBuiltInToolIdentity("drive_task_tree", {
      title: "Drive task tree",
      readOnly: false,
      destructive: false,
      idempotent: false,
      openWorld: false,
      risk: "high",
      approval: {
        mode: "on-risk",
        reason: "May start background lanes or run society members across multiple bounded steps.",
      },
      provenance: { kind: "local", source: "@omega/cli/chat/task-tree-drive-tool" },
    }),
    async execute(rawInput, context): Promise<JsonValue> {
      const parsed = parseTaskTreeDriveInput(rawInput, options.defaultMaxLaunches, options.resolveDispatch);
      if (!parsed.ok) {
        return { ok: false, error: parsed.error };
      }
      const tasks = options.getTasks();
      if (tasks === undefined) {
        return taskTreeDriveRuntimeUnavailableReceipt() as JsonValue;
      }
      if (parsed.request.continuation.waitMs > 0) {
        await options.waitForRunningTasks?.(parsed.request.continuation.waitMs);
      }
      const freshTasks = options.getTasks();
      if (freshTasks === undefined) {
        return taskTreeDriveRuntimeUnavailableReceipt() as JsonValue;
      }
      const run = await driveTaskTree({
        request: parsed.request,
        tasks: freshTasks,
        getTasks: options.getTasks,
        start: options.start,
        ...(options.runDirect !== undefined ? { runDirect: options.runDirect } : {}),
        runElastic: options.runElastic,
        delegate: options.delegate,
        ...(options.recordArtifact !== undefined ? { recordArtifact: options.recordArtifact } : {}),
        // Esc / Ctrl-C / /stop (an interrupted turn, or `/task-tree drive`): no step after the stop.
        ...(context?.signal !== undefined ? { signal: context.signal } : {}),
      });
      return taskTreeDriveResult(run, {
        ...(options.getTools !== undefined ? { tools: options.getTools() } : {}),
      }) as JsonValue;
    },
  };
}
