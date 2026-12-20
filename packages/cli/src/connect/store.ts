import { constants, lstatSync, readFileSync } from "node:fs";
import { chmod, lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { RedactedSecret } from "./redacted-secret.js";

/**
 * A model vendor Connect can authenticate against. `anthropic` + `openai` are first-class (native
 * providers, and the only two with subscription OAuth); the rest are OpenAI-compatible vendors served
 * through the chat-completions provider (the "common backbone" for all-model support). Most are
 * API-key cloud endpoints; `ollama`/`lmstudio` are keyless LOCAL servers (see `VendorProfile.keyless`).
 */
export type ConnectVendor =
  | "anthropic"
  | "openai"
  | "openai-chatgpt"
  | "google"
  | "groq"
  | "openrouter"
  | "poe"
  | "xai"
  | "deepseek"
  | "mistral"
  | "qwen"
  | "moonshot"
  | "zai"
  | "nvidia"
  | "together"
  | "fireworks"
  | "cerebras"
  | "perplexity"
  | "ollama"
  | "lmstudio"
  | "huggingface"
  | "baseten"
  | "nebius"
  | "upstage"
  | "ai21"
  | "siliconflow"
  | "sarvam"
  | "deepinfra"
  | "sambanova"
  | "aimlapi"
  | "clova"
  | "featherless"
  | "telnyx"
  | "apertis"
  | "doubleword"
  | "github-copilot" | "opencode"
  | "vertex" | "azure" | "gitlab" | "snowflake-cortex" | "digitalocean";

const CONNECT_VENDOR_IDS = [
  "anthropic",
  "openai",
  "openai-chatgpt",
  "google",
  "groq",
  "openrouter",
  "poe",
  "xai",
  "deepseek",
  "mistral",
  "qwen",
  "moonshot",
  "zai",
  "nvidia",
  "together",
  "fireworks",
  "cerebras",
  "perplexity",
  "ollama",
  "lmstudio",
  "huggingface",
  "baseten",
  "nebius",
  "upstage",
  "ai21",
  "siliconflow",
  "sarvam",
  "deepinfra",
  "sambanova",
  "aimlapi",
  "clova",
  "featherless",
  "telnyx",
  "apertis",
  "doubleword",
  "github-copilot", "opencode",
  "vertex", "azure", "gitlab", "snowflake-cortex", "digitalocean"
] as const satisfies readonly ConnectVendor[];

/** How a stored credential authenticates: a sanctioned API key, or a subscription OAuth token. */
export type ConnectAuthMode = "apiKey" | "oauth";

/**
 * A persisted credential record. Secret material is stored as a raw string on disk (the file itself
 * is the protection boundary: 0600, in a 0700 dir, outside any git repo), but is ALWAYS surfaced as a
 * {@link RedactedSecret} in memory so it cannot leak through logs/JSON/inspect. OAuth records carry a
 * refresh token + absolute expiry so the token provider can rotate proactively.
 */
export interface ConnectCredential {
  readonly vendor: ConnectVendor;
  readonly authMode: ConnectAuthMode;
  /** The API key (apiKey mode) or OAuth access token (oauth mode). */
  readonly secret: RedactedSecret;
  /** OAuth refresh token (oauth mode only). */
  readonly refreshToken?: RedactedSecret;
  /** Absolute expiry (ms epoch) for an OAuth access token, when known. */
  readonly expiresAt?: number;
  /** Provenance: "login" (Connect ran the OAuth flow), "reuse" (read a foreign CLI store), or "manual". */
  readonly source?: "login" | "reuse" | "manual";
  /** Free-form non-secret metadata (e.g. subscriptionType, scopes) for `auth status`. */
  readonly meta?: Record<string, string>;
}

/** The on-disk Connect config. `tosAcknowledged` / `tosAcknowledgedVendors` gate subscription/OAuth paths. */
export interface ConnectConfig {
  readonly version: 1;
  /** True only after the user explicitly accepted a subscription/OAuth terms notice. */
  readonly tosAcknowledged: boolean;
  /** When a subscription/OAuth terms notice was last acknowledged (ISO), for the audit trail. */
  readonly tosAcknowledgedAt?: string;
  /** Per-vendor terms acknowledgment timestamps (ISO), so accepting one vendor never silently accepts another. */
  readonly tosAcknowledgedVendors?: Partial<Record<ConnectVendor, string>>;
  /** Per-vendor credentials. */
  readonly credentials: Partial<Record<ConnectVendor, ConnectCredential>>;
  /** Secret plugin settings. Values are wrapped in memory and only revealed while writing the store. */
  readonly pluginSecrets?: Readonly<Record<string, Readonly<Record<string, RedactedSecret>>>>;
}

const STORE_FILE = "connect.json";
const STORE_DIR = ".omega";
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const LOCK_FILE = "connect.lock";
const LOCK_RETRY_MS = 10;
const LOCK_RETRY_COUNT = 500;

/**
 * The stable OAuth identity used to guard a refresh write. These values are redacted in memory and
 * the comparison result is a boolean, so callers never need to serialize a raw token to coordinate.
 */
export interface OAuthCredentialBinding {
  readonly accessToken: RedactedSecret;
  readonly refreshToken?: RedactedSecret;
  readonly accountId?: string;
}

/**
 * W3-14 — the env var that scopes the WHOLE Omega home under a named profile (a tenant namespace).
 * When set to a valid non-`default` profile name, everything that resolves under {@link connectHomeDir}
 * — credentials, keys, config, memory (`brain/`), sessions, MCP secrets — moves into that profile's
 * subtree, so two profiles are structurally isolated. Unset (the default, always) ⇒ byte-identical
 * legacy behavior.
 */
export const OMEGA_PROFILE_ENV = "OMEGA_PROFILE";

/** The implicit root tenant; its namespace IS the base home (so legacy installs need no migration). */
export const DEFAULT_PROFILE_NAME = "default";

/** A profile name is a safe single path segment: lower-kebab/underscore, no `/`, `.`, or traversal. */
const PROFILE_SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** Canonical slug for a profile name, or `undefined` if it is not a safe path segment. */
export function profileSlug(name: string): string | undefined {
  const slug = name.trim().toLowerCase();
  return PROFILE_SLUG_PATTERN.test(slug) ? slug : undefined;
}

/**
 * Resolve the machine-global Connect BASE home (`~/.omega`, or `$OMEGA_HOME` when set), IGNORING any
 * active profile. The profile registry + machine-local keys live here so they are reachable from
 * inside any profile.
 */
export function connectBaseHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.OMEGA_HOME?.trim();
  if (override) {
    return path.resolve(override);
  }
  return path.join(homedir(), STORE_DIR);
}

