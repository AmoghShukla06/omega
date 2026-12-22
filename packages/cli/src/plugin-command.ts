/**
 * `omega plugins` — the ONE declared third-party extension path.
 *
 * What this command is honest about, everywhere it prints:
 *   - a plugin's executable contribution is an MCP server, which runs OUT OF PROCESS behind the
 *     existing MCP client/supervisor/approval gate — Omega never loads plugin code into its own
 *     process, so this path does not weaken the deliberate managed forge denial;
 *   - a contribution point the manifest declares but v1 does not implement is printed as
 *     "declared, NOT loaded" rather than silently ignored;
 *   - a plugin whose required configuration is unset is installed and visible but NEVER started,
 *     the same availability rule connectors use for an unconfigured provider.
 */

import { existsSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import path from "node:path";

import {
  describeOmegaPluginAvailability,
  OMEGA_PLUGIN_API_VERSION,
  OMEGA_PLUGIN_MANIFEST_FILE,
  removeOmegaPlugin,
  resolveOmegaPluginAvailability,
  satisfiesOmegaEngine,
  resolveOmegaPluginMcpServers,
  setOmegaPluginEnabled,
  upsertOmegaPlugin,
  type InstalledOmegaPlugin
} from "@omega/core";

import {
  installedPluginRecord,
  isLegacyDependencyRecord,
  isLegacyManifestDigest,
  isLegacyPluginIntegrity,
  loadPluginFromDirectory,
  omegaCliVersion,
  pluginIntegrityCheck,
  pluginRegistryPath,
  readPluginRegistry,
  updatePluginRegistry,
  recomputePluginIntegrity,
} from "./plugin-store.js";

export const OMEGA_PLUGINS_LIST_PROTOCOL = "omega-plugins-list/v1" as const;
export const OMEGA_PLUGINS_ADD_PROTOCOL = "omega-plugins-add/v1" as const;
export const OMEGA_PLUGINS_INSPECT_PROTOCOL = "omega-plugins-inspect/v1" as const;
export const OMEGA_PLUGINS_CHECK_PROTOCOL = "omega-plugins-check/v1" as const;
export const OMEGA_PLUGINS_VERIFY_PROTOCOL = "omega-plugins-verify/v1" as const;

export interface PluginCommandIo {
  readonly stdout?: (text: string) => void;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  /** Test/non-TTY seam for the install confirmation. Absent ⇒ a real readline prompt. */
  readonly confirm?: (question: string) => Promise<boolean>;
  readonly now?: () => string;
  readonly isTty?: boolean;
  /** Test seam for registry-backed search and install. */
  readonly fetch?: typeof fetch;
  /** Test seam — inject the on-disk integrity re-digest instead of walking the plugin tree. */
  readonly integrityOf?: typeof pluginIntegrityCheck;
}

const ADD_FLAGS = ["--yes", "--disabled", "--json", "--registry"] as const;
const READ_FLAGS = ["--json"] as const;
const VERIFY_FLAGS = ["--json", "--repin"] as const;
const TOGGLE_FLAGS: readonly string[] = [];
const HUB_PLUGIN_REFERENCE = /^(?:hub:)?[a-z][a-z0-9-]{1,38}\/[a-z][a-z0-9-]{2,39}(?:@[0-9]+\.[0-9]+\.[0-9]+)?$/u;

function unknownFlags(args: readonly string[], known: readonly string[], valueFlags: readonly string[] = []): string[] {
  const found: string[] = [];
  for (const arg of args) {
    if (!arg.startsWith("--") || arg === "--") continue;
    if (known.includes(arg) || valueFlags.some((flag) => arg.startsWith(`${flag}=`))) continue;
    if (!found.includes(arg)) found.push(arg);
  }
  return found;
}

const positional = (args: readonly string[]): string[] => args.filter((a) => !a.startsWith("--"));

/** Read a value flag without treating its value as a positional argument. `null` means it was missing. */
function optionValue(args: readonly string[], name: string): string | null | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === name) return args[index + 1] !== undefined && !args[index + 1]!.startsWith("--") ? args[index + 1]! : null;
    if (arg?.startsWith(`${name}=`)) return arg.slice(name.length + 1) || null;
  }
  return undefined;
}

function positionalWithoutOption(args: readonly string[], name: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === name) {
      index += 1;
      continue;
    }
    if (arg?.startsWith(`${name}=`) || arg?.startsWith("--")) continue;
    values.push(arg!);
  }
  return values;
}

async function registryContext(io: PluginCommandIo, registryFlag: string | undefined) {
  const [{ RegistryClient }, { resolveRegistry, resolveToken }] = await Promise.all([
    import("./hub/registry/client.js"),
    import("./hub/registry/config.js")
  ]);
  const env = io.env ?? process.env;
  const cwd = io.cwd ?? process.cwd();
  const registry = resolveRegistry(registryFlag, env).url;
  const token = resolveToken({ registry, chosen: registry, env, cwd });
  return {
    client: new RegistryClient(registry, io.fetch ?? fetch, undefined, Object.hasOwn(token, "token") ? (token as { token: string }).token : undefined),
    env,
    cwd
  };
}

