/**
 * The line between the person's own configuration and a project's `.omega/models.json`, for providers.
 *
 * A project may define a provider of its own, with a key source of its own. It may not connect anything of the person's
 * to an address it picked: not a provider they defined, not a stored key, and not an environment variable that holds the
 * key of a built-in provider or of one of theirs ({@link projectProviderConflict}).
 *
 * A project provider that sends nothing of the person's is covered by their trust in the folder. Any other takes effect
 * only as it was when the person trusted the folder. Each trust question shows
 * where the project's providers connect and which variables they read ({@link projectProviderEntries}); the answer keeps
 * a digest of those fields in the Omega home ({@link confirmProjectProviders}), and an entry that is new or different
 * since then stays inactive until it is confirmed. An entry the question showed as not used is not covered by the answer:
 * if it becomes usable later, it waits for an answer of its own. A provider that an earlier version of Omega already used
 * here counts as confirmed ({@link keepProvidersOfEarlierRelease}). The digests are a file of their own, not a field of the
 * trust log: an older Omega sharing the home would read an unknown field there as damage. The file is not keyed, because
 * whoever can write the Omega home can already define a provider in the global models.json; a repository can write neither.
 */
import { createHash } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  BUILTIN_API_KEY_ENV,
  MODELS_DEV_KEY_ENV_ALIASES,
  MODEL_STRING_ONLY_VENDOR_IDS,
  NATIVE_PROTOCOL_VENDOR_INFO,
  SEARCH_PROVIDERS,
  VERTEX_CREDENTIAL_ENV_KEYS,
  isProviderCredentialEnvName,
  isSensitiveSecretFieldName,
  registryVendorRoute,
} from "@omega/core";
import { CONNECTOR_CATALOG } from "../chat/connector-recipes.generated.js";
import {
  customProvidersProblem,
  loadCustomProviders as loadProvidersFile,
} from "../chat/custom-providers/load.js";
import { customProvidersPath } from "../chat/custom-providers/path.js";
import {
  directoryTrustStorePath,
  onDiskDirectoryIdentity,
  resolveDirectoryKey,
  resolveDirectoryTrust,
} from "../chat/directory-trust.js";
import { withFileLock } from "../chat/directory-trust-lock.js";
import {
  connectedAddress,
  keepsConnection,
  loadModelRegistry,
  type MergedModelRegistry,
  type OverlayProvider,
  MODEL_REGISTRY_OVERLAY_VERSION,
  validateModelRegistryOverlay,
} from "./model-registry-overlay.js";
import { isCoreModelVendor } from "../backend-name-refusal.js";
import { shellArgument } from "../deploy-walk-output.js";
import { earlierReleaseEnd, unchangedSinceEarlierRelease } from "../first-start.js";
import { FAST_VENDORS } from "../startup-fast-path.js";
import {
  CONNECT_VENDORS,
  NATIVE_CONNECT_VENDORS,
  vendorApiKeyEnvNames,
} from "./vendor-metadata.js";

/**
 * Keys of the embedding and rerank services whose models no chat vendor serves. Core has a client for each but no table
 * of their variables; a test goes over every client core exports, so a new one needs its key here.
 */
const EMBEDDING_AND_RERANK_KEYS = [
  "JINA_API_KEY",
  "NOMIC_API_KEY",
  "PINECONE_API_KEY",
  "VOYAGE_API_KEY",
];

/**
 * Every key name in the tables the built-in model providers, search providers and search connectors are made from, so
 * one added there is covered with no change here. The models.dev catalog's own names come from
 * {@link isProviderCredentialEnvName}. Tests go over every entry of each table, and ask core for every built-in vendor
 * and search provider to hold each key name it reads to this list.
 */
