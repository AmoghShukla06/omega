/**
 * `omega.plugin.json` — the DECLARED third-party extension manifest.
 *
 * The honest boundary this file encodes: a plugin declares what it contributes; it never ships code
 * that Omega loads into its own process. Executable contributions are either isolated MCP servers or
 * declarative prompt commands that only queue a normal model turn; plugin code is never executed in-process.
 * The `omega-plugin/v1` MCP contribution
 * an MCP server, which runs as a SEPARATE process (or a remote endpoint) behind the existing MCP
 * client, supervisor, approval policy and syscall ledger. That is the sandbox: not a JS `vm` we have
 * to trust, but a process boundary we already hardened. Anything a manifest declares outside that set
 * is parsed, RECORDED as unsupported and never acted on — a plugin author learns the truth from
 * `omega plugins inspect`, not from silence.
 *
 * Everything here is pure: parse / normalize / validate / digest. Filesystem work lives in the CLI.
 */

import { createHash } from "node:crypto";
import { parseSandboxEgressAllowlist } from "./sandbox-egress-allowlist.js";
import { ownField, regExpTest } from "./own-fields.js";

export const OMEGA_PLUGIN_MANIFEST_PROTOCOL = "omega-plugin/v1" as const;
export const OMEGA_PLUGIN_MANIFEST_FILE = "omega.plugin.json" as const;

/** Declarative contribution points a manifest may name. Executable MCP servers stay out of process. */
export const OMEGA_PLUGIN_SUPPORTED_CONTRIBUTIONS: readonly string[] = Object.freeze(["mcpServers", "commands"]);

export interface OmegaPluginConfigVar {
  /** Environment variable the plugin reads its configuration from. */
  readonly name: string;
  readonly description: string;
  /** When true the plugin is NOT started until this variable is set (the connector availability rule). */
  readonly required: boolean;
  /** Secret values are never printed by any `omega plugins` output — only the NAME is. */
  readonly secret: boolean;
}

export interface OmegaPluginMcpServerContribution {
  readonly name: string;
  /** stdio transport: bare program name, or a path RELATIVE to the plugin root. Never absolute. */
  readonly command?: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  /** http transport: an https endpoint (http only for loopback). */
  readonly url?: string;
  readonly headers: Readonly<Record<string, string>>;
  /** Optional per-tool allowlist handed straight to the existing MCP tool-selection gate. */
  readonly tools?: readonly string[];
  /** Hosts this stdio server may reach through Omega's egress proxy; absent means no network. */
  readonly network?: readonly string[];
  /** Opt out of the LocalSandbox for this server; managed policy can force confinement back on. */
  readonly confine?: boolean;
}

/** `full` when everything an imported plugin contributes was loaded, `partial` when some of it was not. */
export type OmegaPluginCompatibilityGrade = "full" | "partial";

/** One part of an imported plugin that Omega does not load: what it is, its path in the plugin, and why. */
export interface OmegaPluginNotLoadedContribution {
  readonly contribution: string;
  readonly path: string;
  readonly reason: string;
}

/** How well a plugin made for another tool was imported: the tool, the grade, and what was and was not loaded. */
export interface OmegaPluginCompatibility {
  readonly source: "claude-code" | "codex" | "gemini-cli";
  readonly grade: OmegaPluginCompatibilityGrade;
  readonly imported: readonly string[];
  readonly notLoaded: readonly OmegaPluginNotLoadedContribution[];
}

/** A safe, declarative command that asks the normal model turn to do work. It never runs plugin code. */
export interface OmegaPluginCommandContribution {
  /** Command name without a slash or namespace; Omega adds a plugin-owned namespace at runtime. */
  readonly name: string;
  readonly summary: string;
  readonly prompt: string;
  readonly usage?: string;
  readonly argumentHint?: string;
}

