/**
 * Unified Omega user-facing feature toggles & defaults registry.
 *
 * Exposes all runtime configuration knobs in one discoverable place and persists edits cleanly to
 * `~/.omega/config.json`, `<workspace>/.omega/chat.config.json`, or `~/.omega/tui-preferences.json`
 * without editing source code or rebuilding.
 */
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ensurePrivateOmegaDir } from "../chat/omega-dir.js";
import { ensureOmegaDirGitignoreFor } from "../chat/omega-dir-gitignore.js";
import type { ChatConfig } from "../chat/config.js";
import { directoryTrustAllowsRelaxations } from "../chat/directory-trust.js";
import { projectRunSettingsToWithhold } from "../chat/project-run-settings.js";
import { connectHomeDir } from "../connect/store.js";
import { ownField } from "../own-fields.js";

export type FeatureKey =
  | "telemetry"
  | "memory"
  | "thinking"
  | "permissions"
  | "compact"
  | "verify"
  | "mcp-defer"
  | "vim"
  | "statusline"
  | "plain"
  | "verbose"
  | "motion"
  | "progress-grouping"
  | "tips"
  | "society-auto";

export type FeatureStorage = "chat-config" | "tui-prefs";
export type FeatureScope = "global" | "project";

export interface FeatureDefinition {
  readonly key: FeatureKey;
  readonly aliases: readonly string[];
  readonly label: string;
  readonly description: string;
  readonly valueType: "boolean" | "enum";
  readonly values: readonly string[];
  readonly defaultValue: boolean | string;
  readonly storage: FeatureStorage;
  readonly configPath: string;
}

export interface FeatureSnapshot {
  readonly key: FeatureKey;
  readonly label: string;
  readonly description: string;
  readonly value: boolean | string;
  readonly defaultValue: boolean | string;
  readonly source: "default" | "global" | "project" | "prefs";
  readonly allowedValues: readonly string[];
  readonly aliases: readonly string[];
  readonly storageFile: string;
}

export interface FeatureSetResult {
  readonly ok: true;
  /** True when the value was saved in the project's file and a launch leaves it out until the directory is trusted. */
  readonly needsTrust?: true;
  readonly feature: FeatureSnapshot;
  readonly file: string;
}

export interface FeatureErrorResult {
  readonly ok: false;
  readonly reason: string;
}

