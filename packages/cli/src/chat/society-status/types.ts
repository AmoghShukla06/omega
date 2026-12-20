import type { JsonObject, JsonValue, ToolDefinition } from "@omega/core";
import type { SocietyBrain } from "../../society/brain.js";
import type { SocietyLaneTree } from "../society-lane-tree.js";
import type { ChatWorkflowTaskTreeRoute } from "../workflow-turn-route.js";
import type { ChatWorkflowTurnReceipt } from "../workflow-turn-receipt.js";
import type { ChatMemoryMode } from "../memory-mode.js";

export const CHAT_SOCIETY_STATUS_TOOL_PROTOCOL = "omega-chat-society-status-tool/v0" as const;

export interface SocietyStatusToolInput extends JsonObject {}

export interface SocietyStatusSubagentDescriptor {
  readonly id: string;
  readonly name: string;
  readonly scope: "read-only" | "all" | string;
}

export interface SocietyStatusBackgroundTask {
  readonly id?: string;
  readonly task?: string;
  readonly target?: string;
  readonly status?: string;
  readonly memoryMode?: ChatMemoryMode;
}

export interface SocietyStatusRoutingState {
  readonly mode?: string;
  readonly societyModeOn?: boolean;
  readonly societyAutoMode?: boolean;
  readonly societyElasticMode?: boolean;
  readonly preferredOrganismTaskTreeRoute?: ChatWorkflowTaskTreeRoute | string;
}

export interface SocietyStatusFlags {
  readonly fixedSocietyMemberTools?: boolean;
  readonly elasticMemberTools?: boolean;
  readonly taskTreeLiveSocietyTree?: boolean;
}

export interface CreateSocietyStatusToolOptions {
  readonly workspaceRoot: string;
  readonly getProjectId: () => string;
  readonly getSessionId: () => string;
  readonly getModel: () => string;
  readonly getProviderId: () => string;
  readonly getTools: () => readonly ToolDefinition[];
  readonly getSubagents: () => readonly SocietyStatusSubagentDescriptor[];
  readonly getBrain?: () => SocietyBrain | undefined;
  readonly getRouting?: () => SocietyStatusRoutingState;
  readonly getBackgroundTasks?: () => readonly SocietyStatusBackgroundTask[];
  /** Local society lane tree. Absent ⇒ the receipt omits the `lanes` block entirely. */
  readonly getSocietyLanes?: () => SocietyLaneTree | undefined;
  readonly getTaskTreeReceiptCount?: () => number;
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
  readonly getFlags?: () => SocietyStatusFlags;
}

export type SocietyStatusToolResult = JsonValue;
