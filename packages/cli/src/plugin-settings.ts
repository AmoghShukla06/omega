import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import type { InstalledOmegaPlugin, OmegaPluginConfigVar } from "@omega/core";

import {
  readPluginSecretValuesSync,
  removePluginSecrets,
  setPluginSecrets,
} from "./plugin-secrets.js";
import {
  readChatConfigFileForWrite,
  userChatConfigPath,
  writeChatConfigFileAtomically,
} from "./chat/config.js";

export type PluginSettingSource = "env" | "store" | "config" | "missing";

export interface ResolvedPluginSettings {
  readonly values: Readonly<Record<string, string | undefined>>;
  readonly sources: Readonly<Record<string, PluginSettingSource>>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Read only the non-secret plugin settings from user config. */
export function readPluginConfigValues(
  env: NodeJS.ProcessEnv = process.env,
): Record<string, Record<string, string>> {
  const file = userChatConfigPath(env);
  if (!existsSync(file)) return {};
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
    if (!isRecord(raw) || !isRecord(raw.plugins)) return {};
    const result: Record<string, Record<string, string>> = {};
    for (const [pluginId, values] of Object.entries(raw.plugins)) {
      if (!isRecord(values)) continue;
      const settings: Record<string, string> = {};
      for (const [name, value] of Object.entries(values)) {
        if (typeof value === "string") settings[name] = value;
      }
      if (Object.keys(settings).length > 0) result[pluginId] = settings;
    }
    return result;
  } catch {
    return {};
  }
}

/**
 * Secrets are stored for one plugin id AT one root: a different tree that claims the same id (a later
 * install from elsewhere, or a `--plugin-dir` dev plugin) never receives the values entered for this one.
 */
function pluginSecretScope(plugin: Pick<InstalledOmegaPlugin, "id" | "root">): string {
  return `${plugin.id}@${path.resolve(plugin.root)}`;
}

/** Resolve environment first, then the private plugin secrets file or ordinary user config. */
export function resolvePluginSettings(
  plugin: InstalledOmegaPlugin,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedPluginSettings {
  const secrets = readPluginSecretValuesSync(env)[pluginSecretScope(plugin)] ?? {};
  const config = readPluginConfigValues(env)[plugin.id] ?? {};
  const values: Record<string, string | undefined> = {};
  const sources: Record<string, PluginSettingSource> = {};
  for (const entry of plugin.manifest.config) {
    const fromEnv = env[entry.name];
    if (typeof fromEnv === "string" && fromEnv.trim().length > 0) {
      values[entry.name] = fromEnv;
      sources[entry.name] = "env";
    } else if (
      entry.secret &&
      typeof secrets[entry.name] === "string" &&
      secrets[entry.name]!.length > 0
    ) {
      values[entry.name] = secrets[entry.name];
      sources[entry.name] = "store";
    } else if (
      !entry.secret &&
      typeof config[entry.name] === "string" &&
      config[entry.name]!.length > 0
    ) {
      values[entry.name] = config[entry.name];
      sources[entry.name] = "config";
    } else {
      sources[entry.name] = "missing";
    }
  }
  return { values, sources };
}

/**
 * The settings for a command that shows a plugin's servers and starts nothing: a setting that has a value reads as its
 * placeholder, `${config:NAME}`, in every argument, address and variable. A saved value is never part of what is shown.
 */
export function shownPluginSettings(
  plugin: InstalledOmegaPlugin,
  env: NodeJS.ProcessEnv = process.env,
): Readonly<Record<string, string | undefined>> {
  return Object.fromEntries(
    Object.entries(resolvePluginSettings(plugin, env).values).map(([name, value]) => [
      name,
      value === undefined ? undefined : `\${config:${name}}`,
    ]),
  );
}
/** Persist a prompt answer to the right existing Omega store. */
export async function savePluginSetting(
  plugin: InstalledOmegaPlugin,
  entry: OmegaPluginConfigVar,
  value: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  if (entry.secret) {
    setPluginSecrets(pluginSecretScope(plugin), { [entry.name]: value }, env);
    return;
  }
  const file = userChatConfigPath(env);
  const raw = readChatConfigFileForWrite(file);
  const plugins = isRecord(raw.plugins) ? raw.plugins : {};
  const existing = plugins[plugin.id];
  const values: Record<string, unknown> = isRecord(existing) ? { ...existing } : {};
  values[entry.name] = value;
  plugins[plugin.id] = values;
  raw.plugins = plugins;
  writeChatConfigFileAtomically(file, raw);
}

/** `omega plugins remove`: forget the plugin's stored secrets and its settings in user config. */
export async function forgetPluginSettings(
  pluginId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  removePluginSecrets(pluginId, env);
  const file = userChatConfigPath(env);
  if (!existsSync(file)) return;
  const raw = readChatConfigFileForWrite(file);
  if (!isRecord(raw.plugins) || !Object.hasOwn(raw.plugins, pluginId)) return;
  const { [pluginId]: _removed, ...plugins } = raw.plugins;
  raw.plugins = plugins;
  writeChatConfigFileAtomically(file, raw);
}
