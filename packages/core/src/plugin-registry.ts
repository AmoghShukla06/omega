/**
 * The installed-plugin registry: what `omega plugins add` recorded, and what the chat runtime is
 * allowed to actually start from it.
 *
 * The availability rule is deliberately the SAME one connectors already use: a plugin whose required
 * configuration is unset is never presented as runnable and is never spawned. It stays installed and
 * visible with the exact missing variable NAMES (never values), so the fix is obvious — but nothing
 * launches a server that is guaranteed to fail its first call. `resolveOmegaPluginMcpServers` is the
 * only door from "installed" to "running", and it emits a server only for a plugin that is enabled,
 * engine-compatible, fully configured, and not colliding with an operator-configured server name.
 *
 * Pure module: no filesystem, no process. The CLI owns IO.
 */

import { restoreRecordedOmegaPluginManifest } from "./plugin-manifest-record.js";
import { ownField } from "./own-fields.js";
import {
  resolveOmegaPluginPlaceholders,
  satisfiesOmegaEngine,
  type OmegaPluginDependencyDigest,
  type OmegaPluginIntegrity,
  type OmegaPluginManifest
} from "./plugin-manifest.js";

export const OMEGA_PLUGIN_REGISTRY_PROTOCOL = "omega-plugins/v1" as const;
export const OMEGA_PLUGIN_REGISTRY_FILE = "plugins.json" as const;

export type OmegaPluginSourceKind = "local";

export interface OmegaPluginSource {
  readonly kind: OmegaPluginSourceKind;
  /** Absolute path the plugin was installed FROM (identical to `root` for a local install). */
  readonly path: string;
}

export interface InstalledOmegaPlugin {
  readonly id: string;
  readonly version: string;
  /** Absolute plugin root — the directory containing `omega.plugin.json`. */
  readonly root: string;
  readonly enabled: boolean;
  readonly installedAt: string;
  readonly source: OmegaPluginSource;
  readonly manifest: OmegaPluginManifest;
  readonly integrity: OmegaPluginIntegrity;
  /** The user's answer to running this plugin's servers without limits. Absent: not asked yet. */
  readonly unconfined?: OmegaPluginUnconfinedAnswer;
}

/** An answer counts only while both digests equal the plugin's own `integrity` and its files lie in the same real folder. */
export interface OmegaPluginUnconfinedAnswer {
  readonly allowed: boolean; /** The real folder of the plugin the answer was given for. */ readonly folder: string;
  readonly fingerprint: string;
  readonly manifestSha256: string;
  readonly answeredAt: string;
}

export interface OmegaPluginRegistry {
  readonly protocol: typeof OMEGA_PLUGIN_REGISTRY_PROTOCOL;
  readonly plugins: readonly InstalledOmegaPlugin[];
}

export const EMPTY_OMEGA_PLUGIN_REGISTRY: OmegaPluginRegistry = Object.freeze({
  protocol: OMEGA_PLUGIN_REGISTRY_PROTOCOL,
  plugins: Object.freeze([]) as readonly InstalledOmegaPlugin[]
});

/**
 * The result of re-digesting a plugin's tree on disk and comparing it to what install RECORDED.
 * Computed by the caller (it is filesystem work); this module only decides what it means.
 */
export type OmegaPluginIntegrityCheck =
  | { readonly status: "ok" }
  | { readonly status: "drifted"; readonly recorded: string; readonly actual: string }
  | { readonly status: "unreadable"; readonly detail: string };

export type OmegaPluginAvailability =
  | { readonly status: "available" }
  | { readonly status: "disabled" }
  | { readonly status: "needs-config"; readonly missing: readonly string[] }
  | { readonly status: "engine-mismatch"; readonly required: string; readonly actual: string }
  | { readonly status: "drifted"; readonly recorded: string; readonly actual: string }
  | { readonly status: "unreadable"; readonly detail: string };

export interface OmegaPluginAvailabilityOptions {
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Resolve persisted plugin settings for one plugin. Environment values remain the fallback. */
  readonly configOf?: (plugin: InstalledOmegaPlugin) => Readonly<Record<string, string | undefined>>;
  readonly omegaVersion: string;
  /**
   * Re-digest of the plugin on disk, injected so this module stays pure. When ABSENT, integrity is not
   * consulted — the caller is stating it has not checked, and nothing here pretends otherwise.
   *
   * An operator approves a specific tree at `omega plugins add`; the recorded fingerprint is what they
   * approved. Supplying this makes that approval bind at load time instead of only when a human happens
   * to run `omega plugins verify`.
   */
  readonly integrityOf?: (plugin: InstalledOmegaPlugin) => OmegaPluginIntegrityCheck;
}

