import { createHash } from "node:crypto";
import { withFileLockSync } from "@omega/core";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { ensurePrivateOmegaDir } from "./config.js";
import path from "node:path";
import type { ChatConfig } from "./config.js";

/**
 * W3-09 — config forensics. Two questions this module answers for `/debug-config`:
 *
 *  1. Provenance in SPACE — for every effective setting, which layer set it
 *     (default → user → project → safety-floor → flags/env) and what each layer contributed.
 *  2. Provenance in TIME — a tamper-EVIDENT, hash-chained history of recorded config changes
 *     (who/what/when), so "when did model get set, and by what?" is answerable.
 *
 * The history ledger is a plain SHA-256 chain, NOT the HMAC-keyed chain approval-rules uses. That is
 * deliberate: this ledger only DESCRIBES what happened — it authorizes nothing (unlike an approval
 * rule, which auto-runs a command), so it needs tamper-evidence (a broken link is visible as
 * `chainOk: false`), not the un-forgeable machine-local key an authorization gate requires. Writes
 * are atomic (0600 tmp + rename) and fail-soft: a config write is never blocked because history
 * could not be appended.
 */

/** Workspace-relative store path (for receipts/UI copy). */
export const CONFIG_HISTORY_STORE_RELATIVE_PATH = ".omega/config-history.json";

const CONFIG_HISTORY_PROTOCOL = "omega-config-history/v1";
const GENESIS_HASH = "genesis";

/** The mechanism that changed config — the "who" is the source, not a user identity. */
export type ConfigHistoryActor = "migration" | "config-write" | "model-pick" | (string & {});

export interface ConfigHistoryEntry {
  readonly id: number;
  readonly at: string;
  readonly actor: ConfigHistoryActor;
  /** Human-readable "what" — for a migration this is the migration's own named summary. */
  readonly summary: string;
  /** Config keys this change touched — the join key for per-key provenance-through-time. */
  readonly keys: readonly string[];
  readonly fromVersion?: number;
  readonly toVersion?: number;
  readonly prevHash: string;
  readonly hash: string;
}

export interface ConfigHistorySnapshot {
  readonly entries: readonly ConfigHistoryEntry[];
  /** True when every entry links to its predecessor and re-hashes — a hand edit flips this false. */
  readonly chainOk: boolean;
}

/** Absolute path of the history ledger for `workspaceRoot`. */
export function configHistoryPath(workspaceRoot: string): string {
  return path.join(workspaceRoot, ".omega", "config-history.json");
}

function entryHash(entry: Omit<ConfigHistoryEntry, "hash">): string {
  return createHash("sha256")
    .update([
      CONFIG_HISTORY_PROTOCOL,
      String(entry.id),
      entry.at,
      entry.actor,
      entry.summary,
      entry.keys.join(","),
      String(entry.fromVersion ?? ""),
      String(entry.toVersion ?? ""),
      entry.prevHash,
    ].join("\n"))
    .digest("hex");
}

/** True when `entries` form an intact SHA-256 chain from the genesis anchor. Empty ⇒ intact. */
export function verifyConfigHistoryChain(entries: readonly ConfigHistoryEntry[]): boolean {
  let prev = GENESIS_HASH;
  for (const entry of entries) {
    if (entry.prevHash !== prev || entryHash(entry) !== entry.hash) {
      return false;
    }
    prev = entry.hash;
  }
  return true;
}

function isHistoryEntryShape(value: unknown): value is ConfigHistoryEntry {
  const entry = value as Partial<ConfigHistoryEntry> | null;
  return (
    entry !== null &&
    typeof entry === "object" &&
    typeof entry.id === "number" &&
    typeof entry.at === "string" &&
    typeof entry.actor === "string" &&
    typeof entry.summary === "string" &&
    Array.isArray(entry.keys) &&
    entry.keys.every((key) => typeof key === "string") &&
    typeof entry.prevHash === "string" &&
    typeof entry.hash === "string"
  );
}

