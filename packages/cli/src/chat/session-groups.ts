import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { connectHomeDir } from "../connect/store.js";
import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import type { ChatCommandIo } from "./types.js";
import {
  listLiveSessions,
  writeLiveSessionMessage,
  type LiveSessionEntry,
} from "./live-sessions.js";
import { writeOut } from "./utils.js";

export const SESSION_GROUPS_PROTOCOL = "omega-session-groups/v1" as const;
const MAX_GROUPS = 100;
const MAX_MEMBERS = 500;
const MAX_NAME_LENGTH = 64;

export interface SessionGroup {
  readonly name: string;
  readonly sessionIds: readonly string[];
}

interface SessionGroupsFile {
  readonly protocol: typeof SESSION_GROUPS_PROTOCOL;
  readonly groups: readonly SessionGroup[];
}

export function sessionGroupsFile(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(connectHomeDir(env), "session-groups.json");
}

export function readSessionGroups(env: NodeJS.ProcessEnv = process.env): readonly SessionGroup[] {
  try {
    const parsed: unknown = JSON.parse(readFileSync(sessionGroupsFile(env), "utf8"));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return [];
    const file = parsed as Partial<SessionGroupsFile>;
    if (file.protocol !== SESSION_GROUPS_PROTOCOL || !Array.isArray(file.groups)) return [];
    return normalizeGroups(file.groups);
  } catch {
    return [];
  }
}

export function writeSessionGroups(
  groups: readonly SessionGroup[],
  env: NodeJS.ProcessEnv = process.env,
): void {
  const file = sessionGroupsFile(env);
  const dir = path.dirname(file);
  const normalized = normalizeGroups(groups);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(
      temp,
      `${JSON.stringify({ protocol: SESSION_GROUPS_PROTOCOL, groups: normalized })}\n`,
      { mode: 0o600 },
    );
    renameSync(temp, file);
  } catch {
    // Group management is a convenience; a read-only home must not break chat.
  }
}

export interface SessionGroupMutation {
  readonly ok: boolean;
  readonly reason?: "invalid-name" | "exists" | "missing" | "empty-members" | "too-many-members";
  readonly groups: readonly SessionGroup[];
  readonly group?: SessionGroup;
}

export function mutateSessionGroups(
  env: NodeJS.ProcessEnv,
  mutation: (groups: SessionGroup[]) => SessionGroupMutation,
): SessionGroupMutation {
  const result = mutation([...readSessionGroups(env)]);
  if (result.ok) writeSessionGroups(result.groups, env);
  return result;
}

export interface BroadcastDelivery {
  readonly pid: number;
  readonly sessionId: string;
  readonly workspace: string;
  readonly status: "queued" | "failed";
}

export interface BroadcastResult {
  readonly protocol: "omega-session-broadcast/v1";
  readonly group: string;
  readonly text: string;
  readonly deliveries: readonly BroadcastDelivery[];
  readonly offlineSessionIds: readonly string[];
}

export function broadcastToSessionGroup(
  group: SessionGroup,
  text: string,
  entries: readonly LiveSessionEntry[],
  env: NodeJS.ProcessEnv = process.env,
): BroadcastResult {
  const members = new Set(group.sessionIds);
  const targets = entries.filter((entry) => members.has(entry.sessionId));
  const liveIds = new Set(targets.map((entry) => entry.sessionId));
  const deliveries: BroadcastDelivery[] = targets.map((entry) => ({
    pid: entry.pid,
    sessionId: entry.sessionId,
    workspace: entry.workspace,
    status: writeLiveSessionMessage(entry.pid, text, { env }) ? "queued" : "failed",
  }));
  return {
    protocol: "omega-session-broadcast/v1",
    group: group.name,
    text,
    deliveries,
    offlineSessionIds: group.sessionIds.filter((sessionId) => !liveIds.has(sessionId)),
  };
}

export interface BroadcastSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly env?: NodeJS.ProcessEnv;
}

export function createBroadcastSlashCommand<Ctx>(
  input: BroadcastSlashCommandInput,
): ChatSlashCommand<Ctx> {
  return {
    name: "/broadcast",
    summary: "send one prompt to every live session in a named group",
    acceptsArgs: true,
    source: "builtin",
    match: (line) => slashToken(line) === "/broadcast",
    run: async (line) => {
      const parsed = parseBroadcastArgs(line, input.json);
      if (!parsed.ok) {
        writeOut(input.io, parsed.output);
        return;
      }
      const env = input.env ?? input.io.env ?? process.env;
      const group = readSessionGroups(env).find((candidate) => candidate.name === parsed.group);
      if (group === undefined) {
        writeOut(input.io, formatBroadcastError(parsed.group, parsed.json, "unknown-group"));
        return;
      }
      const result = broadcastToSessionGroup(group, parsed.text, listLiveSessions({ env }), env);
      writeOut(
        input.io,
        parsed.json ? `${JSON.stringify(result)}\n` : formatBroadcastResult(result),
      );
    },
  };
}