export const OMEGA_FEATURES: readonly FeatureDefinition[] = [
  {
    key: "telemetry",
    aliases: ["diagnostics"],
    label: "Local Telemetry & Diagnostics",
    description: "Record local turn telemetry, update notices, and trace diagnostics",
    valueType: "boolean",
    values: ["on", "off"],
    defaultValue: true,
    storage: "chat-config",
    configPath: "telemetry",
  },
  {
    key: "memory",
    aliases: ["memoryBlocks", "learning"],
    label: "Memory & Learning",
    description: "Include persistent project memory blocks and adaptive learning",
    valueType: "boolean",
    values: ["on", "off"],
    defaultValue: true,
    storage: "chat-config",
    configPath: "memoryBlocks",
  },
  {
    key: "thinking",
    aliases: ["effort", "reasoning"],
    label: "Reasoning / Thinking",
    description: "Default reasoning effort level (off, low, medium, high, xhigh)",
    valueType: "enum",
    values: ["off", "low", "medium", "high", "xhigh", "on"],
    defaultValue: "medium",
    storage: "chat-config",
    configPath: "thinking",
  },
  {
    key: "permissions",
    aliases: ["mode", "permissionMode"],
    label: "Permission Posture",
    description: "Default approval mode for edits & shell tools",
    valueType: "enum",
    values: ["default", "auto-edit", "plan", "full-access"],
    defaultValue: "default",
    storage: "chat-config",
    configPath: "permissionMode",
  },
  {
    key: "compact",
    aliases: ["autoCompact", "auto-compact"],
    label: "Auto Compact",
    description: "Automatically compact long conversation context before limit",
    valueType: "boolean",
    values: ["on", "off"],
    defaultValue: false,
    storage: "tui-prefs",
    configPath: "autoCompact",
  },
  {
    key: "verify",
    aliases: ["verifyMode"],
    label: "Verification Mode",
    description: "Automatic post-edit verification pass (off, fast, deep)",
    valueType: "enum",
    values: ["off", "fast", "deep"],
    defaultValue: "fast",
    storage: "chat-config",
    configPath: "verifyMode",
  },
  {
    key: "mcp-defer",
    aliases: ["mcpDeferLoading"],
    label: "MCP Deferred Loading",
    description: "Auto-defer >12 MCP tools behind tool_search to keep prompts lean",
    valueType: "boolean",
    values: ["on", "off"],
    defaultValue: true,
    storage: "chat-config",
    configPath: "mcpDeferLoading",
  },
  {
    key: "vim",
    aliases: ["vimMode"],
    label: "Vim Composer",
    description: "Modal vim keybindings in the interactive chat composer",
    valueType: "boolean",
    values: ["on", "off"],
    defaultValue: false,
    storage: "tui-prefs",
    configPath: "vim",
  },
  {
    key: "statusline",
    aliases: ["status-line"],
    label: "Status Line HUD",
    description: "Show the bottom status line in omega chat",
    valueType: "boolean",
    values: ["on", "off"],
    defaultValue: true,
    storage: "chat-config",
    configPath: "terminalPreferences.statusline",
  },
  {
    key: "plain",
    aliases: ["plainText"],
    label: "Plain Output",
    description: "Render unstyled plain text without box borders or ANSI accents",
    valueType: "boolean",
    values: ["on", "off"],
    defaultValue: false,
    storage: "chat-config",
    configPath: "plain",
  },
  {
    key: "verbose",
    aliases: ["details"],
    label: "Verbose Details",
    description: "Expand full tool outputs, diffs, and reasoning streams",
    valueType: "boolean",
    values: ["on", "off"],
    defaultValue: false,
    storage: "tui-prefs",
    configPath: "verbose",
  },
  {
    key: "motion",
    aliases: ["animation"],
    label: "UI Motion",
    description: "Spinner & indicator animation cadence (full, reduced, off)",
    valueType: "enum",
    values: ["full", "reduced", "off"],
    defaultValue: "full",
    storage: "tui-prefs",
    configPath: "motion",
  },
  {
    key: "progress-grouping",
    aliases: ["progressGrouping", "grouping"],
    label: "Grouped Turn Progress",
    description:
      "Coalesce consecutive read, search, edit, and command calls into compact progress groups",
    valueType: "boolean",
    values: ["on", "off"],
    defaultValue: true,
    storage: "tui-prefs",
    configPath: "progressGrouping",
  },
  {
    key: "tips",
    aliases: ["footerTips", "tipsBar"],
    label: "Rotating Footer Tips",
    description: "Show rotating workflow tips in the bottom footer of omega chat",
    valueType: "boolean",
    values: ["on", "off"],
    defaultValue: true,
    storage: "tui-prefs",
    configPath: "tips",
  },
  {
    key: "society-auto",
    aliases: ["societyAuto"],
    label: "Auto Multi-Agent Delegation",
    description: "Automatically engage multi-agent society routing for complex tasks",
    valueType: "boolean",
    values: ["on", "off"],
    defaultValue: false,
    storage: "chat-config",
    configPath: "societyAuto",
  },
];

export interface FeatureIoOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly workspaceRoot?: string;
}

export function resolveFeatureDefinition(keyOrAlias: string): FeatureDefinition | undefined {
  const needle = keyOrAlias.trim().toLowerCase();
  return OMEGA_FEATURES.find(
    (def) => def.key === needle || def.aliases.some((alias) => alias.toLowerCase() === needle),
  );
}

function userConfigPath(env: Readonly<Record<string, string | undefined>>): string {
  return path.join(connectHomeDir(env as NodeJS.ProcessEnv), "config.json");
}

function projectConfigPath(workspaceRoot: string): string {
  return path.join(workspaceRoot, ".omega", "chat.config.json");
}

function prefsFilePath(env: Readonly<Record<string, string | undefined>>): string {
  return path.join(connectHomeDir(env as NodeJS.ProcessEnv), "tui-preferences.json");
}

