import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseAgentSpec } from "@omega/core";
import { directoryTrustAllowsRelaxations } from "./directory-trust.js";
import { CHAT_SUBAGENTS, type ChatSubAgentDescriptor } from "./subagents.js";
import { installedPluginRoots } from "../plugin-runtime-roots.js";
import { regExpTest } from "../own-fields.js";

/**
 * Workspace subagents: the valid `.omega/agents/*.json` AgentSpecs in a workspace become delegable
 * agents for `/delegate`, `/background` and `/agent`, next to the built-in researcher and coder.
 *
 * The same gates as the built-ins apply, and a spec cannot widen them:
 *   - a spec with no `tools` list is READ-ONLY (only tools the chat marks readOnly);
 *   - a spec with a `tools` list gets only the chat tools it names, each still under the chat's
 *     sandbox and approval gate; a name the chat does not have is ignored, never added;
 *   - the spec's instructions, id and name are used; its model, sandbox and handoffs are not (the
 *     subagent runs on the chat's model and sandbox, as the built-ins do).
 * `.claude/agents/*.md` stays inventory-only, and an id that is invalid or already taken (a built-in,
 * or an earlier file) is skipped.
 *
 * A spec's instructions become a subagent's system prompt, so they are repo-supplied text of the same
 * kind as CLAUDE.md/AGENTS.md: a directory the operator ran "reduced" (or whose trust log fails
 * verification) admits no workspace agent, exactly as it folds no project instruction file
 * (`directoryTrustAllowsRelaxations`, directory-trust.ts). With no decision recorded none is admitted either: only
 * a trusted directory admits them.
 */
export const WORKSPACE_AGENTS_DIR = path.join(".omega", "agents");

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

export interface WorkspaceSubagentDraft {
  readonly descriptor: ChatSubAgentDescriptor;
  readonly spec: {
    readonly id: string;
    readonly name: string;
    readonly instructions: string;
    readonly model: string;
  };
  /** Workspace-relative path shown in receipts and stored on the descriptor. */
  readonly path: string;
  readonly file: string;
  readonly content: string;
}

/** Build a safe, read-only-by-default AgentSpec from a one-line role description. */
export function draftWorkspaceSubagent(workspaceRoot: string, description: string, model: string): WorkspaceSubagentDraft {
  const normalized = description.trim().replace(/\s+/gu, " ");
  if (normalized.length === 0) throw new Error("role description cannot be empty");
  const baseId = normalized
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 64)
    .replace(/-+$/gu, "") || "assistant";
  const usedIds = workspaceAgentIds(workspaceRoot);
  let id = baseId;
  let suffix = 2;
  while (usedIds.has(id)) {
    const suffixText = `-${suffix++}`;
    id = `${baseId.slice(0, 64 - suffixText.length)}${suffixText}`;
  }
  const name = normalized.charAt(0).toUpperCase() + normalized.slice(1);
  const spec = {
    id,
    name,
    instructions: normalized,
    model: model.trim() || "echo"
  } as const;
  const pathWithinWorkspace = path.join(WORKSPACE_AGENTS_DIR, `${id}.json`);
  return {
    descriptor: { ...spec, scope: "read-only", source: "workspace", path: pathWithinWorkspace },
    spec,
    path: pathWithinWorkspace,
    file: path.join(workspaceRoot, pathWithinWorkspace),
    content: `${JSON.stringify(spec, null, 2)}\n`
  };
}

/** Persist a reviewed workspace-agent draft without overwriting another role. */
export function writeWorkspaceSubagent(draft: WorkspaceSubagentDraft): ChatSubAgentDescriptor {
  mkdirSync(path.dirname(draft.file), { recursive: true });
  writeFileSync(draft.file, draft.content, { encoding: "utf8", flag: "wx" });
  return draft.descriptor;
}

function workspaceAgentIds(workspaceRoot: string): Set<string> {
  const ids = new Set(CHAT_SUBAGENTS.map((agent) => agent.id));
  const dir = path.join(workspaceRoot, WORKSPACE_AGENTS_DIR);
  let names: readonly string[];
  try {
    names = [...readdirSync(dir)].filter((name) => name.toLowerCase().endsWith(".json"));
  } catch {
    return ids;
  }
  for (const name of names) {
    const descriptor = readWorkspaceSubagent(path.join(dir, name), (file) => readFileSync(file, "utf8"));
    if (descriptor !== undefined) ids.add(descriptor.id);
  }
  return ids;
}