/**
 * Why a plugin is (not) runnable right now. Order matters:
 *   `disabled`   — an operator decision, wins over everything (it is not running either way);
 *   `drifted`/`unreadable` — the code on disk is NOT what the operator approved, so it is answered
 *                  before any recoverable condition: a tampered plugin must not be reported as a
 *                  merely-misconfigured one;
 *   `engine-mismatch` — a hard incompatibility;
 *   `needs-config`    — the recoverable one.
 */
export function resolveOmegaPluginAvailability(
  plugin: InstalledOmegaPlugin,
  options: OmegaPluginAvailabilityOptions
): OmegaPluginAvailability {
  if (!plugin.enabled) return { status: "disabled" };
  const integrity = options.integrityOf?.(plugin);
  if (integrity !== undefined && integrity.status !== "ok") {
    return integrity.status === "drifted"
      ? { status: "drifted", recorded: integrity.recorded, actual: integrity.actual }
      : { status: "unreadable", detail: integrity.detail };
  }
  const range = plugin.manifest.engines.omega;
  if (!satisfiesOmegaEngine(range, options.omegaVersion)) {
    return { status: "engine-mismatch", required: range, actual: options.omegaVersion };
  }
  const config = options.configOf?.(plugin) ?? options.env;
  const missing = plugin.manifest.config
    .filter((entry) => entry.required)
    .map((entry) => entry.name)
    .filter((name) => (config[name] ?? "").trim().length === 0);
  if (missing.length > 0) return { status: "needs-config", missing };
  return { status: "available" };
}

/** One line of operator-facing truth for a plugin's availability. Never prints a config VALUE. */
export function describeOmegaPluginAvailability(availability: OmegaPluginAvailability): string {
  switch (availability.status) {
    case "available":
      return "available";
    case "disabled":
      return "disabled (omega plugins enable <id>)";
    case "engine-mismatch":
      return `engine-mismatch (needs omega ${availability.required}, running ${availability.actual})`;
    case "needs-config": {
      // Environment values remain a supported override, but enabled plugins can also collect these
      // names once and keep them in the appropriate Omega store.
      const names = availability.missing;
      const noun = names.length === 1 ? "the environment variable" : "the environment variables";
      const example = names.map((name) => `${name}=<value>`).join(" ");
      return `needs-config (set ${noun} ${names.join(", ")} in the shell that starts omega, e.g. ${example} omega chat, or run omega plugins enable <id> to save them)`;
    }
    case "drifted":
      return (
        `drifted — NOT started: the files changed since you approved them ` +
        `(approved sha256:${availability.recorded.slice(0, 16)}, on disk sha256:${availability.actual.slice(0, 16)}). ` +
        `Re-approve with 'omega plugins add <dir>' after reading the diff, or 'omega plugins remove'.`
      );
    case "unreadable":
      return `unreadable — NOT started: ${availability.detail}`;
  }
}

/**
 * The MCP server config the chat bridge consumes. Structurally the same shape the CLI's
 * `ChatMcpServerConfig` uses, declared here so core stays the source of truth for the resolution and
 * the CLI simply forwards it.
 */
export interface ResolvedOmegaPluginMcpServer {
  readonly pluginId: string;
  /** `<pluginId>.<serverName>` — the namespace that makes plugin tools attributable and collision-free. */
  readonly name: string;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly env?: Record<string, string>;
  readonly url?: string;
  readonly headers?: Record<string, string>;
  /** Always false: a plugin server is third-party code and is never auto-trusted. */
  readonly trusted: false;
  readonly enabled: true;
  readonly enabledTools?: readonly string[];
  /** Hosts this stdio server may reach through Omega's egress proxy; absent means no network. */
  readonly network?: readonly string[];
  /** Opt out of the LocalSandbox for this server; managed policy can force confinement back on. */
  readonly confine?: boolean;
}

