import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  DEFAULT_GATEWAY_URL,
  resolveGatewayAuthPath,
  type StoredGatewayAuth
} from "../gateway-auth-store.js";

/**
 * Multi-Provider Keyring Schema stored strictly `0600` in `~/.omega/auth.json`.
 *
 * Fully backward-compatible with Wave-10's `StoredGatewayAuth` (v1 top-level fields are kept in sync
 * whenever `future-agi` is connected so `loadGatewayAuth()` and all Gateway routing work seamlessly).
 *
 * SECURITY INVARIANTS:
 * - File permissions are enforced strictly `0600` (parent dir `0700`) via atomic temp-write + rename.
 * - Raw `accessToken` / `refreshToken` are NEVER echoed in CLI output, TUI frames, JSON summaries, or logs.
 */

export type AuthProviderId =
  | "future-agi"
  | "openai"
  | "anthropic"
  | "google"
  | "github-copilot"
  | "openrouter"
  | "custom";

export const ALL_AUTH_PROVIDERS: readonly AuthProviderId[] = [
  "future-agi",
  "openai",
  "anthropic",
  "google",
  "github-copilot",
  "openrouter",
  "custom"
] as const;

export type ProviderAuthMethod = "oauth_pkce" | "oauth_device" | "api_key" | "bearer_token";

export interface StoredProviderCredential {
  readonly provider: AuthProviderId;
  readonly label: string;
  readonly authMethod: ProviderAuthMethod;
  /** Stored strictly `0600` on disk; NEVER logged or printed. */
  readonly accessToken: string;
  /** Optional OAuth 2.0 refresh token for automatic silent refresh; NEVER logged or printed. */
  readonly refreshToken?: string;
  readonly expiresAt?: string;
  readonly tokenEndpoint?: string;
  readonly clientId?: string;
  readonly scopes?: readonly string[];
  readonly baseUrl?: string;
  readonly accountLabel?: string;
  readonly orgName?: string;
  readonly plan?: string;
  readonly connectedAt: string;
  readonly updatedAt: string;
}

/** Display-safe projection that NEVER contains `accessToken` or `refreshToken`. */
export interface PublicProviderSummary {
  readonly provider: AuthProviderId;
  readonly label: string;
  readonly connected: boolean;
  readonly active: boolean;
  readonly authMethod?: ProviderAuthMethod;
  readonly maskedToken?: string;
  readonly hasRefreshToken: boolean;
  readonly expiresAt?: string;
  readonly expired: boolean;
  readonly baseUrl?: string;
  readonly accountLabel?: string;
  readonly orgName?: string;
  readonly plan?: string;
  readonly connectedAt?: string;
}

export interface MultiProviderKeyring {
  readonly schemaVersion: 2;
  readonly activeProvider: AuthProviderId;
  readonly providers: Partial<Record<AuthProviderId, StoredProviderCredential>>;
  /** Optional preserved Wave-10 top-level gateway snapshot for seamless interop. */
  readonly legacyGateway?: StoredGatewayAuth;
}

export const PROVIDER_DISPLAY_LABELS: Readonly<Record<AuthProviderId, string>> = {
  "future-agi": "Future AGI Gateway",
  openai: "OpenAI",
  anthropic: "Anthropic",
  google: "Google",
  "github-copilot": "GitHub Copilot",
  openrouter: "OpenRouter",
  custom: "Custom Provider"
};

export function isAuthProviderId(value: string | undefined): value is AuthProviderId {
  if (!value) return false;
  return (ALL_AUTH_PROVIDERS as readonly string[]).includes(value.trim().toLowerCase());
}

export function normalizeProviderId(raw: string | undefined): AuthProviderId | undefined {
  if (!raw) return undefined;
  const lc = raw.trim().toLowerCase();
  if (lc === "futureagi" || lc === "gateway") return "future-agi";
  if (lc === "copilot" || lc === "github") return "github-copilot";
  if (lc === "claude") return "anthropic";
  if (lc === "gemini" || lc === "google-ai") return "google";
  return isAuthProviderId(lc) ? lc : undefined;
}

