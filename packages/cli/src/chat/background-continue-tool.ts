import type { JsonValue, ToolDefinition } from "@omega/core";
import { insideBackgroundLane } from "./reduced-run-stop.js";

export interface BackgroundContinueToolInput {
  /** The background lane to continue (`bg-3`). */
  readonly id?: string;
  /** The follow-up for the lane: steered in while it runs, or run as its next attempt once it has settled. */
  readonly message?: string;
}

/**
 * `continue_background_task`: send a follow-up to an existing background lane. A running lane
 * receives it at its next tool-result boundary; a settled lane runs again in the same worktree and scope
 * with its own persisted transcript as history. The host frames the message as coming from the main chat
 * agent (never from the user); this tool only validates and forwards.
 */
export function createBackgroundContinueTool(
  continueTask: (request: { readonly id: string; readonly message: string }) => Promise<JsonValue> | JsonValue,
): ToolDefinition {
  return {
    name: "continue_background_task",
    description:
      "Send a follow-up message to an existing background sub-agent lane by id. A running lane folds it in at " +
      "its next tool boundary; a done, failed, cancelled or stale lane runs again in the same worktree with its " +
      "own transcript as context. Task-tree and workflow lanes are refused. Requires user approval.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "the background task id, for example bg-1" },
        message: { type: "string", description: "the follow-up instruction for that lane" },
      },
      required: ["id", "message"],
      additionalProperties: false,
    },
    annotations: {
      readOnly: false,
      destructive: false,
      idempotent: false,
      openWorld: false,
      risk: "high",
      approval: { mode: "on-risk", reason: "Continues a background sub-agent lane that may perform autonomous work." },
      provenance: { kind: "local", source: "@omega/cli/chat/background-continue-tool" },
    },
    async execute(rawInput): Promise<JsonValue> {
      const input = (rawInput ?? {}) as BackgroundContinueToolInput;
      const id = typeof input.id === "string" ? input.id.trim() : "";
      // SEC-3: a lane's surface omits this tool (CHAT_LANE_WITHHELD_TOOL_NAMES); a call that reaches it from a lane
      // anyway is refused here, so one lane cannot steer itself or a sibling.
      if (insideBackgroundLane()) {
        return {
          ok: false,
          ...(id.length > 0 ? { id } : {}),
          reason: "inside_background_lane",
          error: "continue_background_task is refused inside a background lane: only the main chat can continue a lane.",
        };
      }
      if (id.length === 0) {
        return { ok: false, reason: "missing_id", error: "continue_background_task needs a background task `id`." };
      }
      const message = typeof input.message === "string" ? input.message.trim() : "";
      if (message.length === 0) {
        return { ok: false, id, reason: "missing_message", error: "continue_background_task needs a non-empty `message`." };
      }
      return await continueTask({ id, message });
    },
  };
}