export function loadWorkspaceSubagents(workspaceRoot: string, io: WorkspaceSubagentIo = {}): readonly ChatSubAgentDescriptor[] {
  const dir = path.join(workspaceRoot, WORKSPACE_AGENTS_DIR);
  const readDir = io.readDir ?? ((d: string) => readdirSync(d));
  const readFile = io.readFile ?? ((f: string) => readFileSync(f, "utf8"));
  const admitted: ChatSubAgentDescriptor[] = [];
  const taken = new Set(CHAT_SUBAGENTS.map((agent) => agent.id));
  let names: readonly string[] = [];
  try {
    names = [...readDir(dir)].filter((name) => name.toLowerCase().endsWith(".json")).sort();
  } catch {
    // A missing project agent directory is normal.
  }
  if (names.length > 0 && directoryTrustAllowsRelaxations({ workspaceRoot, env: io.env ?? process.env })) {
    for (const name of names) {
      const descriptor = readWorkspaceSubagent(path.join(dir, name), readFile);
      if (descriptor === undefined || taken.has(descriptor.id)) continue;
      taken.add(descriptor.id);
      admitted.push({ ...descriptor, path: path.join(WORKSPACE_AGENTS_DIR, name) });
    }
  }
  // Imported plugin agents are already trust-approved by the plugin install fingerprint. Their
  // instructions remain subject to the normal subagent tool scope, never a plugin-provided grant.
  for (const plugin of installedPluginRoots(io.env ?? process.env, { includeNeedsConfig: true })) {
    const pluginDir = path.join(plugin.root, "agents");
    let pluginNames: readonly string[] = [];
    try { pluginNames = [...readDir(pluginDir)].filter((name) => name.toLowerCase().endsWith(".md")).sort(); } catch { continue; }
    for (const name of pluginNames) {
      const descriptor = readPluginMarkdownAgent(path.join(pluginDir, name), plugin.id, readFile);
      if (descriptor === undefined || taken.has(descriptor.id)) continue;
      taken.add(descriptor.id);
      admitted.push({ ...descriptor, path: path.join(pluginDir, name) });
    }
  }
  return admitted;
}

/** The built-in subagents followed by the workspace's admitted ones. */
export function chatSubagentsFor(workspaceRoot: string, io: WorkspaceSubagentIo = {}): readonly ChatSubAgentDescriptor[] {
  return [...CHAT_SUBAGENTS, ...loadWorkspaceSubagents(workspaceRoot, io)];
}

function readPluginMarkdownAgent(file: string, pluginId: string, readFile: (file: string) => string): ChatSubAgentDescriptor | undefined {
  try {
    const raw = readFile(file);
    if (raw.length > MAX_SPEC_BYTES) return undefined;
    const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/u.exec(raw.replace(/\r\n/g, "\n"));
    const fields = new Map<string, string>();
    for (const line of match?.[1]?.split("\n") ?? []) {
      const pair = /^([A-Za-z][A-Za-z0-9_-]{0,63}):\s*(.*)$/u.exec(line);
      if (pair !== null) fields.set(pair[1]!.toLowerCase(), pair[2]!.trim().replace(/^(?:["'])(.*)\1$/u, "$1"));
    }
    const name = fields.get("name") ?? path.basename(file, path.extname(file));
    const id = `${pluginId}:${name}`;
    if (!regExpTest(AGENT_ID, name) || !regExpTest(AGENT_ID, pluginId.replace(/[^A-Za-z0-9_-]/gu, "-"))) return undefined;
    const instructions = match?.[2]?.trim();
    if (!instructions) return undefined;
    return { id, name, instructions, source: "workspace", scope: "read-only" };
  } catch {
    return undefined;
  }
}

function readWorkspaceSubagent(file: string, readFile: (file: string) => string): ChatSubAgentDescriptor | undefined {
  try {
    const raw = readFile(file);
    if (raw.length > MAX_SPEC_BYTES) return undefined;
    const spec = parseAgentSpec(JSON.parse(raw));
    if (!AGENT_ID.test(spec.id)) return undefined;
    return {
      id: spec.id,
      name: spec.name,
      instructions: spec.instructions,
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
