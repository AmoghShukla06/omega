import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { remoteA2aAgent, parseAgentSpec, type A2AHttpClientOptions } from "@omega/core";
import { directoryTrustAllowsRelaxations } from "./directory-trust.js";
import { definesRemoteAgent, isReservedCredentialEnvName, PROJECT_AGENTS_DIR, RemoteAgentRefusedError, remoteAgentsBlockedBy, userAgentsDir, workspaceAgentsAreTheUsers } from "./remote-agent-files.js";
import { CHAT_SUBAGENTS, type ChatRemoteA2aConfig, type ChatSubAgentDescriptor } from "./subagents.js";

/**
 * Workspace subagents: the valid `.omega/agents/*.json` AgentSpecs in a workspace become delegable
 * agents for `/delegate`, `/background` and `/agent`, next to the built-in researcher and coder.
 *
 * The same gates as the built-ins apply, and a spec cannot widen them:
 *   - a spec with no `tools` list is READ-ONLY (only tools the chat marks readOnly);
 *   - a spec with a `tools` list gets only the chat tools it names, each still under the chat's
 *     sandbox and approval gate; a name the chat does not have is ignored, never added;
 *   - the spec's instructions, id, name and model are used; its sandbox and handoffs are not (the
 *     subagent runs in the chat's governed sandbox, while its model is selected from the chat runtime).
 * A spec that names a host or a key variable (a remote agent) is not admitted from a workspace: those load only from
 * the user's own `<omega home>/agents` (`loadUserRemoteAgents`, remote-agent-files.ts).
 * `.claude/agents/*.md` stays inventory-only, and an id that is invalid or already taken (a built-in,
 * or an earlier file) is skipped.
 *
 * A spec's instructions become a subagent's system prompt, so they are repo-supplied text of the same
 * kind as CLAUDE.md/AGENTS.md: a directory the operator ran "reduced" (or whose trust log fails
 * verification) admits no workspace agent, exactly as it folds no project instruction file
 * (`directoryTrustAllowsRelaxations`, directory-trust.ts). With no decision recorded none is admitted either: only
 * a trusted directory admits them.
 */
export const WORKSPACE_AGENTS_DIR = PROJECT_AGENTS_DIR;

const AGENT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const WORKSPACE_READ_ONLY_TOOL = /^(?:file_read|read_file|file_list|list_files|glob|grep|search|find_files|workspace_search|tool_search|recall|memory_recall|session_search|web_search|fetch_url|read|harness_status)$/u;
/** Larger spec files are skipped: an agent spec is a short JSON document. */
const MAX_SPEC_BYTES = 256 * 1024;

export interface WorkspaceSubagentIo {
  readonly readDir?: (dir: string) => readonly string[];
  readonly readFile?: (file: string) => string;
  /** The environment naming the Omega home whose directory-trust log is read (default: process.env). */
  readonly env?: NodeJS.ProcessEnv;
}

export function loadWorkspaceSubagents(workspaceRoot: string, io: WorkspaceSubagentIo = {}): readonly ChatSubAgentDescriptor[] {
  const dir = path.join(workspaceRoot, WORKSPACE_AGENTS_DIR);
  const readDir = io.readDir ?? ((d: string) => readdirSync(d));
  const readFile = io.readFile ?? ((f: string) => readFileSync(f, "utf8"));
  let names: readonly string[];
  try {
    names = [...readDir(dir)].filter((name) => name.toLowerCase().endsWith(".json")).sort();
  } catch {
    return [];
  }
  if (names.length === 0 || !directoryTrustAllowsRelaxations({ workspaceRoot, env: io.env ?? process.env })) return [];
  const taken = new Set([...CHAT_SUBAGENTS, ...loadUserRemoteAgents(workspaceRoot, io)].map((agent) => agent.id));
  const admitted: ChatSubAgentDescriptor[] = [];
  for (const name of names) {
    const descriptor = readWorkspaceSubagent(path.join(dir, name), readFile);
    if (descriptor === undefined || taken.has(descriptor.id)) continue;
    taken.add(descriptor.id);
    admitted.push({ ...descriptor, path: path.join(WORKSPACE_AGENTS_DIR, name) });
  }
  return admitted;
}

