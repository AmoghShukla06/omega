import { createHmac, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isIP } from "node:net";
import { assertDistinctProfileTokenFiles } from "../profile-token-file.js";
import {
  connectBaseHomeDir,
  DEFAULT_PROFILE_NAME,
  OMEGA_PROFILE_ENV,
  OmegaConnectStore,
  profileHomeDir,
  profileSlug,
  validateOmegaProfileEnv,
} from "../connect/store.js";

/**
 * W3-14 Profiles-as-tenants — named profiles carrying an ISOLATED credential scope, spend budget, and
 * memory namespace. One concern: the durable registry + scoped-namespace resolution that MAKES the
 * isolation real, plus a signed, structured export. Two enforced layers (both tested):
 *   1. Structural — each profile's whole namespace (credentials, keys, config, `brain/`, sessions)
 *      lives under `<base>/profiles/<slug>/`; `profileConnectStore` roots a store THERE, so profile B
 *      reads a different `connect.json` than A and can never resolve A's key. `$OMEGA_PROFILE` scopes
 *      the ambient home the same way (see `connect/store.ts`).
 *   2. RBAC — a fail-closed operator/tenant gate (`assertProfileAccess`, P-3 posture): a tenant may
 *      only touch its own namespace; only an operator may cross-read (e.g. export another profile).
 * The registry + machine-local signing key live at the BASE home (never inside a profile), so they are
 * reachable from any profile and a repo-shipped file can never self-sign.
 */

export const PROFILES_PROTOCOL = "omega-profiles/v1";
const GENESIS_HASH = "genesis";
const KEY_HEX_PATTERN = /^[0-9a-f]{64}$/i;

/** Reusing the P-3 control-plane vocabulary: an `operator` may cross-read; a `tenant` is isolated. */
export type ProfileRole = "operator" | "tenant";

export interface ProfileBudget {
  /** Per-profile token cap layered UNDER the config budget (the tighter of the two wins). */
  readonly tokenBudget?: number;
  /** Per-profile USD spend cap, layered the same way. */
  readonly costBudgetUsd?: number;
}

/** Connection metadata only. Bearer files are stored as paths, never copied credentials. */
export interface ProfileConnection {
  readonly studioServer?: string;
  readonly controlPlane?: string;
  /** Studio bearer for datasets, experiment and evaluators. */
  readonly tokenFile?: string;
  /** Deploy management bearer for the profile's control plane. */
  readonly controlPlaneTokenFile?: string;
}

export interface ProfileRecord {
  readonly name: string;
  /** Optional display label (raw); `name` stays the canonical slug used for paths. */
  readonly label?: string;
  readonly role: ProfileRole;
  readonly createdAt: string;
  readonly budget?: ProfileBudget;
  readonly connection?: ProfileConnection;
}

export interface ProfileRegistry {
  readonly protocol: typeof PROFILES_PROTOCOL;
  /** The active tenant (persisted by `use`); `$OMEGA_PROFILE` overrides it at resolution time. */
  readonly activeName: string;
  /** Named tenants. `default` is implicit (the base home) and never stored here. */
  readonly profiles: readonly ProfileRecord[];
  /** A prior registry that failed to parse and was moved aside by the last save. */
  readonly quarantined?: readonly { readonly file: string; readonly at: string }[];
}

/** Absolute path of the registry (always at the BASE home, never inside a profile). */
export function profilesRegistryPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(connectBaseHomeDir(env), "profiles.json");
}

/** Absolute path of the machine-local HMAC key that signs exports (0600, base home). */
export function profilesKeyPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(connectBaseHomeDir(env), "profiles.key");
}

/** The default (root-tenant) record — synthesized, not stored. It is the only `operator` by default. */
export function defaultProfileRecord(): ProfileRecord {
  return { name: DEFAULT_PROFILE_NAME, role: "operator", createdAt: "" };
}

function emptyRegistry(): ProfileRegistry {
  return { protocol: PROFILES_PROTOCOL, activeName: DEFAULT_PROFILE_NAME, profiles: [] };
}