function builtInKeyNames(): readonly string[] {
  return [
    ...[...CONNECT_VENDORS, ...NATIVE_CONNECT_VENDORS].flatMap((vendor) =>
      vendorApiKeyEnvNames(vendor),
    ),
    ...FAST_VENDORS.flatMap(([, ...variables]) => variables),
    ...Object.values(BUILTIN_API_KEY_ENV),
    ...Object.values(MODELS_DEV_KEY_ENV_ALIASES).flat(),
    ...MODEL_STRING_ONLY_VENDOR_IDS.flatMap((id) => {
      const route = registryVendorRoute(id);
      return route?.kind === "direct" ? route.keyEnv : [];
    }),
    ...NATIVE_PROTOCOL_VENDOR_INFO.flatMap(({ requiredEnv }) => requiredEnv.flat()),
    ...VERTEX_CREDENTIAL_ENV_KEYS,
    // A search provider's settings that are no secret (an engine id, an address) are not keys.
    ...SEARCH_PROVIDERS.flatMap(({ keyEnvVars }) =>
      keyEnvVars.filter((name) => isSensitiveSecretFieldName(name)),
    ),
    // The table is plain data with no imports of its own, so reading it here loads nothing else.
    ...CONNECTOR_CATALOG.flatMap(({ category, requiresEnv }) =>
      category === "search" ? (requiresEnv ?? []) : [],
    ),
    ...EMBEDDING_AND_RERANK_KEYS,
    // IBM's own names for a watsonx key and token, which no table has. Core's watsonx route reads the first.
    "WATSONX_APIKEY",
    "WATSONX_TOKEN",
  ];
}

let builtInKeyVariables: ReadonlySet<string> | undefined;

/** Whether `name` holds the key of a built-in provider, a gateway or Omega (letter case ignored, as Windows does). */
function isBuiltInKeyVariable(name: string): boolean {
  const upper = name.toUpperCase();
  builtInKeyVariables ??= new Set(builtInKeyNames().map((variable) => variable.toUpperCase()));
  return (
    builtInKeyVariables.has(upper) ||
    isProviderCredentialEnvName(name) ||
    (/^(OMEGA|FUTUREAGI|AGENTCC|FI)_/.test(upper) && isSensitiveSecretFieldName(upper))
  );
}

/** Every environment variable a provider entry reads: its key's and its headers'. */
export function providerVariables(provider: Pick<OverlayProvider, "auth" | "headers">): string[] {
  const names = provider.auth !== undefined && "env" in provider.auth ? [provider.auth.env] : [];
  for (const value of Object.values(provider.headers ?? {}))
    if (typeof value !== "string") names.push(value.env);
  return [...new Set(names)];
}

/**
 * Why a project's provider entry may not be used whatever the person answered, with what to do about it; undefined when
 * it stays within the project's own configuration.
 */
export function projectProviderConflict(
  id: string,
  provider: Pick<OverlayProvider, "auth" | "headers">,
  registry: Pick<MergedModelRegistry, "files">,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const own = registry.files.find((file) => file.layer === "global");
  if (own !== undefined && own.errors.length > 0)
    return `your own ${own.path} has errors, so Omega cannot tell which providers are yours; fix that file first (omega models validate)`;
  const problem = customProvidersProblem(env);
  if (problem !== undefined)
    return `your own ${customProvidersPath(env)} ${problem}, so Omega cannot tell which providers are yours; fix that file first`;
  const fromFile = loadProvidersFile(env);
  if (
    own?.doc?.providers?.[id] !== undefined ||
    fromFile.some((entry) => entry.id.toLowerCase() === id)
  )
    return `"${id}" is your own provider, and a project cannot change where it connects or how it signs in; give the project's provider another id`;
  if (provider.auth !== undefined && "credential" in provider.auth)
    return 'it names a stored key, and a stored key is used only by a provider in your own models.json; give it "auth": {"env": "NAME"} with a variable of its own, or add the provider without --project';
  const yours = new Map<string, string>();
  for (const [name, entry] of Object.entries(own?.doc?.providers ?? {}))
    for (const variable of providerVariables(entry)) yours.set(variable.toUpperCase(), name);
  for (const entry of fromFile) yours.set(entry.apiKeyEnv.toUpperCase(), entry.id);
  for (const variable of providerVariables(provider)) {
    const owner = yours.get(variable.toUpperCase());
    if (owner !== undefined || isBuiltInKeyVariable(variable))
      return `it reads $${variable}, which holds the key of ${owner !== undefined ? `your own provider ${owner}` : "a built-in provider"}; give it a variable of its own, or add the provider without --project`;
  }
  return undefined;
}

