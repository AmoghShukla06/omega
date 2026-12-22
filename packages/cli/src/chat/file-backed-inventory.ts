import { readdirSync, readFileSync, statSync, type Dirent } from "node:fs";
import path from "node:path";
import { definesRemoteAgent } from "./remote-agent-files.js";
import { chatSubagentsFor, isRemoteA2aWorkspaceAgent } from "./workspace-subagents.js";

const SKILL_INVENTORY_PROTOCOL = "omega-chat-skill-inventory/v0";
const AGENT_INVENTORY_PROTOCOL = "omega-chat-agent-inventory/v0";
const ACTIVATION_PLAN_PROTOCOL = "omega-chat-activation-plan/v0";
const MAX_JSON_BYTES = 128 * 1024;

export interface ChatInventoryRoot {
  readonly path: string;
  readonly exists: boolean;
}

export interface ChatInventoryNote {
  readonly level: "info" | "warn";
  readonly path?: string;
  readonly message: string;
}

export interface ChatActivationPlanReceipt {
  readonly protocol: typeof ACTIVATION_PLAN_PROTOCOL;
  readonly surface: "skill" | "agent";
  readonly target: {
    readonly kind: "skill" | "agent";
    readonly id: string;
    readonly name: string;
    readonly path: string;
    readonly source: string;
  };
  readonly canActivate: boolean;
  readonly activationSupportedNow: false;
  readonly activationCommand: string | null;
  readonly inspectCommand: string;
  readonly unsupportedReason: string;
  readonly safety: {
    readonly noWrites: true;
    readonly noLiveNetwork: true;
    readonly noSecretReads: true;
    readonly modelTurn: false;
    readonly noServerStart?: true;
    readonly readsMarkdownBodies?: false;
    readonly launchesAgents?: false;
    readonly schedulesDurableTasks?: false;
  };
}

export interface ChatSkillInventoryRow {
  readonly name: string;
  readonly version?: string;
  readonly description?: string;
  readonly path: string;
  readonly source: "omega-skill-artifact" | "skill-md";
  readonly protocol?: string;
  readonly trust: "signed" | "unsigned-local" | "unknown";
  readonly disabled: boolean;
  readonly contentIncluded: false;
  readonly verification: {
    readonly ok: boolean;
    readonly blockedReason?: string;
  };
  readonly permissions: {
    readonly allowedTools: readonly string[];
    readonly allowExec: boolean;
    readonly allowNetwork: boolean;
    readonly memoryScopes: readonly string[];
  };
  readonly activationPlan: ChatActivationPlanReceipt;
  readonly provenance?: {
    readonly keyFingerprint?: string;
    readonly fingerprint?: string;
  };
}

export interface ChatSkillFileInventory {
  readonly protocol: typeof SKILL_INVENTORY_PROTOCOL;
  readonly roots: readonly ChatInventoryRoot[];
  readonly counts: {
    readonly files: number;
    readonly accepted: number;
    readonly blocked: number;
    readonly invalid: number;
    readonly disabled: number;
  };
  readonly rows: readonly ChatSkillInventoryRow[];
  readonly activationPlans: readonly ChatActivationPlanReceipt[];
  readonly notes: readonly ChatInventoryNote[];
  readonly safety: {
    readonly readFiles: true;
    readonly readMarkdownBodies: false;
    readonly writesFiles: false;
    readonly noServerStart: true;
    readonly noLiveNetwork: true;
    readonly noSecretValues: true;
    readonly modelTurn: false;
  };
}

export interface ChatAgentInventoryRow {
  readonly id: string;
  readonly name: string;
  readonly version?: string;
  readonly description?: string;
  readonly model?: string;
  readonly tools: readonly string[];
  readonly skills: readonly string[];
  readonly handoffs: readonly string[];
  readonly path: string;
  readonly source: "agent-spec" | "claude-agent-md";
  readonly valid: boolean;
  /** True for a `.omega/agents` spec the chat admits as a subagent (workspace-subagents.ts). */
  readonly launchable: boolean;
  readonly contentIncluded: false;
  readonly blockedReason?: string;
  readonly activationPlan: ChatActivationPlanReceipt;
}

