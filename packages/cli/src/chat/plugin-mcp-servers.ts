/**
 * Startup glue: installed plugins → the MCP servers the chat bridge already knows how to run.
 *
 * This is the ONLY place a plugin becomes live. Nothing here spawns anything itself: it produces the
 * same `ChatMcpServerConfig` shape an operator-added server uses, so a plugin's tools travel the exact
 * bridge that already carries supervision, circuit-breaking, per-tool selection, live disable and the
 * approval gate. A plugin that is disabled, engine-incompatible, missing required config, or whose
 * namespaced server name collides with an operator's own server contributes NOTHING and is reported.
 */

import path from "node:path";

import { describeOmegaPluginAvailability, resolveOmegaPluginAvailability, resolveOmegaPluginMcpServers, type OmegaPluginSkip } from "@omega/core";

import { omegaCliVersion, pluginIntegrityCheck, readPluginRegistry } from "../plugin-store.js";
import type { ChatMcpServerConfig } from "./config.js";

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

export interface PluginMcpServersOptions {
  readonly env?: NodeJS.ProcessEnv;
  /** Server names the operator already configured; a plugin never shadows one. */
  readonly configuredServerNames?: readonly string[];
  /** Test seam — inject a registry instead of reading `<omega home>/plugins.json`. */
  readonly readRegistry?: typeof readPluginRegistry;
  /** Test seam — inject the on-disk integrity re-digest instead of walking the plugin tree. */
  readonly integrityOf?: typeof pluginIntegrityCheck;
}

/**
 * Resolve the plugin-contributed MCP servers for this session. Fail-soft by construction: a corrupt
 * registry reads as empty upstream, and any unexpected throw yields NO servers rather than aborting
 * chat startup — a broken plugin must never cost the user their session.
 */
export function pluginMcpServers(options: PluginMcpServersOptions = {}): PluginMcpServersResult {
  const env = options.env ?? process.env;
  try {
    const registry = (options.readRegistry ?? readPluginRegistry)(env);
    if (registry.plugins.length === 0) return EMPTY_PLUGIN_MCP_SERVERS;
    const resolution = resolveOmegaPluginMcpServers(registry.plugins, {
      env: env as Record<string, string | undefined>,
      omegaVersion: omegaCliVersion(),
      // The install-time approval binds HERE. A plugin whose files no longer digest to the fingerprint
      // the operator approved is not started, and the reason reaches the startup notes.
      integrityOf: options.integrityOf ?? pluginIntegrityCheck,
      ...(options.configuredServerNames !== undefined ? { reservedServerNames: options.configuredServerNames } : {}),
      joinPath: (root, relative) => path.resolve(root, relative)
    });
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
      ...(server.enabledTools !== undefined ? { enabledTools: server.enabledTools } : {})
    }));
    return {
      servers,
      skipped: resolution.skipped,
      contributed: resolution.servers.map((server) => server.pluginId)
    };
  } catch {
    return EMPTY_PLUGIN_MCP_SERVERS;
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

/**
 * Throws unless the installed plugin may run now, by the rule chat startup uses: still installed and enabled,
 * and its files are the ones that were approved. Called before every start of a plugin's server process.
 */
export function assertPluginMayStart(pluginId: string, env: NodeJS.ProcessEnv): void {
  const plugin = readPluginRegistry(env).plugins.find((entry) => entry.id === pluginId);
  if (plugin === undefined) throw new Error(`plugin ${pluginId}: no longer installed — NOT started`);
  const availability = resolveOmegaPluginAvailability(plugin, {
    env: env as Record<string, string | undefined>,
    omegaVersion: omegaCliVersion(),
    integrityOf: pluginIntegrityCheck
  });
  if (availability.status !== "available") throw new Error(`plugin ${pluginId}: ${describeOmegaPluginAvailability(availability)}`);
}