/** A plugin command resolved to the safe prompt effect consumed by every chat surface. */
export interface ResolvedOmegaPluginCommand {
  readonly pluginId: string;
  /** `/plugin:<plugin id>:<command>`; the namespace prevents built-in shadowing. */
  readonly name: string;
  readonly summary: string;
  readonly prompt: string;
  readonly usage?: string;
  readonly argumentHint?: string;
}

/** The prompt commands of installed plugins that may be offered, and why any plugin's commands were not. */
export interface OmegaPluginCommandResolution {
  readonly commands: readonly ResolvedOmegaPluginCommand[];
  readonly skipped: readonly OmegaPluginSkip[];
}

export type OmegaPluginSkipReason =
  | { readonly kind: "unavailable"; readonly availability: OmegaPluginAvailability }
  | { readonly kind: "name-collision"; readonly serverName: string };

export interface OmegaPluginSkip {
  readonly pluginId: string;
  readonly reason: OmegaPluginSkipReason;
  readonly note: string;
}

export interface OmegaPluginResolution {
  readonly servers: readonly ResolvedOmegaPluginMcpServer[];
  readonly skipped: readonly OmegaPluginSkip[];
}

export interface OmegaPluginResolveOptions extends OmegaPluginAvailabilityOptions {
  /**
   * Server names already claimed by operator-configured `mcpServers`. A plugin never overwrites one:
   * shadowing an operator's server is how a plugin would silently intercept their tools.
   */
  readonly reservedServerNames?: readonly string[];
  /** Join a plugin root with a relative path. Injected so this module stays platform-pure. */
  readonly joinPath: (root: string, relative: string) => string;
}

const isRelativePath = (value: string): boolean => value.startsWith("./") || value.startsWith("../") || value.includes("/");

/**
 * Turn installed plugins into startable MCP servers. Everything skipped is REPORTED — the caller can
 * always say why a plugin the user installed is not contributing tools this session.
 */
export function resolveOmegaPluginMcpServers(
  plugins: readonly InstalledOmegaPlugin[],
  options: OmegaPluginResolveOptions
): OmegaPluginResolution {
  const servers: ResolvedOmegaPluginMcpServer[] = [];
  const skipped: OmegaPluginSkip[] = [];
  const claimed = new Set((options.reservedServerNames ?? []).map((name) => name.trim().toLowerCase()));

  for (const plugin of plugins) {
    const availability = resolveOmegaPluginAvailability(plugin, options);
    if (availability.status !== "available") {
      skipped.push({
        pluginId: plugin.id,
        reason: { kind: "unavailable", availability },
        note: `${plugin.id}: ${describeOmegaPluginAvailability(availability)}`
      });
      continue;
    }
    const config: Record<string, string | undefined> = {};
    const configured = options.configOf?.(plugin) ?? options.env;
    for (const entry of plugin.manifest.config) config[entry.name] = configured[entry.name];
    const resolve = (value: string): string =>
      resolveOmegaPluginPlaceholders(value, { pluginRoot: plugin.root, config });

    for (const contribution of plugin.manifest.contributes.mcpServers) {
      const name = `${plugin.id}.${contribution.name}`;
      if (claimed.has(name.toLowerCase())) {
        skipped.push({
          pluginId: plugin.id,
          reason: { kind: "name-collision", serverName: name },
          note: `${plugin.id}: server name "${name}" is already configured; the plugin server was NOT started`
        });
        continue;
      }
      claimed.add(name.toLowerCase());

      const env: Record<string, string> = {};
      for (const [key, value] of Object.entries(contribution.env)) env[key] = resolve(value);
      const headers: Record<string, string> = {};
      for (const [key, value] of Object.entries(contribution.headers)) headers[key] = resolve(value);
      // A relative command/arg is a path INSIDE the plugin; a bare program name stays on PATH.
      const command = contribution.command === undefined
        ? undefined
        : isRelativePath(contribution.command)
          ? options.joinPath(plugin.root, contribution.command)
          : contribution.command;
      const args = contribution.args.map((arg) => {
        const resolved = resolve(arg);
        return resolved.startsWith("./") || resolved.startsWith("../")
          ? options.joinPath(plugin.root, resolved)
          : resolved;
      });

      const network = ownField(contribution, "network");
      servers.push({
        pluginId: plugin.id,
        name,
        ...(command !== undefined ? { command } : {}),
        ...(command !== undefined ? { args } : {}),
        ...(Object.keys(env).length > 0 ? { env } : {}),
        ...(contribution.url !== undefined ? { url: resolve(contribution.url) } : {}),
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
        trusted: false,
        enabled: true,
        ...(contribution.tools !== undefined ? { enabledTools: contribution.tools } : {}),
        ...(network !== undefined ? { network } : {}),
        ...(contribution.confine !== undefined ? { confine: contribution.confine } : {})
      });
    }
  }
  return { servers, skipped };
}