export interface ChatAgentFileInventory {
  readonly protocol: typeof AGENT_INVENTORY_PROTOCOL;
  readonly roots: readonly ChatInventoryRoot[];
  readonly counts: {
    readonly files: number;
    readonly accepted: number;
    readonly invalid: number;
    readonly markdownOnly: number;
  };
  readonly rows: readonly ChatAgentInventoryRow[];
  readonly activationPlans: readonly ChatActivationPlanReceipt[];
  readonly notes: readonly ChatInventoryNote[];
  readonly safety: {
    readonly readFiles: true;
    readonly readMarkdownBodies: false;
    readonly writesFiles: false;
    readonly launchesAgents: false;
    readonly schedulesDurableTasks: false;
    readonly modelTurn: false;
  };
}

interface InventoryIo {
  readonly readDir?: (dir: string) => readonly Dirent[];
  readonly readFile?: (file: string) => string;
  readonly stat?: (file: string) => { readonly size: number };
  /** The environment naming the Omega home whose directory-trust log decides which specs are admitted (default: process.env). */
  readonly env?: NodeJS.ProcessEnv;
}

/**
 * What a SKILL.md row says: it has no permission manifest, so it grants nothing, and it loads as guidance only. Whether
 * it loaded this session (directory trust, the checks in `skill-files.ts`) is in the Skill files list of `/skills`.
 */
export const SKILL_MD_INVENTORY_REASON = "no omega-skill-artifact permission manifest, so it grants nothing; a SKILL.md loads as guidance only (load state in the Skill files list)";

export function discoverSkillFileInventory(workspaceRoot: string, io: InventoryIo = {}): ChatSkillFileInventory {
  // `.claude/skills` and `.agents/skills` hold SKILL.md folders only: a JSON file there is not an omega artifact and is not listed.
  const claudeRoot = path.join(workspaceRoot, ".claude", "skills");
  const agentsRoot = path.join(workspaceRoot, ".agents", "skills");
  const roots = [
    { dir: path.join(workspaceRoot, ".omega", "skills"), skillMdOnly: false },
    { dir: claudeRoot, skillMdOnly: true },
    { dir: agentsRoot, skillMdOnly: true }
  ];
  const rows: ChatSkillInventoryRow[] = [];
  const notes: ChatInventoryNote[] = [];
  let invalid = 0;

  for (const root of roots) {
    for (const file of listSkillInventoryFiles(root.dir, io, root.skillMdOnly)) {
      const rel = workspacePath(workspaceRoot, file);
      if (path.basename(file) === "SKILL.md") {
        const blockedReason = SKILL_MD_INVENTORY_REASON;
        const name = path.basename(path.dirname(file));
        const verification = {
          ok: false as const,
          blockedReason
        };
        rows.push({
          name,
          path: rel,
          source: "skill-md",
          trust: "unknown",
          disabled: false,
          contentIncluded: false,
          verification,
          permissions: { allowedTools: [], allowExec: false, allowNetwork: false, memoryScopes: [] },
          activationPlan: skillActivationPlan({
            name,
            path: rel,
            source: "skill-md",
            disabled: false,
            verification
          })
        });
        continue;
      }
      const parsed = readBoundedJson(file, workspaceRoot, io);
      if (!parsed.ok) {
        invalid += 1;
        notes.push({ level: "warn", path: rel, message: parsed.reason });
        continue;
      }
      const row = skillArtifactRow(parsed.value, rel);
      if (row === undefined) {
        invalid += 1;
        notes.push({ level: "warn", path: rel, message: "not an omega-skill-artifact/v0 JSON document" });
        continue;
      }
      rows.push(row);
    }
  }

  // Secondary SKILL.md roots (.claude/skills, .agents/skills) appear only where they hold a SKILL.md,
  // so a folder of other files changes nothing.
  const rootRows = roots
    .filter((root, index) => {
      if (index === 0) return true;
      const prefix = `${workspacePath(workspaceRoot, root.dir)}/`;
      return rows.some((row) => row.path.startsWith(prefix));
    })
    .map((root) => rootStatus(workspaceRoot, root.dir, io));
  const accepted = rows.filter((row) => row.verification.ok).length;
  const blocked = rows.filter((row) => !row.verification.ok).length;
  return {
    protocol: SKILL_INVENTORY_PROTOCOL,
    roots: rootRows,
    counts: {
      files: rows.length + invalid,
      accepted,
      blocked,
      invalid,
      disabled: rows.filter((row) => row.disabled).length
    },
    rows,
    activationPlans: rows.map((row) => row.activationPlan),
    notes,
    safety: {
      readFiles: true,
      readMarkdownBodies: false,
      writesFiles: false,
      noServerStart: true,
      noLiveNetwork: true,
      noSecretValues: true,
      modelTurn: false
    }
  };
}