/**
 * Mask a secret token safely so it can never be recovered from CLI/TUI/logs.
 * Short secrets return `••••••`; longer secrets return `••••••<last4>` only (never the prefix or full key).
 */
export function maskSecret(secret: string | undefined): string {
  if (!secret || secret.trim().length === 0) return "••••••";
  const trimmed = secret.trim();
  if (trimmed.length <= 8) return "••••••••";
  return `••••••••${trimmed.slice(-4)}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isExpiredIso(expiresAt: string | undefined, nowMs = Date.now()): boolean {
  if (!expiresAt) return false;
  const parsed = Date.parse(expiresAt);
  if (!Number.isFinite(parsed)) return false;
  return parsed <= nowMs;
}

/** Project a stored credential into a 100% secret-free summary. */
export function redactProviderCredential(
  provider: AuthProviderId,
  cred: StoredProviderCredential | undefined,
  activeProvider: AuthProviderId
): PublicProviderSummary {
  if (!cred) {
    return {
      provider,
      label: PROVIDER_DISPLAY_LABELS[provider],
      connected: false,
      active: provider === activeProvider,
      hasRefreshToken: false,
      expired: false
    };
  }
  return {
    provider,
    label: cred.label || PROVIDER_DISPLAY_LABELS[provider],
    connected: true,
    active: provider === activeProvider,
    authMethod: cred.authMethod,
    maskedToken: maskSecret(cred.accessToken),
    hasRefreshToken: Boolean(cred.refreshToken && cred.refreshToken.trim().length > 0),
    ...(cred.expiresAt !== undefined ? { expiresAt: cred.expiresAt } : {}),
    expired: isExpiredIso(cred.expiresAt),
    ...(cred.baseUrl !== undefined ? { baseUrl: cred.baseUrl } : {}),
    ...(cred.accountLabel !== undefined ? { accountLabel: cred.accountLabel } : {}),
    ...(cred.orgName !== undefined ? { orgName: cred.orgName } : {}),
    ...(cred.plan !== undefined ? { plan: cred.plan } : {}),
    connectedAt: cred.connectedAt
  };
}

function parseCredentialRecord(provider: AuthProviderId, raw: unknown): StoredProviderCredential | undefined {
  if (!isRecord(raw)) return undefined;
  const accessToken = typeof raw["accessToken"] === "string" ? raw["accessToken"].trim() : "";
  if (!accessToken) return undefined;
  const methodRaw = raw["authMethod"];
  const authMethod: ProviderAuthMethod =
    methodRaw === "oauth_pkce" || methodRaw === "oauth_device" || methodRaw === "api_key" || methodRaw === "bearer_token"
      ? methodRaw
      : "api_key";
  const nowIso = new Date().toISOString();
  return {
    provider,
    label: typeof raw["label"] === "string" && raw["label"].trim().length > 0
      ? raw["label"].trim()
      : PROVIDER_DISPLAY_LABELS[provider],
    authMethod,
    accessToken,
    ...(typeof raw["refreshToken"] === "string" && raw["refreshToken"].trim().length > 0
      ? { refreshToken: raw["refreshToken"].trim() }
      : {}),
    ...(typeof raw["expiresAt"] === "string" ? { expiresAt: raw["expiresAt"] } : {}),
    ...(typeof raw["tokenEndpoint"] === "string" ? { tokenEndpoint: raw["tokenEndpoint"] } : {}),
    ...(typeof raw["clientId"] === "string" ? { clientId: raw["clientId"] } : {}),
    ...(Array.isArray(raw["scopes"]) ? { scopes: raw["scopes"].filter((s): s is string => typeof s === "string") } : {}),
    ...(typeof raw["baseUrl"] === "string" ? { baseUrl: raw["baseUrl"] } : {}),
    ...(typeof raw["accountLabel"] === "string" ? { accountLabel: raw["accountLabel"] } : {}),
    ...(typeof raw["orgName"] === "string" ? { orgName: raw["orgName"] } : {}),
    ...(typeof raw["plan"] === "string" ? { plan: raw["plan"] } : {}),
    connectedAt: typeof raw["connectedAt"] === "string" ? raw["connectedAt"] : nowIso,
    updatedAt: typeof raw["updatedAt"] === "string" ? raw["updatedAt"] : nowIso
  };
}

/**
 * Strictly load the multi-provider keyring from `~/.omega/auth.json`.
 * Returns an empty keyring when the file does not exist, and throws on read or parse errors
 * so logout paths never report a damaged or unreadable store as "nothing stored".
 */
export function loadAuthKeyringStrict(env: NodeJS.ProcessEnv = process.env): MultiProviderKeyring {
  const filePath = resolveGatewayAuthPath(env);
  if (!existsSync(filePath)) {
    return { schemaVersion: 2, activeProvider: "future-agi", providers: {} };
  }
  const raw = readFileSync(filePath, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new Error("not valid JSON");
    }
    throw error;
  }
  if (!isRecord(parsed)) {
    throw new Error("Expected a JSON object in auth store.");
  }
  const providers: Partial<Record<AuthProviderId, StoredProviderCredential>> = {};

  // Read multi-provider entries if present.
  if (isRecord(parsed["providers"])) {
    for (const pid of ALL_AUTH_PROVIDERS) {
      const entry = parseCredentialRecord(pid, parsed["providers"][pid]);
      if (entry) providers[pid] = entry;
    }
  }

  // Back-compat: lift v1 top-level Gateway credentials into `providers["future-agi"]` if absent.
  let legacyGateway: StoredGatewayAuth | undefined;
  if (parsed["version"] === 1 && typeof parsed["accessToken"] === "string" && parsed["accessToken"].trim().length > 0) {
    const userObj = isRecord(parsed["user"]) ? parsed["user"] : {};
    const orgObj = isRecord(parsed["org"]) ? parsed["org"] : {};
    const gwUrl = typeof parsed["gatewayUrl"] === "string" ? parsed["gatewayUrl"] : DEFAULT_GATEWAY_URL;
    legacyGateway = {
      version: 1,
      gatewayUrl: gwUrl,
      authMode: parsed["authMode"] === "api_key" ? "api_key" : "device",
      accessToken: parsed["accessToken"].trim(),
      user: {
        id: typeof userObj["id"] === "string" ? userObj["id"] : "usr_default",
        email: typeof userObj["email"] === "string" ? userObj["email"] : "user@example.com",
        name: typeof userObj["name"] === "string" ? userObj["name"] : "Future AGI User"
      },
      org: {
        id: typeof orgObj["id"] === "string" ? orgObj["id"] : "org_default",
        name: typeof orgObj["name"] === "string" ? orgObj["name"] : "Future AGI",
        plan: typeof orgObj["plan"] === "string" ? orgObj["plan"] : "developer"
      },
      ...(typeof parsed["defaultModel"] === "string" ? { defaultModel: parsed["defaultModel"] } : {}),
      ...(typeof parsed["cachedBalanceUsd"] === "number" ? { cachedBalanceUsd: parsed["cachedBalanceUsd"] } : {}),
      ...(typeof parsed["cachedMonthlySpendUsd"] === "number" ? { cachedMonthlySpendUsd: parsed["cachedMonthlySpendUsd"] } : {}),
      ...(typeof parsed["topUpUrl"] === "string" ? { topUpUrl: parsed["topUpUrl"] } : {}),
      savedAt: typeof parsed["savedAt"] === "string" ? parsed["savedAt"] : new Date().toISOString(),
      ...(typeof parsed["expiresAt"] === "string" ? { expiresAt: parsed["expiresAt"] } : {})
    };
    if (!providers["future-agi"]) {
      providers["future-agi"] = {
        provider: "future-agi",
        label: PROVIDER_DISPLAY_LABELS["future-agi"],
        authMethod: legacyGateway.authMode === "api_key" ? "api_key" : "oauth_device",
        accessToken: legacyGateway.accessToken,
        baseUrl: legacyGateway.gatewayUrl,
        accountLabel: legacyGateway.user.email,
        orgName: legacyGateway.org.name,
        plan: legacyGateway.org.plan,
        ...(legacyGateway.expiresAt !== undefined ? { expiresAt: legacyGateway.expiresAt } : {}),
        connectedAt: legacyGateway.savedAt,
        updatedAt: legacyGateway.savedAt
      };
    }
  }

  const activeRaw = typeof parsed["activeProvider"] === "string" ? normalizeProviderId(parsed["activeProvider"]) : undefined;
  const activeProvider: AuthProviderId =
    activeRaw ?? (providers["future-agi"] ? "future-agi" : (Object.keys(providers)[0] as AuthProviderId | undefined) ?? "future-agi");

  return {
    schemaVersion: 2,
    activeProvider,
    providers,
    ...(legacyGateway !== undefined ? { legacyGateway } : {})
  };
}

/**
 * Load the multi-provider keyring from `~/.omega/auth.json`.
 * Automatically upgrades v1 Future AGI Gateway records in memory without losing any field.
 */
export function loadAuthKeyring(env: NodeJS.ProcessEnv = process.env): MultiProviderKeyring {
  try {
    return loadAuthKeyringStrict(env);
  } catch {
    return { schemaVersion: 2, activeProvider: "future-agi", providers: {} };
  }
}

function writeKeyringAtomic(keyring: MultiProviderKeyring, env: NodeJS.ProcessEnv = process.env): string {
  const filePath = resolveGatewayAuthPath(env);
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // non-POSIX fallback
  }

  const fg = keyring.providers["future-agi"];
  const payload: Record<string, unknown> = {
    schemaVersion: 2,
    activeProvider: keyring.activeProvider,
    providers: keyring.providers
  };

  // Preserve Wave-10 v1 top-level fields whenever `future-agi` is present so `loadGatewayAuth` stays 100% compatible.
  if (fg) {
    const legacy = keyring.legacyGateway;
    payload["version"] = 1;
    payload["gatewayUrl"] = fg.baseUrl ?? legacy?.gatewayUrl ?? DEFAULT_GATEWAY_URL;
    payload["authMode"] = fg.authMethod === "api_key" ? "api_key" : "device";
    payload["accessToken"] = fg.accessToken;
    payload["user"] = legacy?.user ?? {
      id: "usr_gateway",
      email: fg.accountLabel ?? "user@example.com",
      name: fg.accountLabel?.split("@")[0] ?? "Future AGI User"
    };
    payload["org"] = legacy?.org ?? {
      id: "org_gateway",
      name: fg.orgName ?? "Future AGI",
      plan: fg.plan ?? "developer"
    };
    payload["savedAt"] = fg.updatedAt;
    if (fg.expiresAt !== undefined) payload["expiresAt"] = fg.expiresAt;
    if (legacy?.defaultModel !== undefined) payload["defaultModel"] = legacy.defaultModel;
    if (legacy?.cachedBalanceUsd !== undefined) payload["cachedBalanceUsd"] = legacy.cachedBalanceUsd;
    if (legacy?.cachedMonthlySpendUsd !== undefined) payload["cachedMonthlySpendUsd"] = legacy.cachedMonthlySpendUsd;
    if (legacy?.topUpUrl !== undefined) payload["topUpUrl"] = legacy.topUpUrl;
  }

  const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  chmodSync(tmpPath, 0o600);
  renameSync(tmpPath, filePath);
  chmodSync(filePath, 0o600);
  return filePath;
}

/** Save or update a provider credential atomically in `~/.omega/auth.json` (`0600`). */
export function saveProviderCredential(
  input: Omit<StoredProviderCredential, "connectedAt" | "updatedAt" | "label"> & {
    readonly label?: string;
    readonly setActive?: boolean;
  },
  env: NodeJS.ProcessEnv = process.env
): { readonly filePath: string; readonly summary: PublicProviderSummary } {
  const existing = loadAuthKeyring(env);
  const prev = existing.providers[input.provider];
  const now = new Date().toISOString();
  const nextCred: StoredProviderCredential = {
    provider: input.provider,
    label: input.label ?? prev?.label ?? PROVIDER_DISPLAY_LABELS[input.provider],
    authMethod: input.authMethod,
    accessToken: input.accessToken.trim(),
    ...(input.refreshToken !== undefined ? { refreshToken: input.refreshToken.trim() } : {}),
    ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
    ...(input.tokenEndpoint !== undefined ? { tokenEndpoint: input.tokenEndpoint } : {}),
    ...(input.clientId !== undefined ? { clientId: input.clientId } : {}),
    ...(input.scopes !== undefined ? { scopes: [...input.scopes] } : {}),
    ...(input.baseUrl !== undefined ? { baseUrl: input.baseUrl } : {}),
    ...(input.accountLabel !== undefined ? { accountLabel: input.accountLabel } : {}),
    ...(input.orgName !== undefined ? { orgName: input.orgName } : {}),
    ...(input.plan !== undefined ? { plan: input.plan } : {}),
    connectedAt: prev?.connectedAt ?? now,
    updatedAt: now
  };

  const activeProvider = input.setActive === false ? existing.activeProvider : input.provider;
  const nextKeyring: MultiProviderKeyring = {
    ...existing,
    activeProvider,
    providers: {
      ...existing.providers,
      [input.provider]: nextCred
    }
  };
  const filePath = writeKeyringAtomic(nextKeyring, env);
  return {
    filePath,
    summary: redactProviderCredential(input.provider, nextCred, activeProvider)
  };
}

/** Switch the active provider in `~/.omega/auth.json`. Requires that provider to be connected. */
export function switchActiveProvider(
  provider: AuthProviderId,
  env: NodeJS.ProcessEnv = process.env
): { readonly ok: boolean; readonly activeProvider: AuthProviderId; readonly error?: string } {
  const keyring = loadAuthKeyring(env);
  if (!keyring.providers[provider]) {
    return {
      ok: false,
      activeProvider: keyring.activeProvider,
      error: `Provider "${provider}" is not connected. Run \`omega login --provider ${provider}\` first.`
    };
  }
  const next: MultiProviderKeyring = { ...keyring, activeProvider: provider };
  writeKeyringAtomic(next, env);
  return { ok: true, activeProvider: provider };
}