export interface SessionGroupsSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly env?: NodeJS.ProcessEnv;
}

export function createSessionGroupsSlashCommand<Ctx>(
  input: SessionGroupsSlashCommandInput,
): ChatSlashCommand<Ctx> {
  return {
    name: "/sessions-group",
    summary: "manage persistent named groups of chat sessions",
    hidden: true,
    acceptsArgs: true,
    source: "builtin",
    match: (line) => /^\/sessions\s+group(?:\s|$)/i.test(line.trim()),
    run: async (line) => {
      const parsed = parseGroupArgs(line, input.json);
      if (!parsed.ok) {
        writeOut(input.io, parsed.output);
        return;
      }
      const env = input.env ?? input.io.env ?? process.env;
      if (parsed.action === "list") {
        const groups = readSessionGroups(env);
        writeOut(
          input.io,
          parsed.json
            ? `${JSON.stringify({ protocol: SESSION_GROUPS_PROTOCOL, groups })}\n`
            : formatGroups(groups),
        );
        return;
      }
      if (parsed.name === undefined) {
        writeOut(input.io, groupUsage(parsed.json));
        return;
      }
      const mutation = {
        action: parsed.action as Exclude<GroupAction, "list">,
        name: parsed.name,
        sessionIds: parsed.sessionIds,
        json: parsed.json,
      };
      const result = runGroupMutation(mutation, env);
      writeOut(
        input.io,
        parsed.json
          ? `${JSON.stringify({ protocol: SESSION_GROUPS_PROTOCOL, action: parsed.action, ...result })}\n`
          : formatGroupMutation(mutation, result),
      );
    },
  };
}

type GroupAction = "list" | "create" | "add" | "remove" | "delete";
type ParsedGroupArgs =
  | {
      readonly ok: true;
      readonly action: GroupAction;
      readonly name?: string;
      readonly sessionIds: readonly string[];
      readonly json: boolean;
    }
  | { readonly ok: false; readonly output: string };

type GroupMutationArgs = {
  readonly action: Exclude<GroupAction, "list">;
  readonly name: string;
  readonly sessionIds: readonly string[];
  readonly json: boolean;
};

function parseGroupArgs(line: string, globalJson: boolean): ParsedGroupArgs {
  const tokens = line.trim().split(/\s+/).slice(2);
  const json = globalJson || tokens.includes("--json");
  const values = tokens.filter((token) => token !== "--json");
  const action = values.shift()?.toLowerCase() as GroupAction | undefined;
  if (action === "list" && values.length === 0) return { ok: true, action, sessionIds: [], json };
  if (action === "create" || action === "add" || action === "remove" || action === "delete") {
    const name = values.shift();
    const valid =
      name !== undefined &&
      (action === "create" || action === "delete"
        ? action === "create" || values.length === 0
        : values.length > 0);
    if (valid) return { ok: true, action, name, sessionIds: values, json };
  }
  return { ok: false, output: groupUsage(json) };
}

function runGroupMutation(
  parsed: GroupMutationArgs,
  env: NodeJS.ProcessEnv,
): Record<string, unknown> {
  const name = parsed.name!;
  if (!validGroupName(name))
    return { ok: false, reason: "invalid-name", groups: readSessionGroups(env) };
  const result = mutateSessionGroups(env, (groups) => {
    const index = groups.findIndex((group) => group.name === name);
    if (parsed.action === "create") {
      if (index >= 0) return { ok: false, reason: "exists", groups };
      if (parsed.sessionIds.length > MAX_MEMBERS)
        return { ok: false, reason: "too-many-members", groups };
      const group = { name, sessionIds: uniqueSessionIds(parsed.sessionIds) };
      return { ok: true, groups: [...groups, group], group };
    }
    if (index < 0) return { ok: false, reason: "missing", groups };
    if (parsed.action === "delete")
      return { ok: true, groups: groups.filter((_, row) => row !== index) };
    const current = groups[index]!;
    const nextIds =
      parsed.action === "add"
        ? uniqueSessionIds([...current.sessionIds, ...parsed.sessionIds])
        : current.sessionIds.filter((sessionId) => !new Set(parsed.sessionIds).has(sessionId));
    if (nextIds.length > MAX_MEMBERS) return { ok: false, reason: "too-many-members", groups };
    const group = { ...current, sessionIds: nextIds };
    return {
      ok: true,
      groups: groups.map((row, rowIndex) => (rowIndex === index ? group : row)),
      group,
    };
  });
  return {
    ok: result.ok,
    ...(result.reason !== undefined ? { reason: result.reason } : {}),
    groups: result.groups,
    ...(result.group !== undefined ? { group: result.group } : {}),
  };
}