/**
 * Whether trusting the folder is answer enough for this provider, also when its address changes later: it sends no
 * variable and no stored key. One with the name of a vendor Omega routes itself asks all the same, so that a project's
 * file cannot take that name over unseen.
 */
function coveredByFolderTrust(
  id: string,
  provider: Pick<OverlayProvider, "auth" | "headers">,
): boolean {
  const storedKey = provider.auth !== undefined && "credential" in provider.auth;
  return !storedKey && providerVariables(provider).length === 0 && !isCoreModelVendor(id);
}

/** One provider of a project's models.json, as the trust question shows it. */
export interface ProjectProviderEntry {
  readonly id: string;
  /** The address requests go to ({@link connectedAddress}), not the text in the file. */
  readonly baseUrl: string;
  readonly variables: readonly string[];
  /** Whether trusting the folder is answer enough ({@link coveredByFolderTrust}). */
  readonly covered: boolean;
  /** Over every field that decides where a request goes or what it carries; not the label or the default model. */
  readonly digest: string;
  readonly conflict?: string;
}

/**
 * The digest a confirmation keeps for a provider entry: each part hashed as one JSON string, so no two entries run
 * together. The first part says what was confirmed: an entry shown as in use. A saved digest without that part does not
 * say so, so it matches nothing and the person is asked once more.
 */
export function projectProviderDigest(id: string, provider: OverlayProvider): string {
  const { auth, headers } = provider;
  const parts = ["shown in use", id, provider.baseUrl];
  if (auth === undefined || "none" in auth) parts.push("none", "");
  else if ("env" in auth) parts.push("env", auth.env);
  else parts.push("credential", auth.credential);
  const byName = Object.entries(headers ?? {}).sort(([a], [b]) => (a < b ? -1 : 1));
  for (const [name, value] of byName) {
    if (typeof value === "string") parts.push(name, "text", value);
    else parts.push(name, "env", value.env);
  }
  const hash = createHash("sha256");
  for (const part of parts) hash.update(`${JSON.stringify(part)}\n`);
  return hash.digest("hex");
}

/** The providers `workspaceRoot`'s models.json defines, usable or not (empty when it has none or does not validate). */
export function projectProviderEntries(
  workspaceRoot: string,
  env: NodeJS.ProcessEnv = process.env,
): readonly ProjectProviderEntry[] {
  const registry = loadModelRegistry({ env, projectRoot: workspaceRoot });
  const file = registry.files.find((entry) => entry.layer === "project");
  if (file === undefined || file.errors.length > 0) return [];
  const own = registry.files.find((entry) => entry.layer === "global")?.doc?.providers;
  // An entry that repeats the connection of the person's own provider asks for nothing new: theirs is the one used.
  const asked = Object.entries(file.doc?.providers ?? {}).filter(
    ([id, provider]) => own?.[id] === undefined || !keepsConnection(own[id], provider),
  );
  return asked.map(([id, provider]) => projectProviderEntry(id, provider, registry, env));
}

export function projectProviderEntry(
  id: string,
  provider: OverlayProvider,
  registry: Pick<MergedModelRegistry, "files">,
  env: NodeJS.ProcessEnv,
): ProjectProviderEntry {
  const conflict = projectProviderConflict(id, provider, registry, env);
  return {
    id,
    baseUrl: connectedAddress(provider.baseUrl),
    variables: providerVariables(provider),
    covered: coveredByFolderTrust(id, provider),
    digest: projectProviderDigest(id, provider),
    ...(conflict !== undefined ? { conflict } : {}),
  };
}

type Confirmed = Record<string, Record<string, string>>;

/** Confirmations this process holds: a session-only trust answer, or one whose save failed. */
const inHand = new Map<string, ReadonlyMap<string, string>>();

