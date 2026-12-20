import type { JsonValue, ToolDefinition } from "@omega/core";
import type { ChatBackgroundTaskOrigin } from "./background-task-origin.js";
import type { ChatBackgroundScriptLaneRef } from "./background-script-lane.js";
import type { OrchestrationRosterBinding } from "./orchestration-script-journal.js";
import type { ChatSubAgentDescriptor } from "./subagents.js";
import { CHAT_MEMORY_MODES, isChatMemoryMode, type ChatMemoryMode } from "./memory-mode.js";

export interface BackgroundTaskToolInput {
  /** Which built-in subagent lane to start. `coder` gets an isolated worktree when available. */
  readonly agent?: string;
  /** The background task to run. */
  readonly task?: string;
  /** Conversation context for the lane; defaults to inheriting the current chat. */
  readonly memory?: ChatMemoryMode;
}

export interface BackgroundTaskToolStartSpec {
  readonly agentId: string;
  readonly task: string;
  /** Conversation context for the lane; defaults to inheriting the current chat. */
  readonly memory?: ChatMemoryMode;
  readonly origin?: ChatBackgroundTaskOrigin;
  /** Host-only: a governed original-node retry, never accepted in the public start tool input. */
  readonly retryOfTaskId?: string;
  /** Host-only: the orchestration-script step this lane runs, so a relaunch of the run can adopt it. */
  readonly scriptLane?: ChatBackgroundScriptLaneRef;
  /** Host-only: the read-only roster bound to an orchestration script's approval. */
  readonly approvedScriptRoster?: OrchestrationRosterBinding;
  /** Host-only: the agent definition bound to the script lane's journaled step. */
  readonly scriptAgentFingerprint?: string;
  /** Host-only: live check for a card requirement on an automatically approved script's lane. */
  readonly isScriptPermissionApprovalRequired?: () => boolean;
  /** Host-only: refuse the launch unless the selected agent is read-only. */
  readonly requireReadOnly?: boolean;
  /** Host-only: tool calls this lane may make (on top of the turn's shared allowance). */
  readonly maxToolCalls?: number;
  /** Host-only: false starts the lane without the chat history. Absent means true. */
  readonly carryHistory?: boolean;
}

export interface BackgroundTaskToolStartResult {
  readonly ok: boolean;
  readonly id?: string;
  readonly agent?: string;
  readonly task?: string;
  readonly status?: string;
  readonly memoryMode?: ChatMemoryMode;
  readonly scope?: ChatSubAgentDescriptor["scope"];
  readonly worktree?: { readonly path: string; readonly branch: string; readonly baseRef: string };
  readonly inspectCommand?: string;
  readonly mergeCommand?: string;
  readonly cancelCommand?: string;
  readonly origin?: ChatBackgroundTaskOrigin;
  readonly reason?: string;
  readonly error?: string;
  /** No execution was admitted; the caller may continue in a later user turn. */
  readonly deferred?: boolean;
  /** True when the lane runs without an isolated worktree and can only propose changes. */
  readonly artifactOnly?: boolean;
  /** Environmental reason a write-scoped lane had no worktree (e.g. `not_git_workspace`). */
  readonly worktreeUnavailableReason?: string;
}

export function createBackgroundTaskTool(
  start: (spec: BackgroundTaskToolStartSpec) => Promise<BackgroundTaskToolStartResult> | BackgroundTaskToolStartResult,
): ToolDefinition {
  return {
    name: "start_background_task",
    description:
      "Start a governed background sub-agent lane for work that can run in parallel with the main chat. " +
      "Use `researcher` for read-only investigation and `coder` for implementation work; coder lanes run in " +
      "an isolated git worktree when available and never merge automatically. Requires user approval.",
    inputSchema: {
      type: "object",
      properties: {
        agent: { type: "string", enum: ["researcher", "coder"], description: "background lane to run; default researcher" },
        task: { type: "string", description: "the concrete background task to run" },
        memory: { type: "string", enum: [...CHAT_MEMORY_MODES], description: "conversation context: isolate, inherit, or a bounded summary; default inherit" },
      },
      required: ["task"],
      additionalProperties: false,
    },
    annotations: {
      readOnly: false,
      destructive: false,
      idempotent: false,
      openWorld: false,
      risk: "high",
      approval: { mode: "on-risk", reason: "Starts a background sub-agent lane that may perform autonomous work." },
      provenance: { kind: "local", source: "@omega/cli/chat/background-task-tool" },
    },
    async execute(rawInput): Promise<JsonValue> {
      const input = (rawInput ?? {}) as BackgroundTaskToolInput;
      const agentId = typeof input.agent === "string" && input.agent.trim().length > 0
        ? input.agent.trim()
        : "researcher";
      const task = typeof input.task === "string" ? input.task.trim() : "";
      if (task.length === 0) {
        return { ok: false, error: "start_background_task needs a non-empty `task`." };
      }
      if (input.memory !== undefined && !isChatMemoryMode(input.memory)) {
        return { ok: false, error: "start_background_task `memory` must be isolate, inherit, or summary." };
      }
      const result = await start({ agentId, task, ...(input.memory !== undefined ? { memory: input.memory } : {}) });
      return result as unknown as JsonValue;
    },
  };
}
