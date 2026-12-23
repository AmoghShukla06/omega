import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_GATEWAY_URL = "https://gateway.futureagi.com";
export const GATEWAY_AUTH_FILENAME = "auth.json";

export interface GatewayAuthUserProfile {
  readonly id: string;
  readonly email: string;
  readonly name: string;
}

export interface GatewayAuthOrgProfile {
  readonly id: string;
  readonly name: string;
  readonly plan: string;
}

/** Effective monthly credit ceiling returned by the Gateway billing contract. */
export interface GatewayMonthlyQuota {
  readonly ceilingUsd: number;
  readonly spentUsd: number;
  readonly remainingUsd: number;
  readonly source: string;
  readonly warning: boolean;
}

export interface StoredGatewayAuth {
  readonly version: 1;
  readonly gatewayUrl: string;
  readonly authMode: "device" | "api_key";
  /** Stored strictly on disk with `0600` permissions; never echoed or printed to stdout/stderr/logs. */
  readonly accessToken: string;
  readonly user: GatewayAuthUserProfile;
  readonly org: GatewayAuthOrgProfile;
  readonly defaultModel?: string;
  readonly cachedBalanceUsd?: number;
  readonly cachedMonthlySpendUsd?: number;
  readonly monthlyQuota?: GatewayMonthlyQuota;
  readonly topUpUrl?: string;
  readonly savedAt: string;
  readonly expiresAt?: string;
}

/** Display-safe projection of {@link StoredGatewayAuth} that NEVER contains `accessToken`. */
export interface PublicGatewayAuthSummary {
  readonly authenticated: true;
  readonly gatewayUrl: string;
  readonly authMode: "device" | "api_key";
  readonly user: GatewayAuthUserProfile;
  readonly org: GatewayAuthOrgProfile;
  readonly defaultModel?: string;
  readonly cachedBalanceUsd?: number;
  readonly cachedMonthlySpendUsd?: number;
  readonly monthlyQuota?: GatewayMonthlyQuota;
  readonly topUpUrl?: string;
  readonly savedAt: string;
  readonly expiresAt?: string;
}

export function resolveGatewayAuthDir(env: NodeJS.ProcessEnv = process.env): string {
  const omegaHome = env["OMEGA_HOME"]?.trim();
  if (omegaHome) return path.resolve(omegaHome);
  const home = env["HOME"]?.trim() || env["USERPROFILE"]?.trim() || os.homedir();
  return path.join(path.resolve(home), ".omega");
}

export function resolveGatewayAuthPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveGatewayAuthDir(env), GATEWAY_AUTH_FILENAME);
}

export function normalizeGatewayUrl(raw: string | undefined): string {
  const trimmed = (raw ?? "").trim().replace(/\/+$/u, "");
  if (!trimmed) return DEFAULT_GATEWAY_URL;
  // Strip trailing `/v1` if user passed `https://host/v1` so endpoints always compose cleanly.
  return trimmed.endsWith("/v1") ? trimmed.slice(0, -3) : trimmed;
}

export function gatewayCompletionsBaseUrl(gatewayUrl: string): string {
  return `${normalizeGatewayUrl(gatewayUrl)}/v1`;
}