export interface OmegaPluginManifest {
  readonly manifest: typeof OMEGA_PLUGIN_MANIFEST_PROTOCOL;
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly description: string;
  readonly publisher?: string;
  readonly homepage?: string;
  readonly engines: { readonly omega: string };
  readonly config: readonly OmegaPluginConfigVar[];
  readonly contributes: {
    readonly mcpServers: readonly OmegaPluginMcpServerContribution[];
    readonly commands: readonly OmegaPluginCommandContribution[];
  };
  /**
   * Contribution keys this manifest declared that v1 does NOT implement (hooks, providers…).
   * Kept so `inspect` can say "declared, NOT loaded" instead of pretending the manifest was honoured.
   */
  readonly unsupportedContributions: readonly string[];
  /** Present when this manifest was adapted from another CLI's plugin format. */
  readonly compatibility?: OmegaPluginCompatibility;
}

export interface OmegaPluginFileDigest {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
}

/**
 * The plugin's installed dependency set: every package under its `node_modules` (scoped packages and
 * nested `node_modules` included), each by its path, `package.json` name and version and the content
 * of its files; a symbolic link by its target, never followed.
 */
export interface OmegaPluginDependencyDigest {
  /** Packages (and symbolic links) found. */
  readonly packages: number;
  /** Files digested across them. */
  readonly files: number;
  /** sha256 over the sorted per-package lines. */
  readonly sha256: string;
}

export interface OmegaPluginIntegrity {
  readonly algorithm: "sha256";
  readonly manifestSha256: string;
  readonly filesSha256: string;
  readonly fingerprint: string;
  readonly files: readonly OmegaPluginFileDigest[];
  /**
   * Which file walk produced `files`. `2` covers `dist/` and `build/` and every file a server's
   * `command` or `args` names, even inside `node_modules/`. Absent on records from the first walk,
   * which skipped `dist/` and `build/`; those are checked against that walk until re-recorded.
   */
  readonly walk?: 2;
  /**
   * Which manifest normalization produced `manifestSha256`. `2` hashes every key at every depth
   * (MCP server command, args and env, config flags, engine range). Absent on records made when only
   * top-level keys were hashed; those verify against that older digest until re-recorded.
   */
  readonly digest?: 2;
  /**
   * The installed dependency set, part of `fingerprint`. Absent on records made before dependencies
   * were covered; those verify without them until re-recorded (`omega plugins verify --repin`).
   */
  readonly dependencies?: OmegaPluginDependencyDigest;
}

export type OmegaPluginManifestParse =
  | { readonly ok: true; readonly manifest: OmegaPluginManifest }
  | { readonly ok: false; readonly errors: readonly string[] };

// A plugin id is namespaced on purpose: `<publisher>.<name>`. The dot makes third-party server names
// structurally distinguishable from hand-configured `mcpServers` entries, so a plugin can never
// silently shadow a server the operator added themselves.
const PLUGIN_ID = /^[a-z0-9][a-z0-9-]*(?:\.[a-z0-9][a-z0-9-]+)+$/u;
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;
const SERVER_NAME = /^[a-z0-9][a-z0-9_-]*$/u;
const COMMAND_NAME = /^[a-z0-9][a-z0-9-]*$/u;
const ENV_NAME = /^[A-Z][A-Z0-9_]*$/u;
const PLACEHOLDER = /\$\{(config:[A-Z][A-Z0-9_]*|pluginRoot)\}/gu;
const ANY_PLACEHOLDER = /\$\{([^}]*)\}/gu;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function stringMap(value: unknown, label: string, errors: string[]): Record<string, string> {
  if (value === undefined) return {};
  if (!isRecord(value)) {
    errors.push(`${label} must be an object of string values`);
    return {};
  }
  const out: Record<string, string> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (typeof raw !== "string") {
      errors.push(`${label}.${key} must be a string`);
      continue;
    }
    out[key] = raw;
  }
  return out;
}