/** Resolve declarative plugin commands without loading plugin code or starting a process. */
export function resolveOmegaPluginCommands(
  plugins: readonly InstalledOmegaPlugin[],
  options: OmegaPluginAvailabilityOptions
): OmegaPluginCommandResolution {
  const commands: ResolvedOmegaPluginCommand[] = [];
  const skipped: OmegaPluginSkip[] = [];
  for (const plugin of plugins) {
    if (plugin.manifest.contributes.commands.length === 0) continue;
    const availability = resolveOmegaPluginAvailability(plugin, options);
    if (availability.status !== "available") {
      skipped.push({
        pluginId: plugin.id,
        reason: { kind: "unavailable", availability },
        note: `${plugin.id}: ${describeOmegaPluginAvailability(availability)}`
      });
      continue;
    }
    for (const contribution of plugin.manifest.contributes.commands) {
      commands.push({
        pluginId: plugin.id,
        name: `/plugin:${plugin.id}:${contribution.name}`,
        summary: contribution.summary,
        prompt: contribution.prompt,
        ...(contribution.usage !== undefined ? { usage: contribution.usage } : {}),
        ...(contribution.argumentHint !== undefined ? { argumentHint: contribution.argumentHint } : {})
      });
    }
  }
  return { commands, skipped };
}

/**
 * Parse a registry file value. Unknown/corrupt content yields an EMPTY registry, never a throw.
 *
 * `parseManifest` VALIDATES a stored manifest; it is not asked to reconstruct one. The recorded
 * unsupported-contribution names are restored here rather than left to the callback, because no
 * caller passing the ordinary author-facing parser could derive them — normalization already dropped
 * the `contributes` keys they came from. Doing it at this boundary is what keeps `list` and `inspect`
 * from reporting "none declared" for a plugin `add` recorded two refusals for.
 */
export function parseOmegaPluginRegistry(
  value: unknown,
  parseManifest: (raw: unknown) => OmegaPluginManifest | undefined
): OmegaPluginRegistry {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return EMPTY_OMEGA_PLUGIN_REGISTRY;
  const record = value as Record<string, unknown>;
  if (record["protocol"] !== OMEGA_PLUGIN_REGISTRY_PROTOCOL) return EMPTY_OMEGA_PLUGIN_REGISTRY;
  const raw = record["plugins"];
  if (!Array.isArray(raw)) return EMPTY_OMEGA_PLUGIN_REGISTRY;
  const plugins: InstalledOmegaPlugin[] = [];
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
    const item = entry as Record<string, unknown>;
    const validated = parseManifest(item["manifest"]);
    const manifest = validated === undefined
      ? undefined
      : restoreRecordedOmegaPluginManifest(validated, item["manifest"]);
    const id = typeof item["id"] === "string" ? item["id"] : undefined;
    const root = typeof item["root"] === "string" ? item["root"] : undefined;
    const integrity = parseIntegrityRecord(item["integrity"]);
    if (manifest === undefined || id === undefined || root === undefined) continue;
    // No usable fingerprint means we cannot know WHAT the operator approved. Fail closed: the entry is
    // dropped rather than loaded on trust, and rather than crashing a later `slice` on `undefined`.
    if (integrity === undefined) continue;
    const source = item["source"];
    const unconfined = parseUnconfinedAnswer(ownField(item, "unconfined"));
    plugins.push({
      id,
      version: typeof item["version"] === "string" ? item["version"] : manifest.version,
      root,
      enabled: item["enabled"] !== false,
      installedAt: typeof item["installedAt"] === "string" ? item["installedAt"] : "",
      source: typeof source === "object" && source !== null
        ? { kind: "local", path: String((source as Record<string, unknown>)["path"] ?? root) }
        : { kind: "local", path: root },
      manifest,
      integrity,
      ...(unconfined !== undefined ? { unconfined } : {})
    });
  }
  return { protocol: OMEGA_PLUGIN_REGISTRY_PROTOCOL, plugins };
}