async function runRegistryPluginCommand(
  action: (context: Awaited<ReturnType<typeof registryContext>>) => Promise<number>,
  io: PluginCommandIo,
  out: (text: string) => void,
  registryFlag: string | undefined
): Promise<number> {
  try {
    return await action(await registryContext(io, registryFlag));
  } catch (error) {
    out(`omega plugins: ${maskCaughtErrorText(error, error instanceof Error ? error.message : String(error))}\n`);
    return 1;
  }
}

/**
 * Search the reviewed Hub index through the same registry client as `omega hub search`, but keep the
 * plugin-only filter attached so a user never gets a generic agent or skill result from this command.
 */
async function searchPlugins(args: readonly string[], io: PluginCommandIo, out: (text: string) => void): Promise<number> {
  const unknown = unknownFlags(args, ["--registry", "--json"], ["--registry"]);
  if (unknown.length > 0) {
    out(`Nothing was searched: unknown flag(s) ${unknown.map(maskEchoedValue).join(", ")}. Supported: --registry, --json\n`);
    return 2;
  }
  const registry = optionValue(args, "--registry");
  if (registry === null) {
    out("Usage: omega plugins search <words> [--registry url] [--json]\n");
    return 2;
  }
  const words = positionalWithoutOption(args, "--registry");
  if (words.length === 0) {
    out("Usage: omega plugins search <words> [--registry url] [--json]\n");
    return 2;
  }
  return runRegistryPluginCommand(async ({ client, env }) => {
    const [{ refreshQuietly }, { registryList }] = await Promise.all([
      import("./hub/registry/blocklist.js"),
      import("./hub/registry/read.js")
    ]);
    await refreshQuietly(client, env);
    out(await registryList(client, { q: words.join(" "), kind: "plugin" }, args.includes("--json")));
    return 0;
  }, io, out, registry === undefined ? undefined : registry);
}

function isHubPluginReference(value: string, cwd: string): boolean {
  return HUB_PLUGIN_REFERENCE.test(value) && (value.startsWith("hub:") || !existsSync(path.resolve(cwd, value)));
}

async function addHubPlugin(target: string, args: readonly string[], io: PluginCommandIo, out: (text: string) => void): Promise<number> {
  if (args.includes("--json")) {
    out("omega plugins add: --json is only supported for local directories; use omega hub add for a human-reviewed receipt.\n");
    return 2;
  }
  const registry = optionValue(args, "--registry");
  if (registry === null) {
    out("Usage: omega plugins add <dir|hub:publisher/name> [--registry url] [--yes]\n");
    return 2;
  }
  const reference = target.startsWith("hub:") ? target : `hub:${target}`;
  return runRegistryPluginCommand(async ({ client, env, cwd }) => {
    const [{ registryAdd }, { parseHubRef }] = await Promise.all([
      import("./hub/registry/install.js"),
      import("./hub/registry/refs.js")
    ]);
    const ref = parseHubRef(reference);
    if (ref === null) {
      out(`Nothing was installed: ${maskEchoedSpan(target)} is not a valid Hub plugin reference.\n`);
      return 2;
    }
    return registryAdd(ref, { install: true, yes: args.includes("--yes"), force: false }, {
      client,
      checkout: null,
      cwd,
      env,
      out,
      now: io.now ?? (() => new Date().toISOString()),
      delegates: {
        plugins: (pluginArgs) => pluginCommand(pluginArgs, { cwd, env, ...(io.fetch !== undefined ? { fetch: io.fetch } : {}) }),
        capabilityPacks: async (packArgs) => (await import("./capability-packs-command.js")).capabilityPacksCommand(packArgs),
        mcp: (mcpArgs) => import("./mcp-command.js").then(({ mcpCommand }) => mcpCommand(mcpArgs, { cwd, env }))
      }
    });
  }, io, out, registry === undefined ? undefined : registry);
}

/**
 * Availability as the RUNTIME would decide it, integrity included. `list` and `inspect` re-digest the
 * plugin tree for the same reason chat startup does: reporting a tampered plugin as "available" is a
 * reassurance we cannot back, and it is the reading an operator would act on.
 */
function availabilityOf(plugin: InstalledOmegaPlugin, io: PluginCommandIo) {
  return resolveOmegaPluginAvailability(plugin, {
    env: (io.env ?? process.env) as Record<string, string | undefined>,
    omegaVersion: omegaCliVersion(),
    integrityOf: io.integrityOf ?? pluginIntegrityCheck
  });
}

/** Server names the plugin would contribute, with placeholders left symbolic (never a secret VALUE). */
function contributedServerNames(plugin: InstalledOmegaPlugin): string[] {
  return plugin.manifest.contributes.mcpServers.map((server) => `${plugin.id}.${server.name}`);
}

/** Prompt command names are declarative; they never execute plugin code. */
function contributedCommandNames(plugin: InstalledOmegaPlugin): string[] {
  return plugin.manifest.contributes.commands.map((command) => `/plugin:${plugin.id}:${command.name}`);
}

