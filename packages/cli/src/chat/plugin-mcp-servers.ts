/**
 * Startup glue: installed plugins → the MCP servers the chat bridge already knows how to run.
 *
 * This is the ONLY place a plugin becomes live. Nothing here spawns anything itself: it produces the
 * same `ChatMcpServerConfig` shape an operator-added server uses, so a plugin's tools travel the exact
 * bridge that already carries supervision, circuit-breaking, per-tool selection, live disable and the
 * approval gate. A plugin that is disabled, engine-incompatible, missing required config, or whose
 * namespaced server name collides with an operator's own server contributes NOTHING and is reported.
 */

import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import path from "node:path";
import { isMcpCredentialAdmissionError, resolveOmegaPluginMcpServers, SANDBOX_DEFAULT_HOME_SECRET_PATHS, type InstalledOmegaPlugin, type OmegaPluginSkip } from "@omega/core";
import { connectBaseHomeDir, connectHomeDir } from "../connect/store.js";
import { omegaCliVersion, pluginIntegrityCheck, readPluginRegistry, sessionPluginRecords } from "../plugin-store.js";
import { registerHeldSecretValues } from "../connect/known-secret-values.js";
import { resolvePluginSettings, shownPluginSettings } from "../plugin-settings.js";
import type { ChatMcpServerConfig } from "./config.js";
import { pluginFolder, pluginUnconfinedAnswer } from "./plugin-confinement.js";
import { ownField } from "../own-fields.js";
import { maskForDisplay } from "../environment-variable-name.js";
import { printableName } from "./directory-trust-preview.js";
import { withProjectProfile } from "./project-profile.js";
import type { ChatProfileSelection } from "./types.js";

export interface PluginMcpServersResult {
  readonly servers: readonly ChatMcpServerConfig[];
  /** Installed plugins that did NOT contribute this session, each with the reason. */
  readonly skipped: readonly OmegaPluginSkip[];
  /** Plugin ids that DID contribute, in server order (for the startup receipt). */
  readonly contributed: readonly string[];
}

export const EMPTY_PLUGIN_MCP_SERVERS: PluginMcpServersResult = Object.freeze({
  servers: Object.freeze([]) as readonly ChatMcpServerConfig[],
  skipped: Object.freeze([]) as readonly OmegaPluginSkip[],
  contributed: Object.freeze([]) as readonly string[]
});

/** Longest name taken as it is; a file system allows 255 bytes, and the receipt adds a suffix to it. */
const STATE_NAME_MAX = 160;
const pluginSandboxStateName = (serverName: string): string => {
  const name = serverName.replace(/[^A-Za-z0-9_.-]/gu, "_");
  return name.length <= STATE_NAME_MAX ? name : `${name.slice(0, STATE_NAME_MAX)}-${createHash("sha256").update(serverName).digest("hex").slice(0, 16)}`;
};
const homeDirectories = (): readonly string[] =>
  [homedir, () => userInfo().homedir].flatMap((read) => {
    try {
      return [read()].filter((home) => path.isAbsolute(home));
    } catch {
      return [];
    }
  });
const holds = (outer: string, inner: string): boolean => {
  const relative = path.relative(outer, inner);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
};
/**
 * Where plugin servers keep their data: beside the private folder that holds the active Omega home, never inside it.
 * The sandbox hides such a folder from a server only when the server's own folder lies elsewhere. For the usual home this
 * is `~/.omega-mcp-state`, and a profile has its own part of it.
 */
function pluginStateHome(env: NodeJS.ProcessEnv): string {
  const home = path.resolve(connectHomeDir(env));
  const privateFolders = [
    path.resolve(connectBaseHomeDir(env)),
    ...homeDirectories().flatMap((directory) => SANDBOX_DEFAULT_HOME_SECRET_PATHS.map((entry) => path.join(directory, entry)))
  ].filter((folder) => holds(folder, home));
  const outermost = privateFolders.reduce((outer, folder) => (folder.length < outer.length ? folder : outer), home);
  return path.join(`${outermost}-mcp-state`, path.relative(outermost, home));
}
export interface PluginDataFolders {
  /** What a confined server may write, and where it runs. */
  readonly root: string;
  /** Where a server without limits runs. No confined server ever gets this folder or one that holds it. */
  readonly rootWithoutLimits: string;
  readonly receiptPath: string;
}
/** Folders of `--plugin-dir` plugins, apart from those of installed ones. No plugin id has this name: an id has a dot. */
const SESSION_PLUGIN_FOLDERS = "plugin-dir";
const pluginDataHome = (pluginId: string, env: NodeJS.ProcessEnv): string => path.join(pluginStateHome(env), pluginSandboxStateName(pluginId));
const pluginReceiptHome = (pluginId: string, env: NodeJS.ProcessEnv): string => path.join(connectHomeDir(env), "mcp-receipts", pluginSandboxStateName(pluginId));
/**
 * Where one server of one plugin folder keeps its data, for the active Omega home. Another folder with the same plugin id has its own:
 * what one plugin leaves there must not be found by another. The receipt sits outside, so the server cannot forge it.
 */
