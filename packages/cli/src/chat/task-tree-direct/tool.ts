import { withBuiltInToolIdentity, type JsonValue, type ToolDefinition } from "@omega/core";
import { parseTaskTreeDirectInput } from "./input.js";
import {
  taskTreeDirectRuntimeUnavailableReceipt,
} from "./receipts.js";
import {
  runTaskTreeDirect,
  runTaskTreeDirectWithProvider,
} from "./run.js";
import type {
  CreateTaskTreeDirectToolOptions,
  TaskTreeDirectToolInput,
} from "./types.js";

export function createTaskTreeDirectTool(
  options: CreateTaskTreeDirectToolOptions,
): ToolDefinition<TaskTreeDirectToolInput, JsonValue> {
  return {
    name: "run_task_tree_direct",
    description:
      "Run a ready direct coordinator node from a prior dispatch_task_tree receipt through the active model " +
      "provider, grounded in completed background or society evidence. Does not re-plan, merge, spawn society, " +
      "or claim verification.",
    inputSchema: {
      type: "object",
      properties: {
        dispatch: {
          type: "object",
          description: "The prior dispatch_task_tree tree receipt containing task, nodes, and protocol fields.",
        },
        nodeId: {
          type: "string",
          description: "Optional specific direct node id to run. Defaults to the first ready direct node.",
        },
        waitMs: {
          type: "number",
          description: "Optional bounded wait for running background lanes before reading evidence, capped at 2000ms.",
        },
      },
      required: ["dispatch"],
      additionalProperties: false,
    },
    annotations: withBuiltInToolIdentity("run_task_tree_direct", {
      title: "Run task-tree direct coordinator",
      readOnly: false,
      destructive: false,
      idempotent: false,
      openWorld: false,
      risk: "medium",
      approval: {
        mode: "on-risk",
        reason: "Runs a direct coordinator model call using task-tree evidence.",
      },
      provenance: { kind: "local", source: "@omega/cli/chat/task-tree-direct-tool" },
    }),
    async execute(rawInput): Promise<JsonValue> {
      const parsed = parseTaskTreeDirectInput(rawInput);
      if (!parsed.ok) {
        return { ok: false, error: parsed.error };
      }
      const tasks = options.getTasks();
      if (tasks === undefined) {
        return taskTreeDirectRuntimeUnavailableReceipt() as JsonValue;
      }
      if (parsed.request.waitMs > 0) {
        await options.waitForRunningTasks?.(parsed.request.waitMs);
      }
      const freshTasks = options.getTasks();
      if (freshTasks === undefined) {
        return taskTreeDirectRuntimeUnavailableReceipt() as JsonValue;
      }
      return await runTaskTreeDirect({
        request: parsed.request,
        tasks: freshTasks,
        runDirect: (input) => runTaskTreeDirectWithProvider({
          provider: options.providerForNode?.(input.node) ?? options.provider,
          task: input.task,
          node: input.node,
        }),
        ...(options.recordArtifact !== undefined ? { recordArtifact: options.recordArtifact } : {}),
      }) as JsonValue;
    },
  };
}
