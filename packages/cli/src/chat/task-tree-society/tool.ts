import { withBuiltInToolIdentity, type JsonValue, type ToolDefinition } from "@omega/core";
import { parseTaskTreeSocietyInput } from "./input.js";
import { taskTreeSocietyRuntimeUnavailableReceipt } from "./receipts.js";
import { runTaskTreeSociety } from "./run.js";
import type {
  CreateTaskTreeSocietyToolOptions,
  TaskTreeSocietyToolInput,
} from "./types.js";

export function createTaskTreeSocietyTool(
  options: CreateTaskTreeSocietyToolOptions,
): ToolDefinition<TaskTreeSocietyToolInput, JsonValue> {
  return {
    name: "run_task_tree_society",
    description:
      "Run a ready society-lane node from a prior dispatch_task_tree receipt through the existing " +
      "delegate_to_society executor, grounded in completed background task evidence. Does not re-plan, merge, " +
      "run direct coordinator nodes, or claim verification.",
    inputSchema: {
      type: "object",
      properties: {
        dispatch: {
          type: "object",
          description: "The prior dispatch_task_tree tree receipt containing task, nodes, and protocol fields.",
        },
        nodeId: {
          type: "string",
          description: "Optional specific society node id to run. Defaults to the first ready society node.",
        },
        waitMs: {
          type: "number",
          description: "Optional bounded wait for running background lanes before reading evidence, capped at 2000ms.",
        },
        depth: {
          type: "number",
          description: "Optional society recursion depth passed to delegate_to_society, up to its own limit.",
        },
        roles: {
          type: "array",
          items: { type: "string" },
          description: "Optional society role roster passed to delegate_to_society.",
        },
        parallelTeams: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional independent root teams to seed as parallel child societies. " +
            "Use when branches have isolated artifacts/workspaces or are merge-gated. Depth should be 2+.",
        },
      },
      required: ["dispatch"],
      additionalProperties: false,
    },
    annotations: withBuiltInToolIdentity("run_task_tree_society", {
      title: "Run task-tree society",
      readOnly: false,
      destructive: false,
      idempotent: false,
      openWorld: false,
      risk: "medium",
      approval: {
        mode: "on-risk",
        reason: "Runs a delegated society of sub-agents using background task evidence.",
      },
      provenance: { kind: "local", source: "@omega/cli/chat/task-tree-society-tool" },
    }),
    async execute(rawInput): Promise<JsonValue> {
      const parsed = parseTaskTreeSocietyInput(rawInput);
      if (!parsed.ok) {
        return { ok: false, error: parsed.error };
      }
      const tasks = options.getTasks();
      if (tasks === undefined) {
        return taskTreeSocietyRuntimeUnavailableReceipt() as JsonValue;
      }
      if (parsed.request.waitMs > 0) {
        await options.waitForRunningTasks?.(parsed.request.waitMs);
      }
      const freshTasks = options.getTasks();
      if (freshTasks === undefined) {
        return taskTreeSocietyRuntimeUnavailableReceipt() as JsonValue;
      }
      return await runTaskTreeSociety({
        request: parsed.request,
        tasks: freshTasks,
        delegate: options.delegate,
        ...(options.recordArtifact !== undefined ? { recordArtifact: options.recordArtifact } : {}),
      }) as JsonValue;
    },
  };
}
