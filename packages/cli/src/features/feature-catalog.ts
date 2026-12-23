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
import {
  appendConfigHistory,
  loadConfigHistory,
  restoreConfigHistoryFiles,
  type ConfigHistoryFileSnapshot,
  type ConfigHistoryValueSnapshot,
} from "../chat/config-forensics.js";
import { directoryTrustAllowsRelaxations } from "../chat/directory-trust.js";
import { ensurePrivateOmegaDir } from "../chat/omega-dir.js";
import { ensureOmegaDirGitignoreFor } from "../chat/omega-dir-gitignore.js";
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
  readonly feature: FeatureSnapshot;
  readonly file: string;
}

export interface FeatureResetResult {
  readonly ok: true;
  readonly features: readonly FeatureSnapshot[];
  readonly files: readonly string[];
  /** Left as they were by a reset of one project: they are kept for the user in every project. */
  readonly perUser?: readonly string[];
}

export interface FeatureUndoResult {
  readonly ok: true;
  readonly keys: readonly string[];
  readonly files: readonly string[];
  readonly entryId: number;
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

    const projectVal = normalizeFeatureValue(def, readNestedKey(projectChat, def.configPath));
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

/** These settings have one value for each user, so `--project` has nothing to change. */
const perUserOnly = (def: FeatureDefinition): FeatureErrorResult => ({
  ok: false,
  reason: `"${def.key}" is kept for you in every project, not for one project, so nothing was changed. Run it again without --project.`,
});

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
  if (scope === "project" && def.storage === "tui-prefs") return perUserOnly(def);
  const file =
    def.storage === "tui-prefs"
      ? prefsFilePath(env)
      : scope === "project"
        ? projectConfigPath(workspaceRoot)
        : userConfigPath(env);

  const raw = readJsonStrictForWrite(file);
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
  }

  const snap = getFeature(def.key, options)!;
  return { ok: true, feature: snap, file };
}

function historyValue(raw: Record<string, unknown>, key: string): ConfigHistoryValueSnapshot {
  const value = readNestedKey(raw, key);
  return value === undefined ? { key, exists: false } : { key, exists: true, value };
}

function featureHistorySnapshot(
  file: string,
  defs: readonly FeatureDefinition[],
  prefsFile: boolean,
): ConfigHistoryFileSnapshot {
  if (!existsSync(file)) return { path: file, exists: false, values: [] };
  const raw = readJsonStrictForWrite(file);
  const hasChatWrapper = raw.chat !== undefined && raw.chat !== null && typeof raw.chat === "object" && !Array.isArray(raw.chat);
  const values: ConfigHistoryValueSnapshot[] = [];
  for (const def of defs) {
    if (prefsFile && def.storage === "tui-prefs") {
      values.push(historyValue(raw, def.configPath));
    } else if (!prefsFile && def.storage === "chat-config") {
      const prefix = hasChatWrapper ? "chat." : "";
      values.push(historyValue(raw, `${prefix}${def.configPath}`));
      if (def.key === "memory") values.push(historyValue(raw, `${prefix}learning`));
    }
  }
  return { path: file, exists: true, values };
}