/**
 * The scoped home for a profile: the base home for `default` (or an unsafe name — fail-safe, never a
 * traversal), else `<base>/profiles/<slug>`. Pure; both {@link connectHomeDir} and the profile
 * registry derive scoped paths through it so they always agree.
 */
export function profileHomeDir(base: string, name: string): string {
  const slug = profileSlug(name);
  if (slug === undefined || slug === DEFAULT_PROFILE_NAME) {
    return base;
  }
  return path.join(base, "profiles", slug);
}

/**
 * Resolve the machine-global Connect home, SCOPED to the active profile named by `$OMEGA_PROFILE`.
 * With no active profile this is exactly {@link connectBaseHomeDir} (unchanged legacy behavior); with
 * one, it is that profile's isolated subtree.
 */
export function connectHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  const base = connectBaseHomeDir(env);
  const active = env[OMEGA_PROFILE_ENV]?.trim();
  return active ? profileHomeDir(base, active) : base;
}

/** Absolute path to `connect.json` under the Connect home. */
export function connectStorePath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(connectHomeDir(env), STORE_FILE);
}

/**
 * Reads/writes the machine-global Connect credential store with fail-closed permission discipline:
 * the directory is created 0700 and the file 0600; loading REFUSES any secret file whose mode is
 * group/other-accessible (`mode & 0o077`), with a chmod remediation message rather than silently
 * trusting a world-readable token. Writes are atomic (temp + rename). Secrets are wrapped in
 * {@link RedactedSecret} the moment they leave disk.
 */
export class OmegaConnectStore {
  readonly dir: string;
  readonly file: string;
  private readonly lockFile: string;

  constructor(options: { env?: NodeJS.ProcessEnv; dir?: string } = {}) {
    this.dir = options.dir ?? connectHomeDir(options.env);
    this.file = path.join(this.dir, STORE_FILE);
    this.lockFile = path.join(this.dir, LOCK_FILE);
  }