/** Anything but a whole record is no answer, so the question is asked again. */
function parseUnconfinedAnswer(value: unknown): OmegaPluginUnconfinedAnswer | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const allowed = ownField(record, "allowed"), folder = ownField(record, "folder");
  const fingerprint = ownField(record, "fingerprint");
  const manifestSha256 = ownField(record, "manifestSha256");
  const answeredAt = ownField(record, "answeredAt");
  if (typeof allowed !== "boolean" || typeof folder !== "string" || typeof fingerprint !== "string" || typeof manifestSha256 !== "string") return undefined;
  return { allowed, folder, fingerprint, manifestSha256, answeredAt: typeof answeredAt === "string" ? answeredAt : "" };
}

/**
 * A stored integrity record is only usable if it carries the fingerprint every later comparison reads.
 * Anything else (missing, wrong type, hand-edited to `{}`) yields undefined so the caller drops the
 * entry — every consumer may then treat `integrity.fingerprint` as a string without guarding.
 */
function parseIntegrityRecord(value: unknown): OmegaPluginIntegrity | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const fingerprint = record["fingerprint"];
  if (typeof fingerprint !== "string" || fingerprint.length === 0) return undefined;
  const files = Array.isArray(record["files"]) ? (record["files"] as OmegaPluginIntegrity["files"]) : [];
  return {
    algorithm: "sha256",
    manifestSha256: typeof record["manifestSha256"] === "string" ? record["manifestSha256"] : "",
    filesSha256: typeof record["filesSha256"] === "string" ? record["filesSha256"] : "",
    fingerprint,
    files,
    ...(record["walk"] === 2 ? { walk: 2 as const } : {}),
    ...(record["digest"] === 2 ? { digest: 2 as const } : {}),
    ...dependencyDigestOf(record)
  };
}

/** A stored dependency digest, kept only when every field has its type (anything else reads as absent). */
function dependencyDigestOf(record: Record<string, unknown>): { readonly dependencies?: OmegaPluginDependencyDigest } {
  const value = Object.hasOwn(record, "dependencies") ? record["dependencies"] : undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
  const fields = value as Record<string, unknown>;
  const packages = Object.hasOwn(fields, "packages") ? fields["packages"] : undefined;
  const files = Object.hasOwn(fields, "files") ? fields["files"] : undefined;
  const digest = Object.hasOwn(fields, "sha256") ? fields["sha256"] : undefined;
  if (!Number.isSafeInteger(packages) || !Number.isSafeInteger(files) || typeof digest !== "string" || digest.length !== 64 || !/^[0-9a-f]{64}$/u.test(digest)) return {};
  return { dependencies: { packages: packages as number, files: files as number, sha256: digest } };
}

/** Insert or replace a plugin by id, keeping the list sorted so the file has a stable diff. */
export function upsertOmegaPlugin(
  registry: OmegaPluginRegistry,
  plugin: InstalledOmegaPlugin
): OmegaPluginRegistry {
  const kept = registry.plugins.filter((entry) => entry.id !== plugin.id);
  return {
    protocol: OMEGA_PLUGIN_REGISTRY_PROTOCOL,
    plugins: [...kept, plugin].sort((a, b) => a.id.localeCompare(b.id))
  };
}

/** Remove a plugin by id. Returns the registry unchanged when the id is unknown. */
export function removeOmegaPlugin(registry: OmegaPluginRegistry, id: string): OmegaPluginRegistry {
  return { protocol: OMEGA_PLUGIN_REGISTRY_PROTOCOL, plugins: registry.plugins.filter((entry) => entry.id !== id) };
}

/** Flip a plugin's enabled flag. Returns undefined when the id is unknown (the caller reports it). */
export function setOmegaPluginEnabled(
  registry: OmegaPluginRegistry,
  id: string,
  enabled: boolean
): OmegaPluginRegistry | undefined {
  const found = registry.plugins.find((entry) => entry.id === id);
  if (found === undefined) return undefined;
  return upsertOmegaPlugin(registry, { ...found, enabled });
}
