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
import { homedir, userInfo } from "node:os";
import path from "node:path";
import { isMcpCredentialAdmissionError, resolveOmegaPluginMcpServers, SANDBOX_DEFAULT_HOME_SECRET_PATHS, type InstalledOmegaPlugin, type OmegaPluginSkip } from "@omega/core";
import { connectBaseHomeDir, connectHomeDir } from "../connect/store.js";
import { installedPluginRecord, loadPluginFromDirectory, omegaCliVersion, pluginIntegrityCheck, readPluginRegistry } from "../plugin-store.js";
import { registerHeldSecretValues } from "../connect/known-secret-values.js";
import { resolvePluginSettings, shownPluginSettings } from "../plugin-settings.js";
import type { ChatMcpServerConfig } from "./config.js";
import { pluginUnconfinedAnswer } from "./plugin-confinement.js";
import { ownField } from "../own-fields.js";
import { maskForDisplay } from "../environment-variable-name.js";
import { printableName } from "./directory-trust-preview.js";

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
/** Stable per-server data directory for the active Omega home. */
export function pluginMcpSandboxStatePath(pluginId: string, serverName: string, env: NodeJS.ProcessEnv = process.env): string {
  const qualifiedName = serverName.startsWith(`${pluginId}.`) ? serverName : `${pluginId}.${serverName}`;
  return path.join(pluginStateHome(env), pluginSandboxStateName(qualifiedName));
}

/**
 * Stable receipt path used by chat and `omega plugins inspect`. It sits outside the state directory, which is
 * the confined server's writable root, so the server cannot forge its own receipt or plant a link there.
 */
export function pluginMcpSandboxReceiptPath(pluginId: string, serverName: string, env: NodeJS.ProcessEnv = process.env): string {
  const qualifiedName = serverName.startsWith(`${pluginId}.`) ? serverName : `${pluginId}.${serverName}`;
  return path.join(connectHomeDir(env), "mcp-receipts", `${pluginSandboxStateName(qualifiedName)}.json`);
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

/** A folder the user named, for one line of terminal text: masked, and with control characters escaped. */
const displayPath = (value: string): string => printableName(maskForDisplay(value));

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
    const devPlugins: InstalledOmegaPlugin[] = [];
    for (const root of options.pluginDirectories ?? []) {
      const loaded = loadPluginFromDirectory(root);
      if (!loaded.ok) continue;
      const first = devPlugins.find((plugin) => plugin.id === loaded.manifest.id);
      if (first !== undefined) {
        const detail = `${displayPath(root)} has the same plugin id as ${displayPath(first.root)}, which is used`;
        skipped.push({ pluginId: first.id, reason: { kind: "unavailable", availability: { status: "unreadable", detail } }, note: `${first.id}: NOT started: ${detail}` });
        continue;
      }
      devPlugins.push(installedPluginRecord({ root, manifest: loaded.manifest, integrity: loaded.integrity, enabled: true, now: new Date().toISOString() }));
    }
    // One copy of a plugin runs in a session, and an explicit dev directory takes the place of the installed one. So an
    // answer about how a plugin may run is only ever used for the copy it was given for.
    const plugins = [...devPlugins, ...registry.plugins.filter((plugin) => !devPlugins.some((entry) => entry.id === plugin.id))];
    if (plugins.length === 0) {
      return skipped.length === 0 ? EMPTY_PLUGIN_MCP_SERVERS : { servers: [], skipped, contributed: [] };
    }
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
    const sandboxAnswer = (pluginId: string): { pluginRoot?: string; fingerprint?: string; answer?: "allowed" | "refused"; sessionOnly?: true } => {
      const plugin = plugins.find((entry) => entry.id === pluginId);
      if (plugin === undefined) return {};
      const answer = pluginUnconfinedAnswer(plugin, env);
      return {
        pluginRoot: plugin.root,
        fingerprint: plugin.integrity.fingerprint,
        ...(answer !== undefined ? { answer } : {}),
        ...(devPlugins.includes(plugin) ? { sessionOnly: true as const } : {})
      };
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
            pluginSandbox: {
              root: pluginMcpSandboxStatePath(server.pluginId, server.name, env),
              receiptPath: pluginMcpSandboxReceiptPath(server.pluginId, server.name, env),
              network: [...(ownField(server, "network") ?? [])],
              confine: server.confine !== false,
              ...sandboxAnswer(server.pluginId)
            }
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
export function pluginMcpSkipNotes(result: PluginMcpServersResult): string[] {
  return result.skipped.map((skip) => `plugin ${skip.note}`);
}