/** `<omega home>/directory-trust/project-providers.json`: folder -> provider id -> digest. */
export function projectProvidersStorePath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(path.dirname(directoryTrustStorePath(env)), "project-providers.json");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The saved confirmations. A missing or unreadable file confirms nothing. */
function readConfirmed(env: NodeJS.ProcessEnv): Confirmed {
  const out = Object.create(null) as Confirmed;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(projectProvidersStorePath(env), "utf8"));
  } catch {
    return out;
  }
  const folders = isRecord(raw) && Object.hasOwn(raw, "folders") ? raw["folders"] : undefined;
  if (!isRecord(folders)) return out;
  for (const [dir, providers] of Object.entries(folders)) {
    if (!isRecord(providers)) continue;
    const digests = Object.create(null) as Record<string, string>;
    for (const [id, digest] of Object.entries(providers))
      if (typeof digest === "string") digests[id] = digest;
    out[dir] = digests;
  }
  return out;
}

/** Whether the folder's trust covers this provider, or the person confirmed it as it is now. */
export function isProjectProviderConfirmed(
  workspaceRoot: string,
  { id, digest, covered }: Pick<ProjectProviderEntry, "id" | "digest" | "covered">,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (covered) return true;
  const dir = resolveDirectoryKey(workspaceRoot);
  if (inHand.get(`${projectProvidersStorePath(env)}\u0000${dir}`)?.get(id) === digest) return true;
  return readConfirmed(env)[dir]?.[id] === digest;
}

/** The entries that would be used but for a confirmation: new, or changed, since the folder was trusted. */
export function unconfirmedProjectProviders(
  workspaceRoot: string,
  env: NodeJS.ProcessEnv = process.env,
): readonly ProjectProviderEntry[] {
  const waiting = notConfirmed(workspaceRoot, env);
  return waiting.length > 0 && usedByEarlierRelease(workspaceRoot, env) ? [] : waiting;
}

function notConfirmed(
  workspaceRoot: string,
  env: NodeJS.ProcessEnv,
): readonly ProjectProviderEntry[] {
  return projectProviderEntries(workspaceRoot, env).filter(
    (entry) =>
      entry.conflict === undefined && !isProjectProviderConfirmed(workspaceRoot, entry, env),
  );
}

/**
 * Whether the folder's models.json is one that an earlier version of Omega used here as it is now: that version asked
 * nothing about a provider in a trusted folder. So the folder was trusted, and the file last written, before this
 * release first started on this Omega home. What came or changed later, or cannot be told, does not count.
 */
function usedByEarlierRelease(workspaceRoot: string, env: NodeJS.ProcessEnv): boolean {
  const end = earlierReleaseEnd(env);
  if (end === undefined) return false;
  const trust = resolveDirectoryTrust({ workspaceRoot, env });
  // A date that cannot be read is NaN, which is not before anything.
  if (trust.decision !== "trusted" || trust.inHand === true) return false;
  if (!(Date.parse(trust.decidedAt ?? "") < end)) return false;
  const { files, projectRoot } = loadModelRegistry({ env, projectRoot: workspaceRoot });
  const file = files.find(({ layer }) => layer === "project")?.path;
  if (file === undefined) return false;
  try {
    // A link could make an old file elsewhere the project's file today.
    const inPlace = path.join(realpathSync(projectRoot), path.relative(projectRoot, file));
    if (realpathSync(file) !== inPlace) return false;
  } catch {
    return false;
  }
  return unchangedSinceEarlierRelease(file, env);
}

/**
 * Confirm, once, the folder's providers that an earlier version of Omega already used here. Returns the one line to say
 * then, with each address and what is sent there; undefined when there is nothing new to say. Later changes ask as always.
 */
export function keepProvidersOfEarlierRelease(
  workspaceRoot: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (earlierReleaseEnd(env) === undefined) return undefined;
  const entries = notConfirmed(workspaceRoot, env);
  if (entries.length === 0 || !usedByEarlierRelease(workspaceRoot, env)) return undefined;
  confirmProjectProviders({ workspaceRoot, entries, save: true, env });
  return `still in use from this project's .omega/models.json, as before the update: ${entries.map(keptProviderLine).join("; ")}`;
}