function readJsonObject(file: string): Record<string, unknown> {
  if (!existsSync(file)) return {};
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function readJsonStrictForWrite(file: string): Record<string, unknown> {
  if (!existsSync(file)) return {};
  const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Refusing to overwrite ${file}: existing content is not a JSON object.`);
  }
  return parsed as Record<string, unknown>;
}

function writeJsonAtomically(file: string, raw: Record<string, unknown>): void {
  ensurePrivateOmegaDir(path.dirname(file));
  ensureOmegaDirGitignoreFor(file);
  const tmp = `${file}.tmp-${process.pid}-${randomUUID()}`;
  writeFileSync(
    tmp,
    `${JSON.stringify(raw, null, 2)}
`,
    { mode: 0o600 },
  );
  renameSync(tmp, file);
  if (process.platform !== "win32") {
    try {
      chmodSync(file, 0o600);
    } catch {
      // Best-effort permissions tightening.
    }
  }
}

function unwrapChatSection(raw: Record<string, unknown>): Record<string, unknown> {
  if (
    raw.chat !== undefined &&
    raw.chat !== null &&
    typeof raw.chat === "object" &&
    !Array.isArray(raw.chat)
  ) {
    return raw.chat as Record<string, unknown>;
  }
  return raw;
}

const FORBIDDEN_NESTED_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "prototype",
  "constructor",
]);

function readNestedKey(obj: Record<string, unknown>, dottedPath: string): unknown {
  const parts = dottedPath.split(".");
  let cursor: unknown = obj;
  for (const part of parts) {
    if (FORBIDDEN_NESTED_KEYS.has(part)) return undefined;
    if (cursor === null || typeof cursor !== "object" || Array.isArray(cursor)) return undefined;
    if (!Object.hasOwn(cursor, part)) return undefined;
    cursor = (cursor as Record<string, unknown>)[part];
  }
  return cursor;
}

function writeNestedKey(obj: Record<string, unknown>, dottedPath: string, value: unknown): void {
  const parts = dottedPath.split(".");
  if (parts.some((part) => FORBIDDEN_NESTED_KEYS.has(part))) {
    throw new Error(`Refusing unsafe config path "${dottedPath}".`);
  }
  let cursor = obj;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const key = parts[i]!;
    const existing = Object.hasOwn(cursor, key) ? cursor[key] : undefined;
    if (existing === null || typeof existing !== "object" || Array.isArray(existing)) {
      const branch = Object.create(null) as Record<string, unknown>;
      Object.defineProperty(cursor, key, {
        value: branch,
        enumerable: true,
        writable: true,
        configurable: true,
      });
      cursor = branch;
    } else {
      cursor = existing as Record<string, unknown>;
    }
  }
  const leaf = parts[parts.length - 1]!;
  if (value === undefined) {
    if (Object.hasOwn(cursor, leaf)) {
      delete cursor[leaf];
    }
  } else {
    Object.defineProperty(cursor, leaf, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
}

function normalizeFeatureValue(def: FeatureDefinition, raw: unknown): boolean | string | undefined {
  if (raw === undefined) return undefined;
  if (def.valueType === "boolean") {
    return typeof raw === "boolean" ? raw : undefined;
  }
  if (def.key === "thinking") {
    if (typeof raw === "boolean") return raw ? "medium" : "off";
    if (typeof raw === "string") {
      const lc = raw.trim().toLowerCase();
      if (lc === "on") return "medium";
      if (def.values.includes(lc)) return lc;
    }
    return undefined;
  }
  if (typeof raw === "string") {
    const lc = raw.trim().toLowerCase();
    return def.values.includes(lc) ? lc : undefined;
  }
  return undefined;
}

export function parseFeatureInputValue(
  def: FeatureDefinition,
  rawInput: string,
): { readonly ok: true; readonly value: boolean | string } | FeatureErrorResult {
  const lc = rawInput.trim().toLowerCase();
  if (def.valueType === "boolean") {
    if (
      lc === "on" ||
      lc === "true" ||
      lc === "1" ||
      lc === "yes" ||
      lc === "enable" ||
      lc === "enabled"
    ) {
      return { ok: true, value: true };
    }
    if (
      lc === "off" ||
      lc === "false" ||
      lc === "0" ||
      lc === "no" ||
      lc === "disable" ||
      lc === "disabled"
    ) {
      return { ok: true, value: false };
    }
    return {
      ok: false,
      reason: `Feature "${def.key}" expects on|off (got "${rawInput}").`,
    };
  }
  if (def.key === "thinking") {
    if (lc === "on" || lc === "true" || lc === "1") return { ok: true, value: "medium" };
    if (lc === "false" || lc === "0" || lc === "none") return { ok: true, value: "off" };
  }
  if (!def.values.includes(lc)) {
    return {
      ok: false,
      reason: `Feature "${def.key}" expects one of ${def.values.join("|")} (got "${rawInput}").`,
    };
  }
  return { ok: true, value: lc };
}

/**
 * The chat features `chat` sets, as a launch reads them: a word in another case, or `on`, is not one of its values.
 * `pickChatConfig` reads the same, but it loads `@omega/core`, which `omega features` starts without.
 */
function featuresAtLaunch(chat: Record<string, unknown>): ChatConfig {
  const read: Record<string, unknown> = {};
  for (const def of OMEGA_FEATURES) {
    if (def.storage !== "chat-config") continue;
    const raw = readNestedKey(chat, def.configPath);
    const value = normalizeFeatureValue(def, raw);
    if (typeof raw !== "string" || raw === value) read[def.configPath] = value;
  }
  return read as ChatConfig;
}

/** The settings of the project's file that a launch here leaves out, because the directory is not trusted. */
function withheldProjectSettings(
  projectChat: Record<string, unknown>,
  userChat: Record<string, unknown>,
  workspaceRoot: string,
  env: NodeJS.ProcessEnv,
): ReadonlySet<string> {
  const settings = projectRunSettingsToWithhold(
    featuresAtLaunch(projectChat),
    featuresAtLaunch(userChat),
  );
  return new Set(
    settings.length > 0 && !directoryTrustAllowsRelaxations({ workspaceRoot, env }) ? settings : [],
  );
}

/** Snapshot all Omega features and where their effective values come from. */
export function listFeatures(options: FeatureIoOptions = {}): readonly FeatureSnapshot[] {
  const env = options.env ?? process.env;
  const workspaceRoot = options.workspaceRoot ?? process.cwd();
  const userCfgFile = userConfigPath(env);
  const projectCfgFile = projectConfigPath(workspaceRoot);
  const prefsFile = prefsFilePath(env);

  const userChat = unwrapChatSection(readJsonObject(userCfgFile));
  const projectChat = unwrapChatSection(readJsonObject(projectCfgFile));
  const prefsRaw = readJsonObject(prefsFile);
  const withheld = withheldProjectSettings(projectChat, userChat, workspaceRoot, env);

  return OMEGA_FEATURES.map((def) => {
    if (def.storage === "tui-prefs") {
      const val = normalizeFeatureValue(def, readNestedKey(prefsRaw, def.configPath));
      const implicitCompactDefault =
        def.key === "compact" && val === undefined && existsSync(prefsFile);
      return {
        key: def.key,
        label: def.label,
        description: def.description,
        value: val !== undefined ? val : implicitCompactDefault ? true : def.defaultValue,
        defaultValue: def.defaultValue,
        source: val !== undefined || implicitCompactDefault ? "prefs" : "default",
        allowedValues: def.values,
        aliases: def.aliases,
        storageFile: prefsFile,
      };
    }

    const projectVal = withheld.has(def.configPath)
      ? undefined
      : normalizeFeatureValue(def, readNestedKey(projectChat, def.configPath));
    const userVal = normalizeFeatureValue(def, readNestedKey(userChat, def.configPath));
    const source: FeatureSnapshot["source"] =
      projectVal !== undefined ? "project" : userVal !== undefined ? "global" : "default";
    return {
      key: def.key,
      label: def.label,
      description: def.description,
      value: projectVal ?? userVal ?? def.defaultValue,
      defaultValue: def.defaultValue,
      source,
      allowedValues: def.values,
      aliases: def.aliases,
      storageFile: source === "project" ? projectCfgFile : userCfgFile,
    };
  });
}

export function getFeature(
  keyOrAlias: string,
  options: FeatureIoOptions = {},
): FeatureSnapshot | undefined {
  const def = resolveFeatureDefinition(keyOrAlias);
  if (def === undefined) return undefined;
  return listFeatures(options).find((item) => item.key === def.key);
}

/** Update a feature value in `~/.omega/config.json`, `.omega/chat.config.json`, or `tui-preferences.json`. */
export function setFeature(
  keyOrAlias: string,
  rawValue: string,
  options: FeatureIoOptions & { readonly scope?: FeatureScope } = {},
): FeatureSetResult | FeatureErrorResult {
  const def = resolveFeatureDefinition(keyOrAlias);
  if (def === undefined) {
    return {
      ok: false,
      reason: `Unknown feature "${keyOrAlias}". Known features: ${OMEGA_FEATURES.map((f) => f.key).join(", ")}.`,
    };
  }
  const parsed = parseFeatureInputValue(def, rawValue);
  if (!parsed.ok) return parsed;

  const env = options.env ?? process.env;
  const workspaceRoot = options.workspaceRoot ?? process.cwd();
  const scope: FeatureScope = ownField(options, "scope") ?? "global";

  const file =
    def.storage === "tui-prefs"
      ? prefsFilePath(env)
      : scope === "project"
        ? projectConfigPath(workspaceRoot)
        : userConfigPath(env);

  const raw = readJsonStrictForWrite(file);
  let needsTrust = false;
  if (def.storage === "tui-prefs") {
    writeNestedKey(raw, def.configPath, parsed.value);
    writeJsonAtomically(file, raw);
  } else {
    const target = unwrapChatSection(raw);
    writeNestedKey(target, def.configPath, parsed.value);
    if (def.key === "memory" && typeof parsed.value === "boolean") {
      writeNestedKey(target, "learning", parsed.value);
    }
    writeJsonAtomically(file, raw);
    needsTrust =
      scope === "project" &&
      withheldProjectSettings(
        target,
        unwrapChatSection(readJsonObject(userConfigPath(env))),
        workspaceRoot,
        env,
      ).has(def.configPath);
  }

  const snap = getFeature(def.key, options)!;
  if (needsTrust)
    return { ok: true, needsTrust, feature: { ...snap, value: parsed.value }, file };
  return { ok: true, feature: snap, file };
}

/** Reset a feature back to its built-in default by removing its override. */
export function resetFeature(
  keyOrAlias: string,
  options: FeatureIoOptions & { readonly scope?: FeatureScope } = {},
): FeatureSetResult | FeatureErrorResult {
  const def = resolveFeatureDefinition(keyOrAlias);
  if (def === undefined) {
    return {
      ok: false,
      reason: `Unknown feature "${keyOrAlias}". Known features: ${OMEGA_FEATURES.map((f) => f.key).join(", ")}.`,
    };
  }

  const env = options.env ?? process.env;
  const workspaceRoot = options.workspaceRoot ?? process.cwd();
  const files: string[] = [];

  if (def.storage === "tui-prefs") {
    const file = prefsFilePath(env);
    files.push(file);
    if (existsSync(file)) {
      const raw = readJsonStrictForWrite(file);
      writeNestedKey(raw, def.configPath, undefined);
      writeJsonAtomically(file, raw);
    }
  } else {
    const requestedScope = ownField(options, "scope");
    const targets: readonly FeatureScope[] =
      requestedScope !== undefined ? [requestedScope] : ["project", "global"];
    for (const scope of targets) {
      const file = scope === "project" ? projectConfigPath(workspaceRoot) : userConfigPath(env);
      files.push(file);
      if (!existsSync(file)) continue;
      const raw = readJsonStrictForWrite(file);
      const target = unwrapChatSection(raw);
      writeNestedKey(target, def.configPath, undefined);
      if (def.key === "memory") writeNestedKey(target, "learning", undefined);
      writeJsonAtomically(file, raw);
    }
  }

  const snap = getFeature(def.key, options)!;
  return { ok: true, feature: snap, file: files[0]! };
}

export function formatFeatureValue(value: boolean | string): string {
  if (typeof value === "boolean") return value ? "on" : "off";
  return value;
}
