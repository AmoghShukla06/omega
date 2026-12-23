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

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import {
  describeOmegaPluginAvailability,
  OMEGA_PLUGIN_MANIFEST_FILE,
  removeOmegaPlugin,
  resolveOmegaPluginAvailability,
  satisfiesOmegaEngine,
  resolveOmegaPluginMcpServers,
  setOmegaPluginEnabled,
  upsertOmegaPlugin,
  type InstalledOmegaPlugin
} from "@omega/core";

import { closeInteractivePrompt, PromptInterruptedError, readLine } from "./auth-command.js";
import { printableName } from "./chat/directory-trust-preview.js";
import { repinMcpSurfaceAfterApproval } from "./chat/mcp-surface.js";
import { processAncestry, type ProcessEntry } from "./chat/tool-call-ancestry.js";
import { pluginUnconfinedAnswer, withPluginUnconfinedAnswer } from "./chat/plugin-confinement.js";
import { forgetPluginData, pluginDataFolders } from "./chat/plugin-mcp-servers.js";
import { askAfterReading, pluginServerLines, visibleText, type PreviewScreen } from "./plugin-server-preview.js";
import { allowedWithoutLimitsLine, pluginServersNow, sandboxNowLine } from "./plugin-outlook.js";
import { ownField, regExpTest } from "./own-fields.js";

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
import { forgetPluginSettings, resolvePluginSettings, savePluginSetting, shownPluginSettings, type PluginSettingSource } from "./plugin-settings.js";

export const OMEGA_PLUGINS_LIST_PROTOCOL = "omega-plugins-list/v1" as const;
export const OMEGA_PLUGINS_ADD_PROTOCOL = "omega-plugins-add/v1" as const;
export const OMEGA_PLUGINS_INSPECT_PROTOCOL = "omega-plugins-inspect/v1" as const;
export const OMEGA_PLUGINS_VERIFY_PROTOCOL = "omega-plugins-verify/v1" as const;
export const OMEGA_PLUGINS_NEW_PROTOCOL = "omega-plugins-new/v1" as const;
export const OMEGA_PLUGINS_VALIDATE_PROTOCOL = "omega-plugins-validate/v1" as const;