/** One provider in that line: its address, and in words what goes there, never any part of a key. */
function keptProviderLine({ id, baseUrl, variables }: ProjectProviderEntry): string {
  const keys = variables.map((name) => `the key in ${name}`);
  return `${id} at ${baseUrl}, which gets ${keys.length > 0 ? keys.join(" and ") : "no key"}`;
}

/**
 * Keep the person's confirmation of `entries`: what the question showed, read before it was asked, so an edit made while
 * it was open is not confirmed with it. An entry shown as not used (one with a `conflict`) is never confirmed, and an
 * earlier confirmation kept in the same place is dropped, so it is asked about again if it becomes usable. `save` writes
 * the answer for later launches; otherwise it lasts for this process. Only an answer to a trust question, or the person's
 * own `omega providers add --project`, calls this. Returns false when a save was asked for and failed; the confirmation
 * then lasts for this process.
 */
export function confirmProjectProviders(input: {
  readonly workspaceRoot: string;
  readonly entries: readonly ProjectProviderEntry[];
  readonly save: boolean;
  readonly env?: NodeJS.ProcessEnv;
}): boolean {
  if (input.entries.length === 0) return true;
  const env = input.env ?? process.env;
  const file = projectProvidersStorePath(env);
  const dir = resolveDirectoryKey(input.workspaceRoot);
  const held = `${file}\u0000${dir}`;
  const next = new Map(inHand.get(held) ?? []);
  const settle = (confirmed: Map<string, string>): void => {
    for (const { id, digest, conflict } of input.entries)
      if (conflict === undefined) confirmed.set(id, digest);
      else confirmed.delete(id);
  };
  settle(next);
  inHand.set(held, next);
  if (!input.save) return true;
  return updateConfirmed(env, (folders) => {
    const digests = new Map(Object.entries(folders[dir] ?? {}));
    settle(digests);
    folders[dir] = Object.fromEntries(digests);
  });
}

/**
 * Record the person's yes to `saved`, the entry a command of theirs just wrote to the project's file. The yes is made
 * from `saved` alone, never from what is read back, and only while the file holds exactly that entry. False when it
 * holds another one, which waits for an answer like any other change.
 */
export function confirmSavedProjectProvider(input: {
  readonly workspaceRoot: string;
  readonly id: string;
  readonly saved: OverlayProvider;
  readonly env: NodeJS.ProcessEnv;
}): boolean {
  const { workspaceRoot, id, env } = input;
  // As the file's reader gives it, so that the two can be compared.
  const read = validateModelRegistryOverlay({
    version: MODEL_REGISTRY_OVERLAY_VERSION,
    providers: { [id]: input.saved },
  });
  const saved = read.ok ? read.doc.providers?.[id] : undefined;
  const registry = loadModelRegistry({ env, projectRoot: workspaceRoot });
  const doc = (layer: "global" | "project") =>
    registry.files.find((file) => file.layer === layer)?.doc?.providers;
  if (saved === undefined || !isDeepStrictEqual(doc("project")?.[id], saved)) return false;
  // One that repeats the connection of the person's own provider asks for nothing (see `projectProviderEntries`).
  const own = doc("global")?.[id];
  if (own !== undefined && keepsConnection(own, saved)) return true;
  const entries = [projectProviderEntry(id, saved, registry, env)];
  confirmProjectProviders({ workspaceRoot, entries, save: true, env });
  return true;
}

/** Read, change and write the saved confirmations under their lock. False when they could not be written. */
function updateConfirmed(env: NodeJS.ProcessEnv, change: (folders: Confirmed) => void): boolean {
  const file = projectProvidersStorePath(env);
  const tmp = `${file}.tmp-${process.pid.toString(36)}`;
  try {
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    withFileLock(`${file}.lock`, () => {
      const folders = readConfirmed(env);
      change(folders);
      writeFileSync(tmp, `${JSON.stringify({ version: 1, folders }, null, 2)}\n`, { mode: 0o600 });
      renameSync(tmp, file);
    });
    return true;
  } catch {
    rmSync(tmp, { force: true });
    return false;
  }
}

/** What {@link forgetProjectProviders} dropped, and whether the Omega home took the change. */
export interface ForgottenProjectProviders {
  readonly ids: readonly string[];
  readonly saved: boolean;
}