  /** Load the config, or an empty one if the file does not exist. Throws on symlinks, non-regular files, or loose permissions. */
  async load(): Promise<ConnectConfig> {
    let raw: string;
    try {
      raw = await this.readStoreText();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return emptyConfig();
      }
      throw error;
    }
    return parseConfig(raw);
  }

  /** Persist the config atomically (temp file 0600 → rename) inside a 0700 dir. */
  async save(config: ConnectConfig): Promise<void> {
    await this.withLock(async () => {
      await this.saveUnlocked(config);
    });
  }

  /** Upsert; with expected, compare the vendor and consent state under the write lock, returning current state on mismatch. */
  async setCredential(credential: ConnectCredential, expected?: ConnectConfig): Promise<ConnectConfig> {
    return await this.withLock(async () => {
      const config = await this.load(); if (expected !== undefined && !credentialStateMatches(config, expected, credential.vendor)) return config;
      const next: ConnectConfig = {
        ...config,
        credentials: { ...config.credentials, [credential.vendor]: credential }
      };
      await this.saveUnlocked(next);
      return next;
    });
  }

  /**
   * Atomically replace an OAuth credential only when the persisted account and token generation
   * still match the caller's refresh input. A false result means a login/logout/other rotation won.
   */
  async compareAndSetOAuthCredential(
    vendor: ConnectVendor,
    expected: OAuthCredentialBinding,
    replacement: ConnectCredential | ((current: ConnectCredential) => ConnectCredential)
  ): Promise<boolean> {
    return await this.withLock(async () => {
      const config = await this.load();
      const current = config.credentials[vendor];
      if (current === undefined || !oauthBindingMatches(current, expected)) return false;
      const next: ConnectConfig = {
        ...config,
        credentials: {
          ...config.credentials,
          [vendor]: typeof replacement === "function" ? replacement(current) : replacement
        }
      };
      await this.saveUnlocked(next);
      return true;
    });
  }

  /** Persist secret settings for one plugin in the existing private Connect store. */
  async setPluginSecrets(pluginId: string, values: Readonly<Record<string, RedactedSecret>>): Promise<ConnectConfig> {
    return await this.withLock(async () => {
      const config = await this.load();
      const existing = config.pluginSecrets?.[pluginId] ?? {};
      const next: ConnectConfig = {
        ...config,
        pluginSecrets: {
          ...(config.pluginSecrets ?? {}),
          [pluginId]: { ...existing, ...values }
        }
      };
      await this.saveUnlocked(next);
      return next;
    });
  }

  /** Forget every secret stored for one plugin id, whichever installed root it was bound to. */
  async removePluginSecrets(pluginId: string): Promise<void> {
    await this.withLock(async () => {
      const config = await this.load();
      const kept = Object.fromEntries(
        Object.entries(config.pluginSecrets ?? {}).filter(([key]) => key !== pluginId && !key.startsWith(`${pluginId}@`))
      );
      if (Object.keys(kept).length === Object.keys(config.pluginSecrets ?? {}).length) return;
      const { pluginSecrets: _removed, ...rest } = config;
      await this.saveUnlocked(Object.keys(kept).length > 0 ? { ...rest, pluginSecrets: kept } : rest);
    });
  }

  /** Remove one vendor's credential (logout) and persist. */
  async clearCredential(vendor: ConnectVendor): Promise<ConnectConfig> {
    return await this.withLock(async () => {
      const config = await this.load();
      const credentials = { ...config.credentials };
      delete credentials[vendor];
      const next: ConnectConfig = { ...config, credentials };
      await this.saveUnlocked(next);
      return next;
    });
  }

  /**
   * Remove only an anthropic OAuth token matching `expected`. Every other entry, including unknown
   * vendors written by another version, is kept as written. Returns false when the entry does not match.
   */
  async removeUnusedClaudeToken(expected: RedactedSecret): Promise<boolean> {
    return await this.withLock(async () => {
      let raw: string;
      try {
        raw = await this.readStoreText();
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw error;
      }
      const parsed = JSON.parse(raw) as { credentials?: Record<string, unknown> };
      const entry = parsed.credentials?.anthropic as Record<string, unknown> | undefined;
      if (entry === undefined || entry === null || typeof entry !== "object" ||
        !isUnusedClaudeToken("anthropic", entry.authMode) || entry.secret !== expected.reveal()) {
        return false;
      }
      delete parsed.credentials!.anthropic;
      await this.writeUnlocked(`${JSON.stringify(parsed, null, 2)}\n`);
      return true;
    });
  }

  /** Record the explicit ToS acknowledgment (optionally scoped to a specific vendor). */
  async acknowledgeTos(at: string, vendor?: ConnectVendor): Promise<ConnectConfig> {
    return await this.withLock(async () => {
      const config = await this.load();
      const existingVendors = config.tosAcknowledgedVendors ?? {};
      const nextVendors =
        vendor !== undefined
          ? { ...existingVendors, [vendor]: at }
          : config.tosAcknowledgedVendors;
      const next: ConnectConfig = {
        ...config,
        tosAcknowledged: true,
        tosAcknowledgedAt: at,
        ...(nextVendors !== undefined ? { tosAcknowledgedVendors: nextVendors } : {})
      };
      await this.saveUnlocked(next);
      return next;
    });
  }

  private async saveUnlocked(config: ConnectConfig): Promise<void> {
    await this.writeUnlocked(serializeConfig(config));
  }

  private async writeUnlocked(text: string): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: DIR_MODE });
    // Tighten the dir mode even if it pre-existed with looser perms.
    await chmod(this.dir, DIR_MODE).catch(() => undefined);
    const tmp = `${this.file}.tmp-${process.pid.toString(36)}`;
    const handle = await open(tmp, "wx", FILE_MODE);
    try {
      await handle.writeFile(text, "utf8");
    } finally {
      await handle.close();
    }
    await rename(tmp, this.file); noteConnectStoreWritten();
    await chmod(this.file, FILE_MODE).catch(() => undefined);
  }

  private async withLock<T>(operation: () => Promise<T>): Promise<T> {
    await mkdir(this.dir, { recursive: true, mode: DIR_MODE });
    await chmod(this.dir, DIR_MODE).catch(() => undefined);
    let handle;
    for (let attempt = 0; attempt < LOCK_RETRY_COUNT; attempt += 1) {
      try {
        handle = await open(this.lockFile, "wx", FILE_MODE);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        await new Promise<void>((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
      }
    }
    if (handle === undefined) throw new Error(`Timed out acquiring Connect store lock: ${this.lockFile}`);
    try {
      return await operation();
    } finally {
      await handle.close().catch(() => undefined);
      await unlink(this.lockFile).catch(() => undefined);
    }
  }

  /** Fail-closed: refuse symlinks, FIFOs/non-regular files, and group/other-accessible secret files without blocking. */
  private async readStoreText(): Promise<string> {
    const linfo = await lstat(this.file);
    if (linfo.isSymbolicLink()) {
      throw new Error(
        `Refusing to load ${this.file}: symbolic links are not permitted for credential files. ` +
          `Replace it with a private regular file (mode 600).`
      );
    }
    if (!linfo.isFile()) {
      throw new Error(
        `Refusing to load ${this.file}: not a regular file. ` +
          `Replace it with a private regular file (mode 600).`
      );
    }
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    let handle;
    try {
      handle = await open(this.file, flags);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ELOOP") {
        throw new Error(
          `Refusing to load ${this.file}: symbolic links are not permitted for credential files. ` +
            `Replace it with a private regular file (mode 600).`
        );
      }
      throw error;
    }
    try {
      const finfo = await handle.stat();
      if (!finfo.isFile()) {
        throw new Error(
          `Refusing to load ${this.file}: not a regular file. ` +
            `Replace it with a private regular file (mode 600).`
        );
      }
      if (process.platform !== "win32") {
        const mode = finfo.mode & 0o777;
        if ((mode & 0o077) !== 0) {
          throw new Error(
            `Refusing to load ${this.file}: it is group/other-accessible (mode ${mode.toString(8)}). ` +
              `Secrets must be private. Fix with: chmod 600 ${this.file}`
          );
        }
      }
      return await handle.readFile({ encoding: "utf8" });
    } finally {
      await handle.close();
    }
  }
}

