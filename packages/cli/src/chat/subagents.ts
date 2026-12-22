import type { AgentSpec, JsonObject, OmegaAgent, ToolDefinition } from "@omega/core"; import { countsAsReadOnlyTool } from "./approval-tool-source.js";

/**
 * The chat agent's focused sub-agents — the allowlist for `/delegate` and `/background`.
 * Unknown targets are denied by callers; read-only agents only receive read-only tools whose claim counts (`countsAsReadOnlyTool`).
 */
export interface ChatRemoteA2aReceipt {
  readonly taskId?: string;
  readonly contextId?: string;
  readonly state?: string;
}

export interface ChatRemoteA2aConfig {
  readonly agentCardUrl: string;
  readonly endpointUrl?: string;
  readonly auth?: { readonly bearerTokenEnv: string };
}

export interface ChatSubAgentDescriptor {
  readonly id: string;
  readonly name: string;
  readonly instructions: string;
  /** `read-only` => only readOnly tools from a source whose claim counts; `all` => every chat tool (narrowed by `toolNames` when set). */
  readonly scope: "read-only" | "all";
  /** When set, only the chat tools with these names (a workspace spec's `tools` list). */
  readonly toolNames?: readonly string[];
  /** `workspace` for a `.omega/agents/*.json` spec admitted by workspace-subagents.ts; `user` for a remote agent of the user's own config; absent for built-ins. */
  readonly source?: "workspace" | "user";
  /** The spec file: workspace-relative for a workspace subagent, absolute for one of the user's config. */
  readonly path?: string;
  /** A workspace spec's model/provider id; overlays the chat base model when set. */
  readonly model?: string;
  /** A workspace spec's explicit `promptCaching` choice; overlays the chat base spec when set (absent keeps the base's). */
  readonly promptCaching?: boolean;
  /** A host-built remote A2A AgentSpec. The config is the secret-free roster/fingerprint representation. */
  readonly remoteA2a?: ChatRemoteA2aConfig;
  /** The runner-bearing AgentSpec used by the runtime; never read from or written to the workspace file. */
  readonly remoteSpec?: AgentSpec;
}

export interface ChatTeamCommandReference {
  readonly protocol: "omega-chat-team-command-reference/v0";
  readonly validAgentIds: readonly string[];
  readonly statusCommands: readonly string[];
  readonly foregroundCommands: readonly string[];
  readonly backgroundCommands: readonly string[];
  readonly safeNextCommands: readonly string[];
}

export const CHAT_SUBAGENTS: readonly ChatSubAgentDescriptor[] = [
  {
    id: "researcher",
    name: "Researcher",
    scope: "read-only",
    instructions:
      "You are a focused investigation sub-agent. Inspect files and search the workspace to answer the " +
      "delegated question. You are STRICTLY READ-ONLY: never modify files or run mutating commands. " +
      "Return a concise, evidence-backed findings summary that cites the file paths you read."
  },
  {
    id: "coder",
    name: "Coder",
    scope: "all",
    instructions:
      "You are a focused implementation sub-agent. Make the smallest change that satisfies the delegated " +
      "task, then run focused verification. Return what you changed and what you verified, concisely."
  }
];

export const CHAT_TEAM_COMMAND_REFERENCE: ChatTeamCommandReference = {
  protocol: "omega-chat-team-command-reference/v0",
  validAgentIds: CHAT_SUBAGENTS.map((agent) => agent.id),
  statusCommands: ["/agents --json", "/society --json"],
  foregroundCommands: ["/delegate <agent> <task> [--json]"],
  backgroundCommands: [
    "/background [agent] <task> [--json]",
    "/tasks --json",
    "/task <id> --json",
    "/resume-task <id> --json",
    "/cancel-task <id> --json",
    "/merge-task <id> --json",
    "/continue-task <id> <message> [--json]"
  ],
  safeNextCommands: ["/agents --json", "/society --json", "/tasks --json"]
};

/** The command reference for a roster: the built-ins plus any admitted workspace specs. */
export function chatTeamCommandReferenceFor(subagents: readonly ChatSubAgentDescriptor[]): ChatTeamCommandReference {
  return { ...CHAT_TEAM_COMMAND_REFERENCE, validAgentIds: subagents.map((agent) => agent.id) };
}

/** Build a sub-agent spec by narrowing the chat agent's spec to a focused role + tool scope. */
export function buildChatSubAgent(
  descriptor: ChatSubAgentDescriptor,
  base: OmegaAgent["spec"],
  tools: readonly ToolDefinition[]
): { spec: OmegaAgent["spec"]; tools: ToolDefinition[] } {
  if (descriptor.remoteSpec !== undefined) return { spec: descriptor.remoteSpec, tools: [] };
  const named = descriptor.toolNames === undefined ? tools : tools.filter((tool) => descriptor.toolNames!.includes(tool.name));
  const scopedTools =
    descriptor.scope === "read-only" ? named.filter((tool) => countsAsReadOnlyTool(tool)) : [...named]; // a read-only claim counts only from its source
  const spec: OmegaAgent["spec"] = {
    ...base,
    id: `chat-sub-${descriptor.id}`,
    name: descriptor.name,
    instructions: descriptor.instructions,
    ...(descriptor.model === undefined ? {} : { model: descriptor.model }),
    tools: scopedTools.map((tool) => tool.name),
    ...(descriptor.scope === "read-only" ? { toolConcurrency: 4 } : {}),
    ...(descriptor.promptCaching === undefined ? {} : { promptCaching: descriptor.promptCaching })
  };
  return { spec, tools: scopedTools };
}

/** Keep only the remote ids that the host may show in a delegation/background receipt. */
export function remoteA2aReceiptFromRun(output: { readonly metadata?: JsonObject }): ChatRemoteA2aReceipt | undefined {
  const value = output.metadata?.remoteA2a;
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const fields = value as Record<string, unknown>;
  const taskId = typeof fields.taskId === "string" && fields.taskId.length > 0 ? fields.taskId : undefined;
  const contextId = typeof fields.contextId === "string" && fields.contextId.length > 0 ? fields.contextId : undefined;
  const state = typeof fields.state === "string" && fields.state.length > 0 ? fields.state : undefined;
  return taskId === undefined && contextId === undefined && state === undefined ? undefined : {
    ...(taskId !== undefined ? { taskId } : {}),
    ...(contextId !== undefined ? { contextId } : {}),
    ...(state !== undefined ? { state } : {})
  };
}

/** A governed delegation receipt — visible, reviewable, never a silent spawn. */
export function formatDelegationCard(
  descriptor: ChatSubAgentDescriptor,
  task: string,
  carriedTurns: number,
  model: string,
  resultText: string,
  returnAgentId = "omega-chat",
  remoteA2a?: ChatRemoteA2aReceipt
): string {
  const body = resultText
    .trim()
    .split("\n")
    .map((line) => `  │  ${line}`)
    .join("\n");
  const runtimeAgentId = descriptor.remoteA2a === undefined ? `chat-sub-${descriptor.id}` : descriptor.id;
  const remoteLine = remoteA2a?.taskId === undefined ? "" : `  │  remote task: ${remoteA2a.taskId}\n`;
  return (
    `\n  ┌─ delegated → ${descriptor.name} (${runtimeAgentId})\n` +
    `  │  task: ${task}\n` +
    `  │  carried: ${carriedTurns} turn(s) of context · model: ${model} · scope: ${descriptor.scope}\n` +
    remoteLine +
    `  │\n${body}\n` +
    `  └─ returned to ${returnAgentId}\n\n`
  );
}