function usage(): string {
  return [
    "omega plugins — install and manage third-party extensions",
    "",
    "  omega plugins list [--json]               installed plugins and whether each can run right now",
    "  omega plugins check [--json]             check every installed plugin against this Omega and its plugin API",
    "  omega plugins search <words> [--registry url] [--json]  find reviewed community plugins",
    "  omega plugins add <dir|hub:publisher/name> [--registry url] [--yes] [--json]  install a local or reviewed plugin",
    "  omega plugins inspect <id> [--json]       the exact servers, tools-prefix, config and unsupported claims",
    "  omega plugins verify [<id>] [--json] [--repin]  re-digest the plugin on disk and report drift;",
    "                                            --repin re-records a pre-dist/ fingerprint that still matches",
    "  omega plugins enable|disable <id>         toggle without uninstalling",
    "  omega plugins remove <id>                 uninstall",
    "",
    "A plugin can contribute tools through an MCP server, or safe prompt commands.",
    "MCP servers run as SEPARATE processes behind Omega's existing supervisor and approval gates.",
    "Prompt commands only queue a normal model turn; plugin code is never loaded into Omega.",
    "Contribution points other than mcpServers and commands are not implemented; `inspect` reports them.",
    "",
    "Installing records a sha256 fingerprint of the plugin tree, its installed dependencies included.",
    "Every chat startup re-digests it: a",
    "plugin whose files changed since you approved them is NOT started, and says so. Re-approve with",
    "`omega plugins add <dir>` once you have read the diff.",
    ""
  ].join("\n");
}

export async function pluginCommand(args: readonly string[], io: PluginCommandIo = {}): Promise<number> {
  const out = io.stdout ?? ((text: string) => process.stdout.write(text));
  const sub = args[0];
  const rest = args.slice(1);

  if (sub === "--help" || sub === "-h" || sub === "help") {
    out(usage());
    return 0;
  }
  if (sub === undefined || sub === "list" || sub === "ls") {
    return listPlugins(sub === undefined ? [] : rest, io, out);
  }
  if (sub === "search") return searchPlugins(rest, io, out);
  if (sub === "add" || sub === "install") return addPlugin(rest, io, out);
  if (sub === "check") return checkPlugins(rest, io, out);
  if (sub === "inspect" || sub === "get") return inspectPlugin(rest, io, out);
  if (sub === "verify") return verifyPlugins(rest, io, out);
  if (sub === "enable" || sub === "disable") return togglePlugin(sub === "enable", rest, io, out);
  if (sub === "remove" || sub === "uninstall" || sub === "rm") return removePlugin(rest, io, out);

  out(`Unknown subcommand '${maskEchoedValue(sub)}'.\n\n${usage()}`);
  return 2;
}

function checkPlugins(args: readonly string[], io: PluginCommandIo, out: (t: string) => void): number {
  const unknown = unknownFlags(args, READ_FLAGS);
  if (unknown.length > 0) {
    out(`Nothing was checked: unknown flag(s) ${unknown.map(maskEchoedValue).join(", ")}. Supported: ${READ_FLAGS.join(", ")}\n`);
    return 2;
  }
  const env = io.env ?? process.env;
  const registry = readPluginRegistry(env);
  const plugins = registry.plugins.map((plugin) => ({
    id: plugin.id,
    version: plugin.version,
    enabled: plugin.enabled,
    availability: availabilityOf(plugin, io)
  }));
  const blocked = plugins.filter((plugin) => plugin.availability.status !== "available" && plugin.availability.status !== "disabled");
  if (args.includes("--json")) {
    out(`${JSON.stringify({
      protocol: OMEGA_PLUGINS_CHECK_PROTOCOL,
      registry: pluginRegistryPath(env),
      omegaVersion: omegaCliVersion(),
      pluginApiVersion: OMEGA_PLUGIN_API_VERSION,
      total: plugins.length,
      ready: plugins.filter((plugin) => plugin.availability.status === "available").length,
      disabled: plugins.filter((plugin) => plugin.availability.status === "disabled").length,
      blocked: blocked.length,
      plugins
    })}\n`);
    return blocked.length > 0 ? 1 : 0;
  }
  if (plugins.length === 0) {
    out(`No plugins installed. Registry: ${pluginRegistryPath(env)}\n`);
    return 0;
  }
  out(`Plugin compatibility (${plugins.length}) — omega ${omegaCliVersion()}, plugin API ${OMEGA_PLUGIN_API_VERSION}\n\n`);
  for (const plugin of plugins) {
    const marker = plugin.availability.status === "available" ? "ok      "
      : plugin.availability.status === "disabled" ? "disabled " : "blocked ";
    out(`  ${marker}${plugin.id}@${plugin.version}  ${describeOmegaPluginAvailability(plugin.availability)}\n`);
  }
  if (blocked.length > 0) {
    out(`\n${blocked.length} plugin(s) are not compatible or ready and will NOT be started.\n`);
    return 1;
  }
  out("\nEvery enabled plugin is compatible and ready to start.\n");
  return 0;
}