function oauthBindingMatches(
  credential: ConnectCredential | undefined,
  expected: OAuthCredentialBinding
): boolean {
  return credential?.authMode === "oauth" &&
    credential.secret.reveal() === expected.accessToken.reveal() &&
    credential.refreshToken?.reveal() === expected.refreshToken?.reveal() &&
    credential.meta?.chatgptAccountId?.trim() === expected.accountId?.trim();
}

function emptyConfig(): ConnectConfig {
  return { version: 1, tosAcknowledged: false, credentials: {} };
}

/** Read plugin secrets for synchronous chat startup. Failure is fail-closed: a plugin stays needs-config. */
export function readPluginSecretValuesSync(
  env: NodeJS.ProcessEnv = process.env
): Record<string, Record<string, string>> {
  const file = connectStorePath(env);
  try {
    const info = lstatSync(file);
    if (info.isSymbolicLink() || !info.isFile()) return {};
    if (process.platform !== "win32" && (info.mode & 0o077) !== 0) return {};
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { pluginSecrets?: unknown };
    if (parsed.pluginSecrets === null || typeof parsed.pluginSecrets !== "object" || Array.isArray(parsed.pluginSecrets)) return {};
    const result: Record<string, Record<string, string>> = {};
    for (const [pluginId, rawValues] of Object.entries(parsed.pluginSecrets as Record<string, unknown>)) {
      if (rawValues === null || typeof rawValues !== "object" || Array.isArray(rawValues)) continue;
      const values: Record<string, string> = {};
      for (const [name, value] of Object.entries(rawValues as Record<string, unknown>)) {
        if (typeof value === "string") values[name] = value;
      }
      if (Object.keys(values).length > 0) result[pluginId] = values;
    }
    return result;
  } catch {
    return {};
  }
}