export function discoverAgentFileInventory(workspaceRoot: string, io: InventoryIo = {}): ChatAgentFileInventory {
  const roots = [
    path.join(workspaceRoot, ".omega", "agents"),
    path.join(workspaceRoot, ".claude", "agents")
  ];
  const rootRows = roots.map((root) => rootStatus(workspaceRoot, root, io));
  const rows: ChatAgentInventoryRow[] = [];
  const notes: ChatInventoryNote[] = [];
  let invalid = 0;

  for (const root of roots) {
    for (const file of listAgentInventoryFiles(root, io)) {
      const rel = workspacePath(workspaceRoot, file);
      if (file.toLowerCase().endsWith(".md")) {
        const id = path.basename(file, path.extname(file));
        const blockedReason = "Markdown agent definition discovered but not admitted as an Omega AgentSpec";
        rows.push({
          id,
          name: id,
          path: rel,
          source: "claude-agent-md",
          tools: [],
          skills: [],
          handoffs: [],
          valid: false,
          launchable: false,
          contentIncluded: false,
          blockedReason,
          activationPlan: agentActivationPlan({
            id,
            name: id,
            path: rel,
            source: "claude-agent-md",
            valid: false,
            blockedReason
          })
        });
        continue;
      }
      const parsed = readBoundedJson(file, workspaceRoot, io);
      if (!parsed.ok) {
        invalid += 1;
        notes.push({ level: "warn", path: rel, message: parsed.reason });
        continue;
      }
      const row = agentSpecRow(parsed.value, rel);
      if (row === undefined) {
        invalid += 1;
        notes.push({ level: "warn", path: rel, message: "not a valid Omega AgentSpec JSON document" });
        continue;
      }
      rows.push(row);
    }
  }
  // A spec the chat admits as a subagent is launchable with /delegate, /background and /agent.
  const admitted = new Set(chatSubagentsFor(workspaceRoot, io.env !== undefined ? { env: io.env } : {}).map((agent) => agent.path));
  for (const [index, row] of rows.entries()) {
    if (row.source !== "agent-spec" || !admitted.has(row.path)) continue;
    const { blockedReason: _blocked, ...rest } = row;
    rows[index] = { ...rest, launchable: true };
  }

  return {
    protocol: AGENT_INVENTORY_PROTOCOL,
    roots: rootRows,
    counts: {
      files: rows.length + invalid,
      accepted: rows.filter((row) => row.valid).length,
      invalid,
      markdownOnly: rows.filter((row) => row.source === "claude-agent-md").length
    },
    rows,
    activationPlans: rows.map((row) => row.activationPlan),
    notes,
    safety: {
      readFiles: true,
      readMarkdownBodies: false,
      writesFiles: false,
      launchesAgents: false,
      schedulesDurableTasks: false,
      modelTurn: false
    }
  };
}

function listSkillInventoryFiles(root: string, io: InventoryIo, skillMdOnly = false): readonly string[] {
  const direct = listDir(root, io);
  const files: string[] = [];
  for (const entry of direct) {
    const full = path.join(root, entry.name);
    if (!skillMdOnly && entry.isFile() && entry.name.toLowerCase().endsWith(".json")) {
      files.push(full);
      continue;
    }
    if (entry.isDirectory()) {
      for (const child of listDir(full, io)) {
        if (child.isFile() && (child.name === "SKILL.md" || (!skillMdOnly && child.name.toLowerCase().endsWith(".json")))) {
          files.push(path.join(full, child.name));
        }
      }
    }
  }
  return files.sort();
}

function listAgentInventoryFiles(root: string, io: InventoryIo): readonly string[] {
  return listDir(root, io)
    .filter((entry) => entry.isFile() && (entry.name.toLowerCase().endsWith(".json") || entry.name.toLowerCase().endsWith(".md")))
    .map((entry) => path.join(root, entry.name))
    .sort();
}

