import type { JsonObject, JsonValue, MemoryStore } from "@omega/core";
import type { SocietyBrain } from "../../society/brain.js";
import type { ChatWorkflowTurnReceipt } from "../workflow-turn-receipt.js";

export const CHAT_MEMORY_STATUS_TOOL_PROTOCOL = "omega-chat-memory-status-tool/v0" as const;

export interface MemoryStatusToolInput extends JsonObject {}

export interface CreateMemoryStatusToolOptions {
  readonly memory: MemoryStore;
  readonly getProjectId: () => string;
  readonly getSessionId: () => string;
  readonly getAgentId: () => string;
  /** the chat's `--user`, when one is named. */
  readonly userId?: string;
  readonly getBrain?: () => SocietyBrain | undefined;
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
}

export type MemoryStatusToolResult = JsonValue;