/** Reset one feature, or every feature, back to its built-in default. */
export function resetFeatures(
  keyOrAll: string,
  options: FeatureIoOptions & { readonly scope?: FeatureScope } = {},
): FeatureResetResult | FeatureErrorResult {
  const all = keyOrAll.trim().toLowerCase() === "all";
  let defs: readonly FeatureDefinition[] | undefined = all ? OMEGA_FEATURES : (() => {
    const def = resolveFeatureDefinition(keyOrAll);
    return def === undefined ? undefined : [def];
  })();
  if (defs === undefined) {
    return {
      ok: false,
      reason: `Unknown feature "${keyOrAll}". Known features: ${OMEGA_FEATURES.map((f) => f.key).join(", ")}.`,
    };
  }

  const env = options.env ?? process.env;
  const workspaceRoot = options.workspaceRoot ?? process.cwd();
  const requestedScope = ownField(options, "scope");
  if (!all && requestedScope === "project" && defs[0]!.storage === "tui-prefs") return perUserOnly(defs[0]!);
  const files = new Set<string>();
  const untouched = requestedScope === "project" ? defs.filter((def) => def.storage === "tui-prefs") : [];
  defs = defs.filter((def) => !untouched.includes(def));
  for (const def of defs) {
    if (def.storage === "tui-prefs") {
      files.add(prefsFilePath(env));
      continue;
    }
    if (requestedScope === undefined || requestedScope === "project") files.add(projectConfigPath(workspaceRoot));
    if (requestedScope === undefined || requestedScope === "global") files.add(userConfigPath(env));
  }

  const prefsPath = prefsFilePath(env);
  const snapshots: ConfigHistoryFileSnapshot[] = [...files].map((file) => featureHistorySnapshot(file, defs, file === prefsPath));
  const recorded = appendConfigHistory(workspaceRoot, {
    actor: "feature-reset",
    summary: `reset ${all ? "all features" : defs.map((def) => def.key).join(", ")}`,
    keys: defs.map((def) => def.key),
    before: snapshots,
  });
  if (recorded !== undefined && snapshots.some((snapshot) => snapshot.exists && snapshot.path !== projectConfigPath(workspaceRoot))) {
    recordResetReceipt(env, recorded.hash);
  }

  const rawByFile = new Map(
    snapshots
      .filter((snapshot) => snapshot.exists)
      .map((snapshot) => [snapshot.path, readJsonStrictForWrite(snapshot.path)]),
  );
  for (const def of defs) {
    const targets = def.storage === "tui-prefs"
      ? [prefsFilePath(env)]
      : requestedScope === undefined
        ? [projectConfigPath(workspaceRoot), userConfigPath(env)]
        : [requestedScope === "project" ? projectConfigPath(workspaceRoot) : userConfigPath(env)];
    for (const file of targets) {
      const raw = rawByFile.get(file);
      if (raw === undefined) continue;
      const target = def.storage === "tui-prefs" ? raw : unwrapChatSection(raw);
      writeNestedKey(target, def.configPath, undefined);
      if (def.key === "memory" && def.storage === "chat-config") writeNestedKey(target, "learning", undefined);
    }
  }
  for (const [file, raw] of rawByFile) writeJsonAtomically(file, raw);

  return {
    ok: true,
    features: defs.map((def) => getFeature(def.key, options)!).filter((feature): feature is FeatureSnapshot => feature !== undefined),
    files: [...files],
    ...(untouched.length > 0 ? { perUser: untouched.map((def) => def.key) } : {}),
  };
}

export function resetFeature(
  keyOrAlias: string,
  options: FeatureIoOptions & { readonly scope?: FeatureScope } = {},
): FeatureSetResult | FeatureErrorResult {
  const result = resetFeatures(keyOrAlias, options);
  if (!result.ok) return result;
  const feature = result.features[0];
  if (feature === undefined) return { ok: false, reason: `Unknown feature "${keyOrAlias}".` };
  return { ok: true, feature, file: result.files[0] ?? feature.storageFile };
}

/** Hashes of the feature resets made on this machine that touched settings outside the workspace. */
function resetReceiptsPath(env: Readonly<Record<string, string | undefined>>): string {
  return path.join(connectHomeDir(env as NodeJS.ProcessEnv), "feature-reset-receipts.json");
}

function readResetReceipts(env: Readonly<Record<string, string | undefined>>): readonly string[] {
  const hashes = ownField(readJsonObject(resetReceiptsPath(env)), "hashes");
  return Array.isArray(hashes) ? hashes.filter((hash): hash is string => typeof hash === "string") : [];
}

function recordResetReceipt(env: Readonly<Record<string, string | undefined>>, hash: string): void {
  try {
    writeJsonAtomically(resetReceiptsPath(env), { hashes: [...readResetReceipts(env).filter((known) => known !== hash), hash].slice(-100) });
  } catch {
    // Without the receipt the reset still happened; only its undo of user settings is refused.
  }
}