function listPlugins(args: readonly string[], io: PluginCommandIo, out: (t: string) => void): number {
  const unknown = unknownFlags(args, READ_FLAGS);
  if (unknown.length > 0) {
    out(`Nothing was listed: unknown flag(s) ${unknown.map(maskEchoedValue).join(", ")}. Supported: ${READ_FLAGS.join(", ")}\n`);
    return 2;
  }
  const env = io.env ?? process.env;
  const registry = readPluginRegistry(env);
  const rows = registry.plugins.map((plugin) => ({
    id: plugin.id,
    version: plugin.version,
    name: plugin.manifest.name,
    root: plugin.root,
    enabled: plugin.enabled,
    availability: availabilityOf(plugin, io),
    servers: contributedServerNames(plugin),
    commands: contributedCommandNames(plugin),
    unsupportedContributions: plugin.manifest.unsupportedContributions
  }));
  if (args.includes("--json")) {
    out(`${JSON.stringify({
      protocol: OMEGA_PLUGINS_LIST_PROTOCOL,
      registry: pluginRegistryPath(env),
      omegaVersion: omegaCliVersion(),
      pluginApiVersion: OMEGA_PLUGIN_API_VERSION,
      total: rows.length,
      plugins: rows
    })}\n`);
    return 0;
  }
  if (rows.length === 0) {
    out(`No plugins installed. Registry: ${pluginRegistryPath(env)}\n\nInstall one with: omega plugins add <dir>\n`);
    return 0;
  }
  out(`Installed plugins (${rows.length}) — ${pluginRegistryPath(env)}\n\n`);
  for (const row of rows) {
    out(`  ${row.id}@${row.version}  ${describeOmegaPluginAvailability(row.availability)}\n`);
    out(`    ${row.name} — ${row.root}\n`);
    out(`    servers: ${row.servers.join(", ")}\n`);
    if (row.commands.length > 0) out(`    commands: ${row.commands.join(", ")}\n`);
    if (row.unsupportedContributions.length > 0) {
      out(`    declared, NOT loaded: ${row.unsupportedContributions.join(", ")}\n`);
    }
  }
  out("\n");
  return 0;
}

/**
 * A Hub plugin folder keeps its manifest one level down (`omega.hub.json` maps `install.plugin`, by
 * convention `plugin/`). When `plugins add` is pointed at the Hub folder itself, name the directory that
 * does hold the manifest instead of leaving the operator with a bare "cannot read" error. Only a
 * subdirectory INSIDE `root` is ever suggested.
 */
export function nestedPluginManifestHint(
  root: string,
  target: string
): { readonly suggestedPath: string; readonly hubId?: string } | undefined {
  if (existsSync(path.join(root, OMEGA_PLUGIN_MANIFEST_FILE))) return undefined;
  let hubId: string | undefined;
  let subdir = "plugin";
  try {
    const hub = JSON.parse(readFileSync(path.join(root, "omega.hub.json"), "utf8")) as {
      id?: unknown;
      install?: { plugin?: unknown };
    };
    if (typeof hub.id === "string" && /^[a-z0-9][a-z0-9._-]*$/i.test(hub.id)) hubId = hub.id;
    if (typeof hub.install?.plugin === "string" && hub.install.plugin.length > 0) subdir = hub.install.plugin;
  } catch {
    // No (readable) Hub card: fall back to the conventional `plugin/` folder.
  }
  const nested = path.resolve(root, subdir);
  const relative = path.relative(root, nested);
  if (relative.length === 0 || relative.startsWith("..") || path.isAbsolute(relative)) return undefined;
  if (!existsSync(path.join(nested, OMEGA_PLUGIN_MANIFEST_FILE))) return undefined;
  const suggestedPath = path.isAbsolute(target) ? nested : path.join(target, relative);
  return hubId === undefined ? { suggestedPath } : { suggestedPath, hubId };
}