/**
 * Every `${...}` in a contributed value must be one we can resolve, and every `${config:NAME}` must
 * name a DECLARED config variable. An undeclared reference is a manifest bug that would otherwise
 * surface as an empty env var inside the plugin's process, i.e. a confusing runtime failure.
 */
function checkPlaceholders(value: string, label: string, declared: ReadonlySet<string>, errors: string[]): void {
  for (const match of value.matchAll(ANY_PLACEHOLDER)) {
    const token = match[1] ?? "";
    if (token === "pluginRoot") continue;
    if (token.startsWith("config:")) {
      const name = token.slice("config:".length);
      if (!declared.has(name)) {
        errors.push(`${label} references \${config:${name}} but the manifest does not declare a config var named ${name}`);
      }
      continue;
    }
    errors.push(`${label} uses unsupported placeholder \${${token}} (only \${config:NAME} and \${pluginRoot} are resolved)`);
  }
}

function parseConfigVars(raw: unknown, errors: string[]): OmegaPluginConfigVar[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    errors.push("config must be an array");
    return [];
  }
  const out: OmegaPluginConfigVar[] = [];
  const seen = new Set<string>();
  for (const [index, entry] of raw.entries()) {
    if (!isRecord(entry)) {
      errors.push(`config[${index}] must be an object`);
      continue;
    }
    const name = str(entry["name"]);
    if (name === undefined || !ENV_NAME.test(name)) {
      errors.push(`config[${index}].name must be an UPPER_SNAKE environment variable name`);
      continue;
    }
    if (seen.has(name)) {
      errors.push(`config declares ${name} twice`);
      continue;
    }
    seen.add(name);
    out.push({
      name,
      description: str(entry["description"]) ?? "",
      required: entry["required"] !== false,
      secret: entry["secret"] !== false
    });
  }
  return out;
}

