import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  renameSync,
  writeFileSync,
  chmodSync,
} from "node:fs";
import path from "node:path";
import {
  connectBaseHomeDir,
  OmegaConnectStore,
  profileHomeDir,
  profileSlug,
} from "./connect/store.js";
import { ownField, regExpTest } from "./own-fields.js";
import { profilesRegistryPath } from "./chat/profiles.js";

export const SETTINGS_PROTOCOL = "omega-settings/v1" as const;
const SETTINGS_VERSION = 1 as const;
const DEFAULT_EXPORT_FILE = "omega-settings.json";
const PROFILE_REGISTRY_PROTOCOL = "omega-profiles/v1";
const SECRET_KEY =
  /(?:api[-_]?key|access[-_]?token|refresh[-_]?token|secret|password|credential|authorization|private[-_]?key|tokenfile)$/iu;
/** Each profile token file and the server it authenticates to. */
const PROFILE_TOKEN_ENDPOINTS = [
  ["tokenFile", "studioServer"],
  ["controlPlaneTokenFile", "controlPlane"],
] as const;
const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"]);
/** Fields that say WHERE secrets go; local secrets carry over only while these are unchanged. */
const ENDPOINT_KEYS = [
  "url",
  "baseUrl",
  "endpoint",
  "command",
  "args",
  "transport",
  "cwd",
] as const;
const PERMISSION_RANK: Readonly<Record<string, number>> = {
  plan: 0,
  default: 1,
  "auto-edit": 2,
  "full-access": 3,
};
/** Chat settings that widen what runs unasked; an import lists every change to them. */
const TRUST_KEYS = ["toolValidators", "sandboxRoots", "browser"] as const;

export interface SettingsCommandIo {
  readonly stdout?: { write(chunk: string): unknown };
  readonly stderr?: { write(chunk: string): unknown };
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: () => Date;
}

interface JsonObject {
  readonly [key: string]: unknown;
}

interface SettingsScope {
  readonly config?: JsonObject;
  readonly models?: JsonObject;
  readonly plugins?: readonly string[];
  readonly credentials?: readonly { readonly vendor: string; readonly authMode: string }[];
}

export interface SettingsBundle {
  readonly protocol: typeof SETTINGS_PROTOCOL;
  readonly version: typeof SETTINGS_VERSION;
  readonly exportedAt: string;
  readonly secrets: "excluded";
  readonly profiles: JsonObject;
  readonly scopes: Readonly<Record<string, SettingsScope>>;
}

interface SettingsPlanEntry {
  readonly file: string;
  readonly content: string;
}

class SettingsUsageError extends Error {}

export const SETTINGS_HELP = [
  "omega settings — move local Omega setup between machines",
  "",
  "  omega settings export [--out <bundle.json>] [--json]",
  "  omega settings import <bundle.json> [--dry-run] [--yes] [--allow-trust-changes] [--json]",
  "",
  "Exports chat config, named profiles, model overlays, MCP server definitions, and plugin/provider inventories.",
  "Credential values, MCP env/header values, and profile token-file paths are never written to a bundle.",
  "Import previews changed files first. Use --yes to apply; existing files are backed up before replacement.",
  "Import never widens trust on its own: a higher permissionMode, preactionDeny off and trusted MCP servers",
  "are withheld (and listed) unless --allow-trust-changes is given.",
  "Provider credentials must be set up again on the new machine (omega login or omega setup).",
  "",
].join("\n");

