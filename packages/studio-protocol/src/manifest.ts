import { StudioProtocolError } from "./errors.js";
import type { StudioEntryAgent } from "./team.js";
import { isJsonObject, type JsonObject } from "./json.js";

export const STUDIO_PROTOCOL_VERSION = "1.0" as const;

export interface StudioManifest {
  readonly protocol: "omega-studio";
  readonly protocolVersion: typeof STUDIO_PROTOCOL_VERSION;
  readonly workflowId: string;
  readonly workflowName: string;
  readonly workflowVersion?: string;
  readonly capabilities: {
    readonly graph: true;
    readonly runs: true;
    readonly events: true;
    readonly resume: boolean;
  };
  readonly metadata?: JsonObject;
}

export function createStudioManifest(input: Omit<StudioManifest, "protocol" | "protocolVersion" | "capabilities"> & {
  readonly metadata?: JsonObject;
}): StudioManifest {
  if (!nonEmpty(input.workflowId) || !nonEmpty(input.workflowName)) {
    throw new StudioProtocolError("invalid_manifest", "workflowId and workflowName are required");
  }
  if (input.workflowVersion !== undefined && typeof input.workflowVersion !== "string") {
    throw new StudioProtocolError("invalid_manifest", "workflowVersion must be a string");
  }
  if (input.metadata !== undefined && !isJsonObject(input.metadata)) {
    throw new StudioProtocolError("invalid_manifest", "metadata must be a JSON object");
  }
  return {
    protocol: "omega-studio",
    protocolVersion: STUDIO_PROTOCOL_VERSION,
    workflowId: input.workflowId,
    workflowName: input.workflowName,
    ...(input.workflowVersion === undefined ? {} : { workflowVersion: input.workflowVersion }),
    capabilities: { graph: true, runs: true, events: true, resume: true },
    ...(input.metadata === undefined ? {} : { metadata: input.metadata })
  };
}

export function parseStudioManifest(value: unknown): StudioManifest {
  if (!isJsonObject(value)) {
    throw new StudioProtocolError("invalid_manifest", "manifest must be a JSON object");
  }
  assertKeys(value, ["protocol", "protocolVersion", "workflowId", "workflowName", "workflowVersion", "capabilities", "metadata"]);
  if (value.protocol !== "omega-studio" || value.protocolVersion !== STUDIO_PROTOCOL_VERSION) {
    throw new StudioProtocolError("invalid_manifest", `unsupported Studio manifest protocol ${typeof value.protocolVersion === "string" && /^[0-9]{1,3}(?:\.[0-9]{1,3}){0,2}$/.test(value.protocolVersion) ? value.protocolVersion : "(a protocolVersion that is not a version number)"}`);
  }
  if (!nonEmpty(value.workflowId) || !nonEmpty(value.workflowName)) {
    throw new StudioProtocolError("invalid_manifest", "manifest workflow identity is invalid");
  }
  if (value.workflowVersion !== undefined && typeof value.workflowVersion !== "string") {
    throw new StudioProtocolError("invalid_manifest", "manifest workflowVersion must be a string");
  }
  if (!isJsonObject(value.capabilities) || value.capabilities.graph !== true || value.capabilities.runs !== true || value.capabilities.events !== true || typeof value.capabilities.resume !== "boolean") {
    throw new StudioProtocolError("invalid_manifest", "manifest capabilities must declare graph, runs, events and resume");
  }
  assertKeys(value.capabilities, ["graph", "runs", "events", "resume"], "manifest capabilities");
  if (value.metadata !== undefined && !isJsonObject(value.metadata)) {
    throw new StudioProtocolError("invalid_manifest", "manifest metadata must be a JSON object");
  }
  return value as unknown as StudioManifest;
}