/** Strip secrets completely so no CLI output, JSON receipt, or TUI frame can ever leak `accessToken`. */
export function redactGatewayAuth(auth: StoredGatewayAuth): PublicGatewayAuthSummary {
  return {
    authenticated: true,
    gatewayUrl: auth.gatewayUrl,
    authMode: auth.authMode,
    user: auth.user,
    org: auth.org,
    ...(auth.defaultModel !== undefined ? { defaultModel: auth.defaultModel } : {}),
    ...(auth.cachedBalanceUsd !== undefined ? { cachedBalanceUsd: auth.cachedBalanceUsd } : {}),
    ...(auth.cachedMonthlySpendUsd !== undefined ? { cachedMonthlySpendUsd: auth.cachedMonthlySpendUsd } : {}),
    ...(auth.monthlyQuota !== undefined ? { monthlyQuota: auth.monthlyQuota } : {}),
    ...(auth.topUpUrl !== undefined ? { topUpUrl: auth.topUpUrl } : {}),
    savedAt: auth.savedAt,
    ...(auth.expiresAt !== undefined ? { expiresAt: auth.expiresAt } : {})
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Persist Future AGI Gateway credentials atomically to `~/.omega/auth.json` with strict `0600`
 * permissions (and `0700` parent directory). Never prints or logs the token.
 */
export function saveGatewayAuth(
  auth: Omit<StoredGatewayAuth, "version" | "savedAt" | "gatewayUrl"> & {
    readonly gatewayUrl: string;
    readonly savedAt?: string;
  },
  env: NodeJS.ProcessEnv = process.env
): string {
  const filePath = resolveGatewayAuthPath(env);
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // Best-effort on non-POSIX filesystems.
  }

  let existingMultiProvider: Record<string, unknown> = {};
  if (existsSync(filePath)) {
    try {
      const prev: unknown = JSON.parse(readFileSync(filePath, "utf8"));
      if (isRecord(prev)) {
        if (typeof prev["schemaVersion"] === "number") existingMultiProvider["schemaVersion"] = prev["schemaVersion"];
        if (typeof prev["activeProvider"] === "string") existingMultiProvider["activeProvider"] = prev["activeProvider"];
        if (isRecord(prev["providers"])) existingMultiProvider["providers"] = { ...prev["providers"] };
      }
    } catch {
      existingMultiProvider = {};
    }
  }

  const record: StoredGatewayAuth = {
    version: 1,
    gatewayUrl: normalizeGatewayUrl(auth.gatewayUrl),
    authMode: auth.authMode,
    accessToken: auth.accessToken.trim(),
    user: auth.user,
    org: auth.org,
    ...(auth.defaultModel !== undefined ? { defaultModel: auth.defaultModel } : {}),
    ...(auth.cachedBalanceUsd !== undefined ? { cachedBalanceUsd: auth.cachedBalanceUsd } : {}),
    ...(auth.cachedMonthlySpendUsd !== undefined ? { cachedMonthlySpendUsd: auth.cachedMonthlySpendUsd } : {}),
    ...(auth.monthlyQuota !== undefined ? { monthlyQuota: auth.monthlyQuota } : {}),
    ...(auth.topUpUrl !== undefined ? { topUpUrl: auth.topUpUrl } : {}),
    savedAt: auth.savedAt ?? new Date().toISOString(),
    ...(auth.expiresAt !== undefined ? { expiresAt: auth.expiresAt } : {})
  };

  const mergedProviders = isRecord(existingMultiProvider["providers"])
    ? {
        ...existingMultiProvider["providers"],
        "future-agi": {
          provider: "future-agi",
          label: "Future AGI Gateway",
          authMethod: record.authMode === "api_key" ? "api_key" : "oauth_device",
          accessToken: record.accessToken,
          baseUrl: record.gatewayUrl,
          accountLabel: record.user.email,
          orgName: record.org.name,
          plan: record.org.plan,
          ...(record.expiresAt !== undefined ? { expiresAt: record.expiresAt } : {}),
          connectedAt: record.savedAt,
          updatedAt: record.savedAt
        }
      }
    : undefined;

  const diskPayload = mergedProviders
    ? {
        ...record,
        schemaVersion: 2,
        activeProvider: existingMultiProvider["activeProvider"] ?? "future-agi",
        providers: mergedProviders
      }
    : record;

  const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(diskPayload, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  chmodSync(tmpPath, 0o600);
  renameSync(tmpPath, filePath);
  chmodSync(filePath, 0o600);
  return filePath;
}

/**
 * Strictly read `~/.omega/auth.json` for gateway credentials.
 * Returns `undefined` when the file is absent or contains a valid non-gateway document,
 * and throws when the file exists but cannot be read or parsed.
 */
export function loadGatewayAuthStrict(env: NodeJS.ProcessEnv = process.env): StoredGatewayAuth | undefined {
  const filePath = resolveGatewayAuthPath(env);
  if (!existsSync(filePath)) return undefined;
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
  if (parsed["version"] !== 1) return undefined;
  const accessToken = typeof parsed["accessToken"] === "string" ? parsed["accessToken"].trim() : "";
  const gatewayUrl = typeof parsed["gatewayUrl"] === "string" ? normalizeGatewayUrl(parsed["gatewayUrl"]) : "";
  if (!accessToken || !gatewayUrl) return undefined;
  const userObj = isRecord(parsed["user"]) ? parsed["user"] : {};
  const orgObj = isRecord(parsed["org"]) ? parsed["org"] : {};
  return {
    version: 1,
    gatewayUrl,
    authMode: parsed["authMode"] === "api_key" ? "api_key" : "device",
    accessToken,
    user: {
      id: typeof userObj["id"] === "string" ? userObj["id"] : "usr_unknown",
      email: typeof userObj["email"] === "string" ? userObj["email"] : "unknown@example.com",
      name: typeof userObj["name"] === "string" ? userObj["name"] : "Future AGI User"
    },
    org: {
      id: typeof orgObj["id"] === "string" ? orgObj["id"] : "org_default",
      name: typeof orgObj["name"] === "string" ? orgObj["name"] : "Workspace",
      plan: typeof orgObj["plan"] === "string" ? orgObj["plan"] : "developer"
    },
    ...(typeof parsed["defaultModel"] === "string" && parsed["defaultModel"].trim().length > 0
      ? { defaultModel: parsed["defaultModel"].trim() }
      : {}),
    ...(typeof parsed["cachedBalanceUsd"] === "number" && Number.isFinite(parsed["cachedBalanceUsd"])
      ? { cachedBalanceUsd: parsed["cachedBalanceUsd"] }
      : {}),
    ...(typeof parsed["cachedMonthlySpendUsd"] === "number" && Number.isFinite(parsed["cachedMonthlySpendUsd"])
      ? { cachedMonthlySpendUsd: parsed["cachedMonthlySpendUsd"] }
      : {}),
    ...(isRecord(parsed["monthlyQuota"]) &&
    typeof parsed["monthlyQuota"]["ceilingUsd"] === "number" && Number.isFinite(parsed["monthlyQuota"]["ceilingUsd"]) &&
    typeof parsed["monthlyQuota"]["spentUsd"] === "number" && Number.isFinite(parsed["monthlyQuota"]["spentUsd"]) &&
    typeof parsed["monthlyQuota"]["remainingUsd"] === "number" && Number.isFinite(parsed["monthlyQuota"]["remainingUsd"]) &&
    typeof parsed["monthlyQuota"]["source"] === "string" &&
    typeof parsed["monthlyQuota"]["warning"] === "boolean"
      ? { monthlyQuota: parsed["monthlyQuota"] as unknown as GatewayMonthlyQuota }
      : {}),
    ...(typeof parsed["topUpUrl"] === "string" ? { topUpUrl: parsed["topUpUrl"] } : {}),
    savedAt: typeof parsed["savedAt"] === "string" ? parsed["savedAt"] : new Date().toISOString(),
    ...(typeof parsed["expiresAt"] === "string" ? { expiresAt: parsed["expiresAt"] } : {})
  };
}

/** Read `~/.omega/auth.json` if present and well-formed, or `undefined`. Never throws on missing/corrupt files. */
export function loadGatewayAuth(env: NodeJS.ProcessEnv = process.env): StoredGatewayAuth | undefined {
  try {
    return loadGatewayAuthStrict(env);
  } catch {
    return undefined;
  }
}

/** Update cached balance / default model on disk without disturbing `0600` permissions or token. */
export function updateStoredGatewayBalance(
  updates: { readonly balanceUsd?: number; readonly monthlySpendUsd?: number; readonly monthlyQuota?: GatewayMonthlyQuota; readonly defaultModel?: string },
  env: NodeJS.ProcessEnv = process.env
): void {
  const existing = loadGatewayAuth(env);
  if (!existing) return;
  saveGatewayAuth(
    {
      ...existing,
      ...(updates.balanceUsd !== undefined ? { cachedBalanceUsd: updates.balanceUsd } : {}),
      ...(updates.monthlySpendUsd !== undefined ? { cachedMonthlySpendUsd: updates.monthlySpendUsd } : {}),
      ...(updates.monthlyQuota !== undefined ? { monthlyQuota: updates.monthlyQuota } : {}),
      ...(updates.defaultModel !== undefined ? { defaultModel: updates.defaultModel } : {})
    },
    env
  );
}

/** Delete `~/.omega/auth.json`. Returns true if a file was removed. */
export function clearGatewayAuth(env: NodeJS.ProcessEnv = process.env): boolean {
  const filePath = resolveGatewayAuthPath(env);
  if (!existsSync(filePath)) return false;
  try {
    unlinkSync(filePath);
    return true;
  } catch {
    return false;
  }
}

/** Inspect file permissions on `~/.omega/auth.json` (returns octal mode e.g. `0o600` or `undefined`). */
export function gatewayAuthFileMode(env: NodeJS.ProcessEnv = process.env): number | undefined {
  const filePath = resolveGatewayAuthPath(env);
  if (!existsSync(filePath)) return undefined;
  return statSync(filePath).mode & 0o777;
}