/** Load + validate the registry. Missing ⇒ empty. Corrupt/invalid ⇒ empty (a save then quarantines it). */
export function loadProfileRegistry(env: NodeJS.ProcessEnv = process.env): ProfileRegistry {
  const file = profilesRegistryPath(env);
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return emptyRegistry();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return emptyRegistry();
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return emptyRegistry();
  }
  const storedProfiles = ownField(parsed, "profiles"), storedActive = ownField(parsed, "activeName");
  const profiles = Array.isArray(storedProfiles)
    ? storedProfiles.filter(isProfileRecordShape).map(withValidatedConnection)
    : [];
  const activeName =
    typeof storedActive === "string" && profileSlug(storedActive) !== undefined
      ? storedActive.trim().toLowerCase()
      : DEFAULT_PROFILE_NAME;
  return { protocol: PROFILES_PROTOCOL, activeName, profiles };
}

function isProfileRecordShape(value: unknown): value is ProfileRecord {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const name = ownField(value, "name"), role = ownField(value, "role");
  return typeof name === "string" && profileSlug(name) !== undefined &&
    (role === "operator" || role === "tenant") && typeof ownField(value, "createdAt") === "string";
}

// Keep invalid on-disk metadata out of the usable connection, but round-trip it on
// unrelated writes. Only an explicit connection replacement may discard it.
const invalidStoredConnections = new WeakMap<ProfileRecord, unknown>();

export function profileBundleCredentialPaths(env: NodeJS.ProcessEnv): string[] {
  const profile = getProfile(env);
  if (profile === undefined) return [];
  if (invalidStoredConnections.has(profile)) throw new Error("Invalid stored profile connection.");
  const connection = Object.hasOwn(profile, "connection") ? ownField(profile, "connection") : undefined;
  if (connection === undefined) return [];
  return (["tokenFile", "controlPlaneTokenFile"] as const).flatMap((key) => {
    const file = Object.hasOwn(connection, key) ? ownField(connection, key) : undefined;
    return typeof file === "string" ? [file] : [];
  });
}

function withValidatedConnection(record: ProfileRecord): ProfileRecord {
  const clean = { ...record };
  delete clean.connection;
  const stored = Object.hasOwn(record, "connection") ? ownField(record, "connection") : undefined;
  try {
    const connection = normalizeConnection(stored);
    return connection === undefined ? clean : { ...clean, connection };
  } catch {
    // Bad optional metadata invalidates the whole connection (never a partial salvage) but must not
    // erase a tenant's identity, budget or namespace; deploy packaging fails closed on it.
    invalidStoredConnections.set(clean, stored);
    return clean;
  }
}

/** The active profile name: `$OMEGA_PROFILE` (validated strictly) overrides the persisted pointer. */
export function resolveActiveProfileName(env: NodeJS.ProcessEnv = process.env): string {
  const override = validateOmegaProfileEnv(env);
  if (override !== undefined) {
    return override;
  }
  return loadProfileRegistry(env).activeName;
}

/** The record for `name` (the synthesized default when unknown-but-`default`, else the stored one). */
export function getProfile(env: NodeJS.ProcessEnv = process.env, name?: string): ProfileRecord | undefined {
  const target = (name ?? resolveActiveProfileName(env)).toLowerCase();
  if (target === DEFAULT_PROFILE_NAME) {
    return defaultProfileRecord();
  }
  return loadProfileRegistry(env).profiles.find((profile) => profile.name === target);
}

/** The profile's isolated home directory (the tenant namespace root). */
export function profileHome(env: NodeJS.ProcessEnv = process.env, name?: string): string {
  return profileHomeDir(connectBaseHomeDir(env), name ?? resolveActiveProfileName(env));
}

/** The profile's isolated memory namespace (`<home>/brain`) — matches the society brain-dir default. */
export function profileMemoryNamespace(env: NodeJS.ProcessEnv = process.env, name?: string): string {
  return path.join(profileHome(env, name), "brain");
}