async function addPlugin(args: readonly string[], io: PluginCommandIo, out: (t: string) => void): Promise<number> {
  const unknown = unknownFlags(args, ADD_FLAGS, ["--registry"]);
  if (unknown.length > 0) {
    out(`Nothing was installed: unknown flag(s) ${unknown.map(maskEchoedValue).join(", ")}. Supported: ${ADD_FLAGS.join(", ")}\n`);
    return 2;
  }
  const asJson = args.includes("--json");
  const target = positionalWithoutOption(args, "--registry")[0];
  if (target === undefined) {
    out(`Usage: omega plugins add <dir|hub:publisher/name>   (a local directory containing ${OMEGA_PLUGIN_MANIFEST_FILE}, or an approved Hub reference)\n`);
    return 2;
  }
  if (isHubPluginReference(target, io.cwd ?? process.cwd())) return addHubPlugin(target, args, io, out);
  if (target.startsWith("http://") || target.startsWith("https://")) {
    out("Nothing was installed: URL installs must name an approved Hub entry (hub:publisher/name); arbitrary URLs are not trusted plugin sources.\n");
    return 1;
  }
  const root = path.resolve(io.cwd ?? process.cwd(), target);
  const loaded = loadPluginFromDirectory(root);
  if (!loaded.ok) {
    if (asJson) {
      out(`${JSON.stringify({ protocol: OMEGA_PLUGINS_ADD_PROTOCOL, installed: false, root: maskEchoedField(root), errors: loaded.errors })}\n`);
      return 1;
    }
    out(`Nothing was installed — ${OMEGA_PLUGIN_MANIFEST_FILE} is not valid:\n`);
    for (const error of loaded.errors) out(`  - ${maskEchoedSpan(error)}\n`);
    const hint = nestedPluginManifestHint(root, target);
    if (hint !== undefined) {
      out(`  Did you mean: omega plugins add ${maskEchoedSpan(hint.suggestedPath)}\n`);
      if (hint.hubId !== undefined) out(`  (or install it from the Hub: omega hub add ${maskEchoedSpan(hint.hubId)} --install)\n`);
    }
    return 1;
  }
  const { manifest, integrity } = loaded;
  const omegaVersion = omegaCliVersion();
  if (!satisfiesOmegaEngine(manifest.engines.omega, omegaVersion)) {
    const reason = `plugin requires omega ${manifest.engines.omega}, but this CLI is ${omegaVersion}`;
    if (asJson) {
      out(`${JSON.stringify({ protocol: OMEGA_PLUGINS_ADD_PROTOCOL, installed: false, root: maskEchoedField(root), id: maskEchoedField(manifest.id), version: manifest.version, errors: [reason] })}\n`);
    } else {
      out(`Nothing was installed — incompatible Omega version: ${reason}.\n`);
    }
    return 1;
  }

  // `--json` is a machine surface: it must never block on an interactive prompt, so it requires the
  // same explicit `--yes` an operator gives off a TTY. Refusing is the fail-closed answer.
  if (asJson && !args.includes("--yes")) {
    out(`${JSON.stringify({
      protocol: OMEGA_PLUGINS_ADD_PROTOCOL,
      installed: false,
      root: maskEchoedField(root),
      id: maskEchoedField(manifest.id),
      version: manifest.version,
      errors: ["refusing to install non-interactively without --yes"]
    })}\n`);
    return 1;
  }

  // Print the FULL truth before asking: what will be spawned, what config it reads, what it claimed
  // that we will not honour. An operator approving an install has seen the spawn line.
  if (!asJson) {
    out(`\n${manifest.name} (${manifest.id}@${manifest.version})\n`);
    out(`  ${manifest.description}\n`);
    if (manifest.publisher !== undefined) out(`  publisher: ${manifest.publisher}\n`);
    if (manifest.homepage !== undefined) out(`  homepage: ${manifest.homepage}\n`);
    out(`  root: ${root}\n`);
    out(`  integrity: sha256:${integrity.fingerprint.slice(0, 16)} over ${integrity.files.length} file(s)${dependencyWords(integrity)}\n`);
    out(`  requires omega ${manifest.engines.omega} (running ${omegaCliVersion()})\n`);
    if (manifest.engines.pluginApi !== undefined) {
      out(`  requires plugin API ${manifest.engines.pluginApi} (running ${OMEGA_PLUGIN_API_VERSION})\n`);
    }
    out("\n  Will run OUT OF PROCESS, behind Omega's MCP supervisor and approval gates:\n");
    for (const server of manifest.contributes.mcpServers) {
      const where = server.command !== undefined
        ? maskForDisplay(`${server.command} ${server.args.join(" ")}`).trim() // the preview is masked before trimming; the manifest's command and args are unchanged (review R32S12/S13-OPS-PLUGIN-*)
        : `HTTP ${server.url ?? ""}`;
      out(`    ${manifest.id}.${server.name}:  ${where}\n`);
      out(`      tools bridge as ${`${manifest.id}.${server.name}`.replace(/[^A-Za-z0-9_.-]/gu, "_")}_<tool>\n`);
    }
    if (manifest.contributes.commands.length > 0) {
      out("\n  Prompt commands queue a normal model turn (plugin code is never loaded):\n");
      for (const command of manifest.contributes.commands) {
        out(`    /plugin:${manifest.id}:${command.name}:  ${command.summary}\n`);
      }
    }
    if (manifest.config.length > 0) {
      out("\n  Reads configuration from the environment (values are never stored here):\n");
      for (const entry of manifest.config) {
        out(`    ${entry.name}${entry.required ? " (required)" : " (optional)"}${entry.secret ? " [secret]" : ""}`);
        out(entry.description.length > 0 ? ` — ${entry.description}\n` : "\n");
      }
    }
    if (manifest.unsupportedContributions.length > 0) {
      out(`\n  Declared, NOT loaded by ${"omega-plugin/v1"}: ${manifest.unsupportedContributions.join(", ")}\n`);
    }
    out("\n");
  }

  const skipPrompt = args.includes("--yes");
  if (!skipPrompt) {
    const confirmed = await askConfirm(io, `Install ${manifest.id}@${manifest.version}?`);
    if (!confirmed) {
      out("Nothing was installed.\n");
      return 1;
    }
  }

  const env = io.env ?? process.env;
  const now = io.now?.() ?? new Date().toISOString();
  const record = installedPluginRecord({ root, manifest, integrity, enabled: !args.includes("--disabled"), now });
  try {
    await updatePluginRegistry(env, (current) => ({ registry: upsertOmegaPlugin(current, record), result: undefined }));
  } catch (error) {
    out(`${maskCaughtErrorText(error, error instanceof Error ? error.message : String(error))}\n`);
    return 1;
  }

  const availability = availabilityOf(record, io);
  if (asJson) {
    out(`${JSON.stringify({
      protocol: OMEGA_PLUGINS_ADD_PROTOCOL,
      installed: true,
      id: manifest.id,
      version: manifest.version,
      root,
      registry: pluginRegistryPath(env),
      enabled: record.enabled,
      availability,
      // Fingerprint only — the file list can be long and `inspect` already carries the detail.
      integrity: { algorithm: integrity.algorithm, fingerprint: integrity.fingerprint, files: integrity.files.length },
      servers: contributedServerNames(record),
      commands: contributedCommandNames(record),
      config: manifest.config.map((c) => ({ name: c.name, required: c.required, secret: c.secret })),
      unsupportedContributions: manifest.unsupportedContributions
    })}\n`);
    return 0;
  }
  out(`Installed ${manifest.id}@${manifest.version} → ${pluginRegistryPath(env)}\n`);
  out(`Status: ${describeOmegaPluginAvailability(availability)}\n`);
  if (availability.status === "available") {
    out("Its tools bridge into the next `omega chat` session.\n");
  }
  return 0;
}