/** Serialize, turning RedactedSecret fields back into their raw values for on-disk persistence. */
function serializeConfig(config: ConnectConfig): string {
  const credentials: Record<string, unknown> = {};
  for (const [vendor, cred] of Object.entries(config.credentials)) {
    if (!cred) {
      continue;
    }
    credentials[vendor] = {
      vendor: cred.vendor,
      authMode: cred.authMode,
      secret: cred.secret.reveal(),
      ...(cred.refreshToken !== undefined ? { refreshToken: cred.refreshToken.reveal() } : {}),
      ...(cred.expiresAt !== undefined ? { expiresAt: cred.expiresAt } : {}),
      ...(cred.source !== undefined ? { source: cred.source } : {}),
      ...(cred.meta !== undefined ? { meta: cred.meta } : {})
    };
  }
  const pluginSecrets: Record<string, Record<string, string>> = {};
  for (const [pluginId, values] of Object.entries(config.pluginSecrets ?? {})) {
    pluginSecrets[pluginId] = {};
    for (const [name, value] of Object.entries(values)) pluginSecrets[pluginId]![name] = value.reveal();
  }
  return `${JSON.stringify({
    version: 1,
    tosAcknowledged: config.tosAcknowledged,
    ...(config.tosAcknowledgedAt !== undefined ? { tosAcknowledgedAt: config.tosAcknowledgedAt } : {}),
    ...(config.tosAcknowledgedVendors !== undefined && Object.keys(config.tosAcknowledgedVendors).length > 0
      ? { tosAcknowledgedVendors: config.tosAcknowledgedVendors }
      : {}),
    credentials,
    ...(Object.keys(pluginSecrets).length > 0 ? { pluginSecrets } : {})
  }, null, 2)}\n`;
}