/** Load the ledger. Missing ⇒ empty + intact; unparseable/malformed ⇒ whatever survives, chainOk false. */
export function loadConfigHistory(workspaceRoot: string): ConfigHistorySnapshot {
  const file = configHistoryPath(workspaceRoot);
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return { entries: [], chainOk: true };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { entries: [], chainOk: false };
  }
  const container = parsed as { readonly entries?: unknown };
  const list = Array.isArray(container?.entries) ? container.entries : undefined;
  if (list === undefined) {
    return { entries: [], chainOk: false };
  }
  const entries = list.filter(isHistoryEntryShape);
  return { entries, chainOk: entries.length === list.length && verifyConfigHistoryChain(entries) };
}

export interface AppendConfigHistoryInput {
  readonly actor: ConfigHistoryActor;
  readonly summary: string;
  readonly keys: readonly string[];
  readonly fromVersion?: number;
  readonly toVersion?: number;
}

/**
 * Append a change receipt to the ledger, linking from the last entry's hash. Fail-soft: any read or
 * write error returns `undefined` so a config write/load is NEVER broken by a history problem. Prior
 * entries are preserved verbatim (a tampered store keeps reporting `chainOk: false` on load — the
 * honest signal — rather than being silently reset).
 */
export function appendConfigHistory(
  workspaceRoot: string,
  input: AppendConfigHistoryInput,
  now: () => Date = () => new Date()
): ConfigHistoryEntry | undefined {
  try {
    ensurePrivateOmegaDir(path.dirname(configHistoryPath(workspaceRoot)));
    return withFileLockSync(`${configHistoryPath(workspaceRoot)}.lock`, () => {
      const snapshot = loadConfigHistory(workspaceRoot);
      const last = snapshot.entries[snapshot.entries.length - 1];
      const id = snapshot.entries.reduce((max, entry) => Math.max(max, entry.id), 0) + 1;
      const unhashed: Omit<ConfigHistoryEntry, "hash"> = {
      id,
      at: now().toISOString(),
      actor: input.actor,
      summary: input.summary,
      keys: [...input.keys],
      ...(input.fromVersion !== undefined ? { fromVersion: input.fromVersion } : {}),
      ...(input.toVersion !== undefined ? { toVersion: input.toVersion } : {}),
      prevHash: last !== undefined ? last.hash : GENESIS_HASH,
    };
    const entry: ConfigHistoryEntry = { ...unhashed, hash: entryHash(unhashed) };
    const file = configHistoryPath(workspaceRoot);
    ensurePrivateOmegaDir(path.dirname(file));
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
    writeFileSync(
      tmp,
      `${JSON.stringify({ protocol: CONFIG_HISTORY_PROTOCOL, entries: [...snapshot.entries, entry] }, null, 2)}\n`,
      { mode: 0o600 }
    );
    renameSync(tmp, file);
      return entry;
    });
  } catch {
    return undefined;
  }
}

/** Config keys whose before/after change {@link recordConfigWrite} attributes to a write. */
const TRACKED_WRITE_KEYS = [
  "model",
  "backend",
  "maxRetries",
  "plain",
  "learning",
  "preactionDeny",
  "tokenBudget",
  "costBudgetUsd",
] as const;

/**
 * Diff two chat configs across the tracked keys and, if any changed, append a `config-write` (or
 * caller-named) receipt naming exactly the keys that changed — never keys a write left untouched.
 * Returns the appended entry, or undefined when nothing changed (or the append failed).
 */
export function recordConfigWrite(
  workspaceRoot: string,
  input: { readonly before: ChatConfig; readonly after: ChatConfig; readonly actor?: ConfigHistoryActor },
  now?: () => Date
): ConfigHistoryEntry | undefined {
  const changed: string[] = [];
  for (const key of TRACKED_WRITE_KEYS) {
    if ((input.before as Record<string, unknown>)[key] !== (input.after as Record<string, unknown>)[key]) {
      changed.push(key);
    }
  }
  for (const key of ["maxFileChars", "maxTotalChars"] as const) {
    if (input.before.instructions?.[key] !== input.after.instructions?.[key]) {
      changed.push(`instructions.${key}`);
    }
  }
  if (input.before.setup?.completedAt !== input.after.setup?.completedAt) {
    changed.push("setup.completedAt");
  }
  if (JSON.stringify(input.before.terminalPreferences) !== JSON.stringify(input.after.terminalPreferences)) {
    changed.push("terminalPreferences");
  }
  if (changed.length === 0) {
    return undefined;
  }
  return appendConfigHistory(
    workspaceRoot,
    { actor: input.actor ?? "config-write", summary: `set ${changed.join(", ")}`, keys: changed },
    now
  );
}