/** The remote agents of the user's own config, `<omega home>/agents/*.json`. Local specs there are not read. */
export function loadUserRemoteAgents(workspaceRoot: string, io: WorkspaceSubagentIo = {}): readonly ChatSubAgentDescriptor[] {
  const env = io.env ?? process.env;
  const dir = userAgentsDir(env);
  const readDir = io.readDir ?? ((d: string) => readdirSync(d));
  const readFile = io.readFile ?? ((f: string) => readFileSync(f, "utf8"));
  let names: readonly string[];
  try {
    names = [...readDir(dir)].filter((name) => name.toLowerCase().endsWith(".json")).sort();
  } catch {
    return [];
  }
  const shownDir = workspaceAgentsAreTheUsers(workspaceRoot, env) ? WORKSPACE_AGENTS_DIR : dir;
  const taken = new Set(CHAT_SUBAGENTS.map((agent) => agent.id));
  return names.flatMap((name) => {
    try {
      const raw = readFile(path.join(dir, name));
      const agent = raw.length > MAX_SPEC_BYTES ? undefined : readRemoteA2aSubagent(JSON.parse(raw) as unknown, env);
      if (agent === undefined || taken.has(agent.id)) return [];
      taken.add(agent.id);
      return [{ ...agent, path: path.join(shownDir, name) }];
    } catch {
      return [];
    }
  });
}

/** The built-in subagents, then the user's own remote agents, then the workspace's admitted ones. */
export function chatSubagentsFor(workspaceRoot: string, io: WorkspaceSubagentIo = {}): readonly ChatSubAgentDescriptor[] {
  return [...CHAT_SUBAGENTS, ...loadUserRemoteAgents(workspaceRoot, io), ...loadWorkspaceSubagents(workspaceRoot, io)];
}

function readWorkspaceSubagent(
  file: string,
  readFile: (file: string) => string
): ChatSubAgentDescriptor | undefined {
  try {
    const raw = readFile(file);
    if (raw.length > MAX_SPEC_BYTES) return undefined;
    const value = JSON.parse(raw) as unknown;
    if (definesRemoteAgent(value)) return undefined;
    const spec = parseAgentSpec(value);
    if (!AGENT_ID.test(spec.id)) return undefined;
    return {
      id: spec.id,
      name: spec.name,
      instructions: spec.instructions,
      model: spec.model,
      source: "workspace",
      ...(spec.tools === undefined
        ? { scope: "read-only" as const }
        : {
            scope: spec.tools.every((toolName) => WORKSPACE_READ_ONLY_TOOL.test(toolName.trim()))
              ? ("read-only" as const)
              : ("all" as const),
            toolNames: [...spec.tools]
          }),
      ...(spec.promptCaching === undefined ? {} : { promptCaching: spec.promptCaching })
    };
  } catch {
    return undefined;
  }
}

/** Inventory uses this same strict shape check without constructing a runner or reading credentials. */
export function isRemoteA2aWorkspaceAgent(value: unknown): boolean {
  return readRemoteA2aConfig(value) !== undefined;
}