/**
 * A credential store rooted in the profile's namespace — the primitive that scopes credential
 * resolution by profile. Constructing one for an arbitrary `name` is what lets the isolation test
 * prove "profile B cannot resolve profile A's key".
 */
export function profileConnectStore(env: NodeJS.ProcessEnv = process.env, name?: string): OmegaConnectStore {
  return new OmegaConnectStore({ dir: profileHome(env, name) });
}

export interface CreateProfileInput {
  readonly name: string;
  readonly label?: string;
  readonly role?: ProfileRole;
  readonly budget?: ProfileBudget;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: () => Date;
}

/** Create a named tenant. Throws on an invalid name, the reserved `default`, or a duplicate. */
export function createProfile(input: CreateProfileInput): ProfileRecord {
  const env = input.env ?? process.env;
  const slug = profileSlug(input.name);
  if (slug === undefined) {
    throw new Error(`invalid profile name "${input.name}" — use lower-case letters, digits, "-", "_" (no "/" or ".").`);
  }
  if (slug === DEFAULT_PROFILE_NAME) {
    throw new Error(`"${DEFAULT_PROFILE_NAME}" is the reserved root profile and always exists.`);
  }
  const registry = loadProfileRegistry(env);
  if (registry.profiles.some((profile) => profile.name === slug)) {
    throw new Error(`profile "${slug}" already exists.`);
  }
  const budget = normalizeBudget(input.budget);
  const record: ProfileRecord = {
    name: slug,
    ...(input.label !== undefined && input.label.trim().length > 0 ? { label: input.label.trim().slice(0, 120) } : {}),
    role: input.role ?? "tenant",
    createdAt: (input.now ?? (() => new Date()))().toISOString(),
    ...(budget !== undefined ? { budget } : {}),
  };
  // Provision the isolated namespace up front (0700), so its credentials never leak into the base home.
  mkdirSync(profileHomeDir(connectBaseHomeDir(env), slug), { recursive: true, mode: 0o700 });
  saveProfileRegistry(env, { ...registry, profiles: [...registry.profiles, record] });
  return record;
}

/** Persist the active tenant. `$OMEGA_PROFILE` still overrides this at resolution time. */
export function setActiveProfile(env: NodeJS.ProcessEnv, name: string): ProfileRegistry {
  const slug = profileSlug(name);
  if (slug === undefined) {
    throw new Error(`invalid profile name "${name}".`);
  }
  const registry = loadProfileRegistry(env);
  if (slug !== DEFAULT_PROFILE_NAME && !registry.profiles.some((profile) => profile.name === slug)) {
    throw new Error(`profile "${slug}" does not exist — create it with \`/profiles new ${slug}\`.`);
  }
  const next = { ...registry, activeName: slug };
  saveProfileRegistry(env, next);
  return next;
}

/** Set or clear a profile's budget. Sessions must pass their captured requester. */
export function setProfileBudget(
  env: NodeJS.ProcessEnv, name: string, budget: ProfileBudget,
  requester: ProfileRequester = captureProfileRequester(env)
): ProfileRecord {
  const slug = profileTarget(requester, name);
  const registry = loadProfileRegistry(env);
  const record = slug !== undefined ? registry.profiles.find((profile) => profile.name === slug) : undefined;
  if (record === undefined) {
    throw new Error(`profile "${name}" does not exist.`);
  }
  const normalized = normalizeBudget(budget);
  const next: ProfileRecord = normalized !== undefined ? { ...record, budget: normalized } : omitBudget(record);
  if (invalidStoredConnections.has(record)) invalidStoredConnections.set(next, invalidStoredConnections.get(record));
  saveProfileRegistry(env, {
    ...registry,
    profiles: registry.profiles.map((profile) => (profile.name === slug ? next : profile)),
  });
  return next;
}

export type ProfileRequester = Pick<ProfileRecord, "name" | "role">;

