import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import {
  OMEGA_PLUGIN_MANIFEST_PROTOCOL,
  parseOmegaPluginManifest,
  type OmegaPluginManifestParse,
  type OmegaPluginMcpServerContribution,
} from "@omega/core";
import { ownField } from "./own-fields.js";

/** External plugin layouts accepted by `omega plugins add`. */
export type ExternalPluginFormat = "claude-code" | "codex" | "gemini-cli";

export interface ExternalPluginSource {
  readonly format: ExternalPluginFormat;
  readonly file: string;
  readonly raw: Record<string, unknown>;
}

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readJson(file: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(readFileSync(file, "utf8"));
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function safeToken(value: string, fallback: string): string {
  const token = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
  return token || fallback;
}

function sourceCandidates(root: string): readonly { format: ExternalPluginFormat; file: string }[] {
  return [
    { format: "claude-code", file: path.join(root, ".claude-plugin", "plugin.json") },
    { format: "codex", file: path.join(root, ".codex-plugin", "plugin.json") },
    { format: "codex", file: path.join(root, ".codex-plugin", "manifest.json") },
    { format: "codex", file: path.join(root, "codex-plugin.json") },
    { format: "gemini-cli", file: path.join(root, "gemini-extension.json") },
  ];
}

/** Read the first recognized foreign manifest without executing or importing plugin code. */
export function readExternalPluginSource(root: string): ExternalPluginSource | undefined {
  for (const candidate of sourceCandidates(root)) {
    if (!existsSync(candidate.file)) continue;
    const raw = readJson(candidate.file);
    if (raw !== undefined) return { ...candidate, raw };
  }
  return undefined;
}

function directoryHasFiles(root: string, relative: string, suffix?: string): boolean {
  const dir = path.join(root, relative);
  try {
    if (!statSync(dir).isDirectory()) return false;
    return (
      suffix === undefined || readdirSync(dir).some((entry) => entry.toLowerCase().endsWith(suffix))
    );
  } catch {
    return false;
  }
}

function readMcpConfig(
  root: string,
  source: ExternalPluginSource,
): Record<string, unknown> | undefined {
  const candidates = [
    path.join(root, ".mcp.json"),
    ...(source.format === "gemini-cli" ? [path.join(root, "mcp.json")] : []),
  ];
  for (const file of candidates) {
    const parsed = readJson(file);
    if (parsed !== undefined) return parsed;
  }
  return undefined;
}

function stringRecord(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter(([, item]) => typeof item === "string"),
  ) as Record<string, string>;
}

function mcpEntries(source: ExternalPluginSource, root: string): Record<string, unknown> {
  const config = readMcpConfig(root, source);
  const raw =
    config?.mcpServers ?? config?.mcp_servers ?? source.raw.mcpServers ?? source.raw.mcp_servers;
  return isRecord(raw) ? raw : {};
}

function configName(server: string, key: string): string {
  return `OMEGA_PLUGIN_${safeToken(server, "SERVER").replace(/-/gu, "_").toUpperCase()}_${safeToken(key, "VALUE").replace(/-/gu, "_").toUpperCase()}`;
}

/** Foreign spellings of "this plugin's directory"; Omega resolves `${pluginRoot}`. */
const ROOT_PLACEHOLDERS = new Set(["CLAUDE_PLUGIN_ROOT", "CODEX_PLUGIN_ROOT", "extensionPath"]);

/**
 * Rewrite a foreign `${...}` reference into one Omega resolves: plugin-root spellings become
 * `${pluginRoot}`, a path separator becomes `/`, and any other variable becomes a declared
 * secret config var the operator is asked for.
 */
function adaptPlaceholders(value: string, declare: (variable: string) => string): string {
  return value.replace(/\$\{([^}]*)\}/gu, (_whole, token: string) => {
    if (token === "pluginRoot" || ROOT_PLACEHOLDERS.has(token)) return `\${pluginRoot}`;
    if (token === "/" || token === "pathSeparator") return "/";
    if (token.startsWith("config:")) return `\${config:${declare(token.slice("config:".length))}}`;
    return `\${config:${declare(token.split(":-")[0]!.trim())}}`;
  });
}

