import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  DetectedFrameworkConfig,
  DetectedInstruction,
  DetectedMcpServer,
  DetectedMigrationSource,
  DetectedProviderPref,
  DetectedRuleOrHook,
  MigrationDetectionReport,
  MigrationSourceId
} from "./types.js";

const SOURCE_LABELS: Readonly<Record<MigrationSourceId, string>> = {
  "claude-code": "Claude Code",
  opencode: "OpenCode",
  codex: "Codex CLI",
  cursor: "Cursor",
  windsurf: "Windsurf",
  antigravity: "Antigravity",
  langgraph: "LangGraph",
  crewai: "CrewAI",
  mem0: "Mem0",
  composio: "Composio"
};

const SECRET_KEY_RE = /(key|token|secret|password|passwd|auth|bearer|credential|cookie)/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isPathWithinRoot(candidatePath: string, rootDir: string): boolean {
  const rel = path.relative(rootDir, candidatePath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function isConfinedNonSymlinkPath(filePath: string, allowedRoots?: readonly string[]): boolean {
  if (filePath.includes("\0")) return false;
  try {
    const lst = lstatSync(filePath);
    if (lst.isSymbolicLink()) return false;
    if (allowedRoots && allowedRoots.length > 0) {
      const canonicalFile = realpathSync(filePath);
      const contained = allowedRoots.some((root) => {
        try {
          const canonicalRoot = realpathSync(root);
          return isPathWithinRoot(canonicalFile, canonicalRoot);
        } catch {
          return false;
        }
      });
      if (!contained) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function readTextSafe(filePath: string, allowedRoots?: readonly string[]): string | undefined {
  try {
    if (!existsSync(filePath)) return undefined;
    if (!isConfinedNonSymlinkPath(filePath, allowedRoots)) return undefined;
    const st = statSync(filePath);
    if (!st.isFile() || st.size > 2_000_000) return undefined;
    return readFileSync(filePath, "utf8");
  } catch {
    return undefined;
  }
}

function readJsonSafe(filePath: string, allowedRoots?: readonly string[]): Record<string, unknown> | undefined {
  const raw = readTextSafe(filePath, allowedRoots);
  if (raw === undefined) return undefined;
  try {
    // Allow simple JSONC comments without touching URLs.
    const stripped = raw
      .replace(/^\s*\/\/.*$/gm, "")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/,\s*([}\]])/g, "$1");
    const parsed: unknown = JSON.parse(stripped);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function displayRelPath(filePath: string, workspaceRoot: string, homeDir: string): string {
  const abs = path.resolve(filePath);
  const absWs = path.resolve(workspaceRoot);
  const absHome = path.resolve(homeDir);
  if (abs.startsWith(absWs + path.sep) || abs === absWs) {
    return path.relative(absWs, abs) || ".";
  }
  if (abs.startsWith(absHome + path.sep)) {
    return `~/${path.relative(absHome, abs)}`;
  }
  return abs;
}

/**
 * Convert an arbitrary env map into a safe reference map:
 * - Already `${VAR}` or `$VAR` references are preserved.
 * - Secret-looking keys or raw credential values are NEVER copied literally; they become `${KEY}`.
 * - Benign non-secret values (like `NODE_ENV=production`) are preserved safely.
 */
function sanitizeEnvMap(rawEnv: unknown): {
  readonly envKeys: readonly string[];
  readonly safeEnv: Readonly<Record<string, string>>;
} {
  if (!isRecord(rawEnv)) return { envKeys: [], safeEnv: {} };
  const keys: string[] = [];
  const safeEnv: Record<string, string> = {};
  for (const [key, val] of Object.entries(rawEnv)) {
    if (typeof val !== "string") continue;
    keys.push(key);
    const trimmed = val.trim();
    if (/^\$\{[A-Z0-9_]+\}$/i.test(trimmed) || /^\$[A-Z0-9_]+$/i.test(trimmed)) {
      safeEnv[key] = trimmed;
    } else if (SECRET_KEY_RE.test(key) || trimmed.length >= 20 || /^(sk-|ghp_|gho_|xoxb-|AIza|AKIA)/i.test(trimmed)) {
      safeEnv[key] = `\${${key}}`;
    } else {
      safeEnv[key] = trimmed;
    }
  }
  return { envKeys: keys, safeEnv };
}

function extractMcpServersFromRecord(
  sourceId: MigrationSourceId,
  sourcePath: string,
  container: unknown
): DetectedMcpServer[] {
  if (!isRecord(container)) return [];
  const out: DetectedMcpServer[] = [];
  for (const [name, rawEntry] of Object.entries(container)) {
    if (!isRecord(rawEntry)) continue;
    const url = typeof rawEntry["url"] === "string"
      ? rawEntry["url"].trim()
      : typeof rawEntry["serverUrl"] === "string"
        ? rawEntry["serverUrl"].trim()
        : typeof rawEntry["server_url"] === "string"
          ? rawEntry["server_url"].trim()
          : undefined;
    const rawCmd = rawEntry["command"];
    let command: string | undefined;
    let args: string[] | undefined;

    if (typeof rawCmd === "string" && rawCmd.trim().length > 0) {
      command = rawCmd.trim();
      if (Array.isArray(rawEntry["args"])) {
        args = rawEntry["args"].filter((a): a is string => typeof a === "string");
      }
    } else if (Array.isArray(rawCmd) && rawCmd.length > 0 && typeof rawCmd[0] === "string") {
      // OpenCode style: command: ["npx", "-y", "@modelcontextprotocol/server-filesystem"]
      command = rawCmd[0];
      args = rawCmd.slice(1).filter((a): a is string => typeof a === "string");
    }

    if (!command && !url) continue;
    const rawType = typeof rawEntry["type"] === "string" ? rawEntry["type"].toLowerCase() : "";
    const transport: "stdio" | "http" | "sse" = url
      ? rawType === "sse"
        ? "sse"
        : "http"
      : "stdio";
    const { envKeys, safeEnv } = sanitizeEnvMap(rawEntry["env"] ?? rawEntry["environment"]);
    out.push({
      sourceId,
      sourcePath,
      name,
      transport,
      ...(command !== undefined ? { command } : {}),
      ...(args !== undefined ? { args } : {}),
      ...(url !== undefined ? { url } : {}),
      envKeys,
      safeEnv
    });
  }
  return out;
}

/**
 * Lightweight, zero-dependency TOML reader for `~/.codex/config.toml` supporting:
 * - top-level `key = "value"` (`model`, `model_provider`)
 * - `[mcp_servers.<name>]` and `[mcp_servers.<name>.env]` sections
 */
export function parseSimpleCodexToml(raw: string): {
  readonly model?: string;
  readonly provider?: string;
  readonly mcpServers: Record<string, { command?: string; args?: string[]; url?: string; env?: Record<string, string> }>;
} {
  let model: string | undefined;
  let provider: string | undefined;
  const mcpServers: Record<string, { command?: string; args?: string[]; url?: string; env?: Record<string, string> }> = {};
  let section = "";

  const stripQuotes = (v: string): string => {
    const t = v.trim();
    if ((t.startsWith("\"") && t.endsWith("\"")) || (t.startsWith("'") && t.endsWith("'"))) {
      return t.slice(1, -1);
    }
    return t;
  };

  for (const rawLine of raw.split(/\r?\n/u)) {
    const line = rawLine.replace(/#.*$/u, "").trim();
    if (!line) continue;
    const secMatch = /^\[([^\]]+)\]$/u.exec(line);
    if (secMatch) {
      section = secMatch[1]!.trim();
      continue;
    }
    const kvMatch = /^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/u.exec(line);
    if (!kvMatch) continue;
    const key = kvMatch[1]!.trim();
    const valRaw = kvMatch[2]!.trim();

    if (section === "") {
      if (key === "model") model = stripQuotes(valRaw);
      if (key === "model_provider" || key === "provider") provider = stripQuotes(valRaw);
      continue;
    }

    const mcpMatch = /^mcp_servers\.([A-Za-z0-9_-]+)(?:\.(env))?$/u.exec(section);
    if (mcpMatch) {
      const srvName = mcpMatch[1]!;
      const sub = mcpMatch[2];
      const srv = (mcpServers[srvName] ??= {});
      if (sub === "env") {
        srv.env ??= {};
        srv.env[key] = stripQuotes(valRaw);
      } else if (key === "command") {
        srv.command = stripQuotes(valRaw);
      } else if (key === "url") {
        srv.url = stripQuotes(valRaw);
      } else if (key === "args" && valRaw.startsWith("[") && valRaw.endsWith("]")) {
        const inner = valRaw.slice(1, -1).trim();
        srv.args = inner.length === 0
          ? []
          : inner.split(",").map((part) => stripQuotes(part)).filter((part) => part.length > 0);
      }
    }
  }

  return {
    ...(model !== undefined ? { model } : {}),
    ...(provider !== undefined ? { provider } : {}),
    mcpServers
  };
}

function makeInstruction(
  sourceId: MigrationSourceId,
  filePath: string,
  title: string,
  content: string,
  workspaceRoot: string,
  homeDir: string
): DetectedInstruction {
  const trimmed = content.trim();
  return {
    sourceId,
    sourcePath: filePath,
    displayPath: displayRelPath(filePath, workspaceRoot, homeDir),
    title,
    content: trimmed,
    chars: trimmed.length,
    lines: trimmed.length === 0 ? 0 : trimmed.split(/\r?\n/u).length
  };
}

function listFilesWithExt(dirPath: string, ext: string, allowedRoots?: readonly string[]): string[] {
  try {
    if (!existsSync(dirPath)) return [];
    if (!isConfinedNonSymlinkPath(dirPath, allowedRoots)) return [];
    const st = statSync(dirPath);
    if (!st.isDirectory()) return [];
    return readdirSync(dirPath)
      .filter((name) => name.toLowerCase().endsWith(ext))
      .sort()
      .map((name) => path.join(dirPath, name))
      .filter((full) => isConfinedNonSymlinkPath(full, allowedRoots));
  } catch {
    return [];
  }
}

function detectClaudeCode(workspaceRoot: string, homeDir: string): DetectedMigrationSource {
  const files: string[] = [];
  const instructions: DetectedInstruction[] = [];
  const mcpServers: DetectedMcpServer[] = [];
  const rulesAndHooks: DetectedRuleOrHook[] = [];
  const providerPrefs: DetectedProviderPref[] = [];

  const settingsCandidates: readonly { readonly p: string; readonly root: string }[] = [
    { p: path.join(homeDir, ".claude", "settings.json"), root: homeDir },
    { p: path.join(workspaceRoot, ".claude", "settings.json"), root: workspaceRoot }
  ];
  for (const { p, root } of settingsCandidates) {
    const json = readJsonSafe(p, [root]);
    if (!json) continue;
    files.push(p);
    if (typeof json["model"] === "string" && json["model"].trim().length > 0) {
      providerPrefs.push({
        sourceId: "claude-code",
        sourcePath: p,
        provider: "anthropic",
        model: json["model"].trim()
      });
    }
    if (isRecord(json["hooks"])) {
      for (const [hookEvent, hookSpec] of Object.entries(json["hooks"])) {
        rulesAndHooks.push({
          sourceId: "claude-code",
          sourcePath: p,
          kind: "hook",
          name: hookEvent,
          summary: `Claude Code hook (${hookEvent})`,
          payload: { event: hookEvent, spec: hookSpec }
        });
      }
    }
    if (isRecord(json["permissions"])) {
      const allow = Array.isArray(json["permissions"]["allow"]) ? json["permissions"]["allow"] : [];
      const deny = Array.isArray(json["permissions"]["deny"]) ? json["permissions"]["deny"] : [];
      if (allow.length > 0 || deny.length > 0) {
        rulesAndHooks.push({
          sourceId: "claude-code",
          sourcePath: p,
          kind: "permission",
          name: "claude-permissions",
          summary: `${allow.length} allow / ${deny.length} deny rules`,
          payload: { allow, deny }
        });
      }
    }
    if (isRecord(json["mcpServers"])) {
      mcpServers.push(...extractMcpServersFromRecord("claude-code", p, json["mcpServers"]));
    }
  }

  for (const { p: mdPath, root } of [
    { p: path.join(workspaceRoot, "CLAUDE.md"), root: workspaceRoot },
    { p: path.join(homeDir, ".claude", "CLAUDE.md"), root: homeDir }
  ]) {
    const text = readTextSafe(mdPath, [root]);
    if (text !== undefined && text.trim().length > 0) {
      files.push(mdPath);
      instructions.push(makeInstruction("claude-code", mdPath, "Claude Code Instructions", text, workspaceRoot, homeDir));
    }
  }

  for (const { p: mcpPath, root } of [
    { p: path.join(workspaceRoot, ".mcp.json"), root: workspaceRoot },
    { p: path.join(homeDir, ".claude.json"), root: homeDir }
  ]) {
    const json = readJsonSafe(mcpPath, [root]);
    if (!json) continue;
    const servers = extractMcpServersFromRecord("claude-code", mcpPath, json["mcpServers"]);
    if (servers.length > 0) {
      files.push(mcpPath);
      mcpServers.push(...servers);
    }
  }

  for (const { p: cmdDir, root } of [
    { p: path.join(workspaceRoot, ".claude", "commands"), root: workspaceRoot },
    { p: path.join(homeDir, ".claude", "commands"), root: homeDir }
  ]) {
    for (const cmdFile of listFilesWithExt(cmdDir, ".md", [root])) {
      const text = readTextSafe(cmdFile, [root]);
      if (text === undefined) continue;
      files.push(cmdFile);
      const base = path.basename(cmdFile, ".md");
      rulesAndHooks.push({
        sourceId: "claude-code",
        sourcePath: cmdFile,
        kind: "command",
        name: `/${base}`,
        summary: `Custom slash command (${text.trim().split(/\r?\n/u)[0]?.slice(0, 64) ?? base})`,
        payload: { name: base, body: text.trim() }
      });
    }
  }

  return {
    id: "claude-code",
    label: SOURCE_LABELS["claude-code"],
    detected: files.length > 0,
    files: [...new Set(files)],
    instructions,
    mcpServers,
    rulesAndHooks,
    providerPrefs,
    frameworkConfigs: []
  };
}

function detectOpenCode(workspaceRoot: string, homeDir: string): DetectedMigrationSource {
  const files: string[] = [];
  const instructions: DetectedInstruction[] = [];
  const mcpServers: DetectedMcpServer[] = [];
  const rulesAndHooks: DetectedRuleOrHook[] = [];
  const providerPrefs: DetectedProviderPref[] = [];

  const configCandidates: readonly { readonly p: string; readonly root: string }[] = [
    { p: path.join(workspaceRoot, "opencode.json"), root: workspaceRoot },
    { p: path.join(workspaceRoot, ".opencode", "opencode.json"), root: workspaceRoot },
    { p: path.join(homeDir, ".config", "opencode", "opencode.json"), root: homeDir }
  ];

  for (const { p: cfgPath, root } of configCandidates) {
    const json = readJsonSafe(cfgPath, [root]);
    if (!json) continue;
    files.push(cfgPath);
    if (typeof json["model"] === "string" && json["model"].trim().length > 0) {
      const rawModel = json["model"].trim();
      const slash = rawModel.indexOf("/");
      providerPrefs.push({
        sourceId: "opencode",
        sourcePath: cfgPath,
        ...(slash > 0 ? { provider: rawModel.slice(0, slash), model: rawModel } : { model: rawModel })
      });
    }
    const mcpContainer = json["mcp"] ?? json["mcpServers"];
    mcpServers.push(...extractMcpServersFromRecord("opencode", cfgPath, mcpContainer));

    if (Array.isArray(json["instructions"])) {
      for (const item of json["instructions"]) {
        if (typeof item !== "string") continue;
        const resolved = path.isAbsolute(item) ? item : path.resolve(workspaceRoot, item);
        const text = readTextSafe(resolved, [workspaceRoot]);
        if (text !== undefined && text.trim().length > 0) {
          files.push(resolved);
          instructions.push(makeInstruction("opencode", resolved, `OpenCode Instruction (${path.basename(resolved)})`, text, workspaceRoot, homeDir));
        }
      }
    }
  }

  const openCodeDir = path.join(workspaceRoot, ".opencode");
  for (const sub of ["commands", "agent", "agents"]) {
    for (const md of listFilesWithExt(path.join(openCodeDir, sub), ".md", [workspaceRoot])) {
      const text = readTextSafe(md, [workspaceRoot]);
      if (text === undefined) continue;
      files.push(md);
      const base = path.basename(md, ".md");
      rulesAndHooks.push({
        sourceId: "opencode",
        sourcePath: md,
        kind: sub === "commands" ? "command" : "rule",
        name: sub === "commands" ? `/${base}` : base,
        summary: `OpenCode ${sub} definition`,
        payload: { sub, name: base, body: text.trim() }
      });
    }
  }

  return {
    id: "opencode",
    label: SOURCE_LABELS.opencode,
    detected: files.length > 0,
    files: [...new Set(files)],
    instructions,
    mcpServers,
    rulesAndHooks,
    providerPrefs,
    frameworkConfigs: []
  };
}

function detectCodex(workspaceRoot: string, homeDir: string): DetectedMigrationSource {
  const files: string[] = [];
  const instructions: DetectedInstruction[] = [];
  const mcpServers: DetectedMcpServer[] = [];
  const providerPrefs: DetectedProviderPref[] = [];

  const tomlPath = path.join(homeDir, ".codex", "config.toml");
  const rawToml = readTextSafe(tomlPath, [homeDir]);
  if (rawToml !== undefined) {
    files.push(tomlPath);
    const parsed = parseSimpleCodexToml(rawToml);
    if (parsed.model || parsed.provider) {
      providerPrefs.push({
        sourceId: "codex",
        sourcePath: tomlPath,
        ...(parsed.provider !== undefined ? { provider: parsed.provider } : { provider: "openai" }),
        ...(parsed.model !== undefined ? { model: parsed.model } : {})
      });
    }
    mcpServers.push(...extractMcpServersFromRecord("codex", tomlPath, parsed.mcpServers));
  }

  for (const { p: agentsMd, root } of [
    { p: path.join(workspaceRoot, "AGENTS.md"), root: workspaceRoot },
    { p: path.join(homeDir, ".codex", "AGENTS.md"), root: homeDir }
  ]) {
    const text = readTextSafe(agentsMd, [root]);
    if (text !== undefined && text.trim().length > 0) {
      files.push(agentsMd);
      instructions.push(makeInstruction("codex", agentsMd, "Codex AGENTS.md", text, workspaceRoot, homeDir));
    }
  }

  return {
    id: "codex",
    label: SOURCE_LABELS.codex,
    detected: files.length > 0,
    files: [...new Set(files)],
    instructions,
    mcpServers,
    rulesAndHooks: [],
    providerPrefs,
    frameworkConfigs: []
  };
}

function detectCursorOrWindsurf(
  id: "cursor" | "windsurf",
  workspaceRoot: string,
  homeDir: string
): DetectedMigrationSource {
  const files: string[] = [];
  const instructions: DetectedInstruction[] = [];
  const mcpServers: DetectedMcpServer[] = [];
  const rulesAndHooks: DetectedRuleOrHook[] = [];

  const rulesFile = path.join(workspaceRoot, id === "cursor" ? ".cursorrules" : ".windsurfrules");
  const rulesText = readTextSafe(rulesFile, [workspaceRoot]);
  if (rulesText !== undefined && rulesText.trim().length > 0) {
    files.push(rulesFile);
    instructions.push(makeInstruction(id, rulesFile, `${SOURCE_LABELS[id]} Rules`, rulesText, workspaceRoot, homeDir));
  }

  const dotDir = id === "cursor" ? ".cursor" : ".windsurf";
  for (const { p: mcpPath, root } of [
    { p: path.join(workspaceRoot, dotDir, "mcp.json"), root: workspaceRoot },
    { p: path.join(homeDir, dotDir, "mcp.json"), root: homeDir }
  ]) {
    const json = readJsonSafe(mcpPath, [root]);
    if (!json) continue;
    const servers = extractMcpServersFromRecord(id, mcpPath, json["mcpServers"] ?? json["servers"]);
    if (servers.length > 0) {
      files.push(mcpPath);
      mcpServers.push(...servers);
    }
  }

  const mdcDir = path.join(workspaceRoot, dotDir, "rules");
  for (const ext of [".mdc", ".md"]) {
    for (const ruleFile of listFilesWithExt(mdcDir, ext, [workspaceRoot])) {
      const text = readTextSafe(ruleFile, [workspaceRoot]);
      if (text === undefined || text.trim().length === 0) continue;
      files.push(ruleFile);
      const base = path.basename(ruleFile);
      instructions.push(makeInstruction(id, ruleFile, `${SOURCE_LABELS[id]} Rule (${base})`, text, workspaceRoot, homeDir));
      rulesAndHooks.push({
        sourceId: id,
        sourcePath: ruleFile,
        kind: "rule",
        name: base,
        summary: `${SOURCE_LABELS[id]} scoped rule (${text.trim().split(/\r?\n/u).length} lines)`,
        payload: { file: base, chars: text.trim().length }
      });
    }
  }

  return {
    id,
    label: SOURCE_LABELS[id],
    detected: files.length > 0,
    files: [...new Set(files)],
    instructions,
    mcpServers,
    rulesAndHooks,
    providerPrefs: [],
    frameworkConfigs: []
  };
}

function listAntigravitySkillFiles(dirPath: string, allowedRoots: readonly string[]): string[] {
  try {
    const out: string[] = [];
    if (!existsSync(dirPath) || !isConfinedNonSymlinkPath(dirPath, allowedRoots)) return out;
    for (const name of readdirSync(dirPath).sort()) {
      const packageDir = path.join(dirPath, name);
      if (!isConfinedNonSymlinkPath(packageDir, allowedRoots) || !statSync(packageDir).isDirectory()) continue;
      const direct = path.join(packageDir, "SKILL.md");
      if (isConfinedNonSymlinkPath(direct, allowedRoots) && statSync(direct).isFile()) out.push(direct);
      for (const version of readdirSync(packageDir).sort()) {
        const versioned = path.join(packageDir, version, "SKILL.md");
        if (isConfinedNonSymlinkPath(versioned, allowedRoots) && statSync(versioned).isFile()) out.push(versioned);
      }
    }
    return out;
  } catch {
    return [];
  }
}

function detectAntigravity(workspaceRoot: string, homeDir: string): DetectedMigrationSource {
  const files: string[] = [];
  const instructions: DetectedInstruction[] = [];
  const mcpServers: DetectedMcpServer[] = [];
  const rulesAndHooks: DetectedRuleOrHook[] = [];
  const configRoot = path.join(homeDir, ".gemini", "config");
  const workspaceRootAgents = path.join(workspaceRoot, ".agents");

  for (const { filePath, root } of [
    { filePath: path.join(configRoot, "mcp_config.json"), root: homeDir },
    { filePath: path.join(workspaceRootAgents, "mcp_config.json"), root: workspaceRoot }
  ]) {
    const json = readJsonSafe(filePath, [root]);
    if (!json) continue;
    const servers = extractMcpServersFromRecord("antigravity", filePath, json["mcpServers"]);
    if (servers.length > 0) {
      files.push(filePath);
      mcpServers.push(...servers);
    }
  }

  const instructionRoots = [
    { root: path.join(homeDir, ".gemini"), allowedRoot: homeDir, prefix: "Antigravity" },
    { root: configRoot, allowedRoot: homeDir, prefix: "Antigravity Config" },
    { root: workspaceRootAgents, allowedRoot: workspaceRoot, prefix: "Antigravity Workspace" }
  ];
  for (const { root, allowedRoot, prefix } of instructionRoots) {
    for (const name of ["AGENTS.md", "GEMINI.md"]) {
      const filePath = path.join(root, name);
      const text = readTextSafe(filePath, [allowedRoot]);
      if (text !== undefined && text.trim().length > 0) {
        files.push(filePath);
        instructions.push(makeInstruction("antigravity", filePath, `${prefix} ${name}`, text, workspaceRoot, homeDir));
      }
    }
    for (const sub of ["rules", "workflows", "global_workflows"]) {
      for (const filePath of listFilesWithExt(path.join(root, sub), ".md", [allowedRoot])) {
        const text = readTextSafe(filePath, [allowedRoot]);
        if (text === undefined || text.trim().length === 0) continue;
        files.push(filePath);
        const base = path.basename(filePath, ".md");
        rulesAndHooks.push({
          sourceId: "antigravity",
          sourcePath: filePath,
          kind: sub === "rules" ? "rule" : "command",
          name: sub.endsWith("workflows") ? `/${base}` : base,
          summary: `Antigravity ${sub} definition`,
          payload: { sub, name: base, body: text.trim() }
        });
      }
    }
    for (const filePath of listAntigravitySkillFiles(path.join(root, "skills"), [allowedRoot])) {
      const text = readTextSafe(filePath, [allowedRoot]);
      if (text === undefined || text.trim().length === 0) continue;
      files.push(filePath);
      rulesAndHooks.push({
        sourceId: "antigravity",
        sourcePath: filePath,
        kind: "rule",
        name: path.basename(path.dirname(filePath)),
        summary: "Antigravity skill definition",
        payload: { sub: "skills", body: text.trim() }
      });
    }
  }

  return {
    id: "antigravity",
    label: SOURCE_LABELS.antigravity,
    detected: files.length > 0,
    files: [...new Set(files)],
    instructions,
    mcpServers,
    rulesAndHooks,
    providerPrefs: [],
    frameworkConfigs: []
  };
}

function detectFrameworkSource(
  id: "langgraph" | "crewai" | "mem0" | "composio",
  workspaceRoot: string,
  homeDir: string
): DetectedMigrationSource {
  const files: string[] = [];
  const frameworkConfigs: DetectedFrameworkConfig[] = [];

  const candidates: Record<"langgraph" | "crewai" | "mem0" | "composio", readonly string[]> = {
    langgraph: [path.join(workspaceRoot, "langgraph.json")],
    crewai: [
      path.join(workspaceRoot, "crewai.yaml"),
      path.join(workspaceRoot, "crew.yaml"),
      path.join(workspaceRoot, "config", "agents.yaml"),
      path.join(workspaceRoot, "src", "config", "agents.yaml")
    ],
    mem0: [
      path.join(workspaceRoot, "mem0.json"),
      path.join(workspaceRoot, ".mem0", "config.json"),
      path.join(workspaceRoot, "mem0.yaml")
    ],
    composio: [
      path.join(workspaceRoot, "composio.json"),
      path.join(workspaceRoot, ".composio", "config.json"),
      path.join(homeDir, ".composio", "config.json")
    ]
  };

  for (const candidate of candidates[id]) {
    const allowedRoot = candidate.startsWith(homeDir + path.sep) ? homeDir : workspaceRoot;
    const text = readTextSafe(candidate, [allowedRoot]);
    if (text === undefined) continue;
    files.push(candidate);
    const json = candidate.endsWith(".json") ? readJsonSafe(candidate, [allowedRoot]) : undefined;
    let summary = `${SOURCE_LABELS[id]} configuration detected`;
    let metadata: Record<string, unknown> = { format: path.extname(candidate).slice(1) || "text", bytes: text.length };

    if (id === "langgraph" && json) {
      const graphs = isRecord(json["graphs"]) ? Object.keys(json["graphs"]) : [];
      summary = `LangGraph (${graphs.length} graph${graphs.length === 1 ? "" : "s"}: ${graphs.slice(0, 4).join(", ") || "none"})`;
      metadata = { graphs, dependenciesCount: Array.isArray(json["dependencies"]) ? json["dependencies"].length : 0 };
    } else if (id === "crewai") {
      const agentHeaders = text
        .split(/\r?\n/u)
        .filter((l) => /^[a-zA-Z0-9_-]+:\s*$/u.test(l))
        .map((l) => l.replace(/:\s*$/u, ""));
      summary = `CrewAI YAML (${agentHeaders.length} role/entry key${agentHeaders.length === 1 ? "" : "s"})`;
      metadata = { keys: agentHeaders.slice(0, 12) };
    } else if (id === "mem0") {
      const vectorStore = json && isRecord(json["vector_store"]) ? String(json["vector_store"]["provider"] ?? "configured") : "configured";
      summary = `Mem0 memory config (vector store: ${vectorStore}) → Omega BAR-Mem`;
      metadata = { vectorStore };
    } else if (id === "composio") {
      const apps = json && Array.isArray(json["apps"]) ? json["apps"].filter((x): x is string => typeof x === "string") : [];
      summary = `Composio toolkit (${apps.length > 0 ? apps.slice(0, 5).join(", ") : "config"}) → Omega 2,235 native tools`;
      metadata = { apps };
    }

    frameworkConfigs.push({
      sourceId: id,
      sourcePath: candidate,
      displayPath: displayRelPath(candidate, workspaceRoot, homeDir),
      summary,
      metadata
    });
  }

  return {
    id,
    label: SOURCE_LABELS[id],
    detected: files.length > 0,
    files: [...new Set(files)],
    instructions: [],
    mcpServers: [],
    rulesAndHooks: [],
    providerPrefs: [],
    frameworkConfigs
  };
}

/**
 * Auto-detect existing local & project setups across Claude Code, OpenCode, Codex CLI,
 * Cursor, Windsurf, LangGraph, CrewAI, Mem0, and Composio.
 *
 * Strictly READ-ONLY: never creates, edits, or touches any source file.
 */
export function detectMigrationSources(options: {
  readonly workspaceRoot: string;
  readonly homeDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly filterSources?: readonly MigrationSourceId[];
}): MigrationDetectionReport {
  const workspaceRoot = path.resolve(options.workspaceRoot);
  const env = options.env ?? process.env;
  const homeDir = path.resolve(
    options.homeDir ?? env["HOME"] ?? env["USERPROFILE"] ?? os.homedir()
  );

  const all: DetectedMigrationSource[] = [
    detectClaudeCode(workspaceRoot, homeDir),
    detectOpenCode(workspaceRoot, homeDir),
    detectCodex(workspaceRoot, homeDir),
    detectCursorOrWindsurf("cursor", workspaceRoot, homeDir),
    detectCursorOrWindsurf("windsurf", workspaceRoot, homeDir),
    detectAntigravity(workspaceRoot, homeDir),
    detectFrameworkSource("langgraph", workspaceRoot, homeDir),
    detectFrameworkSource("crewai", workspaceRoot, homeDir),
    detectFrameworkSource("mem0", workspaceRoot, homeDir),
    detectFrameworkSource("composio", workspaceRoot, homeDir)
  ];

  const filterSet =
    options.filterSources !== undefined && options.filterSources.length > 0
      ? new Set(options.filterSources)
      : undefined;
  const sources = filterSet ? all.filter((s) => filterSet.has(s.id)) : all;

  return {
    workspaceRoot,
    homeDir,
    detectedAt: new Date().toISOString(),
    sources,
    totalDetectedSources: sources.filter((s) => s.detected).length,
    totalInstructions: sources.reduce((acc, s) => acc + s.instructions.length, 0),
    totalMcpServers: sources.reduce((acc, s) => acc + s.mcpServers.length, 0),
    totalRulesAndHooks: sources.reduce((acc, s) => acc + s.rulesAndHooks.length, 0),
    totalProviderPrefs: sources.reduce((acc, s) => acc + s.providerPrefs.length, 0),
    totalFrameworkConfigs: sources.reduce((acc, s) => acc + s.frameworkConfigs.length, 0)
  };
}