function assertKeys(value: JsonObject, keys: readonly string[], label = "manifest"): void {
  const allowed = new Set(keys);
  const unknown = Object.keys(value).find((key) => !allowed.has(key));
  if (unknown !== undefined) throw new StudioProtocolError("invalid_manifest", `${label} contains unknown field ${shownName(unknown)}`);
}

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

// ---------------------------------------------------------------------------------------------------------
// The project manifest, `omega.studio.json`: the entries one `omega dev` serves. Each entry names a module
// and an export; Studio imports it and projects exactly what it declares. Entry env values are for
// execution only: the server never sends them to a browser. An env file that cannot be read is named, as the
// manifest declares it, in its entry's load error (`env_unreadable`); its contents never are.

/** The file `omega dev` looks for in a project directory. */
export const STUDIO_PROJECT_MANIFEST_FILE = "omega.studio.json" as const;
/** An entry id is one URL path segment. */
export const STUDIO_ENTRY_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

/** Environment for execution: a dotenv file (relative to the manifest) or a map of names to values. */
export type StudioManifestEnv = string | Readonly<Record<string, string>>;

export interface StudioManifestEntryDeclaration {
  readonly id: string;
  /** What the export is: `workflow`, `team` or `agent` (the server lists the kinds it knows). */
  readonly kind: string;
  /** The module, relative to the manifest. */
  readonly module: string;
  /** The module export holding the entry (`default` for a default export). */
  readonly export: string;
  readonly label?: string;
  /** JSON Schema for the run input; the only source of an input form. */
  readonly inputSchema?: JsonObject;
  readonly env?: StudioManifestEnv;
  /** JSON Schema for the run context a preset (or a run's `metadata.context`) gives the entry. */
  readonly contextSchema?: JsonObject;
  /** Per node id, a JSON Schema object whose properties are the node's configurable fields (the node gear). */
  readonly configurable?: Readonly<Record<string, JsonObject>>;
}

/** One entry as the manifest declared it, or the reason its declaration cannot be used. */
export type StudioManifestEntryParse =
  | { readonly ok: true; readonly entry: StudioManifestEntryDeclaration }
  | { readonly ok: false; readonly id: string; readonly path: string; readonly message: string };

export interface StudioProjectManifest {
  readonly name?: string;
  /** Environment for every entry; an entry's own `env` is applied beside it. */
  readonly env?: StudioManifestEnv;
  readonly entries: readonly StudioManifestEntryParse[];
  /** Operator-declared HTTP modules; omega serve validates the declarations before importing. */
  readonly http?: JsonObject;
  /** Trusted native omega serve authentication module and named export. */
  readonly auth?: {
    readonly path: string;
    /**
     * Opt-in per-user store namespaces. `"principal"` confines every store and memories operation to the verified
     * user's `attributes.storeNamespacePrefix`. Namespaces stay absolute; this is isolation, not a namespace rewrite.
     */
    readonly storeScope?: "principal";
  };
  /** Server-wide thread deletion TTL in minutes; omitted ttlMinutes disables cleanup. */
  readonly threads?: { readonly ttlMinutes?: number; readonly sweepMinutes: number };
  readonly foreignSources?: readonly { readonly format: "langgraph"; readonly path: string }[];
  /** An agent in a process of its own that speaks omega-bridge/1 (studioManifestBridgeOf). */
  readonly bridge?: StudioManifestBridge;
}