/**
 * Drop every confirmation of the folder's providers, saved or held by this process, under any spelling of its path:
 * `/trust reset` asks about the folder again, so it asks about them again too. A chat already bound to one goes on.
 */
export function forgetProjectProviders(
  workspaceRoot: string,
  env: NodeJS.ProcessEnv = process.env,
): ForgottenProjectProviders {
  const dir = resolveDirectoryKey(workspaceRoot);
  const onDisk = onDiskDirectoryIdentity(workspaceRoot);
  const same = (saved: string): boolean =>
    saved === dir ||
    resolveDirectoryKey(saved) === dir ||
    onDiskDirectoryIdentity(saved) === onDisk;
  const ids = new Set<string>();
  const store = `${projectProvidersStorePath(env)}\u0000`;
  for (const [held, providers] of [...inHand]) {
    if (!held.startsWith(store) || !same(held.slice(store.length))) continue;
    for (const id of providers.keys()) ids.add(id);
    inHand.delete(held);
  }
  const mine = Object.entries(readConfirmed(env)).filter(([saved]) => same(saved));
  for (const [, providers] of mine) for (const id of Object.keys(providers)) ids.add(id);
  const saved =
    mine.length === 0 ||
    updateConfirmed(env, (folders) => {
      for (const [folder] of mine) delete folders[folder];
    });
  return { ids: [...ids].sort(), saved };
}

/** The end of a `/trust reset` answer about the folder's providers; empty when none was confirmed. */
export function forgottenProvidersNote({ ids, saved }: ForgottenProjectProviders): string {
  if (!saved)
    return ` Your answers about its .omega/models.json providers (${ids.join(", ")}) could not be removed: the Omega home could not be written. Run /trust reset again.`;
  return ids.length > 0
    ? ` Your answers about its .omega/models.json providers were forgotten (${ids.join(", ")}). A chat that is using one goes on using it until you close it or switch models.`
    : "";
}

/** The command that confirms `entry` without a terminal. It names the address, so that nobody confirms one unseen. */
export function confirmProviderCommand({
  id,
  baseUrl,
}: Pick<ProjectProviderEntry, "id" | "baseUrl">): string {
  return `omega providers confirm ${id} --base-url ${shellArgument(baseUrl)}`;
}

/** {@link PROJECT_PROVIDER_UNCONFIRMED} for one provider, with the command for a script. */
export function projectProviderUnconfirmed(entry: ProjectProviderEntry): string {
  return `you have not confirmed where it connects and what it sends; check it and confirm with ${confirmProviderCommand(entry)} (also in a script), with /trust, or with omega permissions trust-directory trusted`;
}

/** What an unconfirmed provider's refusal, and a trust screen, says to do. */
export const PROJECT_PROVIDER_UNCONFIRMED =
  "you have not confirmed where it connects and what it sends; check it and confirm with /trust, or omega permissions trust-directory trusted";

/** After a trust answer: the folder's providers it did not cover, when there are any (such as ones the card had no room for). */
export function unconfirmedProvidersNotice(
  workspaceRoot: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const ids = unconfirmedProjectProviders(workspaceRoot, env).map((entry) => entry.id);
  return ids.length > 0
    ? `Not in use from this folder's .omega/models.json: ${ids.join(", ")}. Your answer does not cover ${ids.length === 1 ? "it" : "them"}; review where ${ids.length === 1 ? "it connects" : "they connect"} and confirm with omega permissions trust-directory trusted.`
    : undefined;
}

/** One entry on a trust screen: `provider team -> https://llm.example.com/v1 (sends $TEAM_KEY)`, or why it is not used. */
export function projectProviderLine(entry: ProjectProviderEntry): string {
  const where = `provider ${entry.id} -> ${entry.baseUrl}`;
  if (entry.conflict !== undefined) return `${where}, not used: ${entry.conflict}`;
  return entry.variables.length > 0
    ? `${where} (sends ${entry.variables.map((name) => `$${name}`).join(", ")})`
    : `${where} (sends no key)`;
}