async function askConfirm(io: PluginCommandIo, question: string): Promise<boolean> {
  if (io.confirm !== undefined) return io.confirm(question);
  const tty = io.isTty ?? process.stdin.isTTY === true;
  if (!tty) {
    (io.stdout ?? ((t: string) => process.stdout.write(t)))(
      "Refusing to install without confirmation off a TTY. Re-run with --yes once you have read the summary above.\n"
    );
    return false;
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await rl.question(`${question} [y/N] `)).trim().toLowerCase();
    return answer === "y" || answer === "yes";
  } finally {
    rl.close();
  }
}

function inspectPlugin(args: readonly string[], io: PluginCommandIo, out: (t: string) => void): number {
  const unknown = unknownFlags(args, READ_FLAGS);
  if (unknown.length > 0) {
    out(`Nothing was inspected: unknown flag(s) ${unknown.map(maskEchoedValue).join(", ")}. Supported: ${READ_FLAGS.join(", ")}\n`);
    return 2;
  }
  const id = positional(args)[0];
  if (id === undefined) {
    out("Usage: omega plugins inspect <id>\n");
    return 2;
  }
  const env = io.env ?? process.env;
  const plugin = readPluginRegistry(env).plugins.find((entry) => entry.id === id);
  if (plugin === undefined) {
    out(`No plugin named '${maskEchoedSpan(id)}' is installed. Run: omega plugins list\n`);
    return 1;
  }
  const availability = availabilityOf(plugin, io);
  // The resolution is the REAL one the chat runtime uses, so `inspect` reports what would actually
  // start — not a re-description of the manifest.
  const resolution = resolveOmegaPluginMcpServers([plugin], {
    env: env as Record<string, string | undefined>,
    omegaVersion: omegaCliVersion(),
    // Integrity included, exactly as startup applies it. Without this, `inspect` would list a server
    // as "would start now" for a plugin the runtime is in fact refusing — the one lie this command exists to prevent.
    integrityOf: io.integrityOf ?? pluginIntegrityCheck,
    joinPath: (root, relative) => path.resolve(root, relative)
  });
  const servers = resolution.servers.map((server) => ({
    name: server.name,
    transport: server.url !== undefined ? "http" : "stdio",
    ...(server.command !== undefined ? { command: server.command, args: server.args ?? [] } : {}),
    ...(server.url !== undefined ? { url: server.url } : {}),
    // Names only. A resolved env VALUE can be a live secret and never leaves this process.
    envKeys: Object.keys(server.env ?? {}).sort(),
    trusted: server.trusted,
    ...(server.enabledTools !== undefined ? { enabledTools: server.enabledTools } : {})
  }));

  if (args.includes("--json")) {
    out(`${JSON.stringify({
      protocol: OMEGA_PLUGINS_INSPECT_PROTOCOL,
      id: plugin.id,
      version: plugin.version,
      root: plugin.root,
      enabled: plugin.enabled,
      installedAt: plugin.installedAt,
      source: plugin.source,
      availability,
      engines: plugin.manifest.engines,
      omegaVersion: omegaCliVersion(),
      pluginApiVersion: OMEGA_PLUGIN_API_VERSION,
      config: plugin.manifest.config.map((c) => ({ name: c.name, required: c.required, secret: c.secret, description: c.description })),
      declaredServers: contributedServerNames(plugin),
      declaredCommands: contributedCommandNames(plugin),
      resolvedServers: servers,
      skipped: resolution.skipped,
      unsupportedContributions: plugin.manifest.unsupportedContributions,
      integrity: { algorithm: plugin.integrity.algorithm, fingerprint: plugin.integrity.fingerprint, files: plugin.integrity.files.length }
    })}\n`);
    return 0;
  }

  out(`\n${plugin.manifest.name} (${plugin.id}@${plugin.version})\n`);
  out(`  ${plugin.manifest.description}\n`);
  out(`  root: ${plugin.root}\n  installed: ${plugin.installedAt}\n`);
  out(`  status: ${describeOmegaPluginAvailability(availability)}\n`);
  out(`  integrity: sha256:${cutShaped(plugin.integrity.fingerprint, 16, HEX_SHAPE)} over ${plugin.integrity.files.length} file(s)\n`);
  out(`\n  Servers that WOULD start now (${servers.length}):\n`);
  for (const server of servers) {
    out(`    ${server.name} [${server.transport}] ${server.command ?? server.url ?? ""} ${(server.args ?? []).join(" ")}\n`);
    if (server.envKeys.length > 0) out(`      env: ${server.envKeys.join(", ")}\n`);
  }
  for (const skip of resolution.skipped) out(`    (not starting) ${skip.note}\n`);
  if (plugin.manifest.contributes.commands.length > 0) {
    out("\n  Prompt commands available in chat:\n");
    for (const command of plugin.manifest.contributes.commands) {
      out(`    /plugin:${plugin.id}:${command.name}:  ${command.summary}\n`);
    }
  }
  if (plugin.manifest.unsupportedContributions.length > 0) {
    out(`\n  Declared, NOT loaded: ${plugin.manifest.unsupportedContributions.join(", ")}\n`);
  }
  out("\n");
  return 0;
}