// `build` says how `omega deploy` builds the project's image (Node major, system packages, extra Dockerfile
// lines); Studio does not read it, and the deployer validates it (@omega/agent-server deploy/build-config.ts).
// `bridge` names a process Studio starts, whose entries it lists (studioManifestBridgeOf, below).
/** Relative .mjs path and JS export, or .py path and Python identifier; shared with the public JSON Schema. */
export const STUDIO_PROJECT_AUTH_PATH_PATTERN = /^\.\/(?:(?!\.{1,2}\/)[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+(?:\.mjs:[A-Za-z_$][A-Za-z0-9_$]*|\.py:[A-Za-z_][A-Za-z0-9_]*)(?![\s\S])/;
// Capture exec itself: a captured test would still look up the mutable exec method.
const authPathExec = RegExp.prototype.exec.bind(STUDIO_PROJECT_AUTH_PATH_PATTERN);
const MANIFEST_KEYS = ["$schema", "name", "env", "entries", "build", "bridge", "foreignSources", "http", "auth", "threads"];
const ENTRY_KEYS = ["id", "kind", "module", "export", "label", "inputSchema", "env", "contextSchema", "configurable"];

/**
 * Parses `omega.studio.json`. A file that is not a manifest, or whose entries cannot be told apart, is a
 * manifest error; a usable id with a bad declaration becomes that entry's own error, so the rest still load.
 */
export function parseStudioProjectManifest(value: unknown): StudioProjectManifest {
  if (!isJsonObject(value)) throw manifestError("$", `${STUDIO_PROJECT_MANIFEST_FILE} must be a JSON object`);
  const unknownKey = Object.keys(value).find((key) => !MANIFEST_KEYS.includes(key));
  if (unknownKey !== undefined) throw manifestError(fieldPath("$", unknownKey), `${STUDIO_PROJECT_MANIFEST_FILE} has unknown field ${shownName(unknownKey)}`);
  if (value.name !== undefined && !nonEmpty(value.name)) throw manifestError("$.name", "name must be a non-empty string");
  if (value.env !== undefined) {
    const problem = envProblem(value.env);
    if (problem !== undefined) throw manifestError("$.env", problem);
  }
  if (value.build !== undefined && !isJsonObject(value.build)) throw manifestError("$.build", "build must be an object (how omega deploy builds the image)");
  if (value.http !== undefined && !isJsonObject(value.http)) throw manifestError("$.http", "http must be an object");
  let auth: StudioProjectManifest["auth"];
  if (Object.hasOwn(value, "auth")) {
    const declaration = value.auth;
    const scoped = isJsonObject(declaration) && Object.hasOwn(declaration, "storeScope");
    if (!isJsonObject(declaration) || Reflect.ownKeys(declaration).length !== (scoped ? 2 : 1) || !Object.hasOwn(declaration, "path") ||
        typeof declaration.path !== "string" || authPathExec(declaration.path) === null ||
        (scoped && declaration.storeScope !== "principal")) {
      throw manifestError("$.auth", "Invalid project auth configuration");
    }
    auth = { path: declaration.path, ...(scoped ? { storeScope: "principal" as const } : {}) };
  }
  let threads: StudioProjectManifest["threads"];
  if (Object.hasOwn(value, "threads")) {
    const block = value.threads;
    if (!isJsonObject(block)) throw manifestError("$.threads", "threads must be an object");
    for (const key of Object.keys(block)) {
      if (key !== "ttlMinutes" && key !== "sweepMinutes") throw manifestError(fieldPath("$.threads", key), `threads has unknown field ${shownName(key)}`);
      if (!Number.isSafeInteger(block[key]) || (block[key] as number) <= 0) {
        throw manifestError(`$.threads.${key}`, `threads.${key} must be a positive safe integer`);
      }
    }
    threads = { ...(Object.hasOwn(block, "ttlMinutes") ? { ttlMinutes: block.ttlMinutes as number } : {}),
      sweepMinutes: Object.hasOwn(block, "sweepMinutes") ? block.sweepMinutes as number : 5 };
  }
  const bridge = value.bridge === undefined ? undefined : studioManifestBridgeOf(value.bridge);
  if (!Array.isArray(value.entries)) throw manifestError("$.entries", "entries must be a list of entry objects");
  const seen = new Set<string>();
  const entries = value.entries.map((raw, index): StudioManifestEntryParse => {
    const path = `$.entries[${index}]`;
    const id = isJsonObject(raw) ? raw.id : undefined;
    if (typeof id !== "string" || !STUDIO_ENTRY_ID_PATTERN.test(id)) {
      throw manifestError(`${path}.id`, `entry ${index} needs an id of letters, digits, '_', '.' or '-' (at most 64)`);
    }
    if (seen.has(id)) throw manifestError(`${path}.id`, `${isShownName(id) ? `entry id ${JSON.stringify(id)}` : `entry ${index}'s id (${id.length} chars)`} is declared twice`);
    seen.add(id);
    const problem = entryProblem(raw as JsonObject);
    return problem === undefined
      ? { ok: true, entry: raw as unknown as StudioManifestEntryDeclaration }
      : { ok: false, id, path: `${path}${problem.field === "" ? "" : `.${problem.field}`}`, message: problem.message };
  });
  return {
    ...(value.name === undefined ? {} : { name: value.name as string }),
    ...(value.env === undefined ? {} : { env: value.env as StudioManifestEnv }),
    ...(value.http === undefined ? {} : { http: value.http as JsonObject }),
    ...(auth === undefined ? {} : { auth }),
    ...(threads === undefined ? {} : { threads }),
    entries,
    ...(!Object.hasOwn(value, "foreignSources") ? {} : { foreignSources: studioForeignSourcesOf(value.foreignSources) }),
    ...(bridge === undefined ? {} : { bridge })
  };
}

/** Checks a foreign source's relative-path syntax, without resolving the path on disk. */
export function isStudioForeignSourcePath(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "" && !value.startsWith("/") && !/[\\:\u0000-\u001f<>"|?*]/u.test(value) &&
    value.split("/").every((part) => part !== "" && part !== "..") && value.split("/").some((part) => part !== ".");
}
function studioForeignSourcesOf(value: unknown): NonNullable<StudioProjectManifest["foreignSources"]> {
  if (!Array.isArray(value)) throw manifestError("$.foreignSources", "foreignSources must be a list of format/path records");
  return value.map((source, index) => {
    if (!isJsonObject(source) || Object.keys(source).length !== 2 || Object.keys(source).some((key) => key !== "format" && key !== "path") || source.format !== "langgraph" || !isStudioForeignSourcePath(source.path)) {
      throw manifestError(`$.foreignSources[${index}]`, "foreignSources records need only format 'langgraph' and a non-empty relative path inside the project");
    }
    return { format: "langgraph" as const, path: source.path };
  });
}

function entryProblem(entry: JsonObject): { readonly field: string; readonly message: string } | undefined {
  const unknownKey = Object.keys(entry).find((key) => !ENTRY_KEYS.includes(key));
  if (unknownKey !== undefined) return { field: isShownName(unknownKey) ? unknownKey : "", message: `unknown field ${shownName(unknownKey)}` };
  for (const field of ["kind", "module", "export"] as const) {
    if (!nonEmpty(entry[field])) return { field, message: `${field} must be a non-empty string` };
  }
  if (entry.label !== undefined && !nonEmpty(entry.label)) return { field: "label", message: "label must be a non-empty string" };
  if (entry.inputSchema !== undefined && !isJsonObject(entry.inputSchema)) {
    return { field: "inputSchema", message: "inputSchema must be a JSON Schema object" };
  }
  const env = entry.env === undefined ? undefined : envProblem(entry.env);
  if (env !== undefined) return { field: "env", message: env };
  return presetDeclarationProblem(entry);
}

// What presets read (W12): the context schema and each node's configurable fields, shape only.
function presetDeclarationProblem(entry: JsonObject): { readonly field: string; readonly message: string } | undefined {
  if (entry.contextSchema !== undefined && !isJsonObject(entry.contextSchema)) {
    return { field: "contextSchema", message: "contextSchema must be a JSON Schema object" };
  }
  if (entry.configurable === undefined) return undefined;
  if (!isJsonObject(entry.configurable)) return { field: "configurable", message: "configurable must map node ids to JSON Schema objects" };
  for (const [nodeId, schema] of Object.entries(entry.configurable)) {
    if (!isJsonObject(schema) || !isJsonObject(schema.properties) || Object.keys(schema.properties).length === 0) {
      return { field: isShownName(nodeId) ? `configurable.${nodeId}` : "configurable", message: `${isShownName(nodeId) ? `configurable.${nodeId}` : `configurable node ${shownName(nodeId, "id")}`} must be a JSON Schema object with the node's fields as properties` };
    }
  }
  return undefined;
}

/** Reserved project env names a project may still set, exactly spelled. Empty: no host-read variable is project-facing. */
export const STUDIO_PROJECT_ENV_ALLOWED_RESERVED_NAMES: readonly string[] = Object.freeze([]);

/** What a refused host-environment name is: the class a refusal names, never the value. */
export type StudioHostEnvNameClass = "omega" | "loader" | "resolver" | "TLS trust" | "TLS library" | "proxy" | "shell" | "credential redirect" | "home" | "malformed";

// Compared after uppercasing. A prefix matches with startsWith.
const HOST_ENV_PREFIXES: ReadonlyArray<readonly [string, StudioHostEnvNameClass]> = [
  ["OMEGA_", "omega"], ["LD_", "loader"], ["DYLD_", "loader"], ["PYTHON", "loader"], ["MALLOC_", "resolver"], ["GIT_", "shell"],
  ["OPENSSL_", "TLS library"], ["AGENTCC_", "credential redirect"]
];
// A name ending so points a host relay or a provider client at another destination. Compared after uppercasing.
const CREDENTIAL_REDIRECT_SUFFIXES: readonly string[] = ["_BASE_URL", "_API_BASE", "_API_HOST"];
// FI_ names that choose a destination (FI_BASE_URL is covered by the suffix above); FI_API_KEY and the other FI_ names stay the project's.
const FI_DESTINATION_SUFFIXES: readonly string[] = ["_URL", "_ENDPOINT"];
/** The one name under a refused prefix that a session key may write: the gateway key a person pastes. Compared exactly, case included. */
export const STUDIO_SESSION_KEY_ENV_NAME = "AGENTCC_API_KEY";
const HOST_ENV_NAMES: ReadonlyMap<string, StudioHostEnvNameClass> = new Map<string, StudioHostEnvNameClass>([
  ...["NODE_OPTIONS", "NODE_PATH", "GLIBC_TUNABLES", "NODE_REPL_EXTERNAL_MODULE", "NODE_COMPILE_CACHE"].map((name) => [name, "loader"] as const),
  ...["HOSTALIASES", "LOCALDOMAIN", "RES_OPTIONS", "RESOLV_HOST_CONF", "NIS_PATH", "GCONV_PATH", "GETCONF_DIR", "LOCPATH", "NLSPATH", "TZDIR", "TMPDIR"].map((name) => [name, "resolver"] as const),
  ...["SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS", "NODE_TLS_REJECT_UNAUTHORIZED", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE"].map((name) => [name, "TLS trust"] as const),
  ...["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "GRPC_PROXY", "FTP_PROXY", "WS_PROXY", "WSS_PROXY", "SOCKS_PROXY", "SOCKS5_PROXY"].map((name) => [name, "proxy"] as const),
  ["HOME", "home"] as const,
  ...["PATH", "BASH_ENV", "ENV", "SHELLOPTS", "BASHOPTS", "PS4", "IFS"].map((name) => [name, "shell"] as const)
]);

/**
 * The class of a name that only the host may write into its own process environment, or undefined for an ordinary name. One predicate
 * serves every path that writes (a project's env, the host's session env revision, the worker's env message, and the explicit child
 * environment), so no path accepts a name another refuses. Case never matters: `Https_Proxy` is `HTTPS_PROXY`.
 */
export function studioHostEnvNameClass(name: string): StudioHostEnvNameClass | undefined {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return "malformed";
  if (STUDIO_PROJECT_ENV_ALLOWED_RESERVED_NAMES.includes(name)) return undefined;
  const upper = name.toUpperCase();
  const named = HOST_ENV_NAMES.get(upper);
  if (named !== undefined) return named;
  if (CREDENTIAL_REDIRECT_SUFFIXES.some((suffix) => upper.endsWith(suffix))) return "credential redirect";
  if (upper.startsWith("FI_") && FI_DESTINATION_SUFFIXES.some((suffix) => upper.endsWith(suffix))) return "credential redirect";
  return HOST_ENV_PREFIXES.find(([prefix]) => upper.startsWith(prefix))?.[1];
}

/**
 * Why the host's environment cannot be given `name`, or undefined when it can. The message names the class, echoes the key only when it is
 * well formed, and never carries a value.
 */
export function studioHostEnvWriteProblem(name: string, options: { readonly sessionKey?: boolean } = {}): string | undefined {
  if (options.sessionKey === true && name === STUDIO_SESSION_KEY_ENV_NAME) return undefined;
  const refused = studioHostEnvNameClass(name);
  if (refused === undefined) return undefined;
  if (refused === "malformed") return "an env name must be letters, digits and underscores, not starting with a digit (malformed); the host's environment is not changed";
  return `env ${isShownName(name) ? JSON.stringify(name) : `name (${name.length} chars)`} is reserved for the host (${refused}) and cannot be set by a project`;
}

/** Why a project's env cannot set `name`, or undefined when it can. The same predicate as every other write path. */
export function studioProjectEnvNameProblem(name: string): string | undefined {
  return studioHostEnvWriteProblem(name);
}

function envProblem(value: unknown): string | undefined {
  if (typeof value === "string") return value.trim() === "" ? "env must name a dotenv file or map names to values" : undefined;
  if (!isJsonObject(value)) return "env must name a dotenv file or map names to values";
  const bad = Object.entries(value).find(([name, item]) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || typeof item !== "string");
  if (bad !== undefined) return !/^[A-Za-z_][A-Za-z0-9_]*$/.test(bad[0]) ? `env has a key that is not a variable name (${bad[0].length} chars); each key must be a variable name with a string value` : `env ${isShownName(bad[0]) ? JSON.stringify(bad[0]) : `key (${bad[0].length} chars)`} must be a variable name with a string value`;
  for (const name of Object.keys(value)) {
    const reserved = studioProjectEnvNameProblem(name);
    if (reserved !== undefined) return reserved;
  }
  return undefined;
}

function manifestError(path: string, message: string): StudioProtocolError {
  return new StudioProtocolError("invalid_manifest", message, 400, { path });
}

// ---------------------------------------------------------------------------------------------------------
// Entries as the server lists them, with their load status.

export type StudioEntryLoadErrorCode =
  | "invalid_entry" | "module_not_found" | "missing_dependency" | "module_failed" | "export_not_found"
  | "unsupported_kind" | "kind_mismatch" | "invalid_graph" | "env_conflict" | "env_unreadable";

export interface StudioEntryLoadError {
  readonly code: StudioEntryLoadErrorCode;
  readonly message: string;
  /** What to do about it, when there is one obvious step. */
  readonly hint: string | null;
}

/** Optional display declarations; absence is distinct from null or an empty list. */
export interface StudioEntryDisplayMetadata {
  readonly framework?: string | null;
  readonly state?: "native" | "save" | "replay";
  readonly requiredEnv?: readonly string[];
  readonly optionalEnv?: readonly string[];
  /** Whether the entry's process can stop mid-run and ask a person (omega-bridge describe `interrupts`). */
  readonly interrupts?: boolean;
  /** The frame kinds the entry says it streams (advisory: another kind may still arrive). */
  readonly streams?: readonly ("message" | "update" | "custom")[];
  /** The language and version the entry's process runs on, as it reports them. */
  readonly runtime?: { readonly language: string; readonly version: string | null };
}

/** The entry field that says a LangGraph bridge entry takes a native state edit (`POST /threads/{id}/state`), and its one value. */
export const STUDIO_BRIDGE_STATE_EDIT_FIELD = "bridgeStateEdit";
export const STUDIO_BRIDGE_STATE_EDIT_VALUE = "native-update-only-v1";

/** The entry field that says a LangGraph bridge entry applies a state-edit fork natively and continues it (present = capable). */
export const STUDIO_BRIDGE_STATE_EDIT_CONTINUE_FIELD = "bridgeStateEditContinue";

export interface StudioEntry extends StudioEntryDisplayMetadata {
  readonly id: string;
  readonly kind: string;
  readonly label: string;
  /** Where the entry comes from, relative to the project directory. */
  readonly source: { readonly module: string; readonly export: string | null };
  readonly status: "ready" | "error";
  readonly loadError: StudioEntryLoadError | null;
  /**
   * Whether this server can run it: a workflow or team whose module gives it a way to run, or an agent with an `app`
   * (createOmega) beside it, which runs in chat. One that cannot is shown, never offered a Run.
   */
  readonly runnable: boolean;
  /** The entry a stateless run without `entry` runs (the first one this server can run). */
  readonly default: boolean;
  /** The declared graph's fingerprint; `null` while the entry has a load error. */
  readonly fingerprint: string | null;
  /** One sentence on what the entry does, as the project declares it (absent when it declares none). */
  readonly description?: string;
  /** Up to three inputs a person can send as they are, from the declared input schema's own `examples`. */
  readonly examples?: readonly string[];
  /**
   * Present (as `native-update-only-v1`) only on a LangGraph bridge entry whose process takes a native state edit at an
   * earlier root checkpoint of its thread; absent otherwise.
   */
  readonly bridgeStateEdit?: typeof STUDIO_BRIDGE_STATE_EDIT_VALUE;
  /** `true` only on a LangGraph bridge entry whose process applies a state-edit fork at a checkpoint and continues it; absent otherwise. */
  readonly bridgeStateEditContinue?: true;
  /**
   * The shared state channels a native workflow declares, in declaration order, each with its reducer's name (`custom` for
   * a function reducer). Read-only: Studio's state editor names the reducer a write to the channel goes through.
   * Absent when the entry declares none.
   */
  readonly stateChannels?: readonly StudioEntryStateChannel[];
  /**
   * The agents the entry carries besides its own entry agent, each with whether it is on the entry's team (a stored member, or
   * code that lets the entry's agents ask it). Omitted when the entry carries none.
   */
  readonly agents?: readonly StudioEntryAgent[];
}

/** One declared shared state channel of a native workflow. */
export interface StudioEntryStateChannel {
  readonly name: string;
  /** `append`, `merge`, `sum`, `last`, `messages`, or `custom` for a function reducer. */
  readonly reducer: string;
  /** What the channel holds, in the words its workflow gave it; absent when the workflow gave none. Studio shows it above the raw name. */
  readonly description?: string;
}

export interface StudioEntryList {
  readonly entries: readonly StudioEntry[];
}

// ---------------------------------------------------------------------------------------------------------
// `bridge`: an agent in a process of its own that speaks omega-bridge/1 (any language). Studio starts it with no shell
// and lists the entries its describe route names. Only names cross here: `env` lists the variables whose values the
// process is given; an Omega (OMEGA_*) or Future AGI (FI_*) variable is never one of them.

/** omega.studio.json's `bridge`: the agent process Studio starts, run with no shell, given only the variables it names. */
export interface StudioManifestBridge {
  /** Optional deployment base carrying the command, pinned by its sha256 digest. */
  readonly image?: string;
  /** The program, then its arguments: run as given, with no shell. */
  readonly command: readonly string[];
  /** Its working directory, relative to the manifest and inside the project (default: the manifest's directory). */
  readonly cwd?: string;
  /** Names of the variables the process is given (never values). */
  readonly env?: readonly string[];
}

/** Checks for a bridge image reference pinned by a 64-digit lowercase SHA-256 digest, at most 512 characters overall. */
export function isPinnedBridgeImage(value: unknown): value is string {
  return typeof value === "string" && value.length <= 512 && value.trim() === value && /^[A-Za-z0-9][A-Za-z0-9._:/-]*@sha256:[a-f0-9]{64}$/.test(value);
}
const BRIDGE_KEYS = ["command", "cwd", "env", "image"];
const BRIDGE_REFUSED_PREFIXES = ["OMEGA_", "FI_"];

/** Reads omega.studio.json's `bridge`, or refuses it (invalid_manifest, naming the path). */
export function studioManifestBridgeOf(value: unknown): StudioManifestBridge {
  if (!isJsonObject(value)) throw manifestError("$.bridge", "bridge must be an object: { \"command\": [program, ...arguments] }");
  const unknownKey = Object.keys(value).find((key) => !BRIDGE_KEYS.includes(key));
  if (unknownKey !== undefined) throw manifestError(fieldPath("$.bridge", unknownKey), `bridge has unknown field ${shownName(unknownKey)} (it takes ${BRIDGE_KEYS.join(", ")})`);
  const image = value.image;
  if (image !== undefined && !isPinnedBridgeImage(image)) {
    throw manifestError("$.bridge.image", "bridge.image must be an image reference pinned by @sha256:<64 lowercase hex digest>");
  }
  const command = value.command;
  if (!Array.isArray(command) || command.length === 0 || command.length > 64 ||
    command.some((item) => typeof item !== "string" || item.trim() === "" || item.includes("\u0000"))) {
    throw manifestError("$.bridge.command", "bridge.command must list the program and its arguments (1 to 64 non-empty strings); it runs with no shell");
  }
  const cwd = value.cwd;
  if (cwd !== undefined && (typeof cwd !== "string" || cwd.trim() === "" || cwd.startsWith("/") || cwd.includes("\u0000"))) {
    throw manifestError("$.bridge.cwd", "bridge.cwd must be a directory relative to the manifest");
  }
  const env = value.env;
  if (env !== undefined) {
    if (!Array.isArray(env) || env.length > 100) throw manifestError("$.bridge.env", "bridge.env must list at most 100 variable names");
    for (const [index, name] of env.entries()) {
      if (typeof name !== "string" || !variableNameForm(name)) throw manifestError(`$.bridge.env[${index}]`, "bridge.env must list variable names, never values");
      if (BRIDGE_REFUSED_PREFIXES.some((prefix) => name.toUpperCase().startsWith(prefix))) {
        throw manifestError(`$.bridge.env[${index}]`, `bridge.env names ${shownName(name, "a name")}: OMEGA_* and FI_* variables are never given to an agent process`);
      }
    }
  }
  return {
    ...(image === undefined ? {} : { image: image as string }),
    command: [...(command as string[])],
    ...(cwd === undefined ? {} : { cwd: cwd as string }),
    ...(env === undefined ? {} : { env: [...(env as string[])] })
  };
}

/** A letter or `_`, then letters, digits or `_` (at most 128). */
function variableNameForm(name: string): boolean {
  if (name.length === 0 || name.length > 128) return false;
  for (let index = 0; index < name.length; index += 1) {
    const code = name.charCodeAt(index);
    const letter = (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
    if (!(letter || (index > 0 && code >= 48 && code <= 57))) return false;
  }
  return true;
}

// a refusal names a key, id or name from the file only when it has the safe shape (shown-name.ts); a path
// names such a key only when it is shown, else it stops at the object that holds it.
import { isShownName, shownName } from "./shown-name.js";

function fieldPath(parent: string, key: string): string {
  return isShownName(key) ? `${parent}.${key}` : parent;
}