function listDir(dir: string, io: InventoryIo): readonly Dirent[] {
  const readDir = io.readDir ?? ((d: string) => readdirSync(d, { withFileTypes: true }));
  try {
    return readDir(dir);
  } catch {
    return [];
  }
}

function rootStatus(workspaceRoot: string, root: string, io: InventoryIo): ChatInventoryRoot {
  const stat = io.stat ?? ((f: string) => statSync(f));
  let exists = false;
  try {
    stat(root);
    exists = true;
  } catch {
    exists = false;
  }
  return { path: workspacePath(workspaceRoot, root), exists };
}

function readBoundedJson(file: string, workspaceRoot: string, io: InventoryIo): { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly reason: string } {
  const stat = io.stat ?? ((f: string) => statSync(f));
  const readFile = io.readFile ?? ((f: string) => readFileSync(f, "utf8"));
  try {
    if (stat(file).size > MAX_JSON_BYTES) {
      return { ok: false, reason: `JSON file exceeds ${MAX_JSON_BYTES} byte inventory cap` };
    }
    return { ok: true, value: JSON.parse(readFile(file)) as unknown };
  } catch (error) {
    return { ok: false, reason: `invalid JSON: ${error instanceof Error ? error.message : String(error)}` };
  }
}

function skillArtifactRow(value: unknown, filePath: string): ChatSkillInventoryRow | undefined {
  if (!isObject(value) || value.protocol !== "omega-skill-artifact/v0" || !isObject(value.skill)) {
    return undefined;
  }
  const skill = value.skill;
  const permissions = isObject(value.permissions) ? value.permissions : undefined;
  const provenance = isObject(value.provenance) ? value.provenance : undefined;
  const name = stringValue(skill.name);
  if (name === undefined) {
    return undefined;
  }
  const version = stringValue(skill.version);
  const description = stringValue(skill.description);
  const allowedTools = stringArrayValue(permissions?.allowedTools);
  const hasPermissionManifest = permissions !== undefined && allowedTools !== undefined;
  const hasProvenance = provenance !== undefined;
  const disabled = booleanValue(value.disabled) ?? false;
  const verification = hasPermissionManifest && hasProvenance
    ? { ok: true as const }
    : {
        ok: false as const,
        blockedReason: hasPermissionManifest
          ? "unsigned skill artifact (provenance is required before activation)"
          : "skill artifact has no permission manifest"
      };
  return {
    name,
    ...(version !== undefined ? { version } : {}),
    ...(description !== undefined ? { description } : {}),
    path: filePath,
    source: "omega-skill-artifact",
    protocol: "omega-skill-artifact/v0",
    trust: hasProvenance ? "signed" : "unsigned-local",
    disabled,
    contentIncluded: false,
    verification,
    permissions: {
      allowedTools: allowedTools ?? [],
      allowExec: booleanValue(permissions?.allowExec) ?? false,
      allowNetwork: booleanValue(permissions?.allowNetwork) ?? false,
      memoryScopes: stringArrayValue(permissions?.memoryScopes) ?? []
    },
    activationPlan: skillActivationPlan({
      name,
      path: filePath,
      source: "omega-skill-artifact",
      disabled,
      verification
    }),
    ...(provenance !== undefined ? { provenance: provenanceRow(provenance) } : {})
  };
}

function agentSpecRow(value: unknown, filePath: string): ChatAgentInventoryRow | undefined {
  if (!isObject(value)) {
    return undefined;
  }
  const remoteA2a = isRemoteA2aWorkspaceAgent(value);
  const id = stringValue(value.id);
  const name = stringValue(value.name) ?? (remoteA2a ? id : undefined);
  const instructions = stringValue(value.instructions) ?? (remoteA2a ? stringValue(value.description) : undefined);
  const model = stringValue(value.model) ?? (remoteA2a ? "remote-a2a" : undefined);
  if (id === undefined || name === undefined || instructions === undefined || model === undefined) {
    return undefined;
  }
  const version = stringValue(value.version);
  const description = stringValue(value.description);
  const blockedReason = definesRemoteAgent(value)
    ? "a remote agent loads only from your own config (the agents folder of your Omega home), never from a repository"
    : "discovered AgentSpec is inventory-only until admitted by a reviewed agent policy";
  return {
    id,
    name,
    ...(version !== undefined ? { version } : {}),
    ...(description !== undefined ? { description } : {}),
    model,
    tools: stringArrayValue(value.tools) ?? [],
    skills: stringArrayValue(value.skills) ?? [],
    handoffs: stringArrayValue(value.handoffs) ?? [],
    path: filePath,
    source: "agent-spec",
    valid: true,
    launchable: false,
    contentIncluded: false,
    blockedReason,
    activationPlan: agentActivationPlan({
      id,
      name,
      path: filePath,
      source: "agent-spec",
      valid: true,
      blockedReason
    })
  };
}