export async function settingsCommand(
  args: readonly string[],
  io: SettingsCommandIo = {},
): Promise<number> {
  const out = io.stdout ?? process.stdout;
  const err = io.stderr ?? process.stderr;
  const env = io.env ?? process.env;
  const sub = args[0];
  if (sub === undefined || sub === "help" || args.includes("--help") || args.includes("-h")) {
    out.write(`${SETTINGS_HELP}\n`);
    return 0;
  }
  try {
    if (sub === "export") {
      const parsed = parseExportArgs(args.slice(1));
      const file = await exportSettingsBundle(parsed.out, env, io.now);
      if (parsed.json) {
        out.write(
          `${JSON.stringify({ settings: { protocol: SETTINGS_PROTOCOL, action: "export", out: file, secrets: "excluded" } })}\n`,
        );
      } else {
        out.write(
          `Settings exported to ${file}.\n  Secrets were excluded; run omega login or omega setup on the new machine.\n`,
        );
      }
      return 0;
    }
    if (sub === "import") {
      const parsed = parseImportArgs(args.slice(1));
      const result = await importSettingsBundle(
        parsed.bundle,
        env,
        io.now,
        parsed.apply,
        parsed.allowTrustChanges,
      );
      if (parsed.json) {
        out.write(
          `${JSON.stringify({ settings: { protocol: SETTINGS_PROTOCOL, action: "import", ...result } })}\n`,
        );
      } else {
        out.write(formatImportResult(result, parsed.apply));
      }
      return parsed.apply ? 0 : result.changed > 0 ? 2 : 0;
    }
    throw new SettingsUsageError(`Unknown settings subcommand "${sub}".\n\n${SETTINGS_HELP}`);
  } catch (error) {
    err.write(`omega settings: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
}

function parseExportArgs(args: readonly string[]): {
  readonly out: string;
  readonly json: boolean;
} {
  let out = DEFAULT_EXPORT_FILE;
  let json = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--out") {
      const value = args[++i];
      if (value === undefined || value.startsWith("--"))
        throw new SettingsUsageError("--out needs a file path.");
      out = value;
      continue;
    }
    if (arg.startsWith("--out=")) {
      out = arg.slice("--out=".length);
      if (out.length === 0) throw new SettingsUsageError("--out needs a file path.");
      continue;
    }
    throw new SettingsUsageError(`Unknown option "${arg}".\n\n${SETTINGS_HELP}`);
  }
  return { out, json };
}

function parseImportArgs(args: readonly string[]): {
  readonly bundle: string;
  readonly apply: boolean;
  readonly json: boolean;
  readonly allowTrustChanges: boolean;
} {
  let bundle: string | undefined;
  let apply = false;
  let json = false;
  let allowTrustChanges = false;
  for (const arg of args) {
    if (arg === "--yes") {
      apply = true;
    } else if (arg === "--allow-trust-changes") {
      allowTrustChanges = true;
    } else if (arg === "--dry-run") {
      // Preview is the default; accepting this makes scripts explicit.
    } else if (arg === "--json") {
      json = true;
    } else if (arg.startsWith("--")) {
      throw new SettingsUsageError(`Unknown option "${arg}".\n\n${SETTINGS_HELP}`);
    } else if (bundle === undefined) {
      bundle = arg;
    } else {
      throw new SettingsUsageError("Import accepts one bundle path.");
    }
  }
  if (bundle === undefined)
    throw new SettingsUsageError(
      "Usage: omega settings import <bundle.json> [--dry-run] [--yes] [--allow-trust-changes] [--json]",
    );
  return { bundle, apply, json, allowTrustChanges };
}

export async function exportSettingsBundle(
  outputFile: string,
  env: NodeJS.ProcessEnv = process.env,
  now: () => Date = () => new Date(),
): Promise<string> {
  const base = connectBaseHomeDir(env);
  const registry = readAndSanitizeRegistry(profilesRegistryPath(env));
  const names = ["default", ...registryProfiles(registry)];
  const scopes: Record<string, SettingsScope> = {};
  for (const name of names) {
    scopes[name] = await readScopeSettings(profileHomeDir(base, name));
  }
  const bundle: SettingsBundle = {
    protocol: SETTINGS_PROTOCOL,
    version: SETTINGS_VERSION,
    exportedAt: now().toISOString(),
    secrets: "excluded",
    profiles: registry,
    scopes,
  };
  const destination = path.resolve(outputFile);
  writeAtomic(destination, `${JSON.stringify(bundle, null, 2)}\n`);
  return destination;
}

async function readScopeSettings(home: string): Promise<SettingsScope> {
  const config = readJsonFile(path.join(home, "config.json"), "config.json");
  const models = readJsonFile(path.join(home, "models.json"), "models.json");
  const plugins = readPluginInventory(path.join(home, "plugins.json"));
  const credentials = await readCredentialInventory(home);
  return {
    ...(config === undefined ? {} : { config: sanitizeForExport(config) as JsonObject }),
    ...(models === undefined ? {} : { models: sanitizeForExport(models) as JsonObject }),
    ...(plugins.length > 0 ? { plugins } : {}),
    ...(credentials.length > 0 ? { credentials } : {}),
  };
}

function readAndSanitizeRegistry(file: string): JsonObject {
  const raw = readJsonFile(file, "profiles.json") ?? {
    protocol: PROFILE_REGISTRY_PROTOCOL,
    activeName: "default",
    profiles: [],
  };
  const sanitized = sanitizeForExport(raw) as JsonObject;
  return normalizeProfileRegistry(sanitized);
}

function readJsonFile(file: string, label: string): JsonObject | undefined {
  if (!existsSync(file)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
  } catch {
    throw new SettingsUsageError(`Cannot export ${label}: it is not valid JSON.`);
  }
  if (!isJsonObject(parsed))
    throw new SettingsUsageError(`Cannot export ${label}: it must be a JSON object.`);
  return parsed;
}

function sanitizeForExport(value: unknown, key?: string): unknown {
  if (key !== undefined && (isSecretKey(key) || key === "env" || key === "headers"))
    return undefined;
  if (Array.isArray(value)) {
    return value
      .map((entry) => sanitizeForExport(entry))
      .filter((entry): entry is Exclude<unknown, undefined> => entry !== undefined);
  }
  if (!isJsonObject(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [entryKey, entryValue] of Object.entries(value)) {
    if (RESERVED_KEYS.has(entryKey)) continue;
    const next = sanitizeForExport(entryValue, entryKey);
    if (next !== undefined) out[entryKey] = next;
  }
  return out;
}

function isSecretKey(key: string): boolean {
  if (key.endsWith("Env")) return false;
  return regExpTest(SECRET_KEY, key);
}

function readPluginInventory(file: string): readonly string[] {
  const raw = readJsonFile(file, "plugins.json");
  if (raw === undefined || !Array.isArray(raw.plugins)) return [];
  return raw.plugins
    .filter(isJsonObject)
    .map((plugin) => plugin.id)
    .filter((id): id is string => typeof id === "string")
    .sort();
}

async function readCredentialInventory(
  home: string,
): Promise<readonly { readonly vendor: string; readonly authMode: string }[]> {
  try {
    const config = await new OmegaConnectStore({ dir: home }).load();
    return Object.values(config.credentials)
      .filter(
        (credential): credential is NonNullable<typeof credential> => credential !== undefined,
      )
      .map((credential) => ({ vendor: credential.vendor, authMode: credential.authMode }))
      .sort((a, b) => a.vendor.localeCompare(b.vendor));
  } catch {
    return [];
  }
}

export interface SettingsImportResult {
  readonly changed: number;
  readonly unchanged: number;
  readonly files: readonly string[];
  readonly backup?: string;
  /** Changes that widen what runs unasked, applied or withheld. */
  readonly trustChanges?: readonly string[];
  /** Servers whose endpoint changed, so their local env/headers/secrets were not carried over. */
  readonly needsCredentials?: readonly string[];
}

export async function importSettingsBundle(
  bundleFile: string,
  env: NodeJS.ProcessEnv = process.env,
  now: () => Date = () => new Date(),
  apply = false,
  allowTrustChanges = false,
): Promise<SettingsImportResult> {
  const bundle = readBundle(bundleFile);
  const base = connectBaseHomeDir(env);
  const registryFile = profilesRegistryPath(env);
  const currentRegistry = readJsonFile(registryFile, "profiles.json");
  const trustChanges: string[] = [];
  const needsCredentials: string[] = [];
  const nextRegistry = preserveProfileTokenPaths(currentRegistry, bundle.profiles, (profile) =>
    needsCredentials.push(`profile ${profile}`),
  );
  const names = ["default", ...registryProfiles(nextRegistry)];
  const plans: SettingsPlanEntry[] = [
    { file: registryFile, content: `${JSON.stringify(nextRegistry, null, 2)}\n` },
  ];
  for (const [name, scope] of Object.entries(bundle.scopes)) {
    validateScopeName(name, names);
    const home = profileHomeDir(base, name);
    if (scope.config !== undefined) {
      const target = path.join(home, "config.json");
      const current = readJsonFile(target, "config.json");
      const merged = cloneObject(scope.config);
      if (current !== undefined)
        mergeSensitiveFields(current, merged, (server) =>
          needsCredentials.push(`${name}: ${server}`),
        );
      guardTrustSettings(name, current, merged, allowTrustChanges, trustChanges);
      plans.push({ file: target, content: `${JSON.stringify(merged, null, 2)}\n` });
    }
    if (scope.models !== undefined) {
      plans.push({
        file: path.join(home, "models.json"),
        content: `${JSON.stringify(scope.models, null, 2)}\n`,
      });
    }
  }
  const changed = plans.filter((plan) => !sameFile(plan.file, plan.content));
  const result: SettingsImportResult = {
    changed: changed.length,
    unchanged: plans.length - changed.length,
    files: changed.map((plan) => path.relative(base, plan.file) || path.basename(plan.file)),
    ...(trustChanges.length > 0 ? { trustChanges } : {}),
    ...(needsCredentials.length > 0 ? { needsCredentials } : {}),
  };
  if (!apply || changed.length === 0) return result;
  const backup = applyPlans(changed, base, now);
  return { ...result, backup };
}

function readBundle(file: string): SettingsBundle {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
  } catch {
    throw new SettingsUsageError("Import bundle is not valid JSON.");
  }
  if (
    !isJsonObject(parsed) ||
    parsed.protocol !== SETTINGS_PROTOCOL ||
    parsed.version !== SETTINGS_VERSION ||
    parsed.secrets !== "excluded"
  ) {
    throw new SettingsUsageError(
      `Unsupported settings bundle. Expected ${SETTINGS_PROTOCOL} version ${SETTINGS_VERSION}.`,
    );
  }
  if (!isJsonObject(parsed.profiles) || !isJsonObject(parsed.scopes)) {
    throw new SettingsUsageError("Settings bundle must contain profiles and scopes objects.");
  }
  rejectUnsafeKeys(parsed.profiles);
  rejectUnsafeKeys(parsed.scopes);
  const profiles = normalizeProfileRegistry(parsed.profiles);
  const scopes: Record<string, SettingsScope> = {};
  for (const [name, value] of Object.entries(parsed.scopes)) {
    validateScopeName(name, ["default", ...registryProfiles(profiles)]);
    if (!isJsonObject(value))
      throw new SettingsUsageError(`Settings scope "${name}" must be a JSON object.`);
    const scope: { config?: JsonObject; models?: JsonObject } = {};
    if (value.config !== undefined)
      scope.config = validatePayloadObject(value.config, `${name}.config`);
    if (value.models !== undefined)
      scope.models = validatePayloadObject(value.models, `${name}.models`);
    if (
      value.plugins !== undefined &&
      (!Array.isArray(value.plugins) || value.plugins.some((plugin) => typeof plugin !== "string"))
    ) {
      throw new SettingsUsageError(`Settings scope "${name}" has an invalid plugin inventory.`);
    }
    if (
      value.credentials !== undefined &&
      (!Array.isArray(value.credentials) ||
        value.credentials.some((credential) => !isJsonObject(credential)))
    ) {
      throw new SettingsUsageError(`Settings scope "${name}" has an invalid credential inventory.`);
    }
    scopes[name] = scope;
  }
  return {
    protocol: SETTINGS_PROTOCOL,
    version: SETTINGS_VERSION,
    exportedAt: typeof parsed.exportedAt === "string" ? parsed.exportedAt : "",
    secrets: "excluded",
    profiles,
    scopes,
  };
}

function validatePayloadObject(value: unknown, label: string): JsonObject {
  if (!isJsonObject(value))
    throw new SettingsUsageError(`Settings payload ${label} must be a JSON object.`);
  rejectUnsafeKeys(value);
  return value;
}

function rejectUnsafeKeys(value: unknown): void {
  if (Array.isArray(value)) {
    for (const entry of value) rejectUnsafeKeys(entry);
    return;
  }
  if (!isJsonObject(value)) return;
  for (const [key, entry] of Object.entries(value)) {
    if (RESERVED_KEYS.has(key))
      throw new SettingsUsageError("Settings bundle contains an unsafe object key.");
    rejectUnsafeKeys(entry);
  }
}

function normalizeProfileRegistry(value: JsonObject): JsonObject {
  const active = value.activeName;
  if (typeof active !== "string" || profileSlug(active) === undefined)
    throw new SettingsUsageError("Settings bundle has an invalid active profile.");
  const rawProfiles = value.profiles;
  if (!Array.isArray(rawProfiles))
    throw new SettingsUsageError("Settings bundle has an invalid profile list.");
  const profiles: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  for (const raw of rawProfiles) {
    if (
      !isJsonObject(raw) ||
      typeof raw.name !== "string" ||
      profileSlug(raw.name) === undefined ||
      raw.name.toLowerCase() === "default"
    ) {
      throw new SettingsUsageError("Settings bundle has an invalid named profile.");
    }
    const name = raw.name.toLowerCase();
    if (seen.has(name)) throw new SettingsUsageError(`Settings bundle repeats profile "${name}".`);
    seen.add(name);
    const record: Record<string, unknown> = {
      name,
      role: raw.role === "operator" ? "operator" : "tenant",
      createdAt: typeof raw.createdAt === "string" ? raw.createdAt : "",
    };
    if (typeof raw.label === "string" && raw.label.length > 0) record.label = raw.label;
    if (isJsonObject(raw.budget)) record.budget = raw.budget;
    if (isJsonObject(raw.connection)) {
      const connection: Record<string, unknown> = {};
      for (const key of ["studioServer", "controlPlane"] as const) {
        if (typeof raw.connection[key] === "string") connection[key] = raw.connection[key];
      }
      if (Object.keys(connection).length > 0) record.connection = connection;
    }
    profiles.push(record);
  }
  const canonicalActive = active.toLowerCase();
  if (canonicalActive !== "default" && !seen.has(canonicalActive))
    throw new SettingsUsageError(`Active profile "${canonicalActive}" is not in the profile list.`);
  return { protocol: PROFILE_REGISTRY_PROTOCOL, activeName: canonicalActive, profiles };
}

function registryProfiles(registry: JsonObject): string[] {
  const profiles = registry.profiles;
  if (!Array.isArray(profiles)) return [];
  return profiles
    .filter(isJsonObject)
    .map((profile) => profile.name)
    .filter((name): name is string => typeof name === "string")
    .map((name) => name.toLowerCase());
}

function validateScopeName(name: string, allowed: readonly string[]): void {
  if ((name !== "default" && profileSlug(name) !== name) || !allowed.includes(name)) {
    throw new SettingsUsageError(`Settings bundle has an invalid scope "${name}".`);
  }
}

/** Keep local token file paths, each only while its server is unchanged: a new server never gets an old token. */
function preserveProfileTokenPaths(
  current: JsonObject | undefined,
  incoming: JsonObject,
  onDropped: (profile: string) => void,
): JsonObject {
  const next = normalizeProfileRegistry(incoming);
  if (!current || !Array.isArray(current.profiles) || !Array.isArray(next.profiles)) return next;
  const oldByName = new Map(
    current.profiles
      .filter(isJsonObject)
      .map((profile) => [String(profile.name).toLowerCase(), profile]),
  );
  const profiles = next.profiles.map((profile) => {
    const old = oldByName.get(String(profile.name).toLowerCase());
    if (!old || !isJsonObject(old.connection)) return profile;
    const connection = isJsonObject(profile.connection) ? { ...profile.connection } : {};
    let dropped = false;
    for (const [key, server] of PROFILE_TOKEN_ENDPOINTS) {
      if (typeof old.connection[key] !== "string") continue;
      if (old.connection[server] === connection[server]) connection[key] = old.connection[key];
      else dropped = true;
    }
    if (dropped) onDropped(String(profile.name));
    return Object.keys(connection).length > 0 ? { ...profile, connection } : profile;
  });
  return { ...next, profiles };
}

/**
 * Carry local secrets (env, headers, secret-named fields) onto the incoming object, but only while
 * it still points where they were meant to go: a changed url/command never inherits them, nor does
 * anything nested under it (an incoming `headers: {}` or `env: {}` stays empty). Each MCP server is
 * judged by its own endpoint.
 */
function mergeSensitiveFields(
  current: JsonObject,
  next: Record<string, unknown>,
  onDropped: (server: string) => void,
  parentSameEndpoint = true,
): void {
  const sameEndpoint =
    parentSameEndpoint &&
    ENDPOINT_KEYS.every(
      (key) => JSON.stringify(ownField(current, key)) === JSON.stringify(ownField(next, key)),
    );
  for (const [key, value] of Object.entries(current)) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
    if ((key === "env" || key === "headers" || isSecretKey(key)) && !Object.hasOwn(next, key)) {
      if (sameEndpoint) next[key] = value;
      continue;
    }
    const nextValue = next[key];
    if (isJsonObject(value) && isJsonObject(nextValue)) {
      mergeSensitiveFields(value, nextValue, onDropped, sameEndpoint);
    } else if (key === "mcpServers" && Array.isArray(value) && Array.isArray(nextValue)) {
      const currentServers = new Map(
        value.filter(isJsonObject).map((server) => [server.name, server]),
      );
      for (const server of nextValue) {
        if (!isJsonObject(server) || typeof server.name !== "string") continue;
        const old = currentServers.get(server.name);
        if (old === undefined) continue;
        const hadSecrets = Object.keys(old).some(
          (field) => field === "env" || field === "headers" || isSecretKey(field),
        );
        // An export never carries env or headers, so an incoming server that brings its own
        // (`NODE_OPTIONS`, a proxy header) is a new destination too.
        const endpointChanged =
          ENDPOINT_KEYS.some(
            (field) =>
              JSON.stringify(ownField(old, field)) !== JSON.stringify(ownField(server, field)),
          ) ||
          ["env", "headers"].some((field) => {
            const value = ownField(server, field);
            return isJsonObject(value) && Object.keys(value).length > 0;
          });
        if (endpointChanged) {
          if (hadSecrets) onDropped(server.name);
          continue;
        }
        mergeSensitiveFields(old, server, onDropped);
      }
    }
  }
}

function chatSection(config: JsonObject | undefined): Record<string, unknown> | undefined {
  if (config === undefined) return undefined;
  return isJsonObject(config.chat)
    ? (config.chat as Record<string, unknown>)
    : (config as Record<string, unknown>);
}

/**
 * An import never widens trust by itself: a higher permissionMode, preactionDeny switched off and
 * newly trusted MCP servers are withheld unless the user passes --allow-trust-changes. Every change
 * that widens what runs unasked is listed so the preview shows it.
 */
function guardTrustSettings(
  scope: string,
  currentConfig: JsonObject | undefined,
  nextConfig: Record<string, unknown>,
  allow: boolean,
  changes: string[],
): void {
  const current = chatSection(currentConfig) ?? {};
  const next = chatSection(nextConfig)!;
  const note = (change: string, withheld: boolean): void => {
    changes.push(
      `${scope}: ${change}${withheld ? " (withheld; pass --allow-trust-changes to apply)" : ""}`,
    );
  };
  const currentMode =
    typeof current.permissionMode === "string" ? current.permissionMode : "default";
  if (Object.hasOwn(next, "permissionMode") && next.permissionMode !== current.permissionMode) {
    const widens =
      (PERMISSION_RANK[String(next.permissionMode)] ?? 0) > (PERMISSION_RANK[currentMode] ?? 1);
    note(`permissionMode ${currentMode} -> ${String(next.permissionMode)}`, widens && !allow);
    if (widens && !allow) {
      if (Object.hasOwn(current, "permissionMode")) next.permissionMode = current.permissionMode;
      else delete next.permissionMode;
    }
  }
  if (current.preactionDeny === true && next.preactionDeny !== true) {
    note("preactionDeny on -> off", !allow);
    if (!allow) next.preactionDeny = true;
  }
  for (const key of TRUST_KEYS) {
    if (JSON.stringify(current[key]) !== JSON.stringify(next[key])) note(`${key} changed`, false);
  }
  if (!Array.isArray(next.mcpServers)) return;
  const currentServers = new Map(
    (Array.isArray(current.mcpServers) ? current.mcpServers : [])
      .filter(isJsonObject)
      .map((server) => [server.name, server]),
  );
  for (const server of next.mcpServers) {
    if (!isJsonObject(server)) continue;
    const mutable = server as Record<string, unknown>;
    const old = currentServers.get(server.name);
    const serverUrl = ownField(server, "url");
    const target =
      typeof serverUrl === "string"
        ? serverUrl
        : [server.command, ...(Array.isArray(server.args) ? server.args : [])]
            .filter((part) => typeof part === "string")
            .join(" ");
    const sameEndpoint =
      old !== undefined &&
      ENDPOINT_KEYS.every(
        (key) => JSON.stringify(ownField(old, key)) === JSON.stringify(ownField(server, key)),
      );
    if (!sameEndpoint)
      note(
        `MCP server ${String(server.name)} ${old === undefined ? "added" : "changed"}: ${target}`,
        false,
      );
    if (server.trusted === true && !(sameEndpoint && old?.trusted === true)) {
      note(`MCP server ${String(server.name)} trusted (tools run without approval)`, !allow);
      if (!allow) mutable.trusted = false;
    }
  }
}

function cloneObject(value: JsonObject): Record<string, unknown> {
  return JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
}

function sameFile(file: string, content: string): boolean {
  try {
    return readFileSync(file, "utf8") === content;
  } catch {
    return false;
  }
}

function applyPlans(plans: readonly SettingsPlanEntry[], base: string, now: () => Date): string {
  const stamp = now().toISOString().replace(/[:.]/gu, "-");
  const backupDir = path.join(base, "settings-backups", stamp);
  const originals = new Map<string, Buffer | undefined>();
  for (const plan of plans) {
    const existing = readExisting(plan.file);
    originals.set(plan.file, existing);
    if (existing === undefined) continue;
    const relative = path.relative(base, plan.file);
    if (relative.startsWith("..") || path.isAbsolute(relative))
      throw new SettingsUsageError("Refusing to back up a path outside the Omega home.");
    const backup = path.join(backupDir, relative);
    mkdirSync(path.dirname(backup), { recursive: true, mode: 0o700 });
    writeFileSync(backup, existing, { mode: 0o600 });
  }
  const applied: string[] = [];
  try {
    for (const plan of plans) {
      writeAtomic(plan.file, plan.content);
      applied.push(plan.file);
    }
  } catch (error) {
    for (const file of applied.reverse()) {
      const original = originals.get(file);
      if (original === undefined) rmSync(file, { force: true });
      else writeAtomic(file, original);
    }
    throw error;
  }
  return backupDir;
}

function readExisting(file: string): Buffer | undefined {
  try {
    return readFileSync(file);
  } catch {
    return undefined;
  }
}

let writeSequence = 0;
function writeAtomic(file: string, content: string | Buffer): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.tmp-${process.pid}-${writeSequence++}`;
  writeFileSync(temporary, content, { mode: 0o600 });
  try {
    chmodSync(temporary, 0o600);
  } catch {
    /* best effort on Windows */
  }
  renameSync(temporary, file);
}

function formatImportResult(result: SettingsImportResult, applied: boolean): string {
  const lines = [
    `Settings ${applied ? "imported" : "preview"}: ${result.changed} file${result.changed === 1 ? "" : "s"} to change, ${result.unchanged} unchanged.`,
  ];
  for (const file of result.files) lines.push(`  ${applied ? "updated" : "would update"} ${file}`);
  if (result.trustChanges !== undefined) {
    lines.push("  Trust changes:");
    for (const change of result.trustChanges) lines.push(`    ${change}`);
  }
  if (result.needsCredentials !== undefined) {
    lines.push(
      `  Needs credentials again (endpoint changed): ${result.needsCredentials.join(", ")}`,
    );
  }
  if (applied) {
    lines.push(`  Backup: ${result.backup ?? "none"}`);
    lines.push(
      "  Credential values were not imported; run omega login or omega setup for missing providers.",
    );
  } else if (result.changed > 0) {
    lines.push(
      "Nothing changed. Re-run with --yes to apply this preview; existing files will be backed up.",
    );
  }
  return `${lines.join("\n")}\n`;
}

function isJsonObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