async function verifyPlugins(args: readonly string[], io: PluginCommandIo, out: (t: string) => void): Promise<number> {
  const unknown = unknownFlags(args, VERIFY_FLAGS);
  if (unknown.length > 0) {
    out(`Nothing was verified: unknown flag(s) ${unknown.map(maskEchoedValue).join(", ")}. Supported: ${VERIFY_FLAGS.join(", ")}\n`);
    return 2;
  }
  const id = positional(args)[0];
  const env = io.env ?? process.env;
  const all = readPluginRegistry(env).plugins;
  const targets = id === undefined ? all : all.filter((p) => p.id === id);
  if (targets.length === 0) {
    out(id === undefined ? "No plugins installed.\n" : `No plugin named '${maskEchoedSpan(id)}' is installed.\n`);
    return id === undefined ? 0 : 1;
  }
  // The SAME check chat startup runs, so `verify` can never disagree with what the runtime will do.
  const check = io.integrityOf ?? pluginIntegrityCheck;
  const results = targets.map((plugin) => {
    const result = check(plugin);
    if (result.status === "unreadable") {
      return { id: plugin.id, status: "unreadable" as const, detail: result.detail };
    }
    if (result.status === "drifted") {
      return {
        id: plugin.id,
        status: "drifted" as const,
        detail: `recorded sha256:${cutShaped(result.recorded, 16, HEX_SHAPE)} but disk is sha256:${cutShaped(result.actual, 16, HEX_SHAPE)}`
      };
    }
    return { id: plugin.id, status: "ok" as const, detail: `sha256:${plugin.integrity.fingerprint.slice(0, 16)}` };
  });
  const legacyNotes = await legacyRecordNotes(targets, results, args.includes("--repin"), env);
  for (const [pluginId, note] of legacyNotes) {
    const index = results.findIndex((r) => r.id === pluginId);
    results[index] = { ...results[index]!, detail: `${results[index]!.detail}; ${note}` };
  }
  const bad = results.filter((r) => r.status !== "ok");
  if (args.includes("--json")) {
    out(`${JSON.stringify({ protocol: OMEGA_PLUGINS_VERIFY_PROTOCOL, total: results.length, failed: bad.length, results })}\n`);
    return bad.length > 0 ? 1 : 0;
  }
  for (const result of results) out(`  ${result.status === "ok" ? "ok      " : `${result.status.padEnd(8)}`} ${result.id}  ${result.detail}\n`);
  if (bad.length > 0) {
    out(`\n${bad.length} plugin(s) changed on disk since install and will NOT be started until re-approved.\n`);
    out("Read the diff, then re-run 'omega plugins add <dir>' to re-record, or 'omega plugins remove <id>'.\n");
  }
  return bad.length > 0 ? 1 : 0;
}

/**
 * A record from the first walk (which skipped `dist/` and `build/`) that still matches it. Plain `verify`
 * only reads and says so (a record made before installed dependencies were covered too). `verify --repin`
 * re-records it with the current walk, so from now on `dist/`, `build/`, server entry files and the
 * installed dependencies are covered: the operator approves trusting what those hold NOW, so it
 * is an explicit flag, never a side effect of verifying. Chat start-up never writes the record.
 */
/** ` and N installed package(s)` for a record that fingerprints its dependencies; nothing for an older record. */
function dependencyWords(integrity: InstalledOmegaPlugin["integrity"]): string {
  const dependencies = Object.hasOwn(integrity, "dependencies") ? integrity.dependencies : undefined;
  return dependencies === undefined || dependencies.packages === 0 ? "" : ` and ${dependencies.packages} installed package(s)`;
}