function skillActivationPlan(input: {
  readonly name: string;
  readonly path: string;
  readonly source: ChatSkillInventoryRow["source"];
  readonly disabled: boolean;
  readonly verification: ChatSkillInventoryRow["verification"];
}): ChatActivationPlanReceipt {
  const canActivate = input.source === "omega-skill-artifact" && input.verification.ok && !input.disabled;
  const unsupportedReason = input.disabled
    ? "skill artifact is disabled"
    : input.verification.ok
      ? "chat /skills is inventory-only; no skill activation command is wired in this session"
      : input.verification.blockedReason ?? "skill artifact is not verified for activation";
  return {
    protocol: ACTIVATION_PLAN_PROTOCOL,
    surface: "skill",
    target: {
      kind: "skill",
      id: input.name,
      name: input.name,
      path: input.path,
      source: input.source
    },
    canActivate,
    activationSupportedNow: false,
    activationCommand: null,
    inspectCommand: input.source === "omega-skill-artifact"
      ? `omega skill verify ${shellQuoteCommandArg(input.path)} --json`
      : "/skills --json",
    unsupportedReason,
    safety: {
      noWrites: true,
      noLiveNetwork: true,
      noSecretReads: true,
      modelTurn: false,
      noServerStart: true,
      readsMarkdownBodies: false
    }
  };
}

function agentActivationPlan(input: {
  readonly id: string;
  readonly name: string;
  readonly path: string;
  readonly source: ChatAgentInventoryRow["source"];
  readonly valid: boolean;
  readonly blockedReason: string;
}): ChatActivationPlanReceipt {
  return {
    protocol: ACTIVATION_PLAN_PROTOCOL,
    surface: "agent",
    target: {
      kind: "agent",
      id: input.id,
      name: input.name,
      path: input.path,
      source: input.source
    },
    canActivate: input.valid,
    activationSupportedNow: false,
    activationCommand: input.valid ? `omega run --spec ${shellQuoteCommandArg(input.path)} --input "<task>"` : null,
    inspectCommand: "/agents --json",
    unsupportedReason: input.valid
      ? "chat /agents is inventory-only for file-backed AgentSpecs; launch requires an explicit operator command outside this status surface"
      : input.blockedReason,
    safety: {
      noWrites: true,
      noLiveNetwork: true,
      noSecretReads: true,
      modelTurn: false,
      readsMarkdownBodies: false,
      launchesAgents: false,
      schedulesDurableTasks: false
    }
  };
}

function provenanceRow(provenance: Record<string, unknown>): { readonly keyFingerprint?: string; readonly fingerprint?: string } {
  const keyFingerprint = stringValue(provenance.keyFingerprint);
  const fingerprint = stringValue(provenance.fingerprint);
  return {
    ...(keyFingerprint !== undefined ? { keyFingerprint } : {}),
    ...(fingerprint !== undefined ? { fingerprint } : {})
  };
}

function workspacePath(workspaceRoot: string, target: string): string {
  const relative = path.relative(workspaceRoot, target);
  if (relative.length === 0) {
    return ".";
  }
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    return target;
  }
  return relative;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function booleanValue(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function stringArrayValue(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const out = value.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim());
  return out.length === value.length ? out : undefined;
}

function shellQuoteCommandArg(value: string): string {
  if (/^[A-Za-z0-9_./:-]+$/.test(value)) {
    return value;
  }
  return "'" + value.replace(/'/g, "'\\''") + "'";
}