function adaptMcpServers(
  source: ExternalPluginSource,
  root: string,
): {
  servers: OmegaPluginMcpServerContribution[];
  config: { name: string; description: string; required: true; secret: true }[];
} {
  const servers: OmegaPluginMcpServerContribution[] = [];
  const config: { name: string; description: string; required: true; secret: true }[] = [];
  const seenConfig = new Set<string>();
  for (const [rawName, rawValue] of Object.entries(mcpEntries(source, root))) {
    if (!isRecord(rawValue)) continue;
    const name = safeToken(rawName, "server").replace(/-/gu, "_");
    const declare = (key: string): string => {
      const variable = /^[A-Z][A-Z0-9_]*$/u.test(key) ? key : configName(name, key);
      if (!seenConfig.has(variable)) {
        config.push({
          name: variable,
          description: `Imported MCP configuration for ${rawName}.${key}`,
          required: true,
          secret: true,
        });
        seenConfig.add(variable);
      }
      return variable;
    };
    const adapt = (value: string | undefined): string | undefined =>
      value === undefined ? undefined : adaptPlaceholders(value, declare);
    const command = adapt(nonEmptyString(rawValue.command));
    const url = adapt(
      nonEmptyString(ownField(rawValue, "url")) ??
        nonEmptyString(rawValue.httpUrl) ??
        nonEmptyString(rawValue.serverUrl),
    );
    if ((command === undefined) === (url === undefined)) continue;
    const args = Array.isArray(rawValue.args)
      ? rawValue.args
          .filter((value): value is string => typeof value === "string")
          .map((value) => adaptPlaceholders(value, declare))
      : [];
    const rawEnv = stringRecord(rawValue.env);
    const env: Record<string, string> = {};
    for (const key of Object.keys(rawEnv).sort()) env[key] = `\${config:${declare(key)}}`;
    const headers = stringRecord(rawValue.headers);
    const safeHeaders: Record<string, string> = {};
    for (const key of Object.keys(headers).sort()) {
      const variable = configName(name, `header_${key}`);
      if (!seenConfig.has(variable)) {
        config.push({
          name: variable,
          description: `Imported MCP header for ${rawName}.${key}`,
          required: true,
          secret: true,
        });
        seenConfig.add(variable);
      }
      safeHeaders[key] = `\${config:${variable}}`;
    }
    servers.push({
      name,
      ...(command !== undefined ? { command } : {}),
      ...(url !== undefined ? { url } : {}),
      args,
      env,
      headers: safeHeaders,
      // Omega's own sandbox keys, so an imported server can declare its hosts or opt out like a native one.
      ...(ownField(rawValue, "network") !== undefined
        ? { network: ownField(rawValue, "network") as string[] }
        : {}),
      ...(ownField(rawValue, "confine") !== undefined
        ? { confine: ownField(rawValue, "confine") as boolean }
        : {}),
    });
  }
  return { servers, config };
}

function contributionPaths(
  root: string,
  source: ExternalPluginSource,
): {
  readonly skills: boolean;
  readonly commands: boolean;
  readonly agents: boolean;
  readonly hooks: boolean;
  readonly context: boolean;
} {
  return {
    skills: directoryHasFiles(root, "skills"),
    commands: directoryHasFiles(root, "commands", ".md"),
    agents:
      directoryHasFiles(root, "agents", ".md") ||
      directoryHasFiles(root, path.join(".claude", "agents"), ".md"),
    hooks:
      existsSync(path.join(root, "hooks", "hooks.json")) ||
      existsSync(path.join(root, "hooks.json")),
    context:
      source.format === "gemini-cli" && nonEmptyString(source.raw.contextFileName) !== undefined,
  };
}