export interface PluginCommandIo {
  readonly stdout?: (text: string) => void;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  /** Test seam: the processes above this one (chat/tool-call-ancestry.ts). */
  readonly ancestry?: () => readonly ProcessEntry[] | undefined;
  /** Test/non-TTY seam for the install confirmation. Absent ⇒ a real readline prompt. */
  readonly confirm?: (question: string) => Promise<boolean>;
  /** Test seams of that prompt: one line typed at the terminal, and the terminal's size. */
  readonly readAnswer?: (question: string) => Promise<string | undefined>;
  readonly screen?: PreviewScreen;
  /** Test seam for plugin configuration prompts. Absent ⇒ a real readline prompt on a TTY. */
  readonly prompt?: (question: string) => Promise<string>;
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
const NEW_FLAGS = ["--json"] as const;
const VALIDATE_FLAGS = ["--json"] as const;
const ENABLE_FLAGS = ["--unconfined", "--confined"] as const;
const NO_FLAGS: readonly string[] = [];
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
  const env = io.env ?? process.env;
  return resolveOmegaPluginAvailability(plugin, {
    env: env as Record<string, string | undefined>,
    configOf: (entry) => resolvePluginSettings(entry, env).values,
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


/** What a chat recorded at the last start of this server from this folder. */
function pluginSandboxReceipt(plugin: InstalledOmegaPlugin, serverName: string, env: NodeJS.ProcessEnv): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(readFileSync(pluginDataFolders(plugin, serverName, false, env).receiptPath, "utf8"));
    if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
    const record = value as Record<string, unknown>;
    return record.protocol === "omega-plugin-mcp-sandbox/v1" ? record : undefined;
  } catch {
    return undefined;
  }
}

function usage(): string {
  return [
    "omega plugins — install and manage third-party extensions",
    "",
    "  omega plugins list [--json]               installed plugins and whether each can run right now",
    "  omega plugins search <words> [--registry url] [--json]  find reviewed community plugins",
    "  omega plugins add <dir|hub:publisher/name> [--registry url] [--yes] [--json]  install a local (native, Claude Code, Codex or Gemini) or reviewed plugin",
    "  omega plugins new <publisher.name> [dir]  scaffold a manifest, example MCP server and skill",
    "  omega plugins validate <dir> [--json]     parse and lint a plugin without installing it",
    "  omega plugins inspect <id> [--json]       the exact servers, tools-prefix, config and unsupported claims",
    "  omega plugins verify [<id>] [--json] [--repin]  re-digest the plugin on disk and report drift;",
    "                                            --repin re-records a pre-dist/ fingerprint that still matches",
    "  omega plugins enable|disable <id>         enable prompts for missing declared config values",
    "  omega plugins enable <id> --unconfined    let its servers run without limits, with your full access, where the",
    "                                            plugin asks for that or this computer cannot limit them; --confined",
    "                                            takes that back, and the next chat asks again",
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
  if (sub === "new" || sub === "create") return newPlugin(rest, io, out);
  if (sub === "validate" || sub === "check") return validatePlugin(rest, io, out);
  if (sub === "inspect" || sub === "get") return inspectPlugin(rest, io, out);
  if (sub === "verify") return verifyPlugins(rest, io, out);
  if (sub === "enable" || sub === "disable") return togglePlugin(sub === "enable", rest, io, out);
  if (sub === "remove" || sub === "uninstall" || sub === "rm") return removePlugin(rest, io, out);

  out(`Unknown subcommand '${maskEchoedValue(sub)}'.\n\n${usage()}`);
  return 2;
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
    unsupportedContributions: plugin.manifest.unsupportedContributions,
    ...(plugin.manifest.compatibility !== undefined ? { compatibility: plugin.manifest.compatibility } : {})
  }));
  if (args.includes("--json")) {
    out(`${JSON.stringify({
      protocol: OMEGA_PLUGINS_LIST_PROTOCOL,
      registry: pluginRegistryPath(env),
      omegaVersion: omegaCliVersion(),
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
    if (row.compatibility !== undefined) {
      out(`    imported from ${row.compatibility.source}; compatibility: ${row.compatibility.grade}\n`);
    }
    if (row.unsupportedContributions.length > 0) {
      out(`    declared, NOT loaded: ${row.unsupportedContributions.join(", ")}\n`);
    }
  }
  out("\n");
  return 0;
}

const PLUGIN_ID = /^[a-z0-9][a-z0-9-]*(?:\.[a-z0-9][a-z0-9-]+)+$/u;

function pluginScaffoldManifest(id: string): string {
  const name = id.split(".").at(-1)!.replace(/[-_]+/gu, " ").replace(/\b\w/gu, (letter) => letter.toUpperCase());
  return `${JSON.stringify({
    manifest: "omega-plugin/v1",
    id,
    name,
    version: "0.1.0",
    description: "An Omega plugin.",
    engines: { omega: "^1.0.0" },
    contributes: { mcpServers: [{ name: "example", command: "node", args: ["./server.mjs"] }] }
  }, null, 2)}\n`;
}

function newPlugin(args: readonly string[], io: PluginCommandIo, out: (t: string) => void): number {
  const unknown = unknownFlags(args, NEW_FLAGS);
  if (unknown.length > 0) {
    out(`Nothing was scaffolded: unknown flag(s) ${unknown.map(maskEchoedValue).join(", ")}. Supported: ${NEW_FLAGS.join(", ")}\n`);
    return 2;
  }
  const values = positional(args);
  const id = values[0];
  if (id === undefined || !regExpTest(PLUGIN_ID, id)) {
    out("Usage: omega plugins new <publisher.name> [dir]\nThe id must be namespaced, for example acme.my-plugin.\n");
    return 2;
  }
  if (values.length > 2) {
    out("Usage: omega plugins new <publisher.name> [dir]\n");
    return 2;
  }
  const root = path.resolve(io.cwd ?? process.cwd(), values[1] ?? id);
  if (existsSync(root)) {
    out(`Nothing was scaffolded: ${maskEchoedSpan(root)} already exists.\n`);
    return 1;
  }
  try {
    mkdirSync(path.join(root, "skills", "example"), { recursive: true, mode: 0o755 });
    writeFileSync(path.join(root, "omega.plugin.json"), pluginScaffoldManifest(id), { mode: 0o644 });
    writeFileSync(path.join(root, "server.mjs"), "// Replace this file with your MCP server. It runs out of process during omega chat.\n", { mode: 0o644 });
    writeFileSync(path.join(root, "skills", "example", "SKILL.md"), "---\nname: example\ndescription: Explain what this plugin does.\n---\nDescribe the plugin's workflow here. This text is guidance only.\n", { mode: 0o644 });
  } catch (error) {
    out(`Nothing was scaffolded: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
  if (args.includes("--json")) {
    out(`${JSON.stringify({ protocol: OMEGA_PLUGINS_NEW_PROTOCOL, created: true, id, root })}\n`);
  } else {
    out(`Created plugin scaffold ${id} at ${root}.\nValidate it with: omega plugins validate ${root}\n`);
  }
  return 0;
}

function validatePlugin(args: readonly string[], _io: PluginCommandIo, out: (t: string) => void): number {
  const unknown = unknownFlags(args, VALIDATE_FLAGS);
  if (unknown.length > 0) {
    out(`Nothing was validated: unknown flag(s) ${unknown.map(maskEchoedValue).join(", ")}. Supported: ${VALIDATE_FLAGS.join(", ")}\n`);
    return 2;
  }
  const target = positional(args)[0];
  if (target === undefined || positional(args).length > 1) {
    out("Usage: omega plugins validate <dir> [--json]\n");
    return 2;
  }
  const root = path.resolve(_io.cwd ?? process.cwd(), target);
  const loaded = loadPluginFromDirectory(root);
  if (!loaded.ok) {
    if (args.includes("--json")) out(`${JSON.stringify({ protocol: OMEGA_PLUGINS_VALIDATE_PROTOCOL, valid: false, root, errors: loaded.errors })}\n`);
    else {
      out(`Invalid plugin at ${root}:\n`);
      for (const error of loaded.errors) out(`  - ${maskEchoedSpan(error)}\n`);
    }
    return 1;
  }
  if (args.includes("--json")) {
    out(`${JSON.stringify({ protocol: OMEGA_PLUGINS_VALIDATE_PROTOCOL, valid: true, root, id: loaded.manifest.id, version: loaded.manifest.version, servers: loaded.manifest.contributes.mcpServers.map((server) => `${loaded.manifest.id}.${server.name}`) })}\n`);
  } else {
    out(`Valid plugin ${loaded.manifest.id}@${loaded.manifest.version} at ${root}.\n`);
  }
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

  const env = io.env ?? process.env;
  // The same files in the same folder keep the answer about running without limits; a changed or moved plugin is asked about again.
  const recordAt = (now: string, previous: InstalledOmegaPlugin | undefined): InstalledOmegaPlugin => {
    const record = installedPluginRecord({ root, manifest, integrity, enabled: !args.includes("--disabled"), now });
    return previous?.unconfined === undefined || pluginUnconfinedAnswer({ ...record, unconfined: previous.unconfined }, env) === undefined ? record : { ...record, unconfined: previous.unconfined };
  };
  const candidate = recordAt("", asJson ? undefined : readPluginRegistry(env).plugins.find((entry) => entry.id === manifest.id));
  const outlooks = asJson ? new Map() : await pluginServersNow(candidate, env);
  let preview = "";
  const say = (text: string): void => void (preview += text);
  // Print the FULL truth before asking: what will be spawned, what config it reads, what it claimed
  // that we will not honour. An operator approving an install has seen the spawn line.
  if (!asJson) {
    say(`\n${visibleText(manifest.name)} (${manifest.id}@${manifest.version})\n`);
    say(`  ${visibleText(manifest.description)}\n`);
    if (manifest.publisher !== undefined) say(`  publisher: ${visibleText(manifest.publisher)}\n`);
    if (manifest.homepage !== undefined) say(`  homepage: ${visibleText(manifest.homepage)}\n`);
    say(`  root: ${visibleText(root)}\n`);
    say(`  integrity: sha256:${integrity.fingerprint.slice(0, 16)} over ${integrity.files.length} file(s)${dependencyWords(integrity)}\n`);
    say(`  requires omega ${manifest.engines.omega} (running ${omegaCliVersion()})\n`);
    say("\n  Will run OUT OF PROCESS, behind Omega's MCP supervisor and approval gates:\n");
    for (const server of manifest.contributes.mcpServers) {
      for (const line of pluginServerLines(manifest.id, server)) say(`${line}\n`);
      const now = outlooks.get(`${manifest.id}.${server.name}`);
      if (now !== undefined) say(`      sandbox: ${sandboxNowLine(now, ownField(server, "network") ?? [], pluginUnconfinedAnswer(candidate, env) === "refused")}\n`);
      say(`      tools bridge as ${`${manifest.id}.${server.name}`.replace(/[^A-Za-z0-9_.-]/gu, "_")}_<tool>\n`);
    }
    if (manifest.contributes.commands.length > 0) {
      say("\n  Prompt commands queue a normal model turn (plugin code is never loaded):\n");
      for (const command of manifest.contributes.commands) {
        say(`    /plugin:${manifest.id}:${command.name}:  ${visibleText(command.summary)}\n`);
      }
    }
    if (manifest.config.length > 0) {
      say("\n  Reads configuration from the environment, or asks you and keeps the answers in the Omega home (secrets in a private file):\n");
      for (const entry of manifest.config) {
        say(`    ${visibleText(entry.name)}${entry.required ? " (required)" : " (optional)"}${entry.secret ? " [secret]" : ""}`);
        say(entry.description.length > 0 ? ` — ${visibleText(entry.description)}\n` : "\n");
      }
    }
    if (manifest.compatibility !== undefined) {
      say(`\n  Imported from ${manifest.compatibility.source}; compatibility grade: ${manifest.compatibility.grade}\n`);
      if (manifest.compatibility.imported.length > 0) say(`  Loaded through Omega adapters: ${visibleText(manifest.compatibility.imported.join(", "))}\n`);
      for (const item of manifest.compatibility.notLoaded) say(`  Not loaded: ${visibleText(item.path)} — ${visibleText(item.reason)}\n`);
    }
    if (manifest.unsupportedContributions.length > 0) {
      say(`\n  Declared, NOT loaded by ${"omega-plugin/v1"}: ${visibleText(manifest.unsupportedContributions.join(", "))}\n`);
    }
    say("\n");
  }

  const skipPrompt = args.includes("--yes");
  if (!skipPrompt) {
    const confirmed = await askConfirm(io, preview, `Install ${manifest.id}@${manifest.version}?`);
    if (!confirmed) {
      out("Nothing was installed.\n");
      return 1;
    }
  } else if (!asJson) {
    out(preview);
  }

  const now = io.now?.() ?? new Date().toISOString();
  const record = recordAt(now, undefined);
  if (record.enabled && !args.includes("--yes") && !(await promptPluginConfig(record, io, out))) return 1;
  // The yes is for the files that were read before the question. They are only compared again here, never taken over.
  if (!skipPrompt && !holdsApprovedFiles(root, loaded)) {
    out(`Nothing was installed: the files in ${visibleText(root)} changed while the question was open. Run the command again to see what they hold now.\n`);
    return 1;
  }
  try {
    await updatePluginRegistry(env, (current) => {
      return { registry: upsertOmegaPlugin(current, recordAt(now, current.plugins.find((entry) => entry.id === record.id))), result: undefined };
    });
  } catch (error) {
    out(`${maskCaughtErrorText(error, error instanceof Error ? error.message : String(error))}\n`);
    return 1;
  }

  repinMcpSurfaceAfterApproval(contributedServerNames(record), env, io.ancestry ?? processAncestry);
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
      unsupportedContributions: manifest.unsupportedContributions,
      ...(manifest.compatibility !== undefined ? { compatibility: manifest.compatibility } : {})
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

/** Whether the plugin's folder still holds exactly what was read and shown. */
function holdsApprovedFiles(root: string, shown: Extract<ReturnType<typeof loadPluginFromDirectory>, { readonly ok: true }>): boolean {
  const now = loadPluginFromDirectory(root);
  return now.ok && now.integrity.fingerprint === shown.integrity.fingerprint && isDeepStrictEqual(now.manifest, shown.manifest);
}

/** Shows the whole preview and asks; a yes counts only after all of it was on the screen, and only when it was typed after that. */
async function askConfirm(io: PluginCommandIo, preview: string, question: string): Promise<boolean> {
  const write = io.stdout ?? ((t: string) => void process.stdout.write(t));
  if (io.confirm !== undefined) {
    write(preview);
    return io.confirm(question);
  }
  if (!(io.isTty ?? process.stdin.isTTY === true)) {
    write(`${preview}Refusing to install without confirmation off a TTY. Re-run with --yes once you have read the summary above.\n`);
    return false;
  }
  const readAnswer = io.readAnswer ?? (await import("./chat/directory-trust-line-card.js")).lineModeTrustAnswerReader({}, write, { freshOnly: true });
  return askAfterReading({
    text: preview,
    question: `${question} [y/N] `,
    screen: io.screen ?? { rows: process.stdout.rows || 24, columns: process.stdout.columns || 80 },
    write,
    readAnswer,
  });
}

async function promptPluginConfig(
  plugin: InstalledOmegaPlugin,
  io: PluginCommandIo,
  out: (t: string) => void
): Promise<boolean> {
  const env = io.env ?? process.env;
  const settings = resolvePluginSettings(plugin, env);
  const label = (entry: InstalledOmegaPlugin["manifest"]["config"][number]): string =>
    `${entry.name}${entry.description.length > 0 ? ` (${printableName(entry.description)})` : ""}${entry.required ? "" : " [optional, press Enter to skip]"}: `;
  for (const entry of plugin.manifest.config) {
    const current = settings.values[entry.name];
    if (typeof current === "string" && current.trim().length > 0) continue;
    const value = await askValue(io, label(entry), entry.secret);
    if (value === undefined) {
      out(`Stopped before ${entry.name} was set; ${plugin.id} was not enabled.\n`);
      return false;
    }
    if (value.trim().length === 0) {
      if (entry.required) {
        out(`Cannot enable ${plugin.id}: ${entry.name} is required.\n`);
        return false;
      }
      continue;
    }
    try {
      await savePluginSetting(plugin, entry, value, env);
    } catch (error) {
      out(`Cannot save ${entry.name}: ${maskCaughtErrorText(error, error instanceof Error ? error.message : String(error))}\n`);
      return false;
    }
  }
  return true;
}

/** One setting from the terminal, a secret one with the typing hidden; `undefined` when the user stopped (Ctrl-C, end of input). */
async function askValue(io: PluginCommandIo, question: string, masked: boolean): Promise<string | undefined> {
  if (io.prompt !== undefined) return io.prompt(question);
  const tty = io.isTty ?? process.stdin.isTTY === true;
  if (!tty) {
    (io.stdout ?? ((t: string) => process.stdout.write(t)))(
      "Refusing to enable a plugin with missing configuration off a TTY. Re-run it interactively or set the variables in the environment.\n"
    );
    return "";
  }
  try {
    return await readLine(question, { masked });
  } catch (error) {
    if (error instanceof PromptInterruptedError) return undefined;
    throw error;
  } finally {
    closeInteractivePrompt();
  }
}

async function inspectPlugin(args: readonly string[], io: PluginCommandIo, out: (t: string) => void): Promise<number> {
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
  const settings = resolvePluginSettings(plugin, env);
  // The resolution is the REAL one the chat runtime uses, so `inspect` reports what would actually
  // start — not a re-description of the manifest.
  const resolution = resolveOmegaPluginMcpServers([plugin], {
    env: env as Record<string, string | undefined>,
    configOf: (entry) => shownPluginSettings(entry, env),
    omegaVersion: omegaCliVersion(),
    // Integrity included, exactly as startup applies it. Without this, `inspect` would list a server
    // as "would start now" for a plugin the runtime is in fact refusing — the one lie this command exists to prevent.
    integrityOf: io.integrityOf ?? pluginIntegrityCheck,
    joinPath: (root, relative) => path.resolve(root, relative)
  });
  const outlooks = await pluginServersNow(plugin, env);
  const servers = resolution.servers.map((server) => ({
    name: server.name,
    transport: server.url !== undefined ? "http" : "stdio",
    ...(server.command !== undefined ? { command: server.command, args: server.args ?? [] } : {}),
    ...(server.url !== undefined ? { url: server.url } : {}),
    // Names only. A resolved env VALUE can be a live secret and never leaves this process.
    envKeys: Object.keys(server.env ?? {}).sort(),
    trusted: server.trusted,
    ...(server.enabledTools !== undefined ? { enabledTools: server.enabledTools } : {}),
    ...(server.command !== undefined
      ? {
          sandbox: {
            requested: server.confine === false ? "opt-out" as const : "confined" as const,
            network: [...(ownField(server, "network") ?? [])],
            unconfined: pluginUnconfinedAnswer(plugin, env) ?? "not-asked",
            ...outlooks.get(server.name)!,
            ...(pluginSandboxReceipt(plugin, server.name, env) !== undefined
              ? { receipt: pluginSandboxReceipt(plugin, server.name, env) }
              : {})
          }
        }
      : {})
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
      config: plugin.manifest.config.map((c) => ({
        name: c.name,
        required: c.required,
        secret: c.secret,
        description: c.description,
        source: settings.sources[c.name] as PluginSettingSource
      })),
      declaredServers: contributedServerNames(plugin),
      declaredCommands: contributedCommandNames(plugin),
      resolvedServers: servers,
      skipped: resolution.skipped,
      unsupportedContributions: plugin.manifest.unsupportedContributions,
      ...(plugin.manifest.compatibility !== undefined ? { compatibility: plugin.manifest.compatibility } : {}),
      integrity: { algorithm: plugin.integrity.algorithm, fingerprint: plugin.integrity.fingerprint, files: plugin.integrity.files.length }
    })}\n`);
    return 0;
  }

  out(`\n${plugin.manifest.name} (${plugin.id}@${plugin.version})\n`);
  out(`  ${plugin.manifest.description}\n`);
  out(`  root: ${plugin.root}\n  installed: ${plugin.installedAt}\n`);
  out(`  status: ${describeOmegaPluginAvailability(availability)}\n`);
  out(`  integrity: sha256:${cutShaped(plugin.integrity.fingerprint, 16, HEX_SHAPE)} over ${plugin.integrity.files.length} file(s)\n`);
  if (plugin.manifest.config.length > 0) {
    out("\n  Configuration sources (values never shown):\n");
    for (const entry of plugin.manifest.config) out(`    ${entry.name}: ${settings.sources[entry.name] ?? "missing"}${entry.secret ? " [secret]" : ""}\n`);
  }
  out(`\n  Servers that WOULD start now (${servers.length}):\n`);
  for (const server of servers) {
    out(`    ${server.name} [${server.transport}] ${server.command ?? server.url ?? ""} ${(server.args ?? []).join(" ")}\n`);
    if (server.envKeys.length > 0) out(`      env: ${server.envKeys.join(", ")}\n`);
    if (server.sandbox !== undefined) {
      const receipt = server.sandbox.receipt;
      const receiptRecord = receipt !== undefined && typeof receipt === "object" && !Array.isArray(receipt)
        ? receipt as Record<string, unknown>
        : undefined;
      const denials = receiptRecord?.["egressDenials"];
      out(`      sandbox: ${sandboxNowLine(server.sandbox, server.sandbox.network, server.sandbox.unconfined === "refused")}\n`);
      if (receiptRecord !== undefined) out(`      last start: ${receiptRecord["confined"] === true ? "confined" : "without limits"}\n`);
      if (Array.isArray(denials) && denials.length > 0) out(`      egress denials recorded: ${denials.length}\n`);
    }
  }
  for (const skip of resolution.skipped) out(`    (not starting) ${skip.note}\n`);
  if (plugin.manifest.contributes.commands.length > 0) {
    out("\n  Prompt commands available in chat:\n");
    for (const command of plugin.manifest.contributes.commands) {
      out(`    /plugin:${plugin.id}:${command.name}:  ${command.summary}\n`);
    }
  }
  if (plugin.manifest.compatibility !== undefined) {
    out(`\n  Imported from ${plugin.manifest.compatibility.source}; compatibility grade: ${plugin.manifest.compatibility.grade}\n`);
    for (const item of plugin.manifest.compatibility.notLoaded) out(`    not loaded: ${item.path} — ${item.reason}\n`);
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
  const unknown = unknownFlags(args, enable ? ENABLE_FLAGS : NO_FLAGS);
  if (unknown.length > 0) {
    out(`Nothing changed: unknown flag(s) ${unknown.map(maskEchoedValue).join(", ")}. 'omega plugins ${maskEchoedSpan(enable ? "enable" : "disable")}' takes ${enable ? "--unconfined or --confined" : "no flags"}.\n`);
    return 2;
  }
  if (args.includes("--unconfined") && args.includes("--confined")) {
    out("Nothing changed: --unconfined and --confined exclude each other.\n");
    return 2;
  }
  const allowed = args.includes("--unconfined") ? true : undefined;
  const answers = allowed === true || args.includes("--confined");
  const id = positional(args)[0];
  if (id === undefined) {
    out(`Usage: omega plugins ${maskEchoedSpan(enable ? "enable" : "disable")} <id>\n`);
    return 2;
  }
  const env = io.env ?? process.env;
  const currentPlugin = readPluginRegistry(env).plugins.find((plugin) => plugin.id === id);
  if (currentPlugin === undefined) {
    out(`No plugin named '${maskEchoedSpan(id)}' is installed.\n`);
    return 1;
  }
  // Turned on, or allowed without limits: say first what that starts, as it was installed.
  if (enable && (!currentPlugin.enabled || allowed === true) && currentPlugin.manifest.contributes.mcpServers.length > 0) {
    out(`${id} runs:\n`);
    for (const server of currentPlugin.manifest.contributes.mcpServers) for (const line of pluginServerLines(id, server)) out(`${line}\n`);
  }
  // An answer about running without limits needs no configuration of a plugin that is already on.
  if (enable && !(answers && currentPlugin.enabled) && !(await promptPluginConfig(currentPlugin, io, out))) return 1;
  let found: boolean;
  try {
    found = await updatePluginRegistry(env, (current) => {
      const next = setOmegaPluginEnabled(current, id, enable);
      const plugin = answers ? next?.plugins.find((entry) => entry.id === id) : undefined;
      return {
        registry: next === undefined || plugin === undefined ? next
          : upsertOmegaPlugin(next, withPluginUnconfinedAnswer(plugin, allowed, io.now?.() ?? new Date().toISOString())),
        result: next !== undefined
      };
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
  if (enable) {
    const availability = availabilityOf(readPluginRegistry(env).plugins.find((plugin) => plugin.id === id) ?? currentPlugin, io);
    if (availability.status !== "available") out(`Status: ${describeOmegaPluginAvailability(availability)}\n`);
  }
  if (allowed === true) out(`${allowedWithoutLimitsLine(await pluginServersNow(readPluginRegistry(env).plugins.find((plugin) => plugin.id === id)!, env))}\n`);
  else if (answers) out("Its servers do not run without limits until you allow it again.\n");
  return 0;
}

async function removePlugin(args: readonly string[], io: PluginCommandIo, out: (t: string) => void): Promise<number> {
  const unknown = unknownFlags(args, NO_FLAGS);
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
  try {
    await forgetPluginSettings(id, env);
  } catch (error) {
    out(`Removed ${id}, but its stored settings could not be cleared: ${maskCaughtErrorText(error, error instanceof Error ? error.message : String(error))}\n`);
    return 1;
  }
  const left = forgetPluginData(id, env);
  if (left !== undefined) {
    out(`Removed ${id} and its stored settings, but the data its servers kept could not be deleted: ${maskEchoedSpan(left)}. Delete that folder yourself.\n`);
    return 1;
  }
  out(`Removed ${id}, its stored settings and the data its servers kept. The plugin directory on disk was not touched.\n`);
  return 0;
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskCaughtErrorText, maskEchoedField, maskEchoedSpan, maskEchoedValue } from "./environment-variable-name.js";

// Display cuts are masked as cut. Imported last (hoisted) so the lines above keep their numbers.
import { cutShaped, HEX_SHAPE, maskForDisplay } from "./display-cut.js";