function parseMcpServers(
  raw: unknown,
  declaredConfig: ReadonlySet<string>,
  errors: string[]
): OmegaPluginMcpServerContribution[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    errors.push("contributes.mcpServers must be an array");
    return [];
  }
  const out: OmegaPluginMcpServerContribution[] = [];
  const seen = new Set<string>();
  for (const [index, entry] of raw.entries()) {
    const label = `contributes.mcpServers[${index}]`;
    if (!isRecord(entry)) {
      errors.push(`${label} must be an object`);
      continue;
    }
    const name = str(entry["name"]);
    if (name === undefined || !SERVER_NAME.test(name)) {
      errors.push(`${label}.name must match ${SERVER_NAME.source}`);
      continue;
    }
    if (seen.has(name)) {
      errors.push(`${label}.name "${name}" is declared twice`);
      continue;
    }
    seen.add(name);

    const command = str(entry["command"]);
    const url = str(entry["url"]);
    if ((command === undefined) === (url === undefined)) {
      errors.push(`${label} must declare exactly one of "command" (stdio) or "url" (http)`);
      continue;
    }
    // A plugin's executable must live inside the plugin, or be a program already on PATH. An absolute
    // path in a manifest is how a "plugin" turns into "run this arbitrary binary on the operator's box".
    if (command !== undefined) {
      if (command.startsWith("/") || /^[A-Za-z]:[\\/]/u.test(command)) {
        errors.push(`${label}.command must not be an absolute path (use a program name or a path relative to the plugin root)`);
      }
      if (command.split(/[\\/]/u).includes("..")) {
        errors.push(`${label}.command must not escape the plugin root with ".."`);
      }
    }
    if (url !== undefined) {
      let parsed: URL | undefined;
      try {
        parsed = new URL(url);
      } catch {
        errors.push(`${label}.url is not a valid URL`);
      }
      if (parsed !== undefined) {
        const loopback = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1" || parsed.hostname === "::1";
        if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && loopback)) {
          errors.push(`${label}.url must be https (http is accepted only for loopback)`);
        }
      }
    }

    const args: string[] = [];
    const rawArgs = entry["args"];
    if (rawArgs !== undefined) {
      if (!Array.isArray(rawArgs)) {
        errors.push(`${label}.args must be an array of strings`);
      } else {
        for (const [i, arg] of rawArgs.entries()) {
          if (typeof arg !== "string") {
            errors.push(`${label}.args[${i}] must be a string`);
            continue;
          }
          if (arg.split(/[\\/]/u).includes("..")) {
            errors.push(`${label}.args[${i}] must not escape the plugin root with ".."`);
            continue;
          }
          checkPlaceholders(arg, `${label}.args[${i}]`, declaredConfig, errors);
          args.push(arg);
        }
      }
    }

    const env = stringMap(entry["env"], `${label}.env`, errors);
    for (const [key, value] of Object.entries(env)) {
      if (!ENV_NAME.test(key)) errors.push(`${label}.env.${key} must be an UPPER_SNAKE environment variable name`);
      checkPlaceholders(value, `${label}.env.${key}`, declaredConfig, errors);
    }
    const headers = stringMap(entry["headers"], `${label}.headers`, errors);
    for (const [key, value] of Object.entries(headers)) {
      checkPlaceholders(value, `${label}.headers.${key}`, declaredConfig, errors);
    }

    let tools: string[] | undefined;
    const rawTools = entry["tools"];
    if (rawTools !== undefined) {
      if (!Array.isArray(rawTools) || rawTools.some((t) => typeof t !== "string")) {
        errors.push(`${label}.tools must be an array of raw tool names`);
      } else {
        tools = rawTools.map((t) => String(t));
      }
    }

    let network: string[] | undefined;
    const rawNetwork = ownField(entry, "network");
    if (rawNetwork !== undefined) {
      if (!Array.isArray(rawNetwork) || rawNetwork.some((host) => typeof host !== "string")) {
        errors.push(`${label}.network must be an array of host names or CIDR blocks`);
      } else {
        network = [...new Set(rawNetwork.map((host) => host.trim()).filter((host) => host.length > 0))];
        if (network.length > 0) {
          try {
            parseSandboxEgressAllowlist(network);
          } catch (error) {
            errors.push(`${label}.network ${error instanceof Error ? error.message : String(error)}`);
          }
        }
      }
    }

    let confine: boolean | undefined;
    const rawConfine = entry["confine"];
    if (rawConfine !== undefined) {
      if (typeof rawConfine !== "boolean") errors.push(`${label}.confine must be a boolean`);
      else confine = rawConfine;
    }

    out.push({
      ...(command !== undefined ? { command } : {}),
      ...(url !== undefined ? { url } : {}),
      name,
      args,
      env,
      headers,
      ...(tools !== undefined ? { tools } : {}),
      ...(network !== undefined ? { network } : {}),
      ...(confine !== undefined ? { confine } : {})
    });
  }
  return out;
}

/**
 * Entries with a `prompt` are prompt commands. A non-empty `commands` list with none, such as the list
 * of names manifests declared before prompt commands existed, is recorded as declared and not loaded,
 * as it was; an empty list, the shape the registry stores, declares nothing.
 */
function declaresPromptCommands(raw: unknown): boolean {
  return Array.isArray(raw) && raw.some((entry) => isRecord(entry) && entry["prompt"] !== undefined);
}