function parseBroadcastArgs(
  line: string,
  globalJson: boolean,
):
  | { readonly ok: true; readonly group: string; readonly text: string; readonly json: boolean }
  | { readonly ok: false; readonly output: string } {
  const raw = line.trim().replace(/^\/broadcast\s*/i, "");
  const json = globalJson || raw.split(/\s+/).includes("--json");
  const withoutFlags = raw
    .replace(/(?:^|\s)--json(?=\s|$)/g, " ")
    .replace(/(?:^|\s)--steer(?=\s|$)/g, " ")
    .trim();
  const split = withoutFlags.search(/\s/);
  const group = split < 0 ? withoutFlags : withoutFlags.slice(0, split);
  const text = split < 0 ? "" : withoutFlags.slice(split).trim();
  if (group.length === 0 || text.length === 0) return { ok: false, output: broadcastUsage(json) };
  return { ok: true, group, text, json };
}

function normalizeGroups(groups: readonly SessionGroup[]): readonly SessionGroup[] {
  const seen = new Set<string>();
  const normalized: SessionGroup[] = [];
  for (const group of groups) {
    if (
      !group ||
      typeof group.name !== "string" ||
      !validGroupName(group.name) ||
      seen.has(group.name) ||
      !Array.isArray(group.sessionIds)
    )
      continue;
    seen.add(group.name);
    normalized.push({ name: group.name, sessionIds: uniqueSessionIds(group.sessionIds) });
    if (normalized.length >= MAX_GROUPS) break;
  }
  return normalized;
}

function uniqueSessionIds(sessionIds: readonly string[]): string[] {
  return [
    ...new Set(
      sessionIds
        .filter((id): id is string => typeof id === "string" && id.length > 0)
        .slice(0, MAX_MEMBERS),
    ),
  ];
}

function validGroupName(name: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name) && name.length <= MAX_NAME_LENGTH;
}

function groupUsage(json: boolean): string {
  const data = {
    commandError: {
      protocol: "omega-chat-command-error/v0",
      token: "/sessions group",
      reason: "usage",
      usage: "/sessions group list|create|add|remove|delete <name> [session-id...]",
    },
  };
  return json
    ? `${JSON.stringify(data)}\n`
    : "Usage: /sessions group list | create <name> [session-id...] | add <name> <session-id...> | remove <name> <session-id...> | delete <name>\n";
}

function broadcastUsage(json: boolean): string {
  const data = {
    commandError: {
      protocol: "omega-chat-command-error/v0",
      token: "/broadcast",
      reason: "usage",
      usage: "/broadcast <group> <text>",
    },
  };
  return json ? `${JSON.stringify(data)}\n` : "Usage: /broadcast <group> <text>\n";
}

function formatGroups(groups: readonly SessionGroup[]): string {
  if (groups.length === 0)
    return "No session groups saved. Create one with /sessions group create <name> <session-id>.\n";
  return `Session groups (${groups.length}):\n${groups.map((group) => `  ${group.name}  ${group.sessionIds.length} member${group.sessionIds.length === 1 ? "" : "s"}  ${group.sessionIds.join(", ") || "(empty)"}`).join("\n")}\n`;
}

function formatGroupMutation(parsed: GroupMutationArgs, result: Record<string, unknown>): string {
  if (result.ok !== true)
    return `Could not ${parsed.action} session group ${parsed.name}: ${String(result.reason ?? "unknown error")}.\n`;
  if (parsed.action === "delete") return `Deleted session group ${parsed.name}.\n`;
  const group = result.group as SessionGroup | undefined;
  return `${parsed.action === "create" ? "Created" : "Updated"} session group ${parsed.name} (${group?.sessionIds.length ?? 0} members).\n`;
}

function formatBroadcastError(group: string, json: boolean, reason: string): string {
  const data = { protocol: "omega-session-broadcast/v1", group, error: reason };
  return json
    ? `${JSON.stringify(data)}\n`
    : `Cannot broadcast: session group ${group} was not found.\n`;
}

function formatBroadcastResult(result: BroadcastResult): string {
  const queued = result.deliveries.filter((delivery) => delivery.status === "queued").length;
  const failed = result.deliveries.length - queued;
  const offline = result.offlineSessionIds.length;
  return (
    `Broadcast to ${result.group}: ${queued} queued${failed > 0 ? `, ${failed} failed` : ""}${offline > 0 ? `, ${offline} offline` : ""}.\n` +
    result.deliveries
      .map((delivery) => `  ${delivery.status}  ${delivery.sessionId} (pid ${delivery.pid})`)
      .join("\n") +
    (result.deliveries.length > 0 ? "\n" : "") +
    (offline > 0 ? `  offline  ${result.offlineSessionIds.join(", ")}\n` : "")
  );
}
