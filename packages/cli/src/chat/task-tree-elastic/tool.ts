import { withBuiltInToolIdentity, type JsonValue, type ToolDefinition } from "@omega/core";
import { parseTaskTreeElasticInput } from "./input.js";
import {
  taskTreeElasticRuntimeUnavailableReceipt,
} from "./receipts.js";
import { runTaskTreeElastic } from "./run.js";
import type {
  CreateTaskTreeElasticToolOptions,
  TaskTreeElasticToolInput,
} from "./types.js";

export function createTaskTreeElasticTool(
  options: CreateTaskTreeElasticToolOptions,
): ToolDefinition<TaskTreeElasticToolInput, JsonValue> {
  return {
    name: "run_task_tree_elastic",
    description:
      "Run a ready society-lane node from a prior dispatch_task_tree receipt through the elastic fork-join " +
      "society path, grounded in completed background task evidence. Membership scales to the node work. Does " +
      "not run direct coordinator nodes, re-plan, merge, or claim verification.",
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
        maxMembers: {
          type: "number",
          description: "Maximum elastic members for this node: any number, 6 unless set.",
        },
        maxConcurrent: {
          type: "number",
          description: "Maximum concurrent elastic members for this node: any number, 3 unless set; the run's member limit bounds how many work at once.",
        },
      },
      required: ["dispatch"],
      additionalProperties: false,
    },
    annotations: withBuiltInToolIdentity("run_task_tree_elastic", {
      title: "Run task-tree elastic society",
      readOnly: false,
      destructive: false,
      idempotent: false,
      openWorld: false,
      risk: "medium",
      approval: {
        mode: "on-risk",
        reason: "Runs an elastic fork-join society using background task evidence.",
      },
      provenance: { kind: "local", source: "@omega/cli/chat/task-tree-elastic-tool" },
    }),
    async execute(rawInput): Promise<JsonValue> {
      const parsed = parseTaskTreeElasticInput(rawInput);
      if (!parsed.ok) {
        return { ok: false, error: parsed.error };
      }
      const tasks = options.getTasks();
      if (tasks === undefined) {
        return taskTreeElasticRuntimeUnavailableReceipt() as JsonValue;
      }
      if (parsed.request.waitMs > 0) {
        await options.waitForRunningTasks?.(parsed.request.waitMs);
      }
      const freshTasks = options.getTasks();
      if (freshTasks === undefined) {
        return taskTreeElasticRuntimeUnavailableReceipt() as JsonValue;
      }
      return await runTaskTreeElastic({
        request: parsed.request,
        tasks: freshTasks,
        runElastic: options.runElastic,
        ...(options.recordArtifact !== undefined ? { recordArtifact: options.recordArtifact } : {}),
      }) as JsonValue;
    },
  };
}