function parseCommands(raw: unknown, errors: string[]): OmegaPluginCommandContribution[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    errors.push("contributes.commands must be an array");
    return [];
  }
  const out: OmegaPluginCommandContribution[] = [];
  const seen = new Set<string>();
  for (const [index, entry] of raw.entries()) {
    const label = `contributes.commands[${index}]`;
    if (!isRecord(entry)) {
      errors.push(`${label} must be an object`);
      continue;
    }
    const name = str(entry["name"]);
    if (name === undefined || !regExpTest(COMMAND_NAME, name)) {
      errors.push(`${label}.name must match ${COMMAND_NAME.source} (without a slash or namespace)`);
      continue;
    }
    if (seen.has(name)) {
      errors.push(`${label}.name "${name}" is declared twice`);
      continue;
    }
    const prompt = str(entry["prompt"]);
    if (prompt === undefined) {
      errors.push(`${label}.prompt is required`);
      continue;
    }
    seen.add(name);
    out.push({
      name,
      summary: str(entry["summary"]) ?? `plugin command (${name})`,
      prompt,
      ...(str(entry["usage"]) !== undefined ? { usage: str(entry["usage"]) as string } : {}),
      ...(str(entry["argumentHint"]) !== undefined ? { argumentHint: str(entry["argumentHint"]) as string } : {})
    });
  }
  return out;
}

/** Parse + validate an `omega.plugin.json` value. Fail-closed: any error means nothing is installed. */
export function parseOmegaPluginManifest(value: unknown): OmegaPluginManifestParse {
  const errors: string[] = [];
  if (!isRecord(value)) {
    return { ok: false, errors: [`${OMEGA_PLUGIN_MANIFEST_FILE} must contain a JSON object`] };
  }
  const protocol = str(value["manifest"]);
  if (protocol !== OMEGA_PLUGIN_MANIFEST_PROTOCOL) {
    errors.push(`manifest must be "${OMEGA_PLUGIN_MANIFEST_PROTOCOL}" (got ${protocol ?? "nothing"})`);
  }
  const id = str(value["id"]);
  if (id === undefined || !PLUGIN_ID.test(id)) {
    errors.push('id must be a namespaced lowercase id such as "acme.wordcount"');
  }
  const version = str(value["version"]);
  if (version === undefined || !SEMVER.test(version)) {
    errors.push("version must be a semantic version such as 1.0.0");
  }
  const name = str(value["name"]);
  if (name === undefined) errors.push("name is required");
  const description = str(value["description"]);
  if (description === undefined) errors.push("description is required");

  const enginesRaw = value["engines"];
  let engineRange = "*";
  if (enginesRaw !== undefined) {
    if (!isRecord(enginesRaw)) {
      errors.push("engines must be an object");
    } else {
      const declared = str(enginesRaw["omega"]);
      if (declared !== undefined) {
        if (parseOmegaEngineRange(declared) === undefined) {
          errors.push(`engines.omega "${declared}" is not a supported range (use *, >=X.Y.Z, or ^X.Y.Z)`);
        } else {
          engineRange = declared;
        }
      }
    }
  }

  const config = parseConfigVars(value["config"], errors);
  const declaredConfig = new Set(config.map((c) => c.name));

  const contributesRaw = value["contributes"];
  let mcpServers: OmegaPluginMcpServerContribution[] = [];
  let commands: OmegaPluginCommandContribution[] = [];
  const unsupported: string[] = [];
  if (contributesRaw !== undefined) {
    if (!isRecord(contributesRaw)) {
      errors.push("contributes must be an object");
    } else {
      mcpServers = parseMcpServers(contributesRaw["mcpServers"], declaredConfig, errors);
      const commandsRaw = contributesRaw["commands"];
      const promptCommands = declaresPromptCommands(commandsRaw);
      if (promptCommands) commands = parseCommands(commandsRaw, errors);
      const commandNamesOnly = !promptCommands && !(Array.isArray(commandsRaw) && commandsRaw.length === 0);
      for (const key of Object.keys(contributesRaw)) {
        if (!OMEGA_PLUGIN_SUPPORTED_CONTRIBUTIONS.includes(key) || (key === "commands" && commandNamesOnly)) unsupported.push(key);
      }
    }
  }
  const compatibility = parsePluginCompatibility(value["compatibility"], errors);
  if (mcpServers.length === 0 && commands.length === 0 && errors.length === 0 && compatibility === undefined) {
    errors.push("contributes must declare at least one MCP server or command");
  }

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    manifest: {
      manifest: OMEGA_PLUGIN_MANIFEST_PROTOCOL,
      id: id as string,
      name: name as string,
      version: version as string,
      description: description as string,
      ...(str(value["publisher"]) !== undefined ? { publisher: str(value["publisher"]) as string } : {}),
      ...(str(value["homepage"]) !== undefined ? { homepage: str(value["homepage"]) as string } : {}),
      engines: { omega: engineRange },
      config,
      contributes: { mcpServers, commands },
      unsupportedContributions: unsupported.sort(),
      ...(compatibility !== undefined ? { compatibility } : {})
    }
  };
}