async function legacyRecordNotes(
  targets: readonly InstalledOmegaPlugin[],
  results: readonly { readonly id: string; readonly status: string }[],
  repin: boolean,
  env: NodeJS.ProcessEnv
): Promise<Map<string, string>> {
  const legacy = targets.filter((plugin) =>
    (isLegacyPluginIntegrity(plugin) || isLegacyManifestDigest(plugin) || isLegacyDependencyRecord(plugin))
      && results.find((r) => r.id === plugin.id)?.status === "ok"
  );
  const notes = new Map<string, string>();
  const repinned = new Map<string, InstalledOmegaPlugin["integrity"]>();
  for (const plugin of legacy) {
    if (!repin) {
      notes.set(plugin.id, isLegacyPluginIntegrity(plugin)
        ? "recorded by an earlier version without dist/, build/ or server entry files; run 'omega plugins verify --repin' to cover them"
        : isLegacyManifestDigest(plugin)
          ? "recorded by an earlier version whose manifest digest skipped nested fields (server command, args, env, config flags); the files are unchanged. Run 'omega plugins verify --repin' to cover them"
          : "recorded by an earlier version without its installed dependencies (node_modules); the files are unchanged. Run 'omega plugins verify --repin' to cover them");
      continue;
    }
    const current = recomputePluginIntegrity(plugin.root);
    if (!current.ok) {
      notes.set(plugin.id, `not re-recorded: ${current.errors.join("; ")}`);
      continue;
    }
    repinned.set(plugin.id, current.integrity);
    notes.set(plugin.id, "re-recorded (now covers dist/, build/, server entry files, installed dependencies and every manifest field)");
  }
  if (repinned.size > 0) {
    try {
      await updatePluginRegistry(env, (registry) => {
        let next = registry;
        for (const [id, integrity] of repinned) {
          const plugin = next.plugins.find((entry) => entry.id === id);
          if (plugin !== undefined) next = upsertOmegaPlugin(next, { ...plugin, integrity });
        }
        return { registry: next, result: undefined };
      });
    } catch (error) {
      for (const id of repinned.keys()) notes.set(id, `not re-recorded: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return notes;
}

async function togglePlugin(enable: boolean, args: readonly string[], io: PluginCommandIo, out: (t: string) => void): Promise<number> {
  const unknown = unknownFlags(args, TOGGLE_FLAGS);
  if (unknown.length > 0) {
    out(`Nothing changed: unknown flag(s) ${unknown.map(maskEchoedValue).join(", ")}. 'omega plugins ${maskEchoedSpan(enable ? "enable" : "disable")}' takes no flags.\n`);
    return 2;
  }
  const id = positional(args)[0];
  if (id === undefined) {
    out(`Usage: omega plugins ${maskEchoedSpan(enable ? "enable" : "disable")} <id>\n`);
    return 2;
  }
  const env = io.env ?? process.env;
  let found: boolean;
  try {
    found = await updatePluginRegistry(env, (current) => {
      const next = setOmegaPluginEnabled(current, id, enable);
      return { registry: next, result: next !== undefined };
    });
  } catch (error) {
    out(`${maskCaughtErrorText(error, error instanceof Error ? error.message : String(error))}\n`);
    return 1;
  }
  if (!found) {
    out(`No plugin named '${maskEchoedSpan(id)}' is installed.\n`);
    return 1;
  }
  out(`${enable ? "Enabled" : "Disabled"} ${id}.\n`);
  return 0;
}

async function removePlugin(args: readonly string[], io: PluginCommandIo, out: (t: string) => void): Promise<number> {
  const unknown = unknownFlags(args, TOGGLE_FLAGS);
  if (unknown.length > 0) {
    out(`Nothing was removed: unknown flag(s) ${unknown.map(maskEchoedValue).join(", ")}. 'omega plugins remove' takes no flags.\n`);
    return 2;
  }
  const id = positional(args)[0];
  if (id === undefined) {
    out("Usage: omega plugins remove <id>\n");
    return 2;
  }
  const env = io.env ?? process.env;
  let found: boolean;
  try {
    found = await updatePluginRegistry(env, (registry) => {
      const present = registry.plugins.some((entry) => entry.id === id);
      return { registry: present ? removeOmegaPlugin(registry, id) : undefined, result: present };
    });
  } catch (error) {
    out(`${maskCaughtErrorText(error, error instanceof Error ? error.message : String(error))}\n`);
    return 1;
  }
  if (!found) {
    out(`No plugin named '${maskEchoedSpan(id)}' is installed.\n`);
    return 1;
  }
  out(`Removed ${id}. The plugin directory on disk was not touched.\n`);
  return 0;
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskCaughtErrorText, maskEchoedField, maskEchoedSpan, maskEchoedValue } from "./environment-variable-name.js";

// Display cuts are masked as cut. Imported last (hoisted) so the lines above keep their numbers.
import { cutShaped, HEX_SHAPE, maskForDisplay } from "./display-cut.js";