export function pluginDataFolders(plugin: { readonly id: string; readonly root: string }, serverName: string, sessionOnly: boolean, env: NodeJS.ProcessEnv = process.env): PluginDataFolders {
  const key = createHash("sha256").update(pluginFolder(plugin.root).folder).digest("hex").slice(0, 16);
  const server = pluginSandboxStateName(serverName.startsWith(`${plugin.id}.`) ? serverName : `${plugin.id}.${serverName}`);
  const owner = sessionOnly ? path.join(SESSION_PLUGIN_FOLDERS, pluginSandboxStateName(plugin.id)) : pluginSandboxStateName(plugin.id);
  const data = path.join(pluginStateHome(env), owner);
  return {
    root: path.join(data, key, server),
    rootWithoutLimits: path.join(data, `${key}-without-limits`, server),
    receiptPath: path.join(connectHomeDir(env), "mcp-receipts", owner, key, `${server}.json`)
  };
}
/** Delete what the servers of an installed plugin wrote, for every folder it was installed from. Returns the folder that could not be deleted. */
export function forgetPluginData(pluginId: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  for (const folder of [pluginDataHome(pluginId, env), pluginReceiptHome(pluginId, env)]) {
    try {
      rmSync(folder, { recursive: true, force: true });
    } catch {
      return folder;
    }
  }
  return undefined;
}
/** How a plugin's stdio server may be started, before anybody is asked and before it is known what this computer can do. */
export function pluginSandboxOf(
  plugin: InstalledOmegaPlugin,
  server: { readonly name: string; readonly network?: readonly string[]; readonly confine?: boolean },
  sessionOnly: boolean,
  env: NodeJS.ProcessEnv,
  checked = pluginFolder(plugin.root)
): NonNullable<ChatMcpServerConfig["pluginSandbox"]> {
  const answer = pluginUnconfinedAnswer(plugin, env);
  return {
    ...pluginDataFolders(plugin, server.name, sessionOnly, env),
    network: [...(ownField(server, "network") ?? [])],
    confine: ownField(server, "confine") !== false,
    pluginRoot: plugin.root,
    pluginFolder: checked,
    fingerprint: plugin.integrity.fingerprint,
    ...(answer !== undefined ? { answer } : {}),
    ...(sessionOnly ? { sessionOnly: true as const } : {})
  };
}
export interface PluginMcpServersOptions {
  readonly env?: NodeJS.ProcessEnv;
  /** Server names the operator already configured; a plugin never shadows one. */
  readonly configuredServerNames?: readonly string[];
  /** Explicit session-only plugin directories from `omega chat --plugin-dir`. */
  readonly pluginDirectories?: readonly string[];
  /** For a command that shows the servers and starts none: settings read as `${config:NAME}`, never as their values. */
  readonly displayOnly?: boolean;
  /** Test seam — inject a registry instead of reading `<omega home>/plugins.json`. */
  readonly readRegistry?: typeof readPluginRegistry;
  /** Test seam — inject the on-disk integrity re-digest instead of walking the plugin tree. */
  readonly integrityOf?: typeof pluginIntegrityCheck;
}


/** Extension failures are reported without exposing registry contents or thrown error text. */
function pluginFailureSkip(note: string, detail: string): OmegaPluginSkip {
  return {
    pluginId: "registry",
    reason: { kind: "unavailable", availability: { status: "unreadable", detail } },
    note
  };
}

function pluginRegistrySkip(reason: string): OmegaPluginSkip {
  return pluginFailureSkip(`registry: unreadable — NOT started: ${reason}`, reason);
}

/** A plugin's settings for a start. Its secret values may land in an argument or an address, so they are masked wherever text is saved or shown. */
function heldPluginSettings(plugin: InstalledOmegaPlugin, env: NodeJS.ProcessEnv): Readonly<Record<string, string | undefined>> {
  const { values } = resolvePluginSettings(plugin, env);
  registerHeldSecretValues(plugin.manifest.config.flatMap((entry) => (entry.secret && values[entry.name] !== undefined ? [values[entry.name]!] : [])));
  return values;
}
/**
 * Resolve the plugin-contributed MCP servers for this session. Fail-soft by construction: a corrupt
 * registry still cannot abort chat startup, but it now produces a skip entry so the missing plugins
 * are explainable in the startup notes and MCP inventory.
 */