interface EngineRange {
  readonly operator: "*" | ">=" | "^";
  readonly parts: readonly [number, number, number];
}

/** Supported ranges only: `*`, `>=X.Y.Z`, `^X.Y.Z`. Anything else is rejected rather than guessed at. */
export function parseOmegaEngineRange(range: string): EngineRange | undefined {
  const trimmed = range.trim();
  if (trimmed === "*") return { operator: "*", parts: [0, 0, 0] };
  const match = /^(>=|\^)\s*(\d+)\.(\d+)\.(\d+)$/u.exec(trimmed);
  if (match === null) return undefined;
  return {
    operator: match[1] === "^" ? "^" : ">=",
    parts: [Number(match[2]), Number(match[3]), Number(match[4])]
  };
}

/** Whether a running Omega version satisfies a manifest's `engines.omega`. Unparseable version ⇒ false. */
export function satisfiesOmegaEngine(range: string, omegaVersion: string): boolean {
  const parsed = parseOmegaEngineRange(range);
  if (parsed === undefined) return false;
  if (parsed.operator === "*") return true;
  const match = /^(\d+)\.(\d+)\.(\d+)/u.exec(omegaVersion.trim());
  if (match === null) return false;
  const actual: [number, number, number] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const [rMaj, rMin, rPatch] = parsed.parts;
  const [aMaj, aMin, aPatch] = actual;
  if (parsed.operator === "^" && aMaj !== rMaj) return false;
  if (aMaj !== rMaj) return aMaj > rMaj;
  if (aMin !== rMin) return aMin > rMin;
  return aPatch >= rPatch;
}


function parsePluginCompatibility(value: unknown, errors: string[]): OmegaPluginCompatibility | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    errors.push("compatibility must be an object");
    return undefined;
  }
  const source = value["source"];
  if (source !== "claude-code" && source !== "codex" && source !== "gemini-cli") {
    errors.push("compatibility.source must identify Claude Code, Codex or Gemini CLI");
    return undefined;
  }
  const grade = value["grade"];
  if (grade !== "full" && grade !== "partial") {
    errors.push("compatibility.grade must be full or partial");
    return undefined;
  }
  const strings = (key: string): string[] => {
    const raw = value[key];
    if (raw === undefined) return [];
    if (!Array.isArray(raw) || raw.some((entry) => typeof entry !== "string" || entry.trim().length === 0)) {
      errors.push(`compatibility.${key} must be an array of non-empty strings`);
      return [];
    }
    return raw.map((entry) => (entry as string).trim());
  };
  const imported = strings("imported");
  const rawNotLoaded = value["notLoaded"];
  if (!Array.isArray(rawNotLoaded)) {
    errors.push("compatibility.notLoaded must be an array");
    return undefined;
  }
  const notLoaded: OmegaPluginNotLoadedContribution[] = [];
  for (const [index, item] of rawNotLoaded.entries()) {
    if (!isRecord(item) || typeof item.contribution !== "string" || typeof item.path !== "string" || typeof item.reason !== "string" || item.contribution.trim().length === 0 || item.path.trim().length === 0 || item.reason.trim().length === 0) {
      errors.push(`compatibility.notLoaded[${index}] must contain contribution, path and reason strings`);
      continue;
    }
    notLoaded.push({ contribution: item.contribution.trim(), path: item.path.trim(), reason: item.reason.trim() });
  }
  return { source, grade, imported, notLoaded };
}