/** Remove a single provider credential from `~/.omega/auth.json` (`0600`). */
export function removeProviderCredential(
  provider: AuthProviderId,
  env: NodeJS.ProcessEnv = process.env
): { readonly ok: boolean; readonly removed: boolean; readonly activeProvider: AuthProviderId } {
  const keyring = loadAuthKeyring(env);
  if (!keyring.providers[provider]) {
    return { ok: true, removed: false, activeProvider: keyring.activeProvider };
  }
  const nextProviders: Partial<Record<AuthProviderId, StoredProviderCredential>> = { ...keyring.providers };
  delete nextProviders[provider];
  const remaining = Object.keys(nextProviders) as AuthProviderId[];
  const nextActive: AuthProviderId =
    keyring.activeProvider === provider
      ? (remaining.includes("future-agi") ? "future-agi" : remaining[0] ?? "future-agi")
      : keyring.activeProvider;
  const nextKeyring: MultiProviderKeyring = {
    schemaVersion: 2,
    activeProvider: nextActive,
    providers: nextProviders,
    ...(provider === "future-agi" ? {} : keyring.legacyGateway ? { legacyGateway: keyring.legacyGateway } : {})
  };
  writeKeyringAtomic(nextKeyring, env);
  return { ok: true, removed: true, activeProvider: nextActive };
}