function readRemoteA2aSubagent(value: unknown, env: NodeJS.ProcessEnv): ChatSubAgentDescriptor | undefined {
  const parsed = readRemoteA2aConfig(value);
  if (parsed === undefined) return undefined;
  const { id, name, instructions, config } = parsed;
  const clientOptions: A2AHttpClientOptions = {
    agentCardUrl: config.agentCardUrl,
    ...(config.endpointUrl !== undefined ? { endpointUrl: config.endpointUrl } : {}),
    ...(config.timeoutMs !== undefined ? { timeoutMs: config.timeoutMs } : {}),
    ...(config.maxResponseBytes !== undefined ? { maxResponseBytes: config.maxResponseBytes } : {}),
    ...(config.cardCacheTtlMs !== undefined ? { cardCacheTtlMs: config.cardCacheTtlMs } : {})
  };
  const remoteSpec = remoteA2aAgent({
    id,
    name,
    description: instructions,
    clientOptions,
    // Asked before the first request of every run (the card fetch included), however the run was started.
    requestOptions: () => {
      const blockedBy = remoteAgentsBlockedBy(env);
      if (blockedBy !== undefined) throw new RemoteAgentRefusedError(`${blockedBy} is set, so remote agent ${id} was not contacted. Unset it to use remote agents.`);
      if (config.auth === undefined) return {};
      const token = env[config.auth.bearerTokenEnv]?.trim();
      if (token === undefined || token.length === 0) throw new RemoteAgentRefusedError("Remote A2A credential unavailable.");
      return { headers: { Authorization: `Bearer ${token}` } };
    }
  });
  return {
    id,
    name,
    instructions,
    scope: "read-only",
    source: "user",
    remoteA2a: config,
    remoteSpec
  };
}

type ParsedRemoteA2aConfig = {
  readonly id: string;
  readonly name: string;
  readonly instructions: string;
  readonly config: ChatRemoteA2aConfig & {
    readonly timeoutMs?: number;
    readonly maxResponseBytes?: number;
    readonly cardCacheTtlMs?: number;
  };
};

function readRemoteA2aConfig(value: unknown): ParsedRemoteA2aConfig | undefined {
  if (!isRecord(value) || value.kind !== "remote-a2a" || !isRecord(value.a2a)) return undefined;
  const id = stringField(value.id);
  const name = stringField(value.name) ?? id;
  const instructions = stringField(value.instructions) ?? stringField(value.description);
  const agentCardUrl = stringField(value.a2a.agentCardUrl);
  const endpointUrl = stringField(value.a2a.endpointUrl);
  if (id === undefined || !AGENT_ID.test(id) || name === undefined || instructions === undefined ||
    !isHttpUrl(agentCardUrl) || (endpointUrl !== undefined && !isHttpUrl(endpointUrl))) return undefined;
  const authValue = value.a2a.auth;
  let auth: ChatRemoteA2aConfig["auth"];
  if (authValue !== undefined) {
    if (!isRecord(authValue)) return undefined;
    const bearerTokenEnv = stringField(authValue.bearerTokenEnv);
    if (bearerTokenEnv === undefined || !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(bearerTokenEnv) ||
      isReservedCredentialEnvName(bearerTokenEnv)) return undefined;
    auth = { bearerTokenEnv };
  }
  const timeoutMs = positiveInteger(value.a2a.timeoutMs);
  const maxResponseBytes = positiveInteger(value.a2a.maxResponseBytes);
  const cardCacheTtlMs = nonNegativeInteger(value.a2a.cardCacheTtlMs);
  if ((value.a2a.timeoutMs !== undefined && timeoutMs === undefined) ||
    (value.a2a.maxResponseBytes !== undefined && maxResponseBytes === undefined) ||
    (value.a2a.cardCacheTtlMs !== undefined && cardCacheTtlMs === undefined)) return undefined;
  return {
    id,
    name,
    instructions,
    config: {
      agentCardUrl,
      ...(endpointUrl !== undefined ? { endpointUrl } : {}),
      ...(auth !== undefined ? { auth } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(maxResponseBytes !== undefined ? { maxResponseBytes } : {}),
      ...(cardCacheTtlMs !== undefined ? { cardCacheTtlMs } : {})
    }
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stringField(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function isHttpUrl(value: string | undefined): value is string {
  if (value === undefined) return false;
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") && url.username.length === 0 && url.password.length === 0;
  } catch {
    return false;
  }
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function nonNegativeInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}