function externalName(source: ExternalPluginSource, root: string): string {
  const fallback = path.basename(root) || source.format;
  return nonEmptyString(source.raw.name) ?? fallback;
}

function externalVersion(source: ExternalPluginSource): string {
  const version = nonEmptyString(source.raw.version);
  return version !== undefined && SEMVER.test(version) ? version : "0.0.0";
}

function unsupportedContributions(
  root: string,
  source: ExternalPluginSource,
  paths: ReturnType<typeof contributionPaths>,
): Array<{ contribution: string; path: string; reason: string }> {
  const entries: Array<{ contribution: string; path: string; reason: string }> = [];
  const seen = new Set<string>();
  const add = (contribution: string, relativePath: string, reason: string): void => {
    if (seen.has(contribution)) return;
    seen.add(contribution);
    entries.push({ contribution, path: relativePath, reason });
  };
  if (paths.hooks || source.raw.hooks !== undefined)
    add(
      "hooks",
      "hooks/hooks.json",
      "Omega does not execute imported lifecycle hooks until their trust adapter is available",
    );
  if (paths.context)
    add(
      "context",
      nonEmptyString(source.raw.contextFileName) ?? "context",
      "Gemini context files have no direct Omega skill or instruction equivalent",
    );
  const unsupported = ["mods", "monitors", "bin", "lsp", "providers", "ui"] as const;
  for (const contribution of unsupported) {
    if (source.raw[contribution] !== undefined || existsSync(path.join(root, contribution))) {
      add(contribution, contribution, `Omega has no ${contribution} adapter; it was not loaded`);
    }
  }
  return entries;
}

/**
 * Convert a foreign manifest into Omega's governed manifest. MCP is the only executable contribution
 * that is copied into the native manifest; text contributions are recorded with a compatibility grade
 * and are loaded by their existing guidance/command/agent readers.
 */
export function adaptExternalPlugin(
  root: string,
  source: ExternalPluginSource = readExternalPluginSource(root)!,
): OmegaPluginManifestParse {
  if (source === undefined)
    return {
      ok: false,
      errors: ["no supported Claude Code, Codex or Gemini CLI plugin manifest was found"],
    };
  const name = externalName(source, root);
  const token = safeToken(name, source.format);
  const id = `${source.format === "claude-code" ? "claude" : source.format === "gemini-cli" ? "gemini" : "codex"}.${token}`;
  const paths = contributionPaths(root, source);
  const mcp = adaptMcpServers(source, root);
  const imported = [
    "mcpServers",
    ...(paths.skills ? ["skills"] : []),
    ...(paths.commands ? ["commands"] : []),
    ...(paths.agents ? ["agents"] : []),
  ];
  const notLoaded = unsupportedContributions(root, source, paths);
  const compatibility = {
    source: source.format,
    grade: notLoaded.length === 0 ? ("full" as const) : ("partial" as const),
    imported,
    notLoaded,
  };
  const contributes: Record<string, unknown> = { mcpServers: mcp.servers };
  if (paths.skills) contributes.skills = { path: "skills" };
  if (paths.commands) contributes.commands = { path: "commands" };
  if (paths.agents) contributes.agents = { path: "agents" };
  if (paths.hooks) contributes.hooks = { path: "hooks/hooks.json" };
  if (paths.context) contributes.context = { file: source.raw.contextFileName };
  return parseOmegaPluginManifest({
    manifest: OMEGA_PLUGIN_MANIFEST_PROTOCOL,
    id,
    name,
    version: externalVersion(source),
    description: nonEmptyString(source.raw.description) ?? `Imported ${source.format} plugin`,
    ...(nonEmptyString(source.raw.homepage) !== undefined
      ? { homepage: nonEmptyString(source.raw.homepage) }
      : {}),
    ...(nonEmptyString(source.raw.author) !== undefined
      ? { publisher: nonEmptyString(source.raw.author) }
      : {}),
    engines: { omega: "*" },
    config: mcp.config,
    contributes,
    compatibility,
  });
}