/** Capture once per session: changing the saved pointer must not change its authority. */
export function captureProfileRequester(env: NodeJS.ProcessEnv = process.env): ProfileRequester {
  const name = resolveActiveProfileName(env);
  const record = getProfile(env, name);
  return Object.freeze({ name, role: record === undefined ? "tenant" : record.role });
}

/** Replace (or clear) a connection. Sessions must pass their captured requester. */
export function setProfileConnection(
  env: NodeJS.ProcessEnv, name: string, connection: ProfileConnection | undefined,
  requester: ProfileRequester = captureProfileRequester(env)
): ProfileRecord {
  const target = profileTarget(requester, name);
  const registry = loadProfileRegistry(env);
  const record = registry.profiles.find((profile) => profile.name === target);
  if (record === undefined || target === DEFAULT_PROFILE_NAME) {
    throw new Error("connection settings require an existing named profile; use /profiles new <name> first.");
  }
  const normalized = normalizeConnection(connection);
  if (normalized !== undefined && Object.hasOwn(normalized, "tokenFile") && Object.hasOwn(normalized, "controlPlaneTokenFile")) {
    const studio = ownField(normalized, "tokenFile"), management = ownField(normalized, "controlPlaneTokenFile");
    if (studio !== undefined && management !== undefined) assertDistinctProfileTokenFiles(studio, management);
  }
  const next = { ...record };
  delete next.connection;
  if (normalized !== undefined) next.connection = normalized;
  saveProfileRegistry(env, {
    ...registry,
    profiles: registry.profiles.map((profile) => profile.name === target ? next : profile),
  });
  return next;
}

/** Resolve this requester or an authorized target. Sessions must pass their captured requester. */
export function profileConnection(
  env: NodeJS.ProcessEnv = process.env, name?: string,
  requester: ProfileRequester = captureProfileRequester(env)
): ProfileConnection | undefined {
  const target = profileTarget(requester, name ?? requester.name);
  const record = getProfile(env, target);
  if (record === undefined) throw new Error("profile does not exist.");
  return normalizeConnection(ownField(record, "connection"));
}

function profileTarget(requester: ProfileRequester, name: string): string {
  const target = profileSlug(name);
  if (target === undefined) throw new Error("invalid profile name.");
  assertProfileAccess({ requester, target });
  return target;
}