/**
 * Remove only the Future AGI Gateway (`future-agi`) credential from `~/.omega/auth.json`.
 * Preserves any other provider keys stored in `auth.json` (`openai`, `custom`, etc.); unlinks the
 * file only when no other provider remains. Lets filesystem errors propagate so callers never
 * report a failed removal as "nothing stored".
 */
export function removeGatewayCredentialOnly(env: NodeJS.ProcessEnv = process.env): boolean {
  const keyring = loadAuthKeyring(env);
  if (!keyring.providers["future-agi"]) {
    return false;
  }
  const otherProviders = Object.keys(keyring.providers).filter((id) => id !== "future-agi");
  if (otherProviders.length > 0) {
    return removeProviderCredential("future-agi", env).removed;
  }
  const filePath = resolveGatewayAuthPath(env);
  if (existsSync(filePath)) {
    unlinkSync(filePath);
  }
  return true;
}

/** Return secret-free status summaries for all 7 supported providers. */
export function listProviderSummaries(env: NodeJS.ProcessEnv = process.env): readonly PublicProviderSummary[] {
  const keyring = loadAuthKeyring(env);
  return ALL_AUTH_PROVIDERS.map((pid) =>
    redactProviderCredential(pid, keyring.providers[pid], keyring.activeProvider)
  );
}