// ── Provenance in space: layered value resolution ──────────────────────────────────────────────

export type ConfigLayerName = "default" | "user" | "project" | "safety-floor" | "flags/env";

export interface ConfigKeyLayer {
  readonly layer: ConfigLayerName;
  readonly value: string;
}

export interface ConfigKeyProvenance {
  readonly key: string;
  readonly effective: string;
  readonly winner: ConfigLayerName;
  readonly layers: readonly ConfigKeyLayer[];
  /** Recorded changes (from the history ledger) whose `keys` include this key, oldest first. */
  readonly history: readonly ConfigHistoryEntry[];
}

/** The scalar keys `/debug-config` resolves per-layer, in display order. */
export const FORENSIC_KEYS = [
  "model",
  "backend",
  "maxRetries",
  "plain",
  "learning",
  "preactionDeny",
  "tokenBudget",
  "costBudgetUsd",
] as const;

export interface ConfigForensicsInput {
  /** Picked user-scope (`~/.omega/config.json`) chat config. */
  readonly user: ChatConfig;
  /** Picked project-scope (`.omega/chat.config.json`) chat config. */
  readonly project: ChatConfig;
  /** `mergeChatConfigs(user, project).config` — the file-resolved value after safety floors. */
  readonly merged: ChatConfig;
  /** Keys the merge clamped back to the user layer (safety-floor diagnostics). */
  readonly floorKeys: ReadonlySet<string>;
  /** Runtime-effective value per key (flags/env may have overridden the file). Missing ⇒ use merged. */
  readonly effective: Readonly<Record<string, unknown>>;
  readonly history: readonly ConfigHistoryEntry[];
}

function display(value: unknown): string {
  if (value === undefined || value === null) {
    return "unset";
  }
  if (typeof value === "boolean") {
    return value ? "true" : "false";
  }
  return String(value);
}

/**
 * Resolve, per key, which layer produced the effective value and what each layer contributed. The
 * winner precedence mirrors the real loader: a launch flag/env override beats the file; a safety
 * floor beats a loosening project value; project beats user; and when no file/flag set the key the
 * effective value IS the built-in default (labelled `default`). Every reported layer is derived from
 * the inputs — nothing is invented.
 */
export function computeConfigForensics(input: ConfigForensicsInput): readonly ConfigKeyProvenance[] {
  const rec = (config: ChatConfig, key: string): unknown => (config as Record<string, unknown>)[key];
  return FORENSIC_KEYS.map((key): ConfigKeyProvenance => {
    const userVal = rec(input.user, key);
    const projectVal = rec(input.project, key);
    const fileVal = rec(input.merged, key);
    const effVal = key in input.effective ? input.effective[key] : fileVal;
    const floored = input.floorKeys.has(key);
    const flagsOverride = fileVal !== undefined && effVal !== fileVal;

    const layers: ConfigKeyLayer[] = [];
    if (userVal !== undefined) {
      layers.push({ layer: "user", value: display(userVal) });
    }
    if (projectVal !== undefined) {
      layers.push({ layer: "project", value: display(projectVal) });
    }
    if (floored) {
      layers.push({ layer: "safety-floor", value: display(fileVal) });
    }
    if (flagsOverride) {
      layers.push({ layer: "flags/env", value: display(effVal) });
    }
    let winner: ConfigLayerName;
    if (flagsOverride) {
      winner = "flags/env";
    } else if (fileVal !== undefined) {
      winner = floored ? "safety-floor" : projectVal !== undefined ? "project" : "user";
    } else {
      winner = "default";
      layers.push({ layer: "default", value: display(effVal) });
    }
    return {
      key,
      effective: display(effVal),
      winner,
      layers,
      history: input.history.filter((entry) => entry.keys.includes(key)),
    };
  });
}