/** Stable JSON of a normalized manifest — the exact bytes the integrity digest covers (see {@link withoutEmptyCommands}). */
export function normalizedOmegaPluginManifestJson(manifest: OmegaPluginManifest): string {
  return JSON.stringify(sortKeysDeep(withoutEmptyCommands(manifest)));
}

/**
 * The first digest's bytes: an array replacer of the top-level keys, which silently dropped every
 * nested key. Kept only to check records made before `digest: 2`; never used for a new record.
 */
export function legacyNormalizedOmegaPluginManifestJson(manifest: OmegaPluginManifest): string {
  return JSON.stringify(manifest, Object.keys(manifest).sort());
}

/** The value with every object's keys in sorted order, at every depth (an array replacer would drop nested keys, hiding them from the digest). */
function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => [k, sortKeysDeep(v)]));
}

const sha256 = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex");

/**
 * Integrity over the NORMALIZED manifest plus the digests of the plugin's own files. The fingerprint
 * changes if either changes, which is what `omega plugins verify` compares against after install —
 * a plugin whose code was edited under us reports drift instead of silently running.
 */
export function omegaPluginIntegrity(
  manifest: OmegaPluginManifest,
  files: readonly OmegaPluginFileDigest[],
  options: { readonly legacyDigest?: boolean; readonly dependencies?: OmegaPluginDependencyDigest; /** Hash an empty `commands` list too, as some builds did: only to check a record, never for a new one. */ readonly emptyCommands?: boolean } = {}
): OmegaPluginIntegrity {
  const sorted = [...files].sort((a, b) => a.path.localeCompare(b.path));
  const legacyDigest = options.legacyDigest === true;
  const dependencies = Object.hasOwn(options, "dependencies") ? options.dependencies : undefined;
  const manifestSha256 = sha256(legacyDigest ? legacyNormalizedOmegaPluginManifestJson(manifest) : Object.hasOwn(options, "emptyCommands") && options.emptyCommands === true ? JSON.stringify(sortKeysDeep(manifest)) : normalizedOmegaPluginManifestJson(manifest));
  const filesSha256 = sha256(sorted.map((f) => `${f.path}\u0000${f.bytes}\u0000${f.sha256}`).join("\n"));
  return {
    algorithm: "sha256",
    manifestSha256,
    filesSha256,
    // With dependencies, the fingerprint binds the installed dependency set too.
    fingerprint: sha256(dependencies === undefined ? `${manifestSha256}\u0000${filesSha256}` : `${manifestSha256}\u0000${filesSha256}\u0000${dependencies.sha256}`),
    files: sorted,
    ...(legacyDigest ? {} : { digest: 2 as const }),
    ...(dependencies === undefined ? {} : { dependencies })
  };
}

/** Resolve `${config:NAME}` / `${pluginRoot}` in a contributed string. Missing config ⇒ empty string. */
export function resolveOmegaPluginPlaceholders(
  value: string,
  context: { readonly pluginRoot: string; readonly config: Readonly<Record<string, string | undefined>> }
): string {
  return value.replace(PLACEHOLDER, (_whole, token: string) => {
    if (token === "pluginRoot") return context.pluginRoot;
    return context.config[token.slice("config:".length)] ?? "";
  });
}

/**
 * The manifest as {@link normalizedOmegaPluginManifestJson} writes it. Approvals are stored as that digest, so a
 * contribution point added after `digest: 2` is left out while it is empty: a plugin that does not use it keeps the
 * digest it was approved with.
 */
function withoutEmptyCommands(manifest: OmegaPluginManifest): unknown {
  const { commands, ...contributes } = manifest.contributes;
  return (commands ?? []).length === 0 ? { ...manifest, contributes } : manifest;
}