/** Return the raw stored credential for a specific provider (internal use only; never log). */
export function getProviderCredential(
  provider: AuthProviderId,
  env: NodeJS.ProcessEnv = process.env
): StoredProviderCredential | undefined {
  return loadAuthKeyring(env).providers[provider];
}

/** Return the POSIX octal mode of `~/.omega/auth.json` (e.g. `0o600`), or `undefined`. */
export function authKeyringFileMode(env: NodeJS.ProcessEnv = process.env): number | undefined {
  const filePath = resolveGatewayAuthPath(env);
  if (!existsSync(filePath)) return undefined;
  return statSync(filePath).mode & 0o777;
}

const LEGACY_GATEWAY_BACKUP_KEYS = [
  "version",
  "gatewayUrl",
  "authMode",
  "accessToken",
  "user",
  "org",
  "defaultModel",
  "cachedBalanceUsd",
  "cachedMonthlySpendUsd",
  "topUpUrl",
  "savedAt",
  "expiresAt"
] as const;

/**
 * Remove signed-out credentials from `<auth.json>.bak` if a backup file exists.
 * Unlinks the backup when no credentials remain or when it is unparseable;
 * lets filesystem errors propagate so sign-out fails closed if cleanup fails.
 */
export function scrubAuthKeyringBackup(
  target: AuthProviderId | "all",
  env: NodeJS.ProcessEnv = process.env
): void {
  const bakPath = `${resolveGatewayAuthPath(env)}.bak`;
  if (!existsSync(bakPath)) return;
  if (target === "all") {
    unlinkSync(bakPath);
    return;
  }
  const raw = readFileSync(bakPath, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    unlinkSync(bakPath);
    return;
  }
  if (!isRecord(parsed)) {
    unlinkSync(bakPath);
    return;
  }
  const next: Record<string, unknown> = { ...parsed };
  let changed = false;
  if (isRecord(next["providers"])) {
    const providersCopy: Record<string, unknown> = { ...next["providers"] };
    if (Object.hasOwn(providersCopy, target)) {
      delete providersCopy[target];
      next["providers"] = providersCopy;
      changed = true;
    }
  }
  if (target === "future-agi") {
    for (const key of LEGACY_GATEWAY_BACKUP_KEYS) {
      if (Object.hasOwn(next, key)) {
        delete next[key];
        changed = true;
      }
    }
  }
  if (!changed) return;
  const remainingProviders = isRecord(next["providers"]) ? Object.keys(next["providers"]) : [];
  const hasLegacyGateway = typeof next["accessToken"] === "string" && next["accessToken"].trim().length > 0;
  if (remainingProviders.length === 0 && !hasLegacyGateway) {
    unlinkSync(bakPath);
    return;
  }
  const tmpPath = `${bakPath}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(next, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  chmodSync(tmpPath, 0o600);
  renameSync(tmpPath, bakPath);
  chmodSync(bakPath, 0o600);
}