export function pluginMcpServers(options: PluginMcpServersOptions = {}): PluginMcpServersResult {
  const env = options.env ?? process.env;
  let registryFailure: OmegaPluginSkip | undefined;
  const reportRegistryFailure = (reason: string): void => {
    registryFailure ??= pluginRegistrySkip(reason);
  };
  try {
    const registry = (options.readRegistry ?? readPluginRegistry)(env, reportRegistryFailure);
    const skipped = registryFailure === undefined ? [] : [registryFailure];
    const { plugins: devPlugins, failed } = sessionPluginRecords(options.pluginDirectories ?? []);
    // These notes reach line mode, the full screen and `--json`, so a folder that was not loaded is named here, once.
    for (const { root, errors } of failed) {
      const detail = printableName(maskForDisplay(errors.join("; ")));
      skipped.push({ pluginId: "--plugin-dir", reason: { kind: "unavailable", availability: { status: "unreadable", detail } }, note: `--plugin-dir ${printableName(maskForDisplay(root))} was not loaded: ${detail}` });
    }
    // One copy of a plugin runs in a session, and an explicit dev directory takes the place of the installed one. So an
    // answer about how a plugin may run is only ever used for the copy it was given for.
    const plugins = [...devPlugins, ...registry.plugins.filter((plugin) => !devPlugins.some((entry) => entry.id === plugin.id))];
    if (plugins.length === 0) {
      return skipped.length === 0 ? EMPTY_PLUGIN_MCP_SERVERS : { servers: [], skipped, contributed: [] };
    }
    // Taken before the files are compared: a folder put in its place after that is not started.
    const folders = new Map(plugins.map((plugin) => [plugin.id, pluginFolder(plugin.root)]));
    const resolution = resolveOmegaPluginMcpServers(plugins, {
      env: env as Record<string, string | undefined>,
      configOf: (plugin) => (options.displayOnly === true ? shownPluginSettings(plugin, env) : heldPluginSettings(plugin, env)),
      omegaVersion: omegaCliVersion(),
      // The install-time approval binds HERE. A plugin whose files no longer digest to the fingerprint
      // the operator approved is not started, and the reason reaches the startup notes.
      integrityOf: options.integrityOf ?? pluginIntegrityCheck,
      ...(options.configuredServerNames !== undefined ? { reservedServerNames: options.configuredServerNames } : {}),
      joinPath: (root, relative) => path.resolve(root, relative)
    });
    const sandboxOf = (server: (typeof resolution.servers)[number]) => {
      const plugin = plugins.find((entry) => entry.id === server.pluginId)!;
      return pluginSandboxOf(plugin, server, devPlugins.includes(plugin), env, folders.get(plugin.id));
    };
    const servers: ChatMcpServerConfig[] = resolution.servers.map((server) => ({
      name: server.name,
      ...(server.command !== undefined ? { command: server.command } : {}),
      ...(server.args !== undefined ? { args: server.args } : {}),
      ...(server.env !== undefined ? { env: server.env } : {}),
      ...(server.url !== undefined ? { url: server.url } : {}),
      ...(server.headers !== undefined ? { headers: server.headers } : {}),
      trusted: false,
      enabled: true,
      pluginId: server.pluginId,
      ...(server.enabledTools !== undefined ? { enabledTools: server.enabledTools } : {}),
      ...(server.command !== undefined
        ? {
            pluginSandbox: sandboxOf(server)
          }
        : {})
    }));
    return {
      servers,
      skipped: [...skipped, ...resolution.skipped],
      contributed: resolution.servers.map((server) => server.pluginId)
    };
  } catch (error) {
    if (isMcpCredentialAdmissionError(error)) throw error;
    registryFailure ??= pluginFailureSkip("resolution failed — NOT started: an unexpected error prevented plugin resolution", "an unexpected error prevented plugin resolution");
    return { servers: [], skipped: [registryFailure], contributed: [] };
  }
}

/**
 * The operator-configured servers plus every plugin-contributed one. Order matters: configured
 * servers come first and reserve their names, so an installed plugin can only ever ADD.
 */
export function mergePluginMcpServers(
  configured: readonly ChatMcpServerConfig[],
  options: PluginMcpServersOptions = {}
): { readonly servers: readonly ChatMcpServerConfig[]; readonly plugins: PluginMcpServersResult } {
  const plugins = pluginMcpServers({
    ...options,
    configuredServerNames: configured.map((server) => server.name)
  });
  return {
    servers: plugins.servers.length === 0 ? configured : [...configured, ...plugins.servers],
    plugins
  };
}

/** One human line per plugin that did not contribute, for the startup notes. */
export function pluginMcpSkipNotes(result: PluginMcpServersResult, profile?: ChatProfileSelection): string[] {
  return result.skipped.map((skip) => withProjectProfile(`plugin ${skip.note}`, profile));
}