/** Parse on-disk JSON into a config, wrapping every secret field in a RedactedSecret. */
function parseConfig(raw: string): ConnectConfig {
  const parsed = JSON.parse(raw) as {
    version?: number;
    tosAcknowledged?: boolean;
    tosAcknowledgedAt?: string;
    tosAcknowledgedVendors?: Record<string, unknown>;
    credentials?: Record<string, Record<string, unknown>>;
    pluginSecrets?: Record<string, Record<string, unknown>>;
  };
  const credentials: Partial<Record<ConnectVendor, ConnectCredential>> = {};
  const pluginSecrets: Record<string, Record<string, RedactedSecret>> = {};
  for (const [pluginId, values] of Object.entries(parsed.pluginSecrets ?? {})) {
    if (values === null || typeof values !== "object") continue;
    const secrets: Record<string, RedactedSecret> = {};
    for (const [name, value] of Object.entries(values)) {
      if (typeof value === "string") secrets[name] = new RedactedSecret(value, `${pluginId}:${name}`);
    }
    if (Object.keys(secrets).length > 0) pluginSecrets[pluginId] = secrets;
  }
  for (const [vendor, value] of Object.entries(parsed.credentials ?? {})) {
    if (!isStoredVendorKey(vendor)) {
      continue;
    }
    const secretRaw = typeof value.secret === "string" ? value.secret : undefined;
    if (secretRaw === undefined) {
      continue;
    }
    const authMode = value.authMode === "oauth" ? "oauth" : "apiKey";
    credentials[vendor] = {
      vendor,
      authMode,
      secret: new RedactedSecret(secretRaw, `${vendor}-${authMode}`),
      ...(typeof value.refreshToken === "string"
        ? { refreshToken: new RedactedSecret(value.refreshToken, `${vendor}-refresh`) }
        : {}),
      ...(typeof value.expiresAt === "number" ? { expiresAt: value.expiresAt } : {}),
      ...(value.source === "login" || value.source === "reuse" || value.source === "manual"
        ? { source: value.source }
        : {}),
      ...(value.meta !== undefined && typeof value.meta === "object"
        ? { meta: value.meta as Record<string, string> }
        : {})
    };
  }
  let tosAcknowledgedVendors: Partial<Record<ConnectVendor, string>> | undefined;
  if (parsed.tosAcknowledgedVendors !== undefined && typeof parsed.tosAcknowledgedVendors === "object" && parsed.tosAcknowledgedVendors !== null) {
    const valid: Partial<Record<ConnectVendor, string>> = {};
    for (const [vendor, ts] of Object.entries(parsed.tosAcknowledgedVendors)) {
      if (isStoredVendorKey(vendor) && typeof ts === "string" && ts.length > 0) {
        valid[vendor] = ts;
      }
    }
    if (Object.keys(valid).length > 0) {
      tosAcknowledgedVendors = valid;
    }
  }
  return {
    version: 1,
    tosAcknowledged: parsed.tosAcknowledged === true || tosAcknowledgedVendors !== undefined,
    ...(typeof parsed.tosAcknowledgedAt === "string" ? { tosAcknowledgedAt: parsed.tosAcknowledgedAt } : {}),
    ...(tosAcknowledgedVendors !== undefined ? { tosAcknowledgedVendors } : {}),
    credentials,
    ...(Object.keys(pluginSecrets).length > 0 ? { pluginSecrets } : {})
  };
}

/** A built-in Connect vendor id. Config-declared OAuth provider ids are not built-in vendors. */
export function isConnectVendor(value: string): value is ConnectVendor {
  return (CONNECT_VENDOR_IDS as readonly string[]).includes(value);
}

/** A credential key the store keeps: a built-in vendor, or a well-formed config-declared OAuth provider id. */
function isStoredVendorKey(value: string): value is ConnectVendor {
  return isConnectVendor(value) || /^[a-z0-9][a-z0-9._-]{1,63}$/u.test(value);
}

/**
 * Whether `config` has recorded terms acknowledgment for `vendor`.
 *
 * Per-vendor timestamps in `tosAcknowledgedVendors` ensure that accepting one vendor's terms
 * (for example OpenAI ChatGPT) never silently skips another vendor's notice (for example Google's
 * Unpaid Services Terms). For backward compatibility with legacy stores written when OpenAI was
 * the only OAuth vendor (`tosAcknowledged: true` with no per-vendor map), `"openai"` is honored.
 */
export function isTosAcknowledgedForVendor(config: ConnectConfig, vendor: ConnectVendor): boolean {
  if (config.tosAcknowledgedVendors?.[vendor] !== undefined) {
    return true;
  }
  return config.tosAcknowledged === true && config.tosAcknowledgedVendors === undefined && vendor === "openai";
}

/**
/** OAuth credentials for Anthropic are valid subscription credentials imported from Claude Code or OAuth login. */
export function isUnusedClaudeToken(_vendor: string, _authMode: unknown): boolean {
  return false;
}

/** Whether the store holds a credential Omega can use. */
export function hasUsableStoredCredential(config: ConnectConfig): boolean {
  return Object.entries(config.credentials).some(
    ([vendor, credential]) => credential !== undefined && !isUnusedClaudeToken(vendor, credential.authMode)
  );
}

// A write tells the output boundary to read the store again, so a key saved
// later in the same process and then echoed is masked.
// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { noteConnectStoreWritten } from "./stored-secret-values.js";

// Compare actual secret values, not RedactedSecret JSON. Include source, expiry, metadata and ToS;
// an unrelated vendor update does not invalidate this vendor's snapshot. Never expose these strings.
function credentialStateMatches(current: ConnectConfig, expected: ConnectConfig, vendor: ConnectVendor): boolean {
  const state = (config: ConnectConfig): string => {
    const credential = config.credentials[vendor];
    return serializeConfig({ ...config, credentials: credential === undefined ? {} : { [vendor]: credential } });
  };
  return state(current) === state(expected);
}