/** The config keys a reset of `featureKeys` could have changed in one file; undefined for an unknown feature. */
function resetKeysFor(featureKeys: readonly string[], prefsFile: boolean): Set<string> | undefined {
  const keys = new Set<string>();
  for (const featureKey of featureKeys) {
    const def = resolveFeatureDefinition(featureKey);
    if (def === undefined) return undefined;
    if (prefsFile) {
      if (def.storage === "tui-prefs") keys.add(def.configPath);
      continue;
    }
    if (def.storage !== "chat-config") continue;
    for (const key of def.key === "memory" ? [def.configPath, "learning"] : [def.configPath]) {
      keys.add(key);
      keys.add(`chat.${key}`);
    }
  }
  return keys;
}

/** Restore the most recent feature reset from the hash-chained config history. */
export function undoFeatureReset(
  options: FeatureIoOptions = {},
): FeatureUndoResult | FeatureErrorResult {
  const workspaceRoot = options.workspaceRoot ?? process.cwd();
  const loaded = loadConfigHistory(workspaceRoot);
  if (!loaded.chainOk) {
    return { ok: false, reason: "Nothing was undone: the config history in this workspace does not verify." };
  }
  const history = loaded.entries;
  let resetIndex = -1;
  for (let index = history.length - 1; index >= 0; index -= 1) {
    if (history[index]!.actor === "feature-reset" && history[index]!.before !== undefined) {
      resetIndex = index;
      break;
    }
  }
  if (resetIndex < 0) return { ok: false, reason: "Nothing to undo: no reversible feature reset was recorded." };
  const entry = history[resetIndex]!;
  if (history.slice(resetIndex + 1).some((candidate) => candidate.actor === "feature-undo")) {
    return { ok: false, reason: "Nothing to undo: the latest feature reset is already undone." };
  }
  const env = options.env ?? process.env;
  const projectPath = projectConfigPath(workspaceRoot);
  const prefsPath = prefsFilePath(env);
  const allowed = new Set([userConfigPath(env), projectPath, prefsPath]);
  // The history lives in the workspace, so a cloned repo can ship one. Only the reset's own feature
  // keys may come back, and settings outside the workspace come back only in a trusted directory.
  for (const snapshot of entry.before!) {
    const keys = resetKeysFor(entry.keys, snapshot.path === prefsPath);
    if (keys === undefined || snapshot.values.some((value) => !keys.has(value.key))) {
      return { ok: false, reason: "Nothing was undone: the recorded reset names settings a feature reset never changes." };
    }
  }
  const outsideWorkspace = entry.before!.some((snapshot) => snapshot.exists && snapshot.path !== projectPath);
  // The history's own hash chain is unkeyed, so a planted entry verifies too. Values go back into user
  // settings only for a reset this machine recorded in the Omega home.
  if (outsideWorkspace && !readResetReceipts(env).includes(entry.hash)) {
    return {
      ok: false,
      reason: "Nothing was undone: this reset was not made on this machine, so it may not write your user settings.",
    };
  }
  if (outsideWorkspace && !directoryTrustAllowsRelaxations({ workspaceRoot, env: env as NodeJS.ProcessEnv })) {
    return {
      ok: false,
      reason: "Nothing was undone: this reset restores user settings from this workspace's history; trust the directory first.",
    };
  }
  if (!restoreConfigHistoryFiles(entry.before!, allowed)) {
    return { ok: false, reason: "Could not restore the files captured by the latest feature reset." };
  }
  appendConfigHistory(workspaceRoot, {
    actor: "feature-undo",
    summary: `undo reset #${entry.id}`,
    keys: entry.keys,
  });
  return { ok: true, keys: entry.keys, files: entry.before!.map((snapshot) => snapshot.path), entryId: entry.id };
}

export function formatFeatureValue(value: boolean | string): string {
  if (typeof value === "boolean") return value ? "on" : "off";
  return value;
}
