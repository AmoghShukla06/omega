import type { JsonObject, JsonValue, ToolDefinition } from "@omega/core";
import type { ChatBackgroundRuntime } from "./background-runtime.js";
import type { ChatPendingBackgroundMerge } from "./background-merge-receipt.js";
import { taskSnapshot } from "./status-formatters.js";

export const OMEGA_CHAT_BACKGROUND_MERGE_REQUEST_PROTOCOL = "omega-chat-background-merge-request/v0" as const;

export interface BackgroundMergeRequestToolInput extends JsonObject {
  readonly id?: JsonValue;
}

export interface BackgroundMergeRequestCoordinator {
  readonly getEditStackSize: () => number;
  readonly setPendingBackgroundMerge: (merge: ChatPendingBackgroundMerge | undefined) => void;
}

export interface CreateBackgroundMergeRequestToolOptions {
  readonly getRuntime: () => Pick<ChatBackgroundRuntime, "prepareMergeTask"> | undefined;
  readonly coordinator?: BackgroundMergeRequestCoordinator;
}

export function createBackgroundMergeRequestTool(
  options: CreateBackgroundMergeRequestToolOptions,
): ToolDefinition<BackgroundMergeRequestToolInput, JsonValue> {
  return {
    name: "request_background_merge",
    description:
      "Request governed merge review for a completed background artifact. Use when a task tree reports " +
      "merge_pending, or after inspecting a coder background task whose work should be reviewed in the main lane. " +
      "This marks the active turn so any file edits made after the request are recorded as a merge receipt; " +
      "normal sandbox, approval, and diff gates still apply.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Background task or artifact id to route for governed merge review, e.g. bg-1." },
      },
      required: ["id"],
      additionalProperties: false,
    },
    annotations: {
      title: "Request background merge review",
      readOnly: false,
      destructive: false,
      idempotent: false,
      openWorld: false,
      risk: "high",
      approval: {
        mode: "on-risk",
        reason: "Routes a background artifact into the current governed turn; subsequent edits may modify the main checkout.",
      },
      provenance: { kind: "local", source: "@omega/cli/chat/background-merge-request-tool" },
    },
    async execute(rawInput): Promise<JsonValue> {
      const id = parseId(rawInput);
      if (id === undefined) {
        return {
          ok: false,
          protocol: OMEGA_CHAT_BACKGROUND_MERGE_REQUEST_PROTOCOL,
          reason: "missing_id",
          nextActions: ["Call request_background_merge with the id from mergePendingNodes[].taskId or inspect_background_tasks."],
        };
      }
      const runtime = options.getRuntime();
      if (runtime === undefined) {
        return {
          ok: false,
          protocol: OMEGA_CHAT_BACKGROUND_MERGE_REQUEST_PROTOCOL,
          id,
          reason: "background_runtime_not_ready",
          nextActions: ["Retry after the chat background runtime is initialized."],
        };
      }
      const coordinator = options.coordinator;
      if (coordinator === undefined) {
        return {
          ok: false,
          protocol: OMEGA_CHAT_BACKGROUND_MERGE_REQUEST_PROTOCOL,
          id,
          reason: "merge_coordinator_not_ready",
          nextActions: ["Use /merge-task <id> from the operator lane, or retry in a chat runtime that captures edit receipts."],
        };
      }
      const routed = runtime.prepareMergeTask(id);
      if (!("prompt" in routed)) {
        return {
          ok: false,
          protocol: OMEGA_CHAT_BACKGROUND_MERGE_REQUEST_PROTOCOL,
          id: routed.id,
          reason: routed.task === undefined ? "not_found" : routed.task.status,
          ...(routed.task !== undefined ? { task: taskSnapshot(routed.task) } : {}),
          nextActions: [
            routed.task?.status === "running"
              ? "Wait for the background lane to finish, then request merge review again."
              : "Inspect background tasks and choose a completed task with an artifact.",
          ],
        };
      }
      coordinator.setPendingBackgroundMerge({
        taskId: routed.taskId,
        artifactId: routed.artifactId,
        editStackStart: coordinator.getEditStackSize(),
        ...(routed.readRoot !== undefined ? { readRoot: routed.readRoot } : {}),
      });
      return {
        ok: true,
        protocol: OMEGA_CHAT_BACKGROUND_MERGE_REQUEST_PROTOCOL,
        mode: "main_governed_turn",
        taskId: routed.taskId,
        artifactId: routed.artifactId,
        mergeCommand: `/merge-task ${routed.taskId}`,
        receipt: "A merge receipt will be recorded after this turn settles, using edits made after this request.",
        mergePrompt: routed.prompt,
        ...(routed.note !== undefined ? { note: routed.note } : {}),
        nextActions: [
          "Follow mergePrompt now in this same turn.",
          "Inspect the current workspace before editing; use normal governed tools for any file changes.",
          "If no changes are needed, summarize why; a no_changes merge receipt will still prove review happened.",
        ],
      };
    },
  };
}

function parseId(input: BackgroundMergeRequestToolInput | null | undefined): string | undefined {
  const raw = input?.id;
  if (typeof raw !== "string") {
    return undefined;
  }
  const id = raw.trim();
  return id.length > 0 ? id : undefined;
}