// ── Rendering ───────────────────────────────────────────────────────────────────────────────────

export interface DebugConfigMeta {
  readonly workspaceRoot: string;
  readonly userConfigPath: string;
  readonly projectConfigPath: string;
  readonly configVersion: number;
  readonly currentVersion: number;
  readonly historyChainOk: boolean;
  readonly envLayer: Readonly<Record<string, string>>;
  /** What the chat warns about in the two files at startup; in the text view only. */
  readonly warnings?: readonly string[];
}

const DEBUG_CONFIG_PROTOCOL = "omega-chat-debug-config/v1";

export function buildDebugConfigReceipt(
  provenance: readonly ConfigKeyProvenance[],
  history: readonly ConfigHistoryEntry[],
  meta: DebugConfigMeta
): Record<string, unknown> {
  return {
    protocol: DEBUG_CONFIG_PROTOCOL,
    schema: {
      version: meta.configVersion,
      current: meta.currentVersion,
      upToDate: meta.configVersion >= meta.currentVersion,
    },
    layers: ["default", "user", "project", "safety-floor", "flags/env"],
    files: { user: meta.userConfigPath, project: meta.projectConfigPath },
    env: meta.envLayer,
    keys: provenance.map((entry) => ({
      key: entry.key,
      effective: entry.effective,
      winner: entry.winner,
      layers: entry.layers,
      history: entry.history.map((change) => ({ id: change.id, at: change.at, actor: change.actor, summary: change.summary })),
    })),
    history: {
      chainOk: meta.historyChainOk,
      count: history.length,
      entries: history.map((entry) => ({
        id: entry.id,
        at: entry.at,
        actor: entry.actor,
        summary: entry.summary,
        keys: entry.keys,
        ...(entry.fromVersion !== undefined ? { fromVersion: entry.fromVersion } : {}),
        ...(entry.toVersion !== undefined ? { toVersion: entry.toVersion } : {}),
      })),
    },
    safety: {
      readOnly: true,
      writes: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false,
      commandExecution: false,
    },
  };
}

export function formatDebugConfig(
  provenance: readonly ConfigKeyProvenance[],
  history: readonly ConfigHistoryEntry[],
  meta: DebugConfigMeta,
  json: boolean
): string {
  const receipt = buildDebugConfigReceipt(provenance, history, meta);
  if (json) {
    return `${JSON.stringify({ debugConfig: receipt })}\n`;
  }
  const schemaLine = meta.configVersion >= meta.currentVersion
    ? `schema v${meta.configVersion} (current)`
    : `schema v${meta.configVersion} → migrates to v${meta.currentVersion} on next load`;
  const keyLines = provenance.map((entry) => {
    const trail = entry.layers.map((layer) => `${layer.layer}=${layer.value}`).join(" · ");
    const changes = entry.history.length > 0 ? ` · ${entry.history.length} recorded change(s)` : "";
    return `    ${entry.key.padEnd(15)}: ${entry.effective}  [${entry.winner}]  (${trail})${changes}`;
  });
  const envEntries = Object.entries(meta.envLayer);
  const historyTail = history.slice(-5).map((entry) =>
    `    - #${entry.id} ${entry.at} · ${entry.actor} · ${entry.summary}`
  );
  return [
    "",
    "  debug-config (provenance):",
    `    ${schemaLine}`,
    "    precedence         : default < user < project < safety-floor < flags/env",
    `    user config        : ${meta.userConfigPath}`,
    `    project config     : ${meta.projectConfigPath}`,
    ...(meta.warnings ?? []).map((warning) => `    config warning     : ${warning}`),
    "    keys (effective · winner · layers):",
    ...keyLines,
    envEntries.length > 0
      ? `    environment        : ${envEntries.map(([name, value]) => `${name}=${value}`).join(" · ")}`
      : "    environment        : none of the config-relevant vars are set",
    `    history            : ${history.length} recorded change(s) · chain ${meta.historyChainOk ? "✓" : "✗ (hand-edited or corrupt)"}`,
    ...historyTail,
    "    safety             : read-only, no writes, do not supply credentials, no network, no model turn",
    "",
  ].join("\n");
}