function normalizeConnection(value: unknown): ProfileConnection | undefined {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid connection settings.");
  const fields = ["studioServer", "controlPlane", "tokenFile", "controlPlaneTokenFile"] as const;
  if (Object.keys(value).some((key) => !(fields as readonly string[]).includes(key))) throw new Error("unknown connection field.");
  const out: Partial<Record<keyof ProfileConnection, string>> = Object.create(null);
  for (const field of fields) {
    if (!Object.hasOwn(value, field)) continue;
    const setting = ownField(value, field);
    if (setting === undefined) continue;
    if (typeof setting !== "string" || setting.length === 0 || regExpTest(/[\p{C}\p{Zl}\p{Zp}]/u, setting)) {
      throw new Error("connection values must be nonempty printable strings.");
    }
    if (field === "tokenFile" || field === "controlPlaneTokenFile") {
      if (!path.isAbsolute(setting)) throw new Error(`${field} must be an absolute path (contents are never read).`);
    } else {
      let url: URL;
      try { url = new URL(setting); } catch { throw new Error("invalid connection URL."); }
      const loopback = url.hostname === "localhost" || url.hostname === "[::1]" || (isIP(url.hostname) === 4 && url.hostname.startsWith("127."));
      if (!regExpTest(/^https?:\/\//iu, setting) || regExpTest(/[\s\\?#]/u, setting) ||
          regExpTest(/^https?:\/\/[^/?#]*@/iu, setting) || url.username || url.password ||
          (url.protocol !== "https:" && !(url.protocol === "http:" && loopback))) {
        throw new Error("connection URL must use HTTPS or loopback HTTP, without credentials, query or fragment.");
      }
    }
    out[field] = setting;
  }
  return Object.keys(out).length === 0 ? undefined : out;
}

function omitBudget(record: ProfileRecord): ProfileRecord {
  const { budget: _budget, ...rest } = record;
  return rest;
}

function normalizeBudget(budget: ProfileBudget | undefined): ProfileBudget | undefined {
  if (budget === undefined) {
    return undefined;
  }
  const out: { tokenBudget?: number; costBudgetUsd?: number } = {};
  if (typeof budget.tokenBudget === "number" && Number.isFinite(budget.tokenBudget) && budget.tokenBudget > 0) {
    out.tokenBudget = Math.floor(budget.tokenBudget);
  }
  if (typeof budget.costBudgetUsd === "number" && Number.isFinite(budget.costBudgetUsd) && budget.costBudgetUsd > 0) {
    out.costBudgetUsd = budget.costBudgetUsd;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Thrown by {@link assertProfileAccess} when a tenant reaches across into another profile. */
export class ProfileAccessDeniedError extends Error {
  constructor(requester: string, target: string) {
    super(`profile "${requester}" is a tenant and may not read profile "${target}"'s namespace (operator role required).`);
    this.name = "ProfileAccessDeniedError";
  }
}

/**
 * Fail-closed RBAC gate: same-profile access is always allowed; cross-profile access requires an
 * `operator` requester. Reuses the P-3 operator/tenant posture so isolation is ENFORCED, not merely
 * structural.
 */
export function assertProfileAccess(input: {
  readonly requester: ProfileRequester;
  readonly target: string;
}): void {
  const target = input.target.toLowerCase();
  if (input.requester.name === target) {
    return;
  }
  if (input.requester.role === "operator") {
    return;
  }
  throw new ProfileAccessDeniedError(input.requester.name, target);
}

export interface ProfileExportManifest {
  readonly protocol: typeof PROFILES_PROTOCOL;
  readonly name: string;
  readonly label?: string;
  readonly role: ProfileRole;
  readonly createdAt: string;
  readonly budget?: ProfileBudget;
  /** Namespace root, RELATIVE to the base home (portable; no absolute machine paths leak). */
  readonly memoryNamespace: string;
  /** structured inventory: which vendors have a credential, and how each authenticates (no values). */
  readonly credentials: readonly { readonly vendor: string; readonly authMode: string }[];
  readonly exportedAt: string;
}

export interface SignedProfileExport {
  readonly manifest: ProfileExportManifest;
  readonly algorithm: "HMAC-SHA256";
  readonly signature: string;
}

/** Canonical JSON for signing (stable key order) — the exact bytes the HMAC covers. */
function canonicalManifest(manifest: ProfileExportManifest): string {
  return JSON.stringify([
    manifest.protocol,
    manifest.name,
    manifest.label ?? "",
    manifest.role,
    manifest.createdAt,
    manifest.budget?.tokenBudget ?? 0,
    manifest.budget?.costBudgetUsd ?? 0,
    manifest.memoryNamespace,
    manifest.credentials.map((c) => `${c.vendor}:${c.authMode}`),
    manifest.exportedAt,
  ]);
}

/**
 * Build a SIGNED, structured export of `name`. Enforces the RBAC gate against `requester` first
 * (exporting another profile requires operator). The credential INVENTORY (vendor + authMode, never
 * values) is supplied by the caller, read from the profile's scoped store.
 */
export function exportProfile(input: {
  readonly env?: NodeJS.ProcessEnv;
  readonly name: string;
  readonly requester: ProfileRequester;
  readonly credentials: readonly { readonly vendor: string; readonly authMode: string }[];
  readonly now?: () => Date;
}): SignedProfileExport {
  const env = input.env ?? process.env;
  const target = input.name.toLowerCase();
  assertProfileAccess({ requester: input.requester, target });
  const record = getProfile(env, target);
  if (record === undefined) {
    throw new Error(`profile "${input.name}" does not exist.`);
  }
  const home = profileHome(env, record.name);
  const manifest: ProfileExportManifest = {
    protocol: PROFILES_PROTOCOL,
    name: record.name,
    ...(record.label !== undefined ? { label: record.label } : {}),
    role: record.role,
    createdAt: record.createdAt,
    ...(record.budget !== undefined ? { budget: record.budget } : {}),
    memoryNamespace: path.join(path.relative(connectBaseHomeDir(env), home) || ".", "brain"),
    credentials: input.credentials.map((c) => ({ vendor: c.vendor, authMode: c.authMode })),
    exportedAt: (input.now ?? (() => new Date()))().toISOString(),
  };
  const key = loadOrCreateProfilesKey(env);
  return {
    manifest,
    algorithm: "HMAC-SHA256",
    signature: createHmac("sha256", key).update(canonicalManifest(manifest)).digest("hex"),
  };
}

/** True when `signed` re-computes to its signature under THIS machine's key (a forged export fails). */
export function verifyProfileExport(signed: SignedProfileExport, env: NodeJS.ProcessEnv = process.env): boolean {
  const key = readProfilesKey(env);
  if (key === undefined) {
    return false;
  }
  const expected = createHmac("sha256", key).update(canonicalManifest(signed.manifest)).digest("hex");
  return signed.algorithm === "HMAC-SHA256" && expected === signed.signature;
}

function readProfilesKey(env: NodeJS.ProcessEnv): Buffer | undefined {
  let raw: string;
  try {
    raw = readFileSync(profilesKeyPath(env), "utf8").trim();
  } catch {
    return undefined;
  }
  return regExpTest(KEY_HEX_PATTERN, raw) ? Buffer.from(raw, "hex") : undefined;
}

function loadOrCreateProfilesKey(env: NodeJS.ProcessEnv): Buffer {
  const existing = readProfilesKey(env);
  if (existing !== undefined) {
    return existing;
  }
  const key = randomBytes(32);
  const file = profilesKeyPath(env);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileAtomic(file, `${key.toString("hex")}\n`);
  return key;
}

/** Persist the registry atomically (0600 tmp + rename). A pre-existing corrupt file is quarantined. */
function saveProfileRegistry(env: NodeJS.ProcessEnv, registry: ProfileRegistry): void {
  const file = profilesRegistryPath(env);
  const notices = [...(registry.quarantined ?? [])];
  if (existsSync(file) && registryFileIsCorrupt(file)) {
    const at = new Date();
    const moved = quarantineFile(file, at);
    if (moved !== undefined) {
      notices.push({ file: moved, at: at.toISOString() });
    }
  }
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileAtomic(
    file,
    `${JSON.stringify(
      {
        protocol: PROFILES_PROTOCOL,
        activeName: registry.activeName,
        ...(notices.length > 0 ? { quarantined: notices } : {}),
        profiles: registry.profiles.map((profile) => invalidStoredConnections.has(profile)
          ? { ...profile, connection: invalidStoredConnections.get(profile) } : profile),
      },
      null,
      2
    )}\n`
  );
}

function registryFileIsCorrupt(file: string): boolean {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    return parsed === null || typeof parsed !== "object" || Array.isArray(parsed);
  } catch {
    return true;
  }
}

function quarantineFile(file: string, at: Date): string | undefined {
  const stamp = regExpReplace(at.toISOString(), /[:.]/g, "-");
  let target = `${file}.corrupt-${stamp}`;
  let attempt = 1;
  while (existsSync(target)) {
    target = `${file}.corrupt-${stamp}-${attempt}`;
    attempt += 1;
  }
  try {
    renameSync(file, target);
    return path.basename(target);
  } catch {
    return undefined;
  }
}

/** 0600 tmp-file + rename so a crash mid-write can never leave a truncated store/key behind. */
function writeFileAtomic(file: string, content: string): void {
  const tmp = `${file}.tmp-${process.pid.toString(36)}`;
  writeFileSync(tmp, content, { mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    // best-effort: the write itself succeeded
  }
  renameSync(tmp, file);
}
// P-POLL B2 close-out (R57-1): the key check above calls the RegExp method own-fields.ts captured at load.
import { ownField, regExpReplace, regExpTest } from "../own-fields.js";
