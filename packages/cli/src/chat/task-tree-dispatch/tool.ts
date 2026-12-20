import { withBuiltInToolIdentity, type JsonValue, type ToolDefinition } from "@omega/core";
import {
  dispatchLimits,
  optionalDispatchString,
  optionalDispatchStringArray,
  requiredDispatchTask,
} from "./input.js";
import { dispatchChatTaskTree } from "./dispatch.js";
import type {
  CreateTaskTreeDispatchToolOptions,
  TaskTreeDispatchToolInput,
} from "./types.js";

export function createTaskTreeDispatchTool(
  options: CreateTaskTreeDispatchToolOptions,
): ToolDefinition<TaskTreeDispatchToolInput, JsonValue> {
  return {
    name: "dispatch_task_tree",
    description:
      "Plan a generic dependency tree for a complex Omega chat task, then start only the first dependency-ready " +
      "researcher/coder background lanes through the governed background runtime. Returns deferred nodes honestly; " +
      "includes preflightAudit from organism_entry planning snapshots when present; does not verify or merge completed work.",
    inputSchema: {
      type: "object",
      properties: {
        task: { type: "string", description: "The user task to plan and dispatch." },
        environmentSnapshot: { type: "string", description: "Optional local context summary relevant to planning." },
        complexitySignals: {
          type: "array",
          items: { type: "string" },
          description: "Optional signals such as multi-file, parallel research, implementation, review, or time-based work.",
        },
        maxLaunches: {
          type: "number",
          description: "Maximum dependency-ready background lanes to start now. Defaults to 3, capped at 4.",
        },
        allowedAgents: {
          type: "array",
          items: { type: "string", enum: ["researcher", "coder"] },
          description: "Optional background lane allowlist. Defaults to researcher and coder.",
        },
      },
      required: ["task"],
      additionalProperties: false,
    },
    annotations: withBuiltInToolIdentity("dispatch_task_tree", {
      title: "Dispatch task tree",
      readOnly: false,
      destructive: false,
      idempotent: false,
      openWorld: false,
      risk: "high",
      approval: {
        mode: "on-risk",
        reason: "Plans work and starts autonomous background sub-agent lanes.",
      },
      provenance: { kind: "local", source: "@omega/cli/chat/task-tree-dispatch-tool" },
    }),
    async execute(rawInput, context): Promise<JsonValue> {
      const task = requiredDispatchTask(rawInput);
      if (task === undefined) {
        return { ok: false, error: "dispatch_task_tree needs a non-empty `task`." };
      }
      const limits = dispatchLimits(rawInput, options.defaultMaxLaunches);
      const environmentSnapshot = optionalDispatchString(rawInput, "environmentSnapshot", 4000);
      const complexitySignals = optionalDispatchStringArray(rawInput, "complexitySignals");
      return await dispatchChatTaskTree({
        task,
        provider: options.provider,
        start: options.start,
        ...(options.getTools !== undefined ? { tools: options.getTools() } : {}),
        maxLaunches: limits.maxLaunches,
        allowedAgents: limits.allowedAgents,
        ...(environmentSnapshot !== undefined ? { environmentSnapshot } : {}),
        ...(complexitySignals !== undefined ? { complexitySignals } : {}),
        ...(options.claims !== undefined ? { claims: options.claims } : {}),
        ...(context?.signal !== undefined ? { signal: context.signal } : {}),
      }) as unknown as JsonValue;
    },
  };
}
