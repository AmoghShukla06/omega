import { randomBytes, scryptSync } from "node:crypto";
import { resolveOneKeyGateway } from "@omega/core";
import { loadAuthKeyring, normalizeProviderId } from "../../auth/keyring.js";
import {
  API_KEY_ENV,
  CONNECT_VENDORS,
  VENDOR_PROFILES,
  vendorEnvApiKey,
  vendorForBackend,
} from "../../connect/backend.js";
import { readProviderKeyFile } from "../../connect/key-file.js";
import { registerHeldSecretValues } from "../../connect/known-secret-values.js";
import {
  overlayBackendUnavailable,
  overlayProviderKey,
} from "../../connect/model-registry-providers.js";
import { ollamaHostBaseUrl } from "../../connect/ollama-host.js";
import { resolveOAuthProviderConfig } from "../../connect/providers.js";
import { OmegaConnectStore, isUnusedClaudeToken, type ConnectVendor } from "../../connect/store.js";
import { gatewayCompletionsBaseUrl, loadGatewayAuth } from "../../gateway-auth-store.js";
import { OmegaProviderStore } from "../../providers/provider-store.js";
import { loadCustomProviders } from "../custom-providers/with-overlay.js";
import {
  isTuiClaudeCodeBackend,
  isTuiConnectVendor,
  isTuiVertexBackend,
} from "./provider-rebind.js";

export interface LiveCredentialSnapshot {
  readonly present: boolean;
  readonly fingerprint: string;
  readonly source: "env" | "key-file" | "store" | "local" | "gateway" | "custom" | "none";
}

export type LiveCredentialCheckResult =
  | { readonly status: "unchanged"; readonly snapshot: LiveCredentialSnapshot }
  | { readonly status: "changed"; readonly snapshot: LiveCredentialSnapshot }
  | { readonly status: "removed"; readonly reason: string };

/** Whether a live chat vendor is backed by mutable stored or environment credentials. */
export function isCredentialCheckedVendor(vendor: string | undefined): boolean {
  if (vendor === undefined) return false;
  const normalized = vendor.trim().toLowerCase();
  if (normalized.length === 0 || normalized === "echo") return false;
  if (isTuiClaudeCodeBackend(normalized) || isTuiVertexBackend(normalized)) return false;
  return true;
}

const SESSION_FINGERPRINT_SALT = randomBytes(16);

function hashFingerprint(parts: readonly string[]): string {
  return scryptSync(parts.join("\u0000"), SESSION_FINGERPRINT_SALT, 32, {
    N: 1024,
    r: 8,
    p: 1,
  }).toString("hex");
}

function registerSafeSecrets(values: readonly string[]): void {
  const filtered = values.filter((v) => v.length >= 8);
  if (filtered.length === 0) return;
  try {
    registerHeldSecretValues(filtered);
  } catch {
    // Admission refusal is enforced at the persistence/turn boundary.
  }
}

/** Map OMEGA_GATEWAY_URL onto AGENTCC_BASE_URL when AGENTCC_BASE_URL is unset (parity with backend-resolution.ts). */
function withOneKeyGatewayUrl(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (env["AGENTCC_BASE_URL"]?.trim()) return env;
  const gwUrl = env["OMEGA_GATEWAY_URL"]?.trim();
  if (!gwUrl) return env;
  return { ...env, AGENTCC_BASE_URL: gatewayCompletionsBaseUrl(gwUrl) };
}

/**
 * Snapshot for one-key gateway authentication (`AGENTCC_API_KEY` + `AGENTCC_BASE_URL` / `OMEGA_GATEWAY_URL`
 * or default gateway URL), matching `tryCreateOneKeyGatewayProvider` in `backend-resolution.ts`.
 */
function resolveOneKeyGatewaySnapshot(env: NodeJS.ProcessEnv): LiveCredentialSnapshot | undefined {
  const oneKeyEnv = withOneKeyGatewayUrl(env);
  const oneKey = resolveOneKeyGateway(oneKeyEnv);
  if (!oneKey.configured) return undefined;
  const apiKey = oneKeyEnv["AGENTCC_API_KEY"]?.trim();
  if (!apiKey) return undefined;
  registerSafeSecrets([apiKey]);
  return {
    present: true,
    fingerprint: hashFingerprint(["onekey-gateway", oneKey.baseUrl ?? "", apiKey]),
    source: "gateway",
  };
}

/**
 * Inspect current disk and environment credentials for `vendor` and return a secret-free
 * fingerprint representing the active credential material, following the exact source
 * precedence of `resolveConnectBackend`. Raw secrets are never returned.
 */
export async function resolveLiveCredentialSnapshot(
  vendor: string,
  env: NodeJS.ProcessEnv = process.env,
  options: { readonly readCustomProviders?: (path: string) => string } = {},
): Promise<LiveCredentialSnapshot> {
  const rawNormalized = vendor.trim().toLowerCase();
  if (!isCredentialCheckedVendor(rawNormalized)) {
    return { present: true, fingerprint: `keyless:${rawNormalized}`, source: "none" };
  }
  const normalized =
    rawNormalized === "gateway" || rawNormalized === "future-agi" || rawNormalized === "bedrock"
      ? rawNormalized
      : (vendorForBackend(rawNormalized) ?? rawNormalized);

  if (normalized === "gateway" || normalized === "future-agi") {
    const envBaseUrl = env["OMEGA_MODEL_BASE_URL"]?.trim();
    const envApiKey = env["OMEGA_MODEL_API_KEY"]?.trim();
    if (envBaseUrl && envBaseUrl.length > 0) {
      if (envApiKey) registerSafeSecrets([envApiKey]);
      return {
        present: true,
        fingerprint: hashFingerprint(["gateway-env", envBaseUrl, envApiKey ?? ""]),
        source: "env",
      };
    }
    const storedGateway = loadGatewayAuth(env);
    if (storedGateway !== undefined && storedGateway.accessToken.trim().length > 0) {
      registerSafeSecrets([storedGateway.accessToken]);
      return {
        present: true,
        fingerprint: hashFingerprint([
          "gateway-store",
          storedGateway.gatewayUrl,
          storedGateway.accessToken,
        ]),
        source: "gateway",
      };
    }
    const oneKeySnap = resolveOneKeyGatewaySnapshot(env);
    if (oneKeySnap !== undefined) return oneKeySnap;
    return { present: false, fingerprint: "none", source: "none" };
  }

  if (isTuiConnectVendor(normalized)) {
    const connectStore = new OmegaConnectStore({ env });
    const loaded = await connectStore.load().catch(() => undefined);
    const connectCred = loaded?.credentials[normalized];
    const storedUsable =
      connectCred !== undefined && !isUnusedClaudeToken(normalized, connectCred.authMode)
        ? connectCred
        : undefined;

    // Tier 1: stored OAuth (unless an explicit OpenAI base-URL + API-key override is active).
    const apiKeyEnvName = API_KEY_ENV[normalized];
    const explicitOpenAiBaseUrlOverride =
      (normalized === "openai" || normalized === "openai-chatgpt") &&
      Boolean(env["OPENAI_BASE_URL"]?.trim()) &&
      Boolean(apiKeyEnvName !== undefined && env[apiKeyEnvName]?.trim());
    if (
      storedUsable !== undefined &&
      storedUsable.authMode === "oauth" &&
      !explicitOpenAiBaseUrlOverride
    ) {
      const secret = storedUsable.secret.reveal();
      if (secret.length > 0) {
        const refresh = storedUsable.refreshToken?.reveal() ?? "";
        registerSafeSecrets(refresh.length > 0 ? [secret, refresh] : [secret]);
        return {
          present: true,
          fingerprint: hashFingerprint(["connect-oauth", normalized, secret, refresh]),
          source: "store",
        };
      }
    }

    // Tier 2: bare API key in environment variables (including vendor env aliases).
    const envKey = vendorEnvApiKey(normalized, env);
    if (envKey !== undefined && envKey.value.trim().length > 0) {
      registerSafeSecrets([envKey.value]);
      return {
        present: true,
        fingerprint: hashFingerprint(["connect-env", normalized, envKey.envVar, envKey.value]),
        source: "env",
      };
    }

    // Tier 3: zero-setup key file (`<store dir>/<vendor>.key` or alias key files).
    const fileKey = await readProviderKeyFile(
      connectStore.dir,
      normalized,
      VENDOR_PROFILES[normalized]?.aliases ?? [],
    );
    if (fileKey !== undefined && fileKey.length > 0) {
      registerSafeSecrets([fileKey]);
      return {
        present: true,
        fingerprint: hashFingerprint(["connect-key-file", normalized, fileKey]),
        source: "key-file",
      };
    }

    // Tier 4a: stored API key in connect.json.
    if (storedUsable !== undefined) {
      const secret = storedUsable.secret.reveal();
      if (secret.length > 0) {
        const refresh = storedUsable.refreshToken?.reveal() ?? "";
        registerSafeSecrets(refresh.length > 0 ? [secret, refresh] : [secret]);
        return {
          present: true,
          fingerprint: hashFingerprint([
            "connect-store",
            normalized,
            storedUsable.authMode,
            secret,
            refresh,
          ]),
          source: "store",
        };
      }
    }

    // Tier 4b: accounts stored in providers.json (v2 provider store, including multi-account quota chains).
    try {
      const providerStore = env["OMEGA_PROVIDERS_FILE"]?.trim()
        ? new OmegaProviderStore({ env })
        : new OmegaProviderStore({ env, dir: connectStore.dir });
      const accounts = await providerStore.accountsFor(normalized);
      const chainParts: string[] = [];
      const secretsToRegister: string[] = [];
      for (const account of accounts) {
        if (
          account.status === "revoked" ||
          (Object.hasOwn(account, "provenance") ? account.provenance : undefined) === "connect-v1"
        ) {
          continue;
        }
        const material = await providerStore.resolveSecret(account.id).catch(() => undefined);
        if (material?.kind === "api-key") {
          const rawKey = material.secret.reveal().trim();
          if (rawKey.length > 0) {
            secretsToRegister.push(rawKey);
            chainParts.push(account.id, "api-key", rawKey);
          }
        } else if (material?.kind === "oauth") {
          const rawAccess = material.access.reveal().trim();
          if (rawAccess.length > 0) {
            const rawRefresh = material.refresh?.reveal().trim() ?? "";
            secretsToRegister.push(rawAccess);
            if (rawRefresh.length > 0) secretsToRegister.push(rawRefresh);
            chainParts.push(account.id, "oauth", rawAccess, rawRefresh);
          }
        }
      }
      if (chainParts.length > 0) {
        registerSafeSecrets(secretsToRegister);
        return {
          present: true,
          fingerprint: hashFingerprint(["connect-providers-v2", normalized, ...chainParts]),
          source: "store",
        };
      }
    } catch {
      // Best-effort fallback; continue to keyring / local / refusal.
    }

    // Tier 4c: multi-provider keyring (auth.json).
    try {
      const keyring = loadAuthKeyring(env);
      const authProviderId = normalizeProviderId(normalized);
      const entry =
        keyring.providers[normalized as keyof typeof keyring.providers] ??
        (authProviderId !== undefined ? keyring.providers[authProviderId] : undefined);
      const token = entry?.accessToken?.trim();
      const authMode = entry?.authMethod?.includes("oauth") ? "oauth" : "apiKey";
      if (token && token.length > 0 && !isUnusedClaudeToken(normalized, authMode)) {
        const refresh = entry?.refreshToken?.trim() ?? "";
        registerSafeSecrets(refresh.length > 0 ? [token, refresh] : [token]);
        return {
          present: true,
          fingerprint: hashFingerprint([
            "connect-auth-keyring",
            normalized,
            authMode,
            token,
            refresh,
          ]),
          source: "store",
        };
      }
    } catch {
      // Best-effort fallback.
    }

    // Tier 5: local keyless model servers (e.g. Ollama, LM Studio) — no API key required.
    const profile = VENDOR_PROFILES[normalized];
    if (profile?.keyless === true) {
      const endpoint =
        normalized === "ollama"
          ? (ollamaHostBaseUrl(env) ?? profile.baseUrl ?? "")
          : env["LM_STUDIO_BASE_URL"]?.trim() || profile.baseUrl || "";
      return {
        present: true,
        fingerprint: hashFingerprint(["connect-local", normalized, endpoint]),
        source: "local",
      };
    }

    // Tier 6: one-key gateway fallback (`AGENTCC_API_KEY`), matching `tryCreateOneKeyGatewayProvider`.
    const oneKeySnap = resolveOneKeyGatewaySnapshot(env);
    if (oneKeySnap !== undefined) return oneKeySnap;

    return { present: false, fingerprint: "none", source: "none" };
  }

  // Config-declared OAuth providers outside CONNECT_VENDORS (matches resolveConnectBackend).
  if (!(CONNECT_VENDORS as readonly string[]).includes(normalized)) {
    const connectStore = new OmegaConnectStore({ env });
    const loaded = await connectStore.load().catch(() => undefined);
    const configuredVendor = normalized as ConnectVendor;
    const stored = loaded?.credentials[configuredVendor];
    let configuredOAuth: ReturnType<typeof resolveOAuthProviderConfig> | undefined;
    try {
      configuredOAuth = resolveOAuthProviderConfig(configuredVendor, {
        env,
        ...(stored?.meta?.oauthClientId !== undefined
          ? { clientId: stored.meta.oauthClientId }
          : {}),
        ...(stored?.meta?.oauthAuthorizeUrl !== undefined && stored.meta.oauthTokenUrl !== undefined
          ? {
              oauthEndpoints: {
                authorizeUrl: stored.meta.oauthAuthorizeUrl,
                tokenUrl: stored.meta.oauthTokenUrl,
                ...(stored.meta.oauthDeviceAuthorizationUrl !== undefined
                  ? { deviceAuthorizationUrl: stored.meta.oauthDeviceAuthorizationUrl }
                  : {}),
              },
            }
          : {}),
      });
    } catch {
      configuredOAuth = undefined;
    }
    if (configuredOAuth !== undefined) {
      if (stored?.authMode === "oauth") {
        const secret = stored.secret.reveal();
        if (secret.length > 0) {
          const refresh = stored.refreshToken?.reveal() ?? "";
          registerSafeSecrets(refresh.length > 0 ? [secret, refresh] : [secret]);
          return {
            present: true,
            fingerprint: hashFingerprint(["configured-oauth", normalized, secret, refresh]),
            source: "store",
          };
        }
      }
      return { present: false, fingerprint: "none", source: "none" };
    }
  }

  // Custom provider (defined in ~/.omega/models.json, .omega/models.json, or providers.json).
  // Checked before built-in Bedrock so a custom provider named "bedrock" keeps custom invalidation semantics.
  const definition = loadCustomProviders(env, options.readCustomProviders).find(
    (provider) => provider.id.toLowerCase() === normalized,
  );
  if (definition !== undefined) {
    const overlayKey =
      definition.source === "models.json" &&
      (definition.keyless === true || definition.credentialRef !== undefined)
        ? await overlayProviderKey(definition, env)
        : undefined;
    const key =
      overlayKey !== undefined && overlayKey.ok
        ? overlayKey.key
        : overlayKey === undefined
          ? env[definition.apiKeyEnv]?.trim()
          : undefined;
    if ((overlayKey === undefined || overlayKey.ok) && (key || definition.keyless === true)) {
      if (key !== undefined && key.length > 0) {
        registerSafeSecrets([key]);
      }
      return {
        present: true,
        fingerprint: hashFingerprint([
          "custom",
          definition.id,
          definition.baseUrl ?? "",
          definition.keyless === true ? "keyless" : "keyed",
          key ?? "",
        ]),
        source: "custom",
      };
    }
    if (normalized !== "bedrock" || overlayBackendUnavailable("bedrock", env) === undefined) {
      return { present: false, fingerprint: "none", source: "none" };
    }
  }

  // Built-in AWS Bedrock route (`coreRouteProvider("bedrock", ...)` in backend-resolution.ts):
  // authenticates via AWS_BEARER_TOKEN_BEDROCK, AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY, or ambient AWS profile/IAM.
  if (normalized === "bedrock") {
    const bearerToken = env["AWS_BEARER_TOKEN_BEDROCK"]?.trim() ?? "";
    const accessKeyId = env["AWS_ACCESS_KEY_ID"]?.trim() ?? "";
    const secretAccessKey = env["AWS_SECRET_ACCESS_KEY"]?.trim() ?? "";
    const sessionToken = env["AWS_SESSION_TOKEN"]?.trim() ?? "";
    const profile = env["AWS_PROFILE"]?.trim() || env["AWS_DEFAULT_PROFILE"]?.trim() || "";
    const region = env["AWS_REGION"]?.trim() || env["AWS_DEFAULT_REGION"]?.trim() || "";
    const credsFile = env["AWS_SHARED_CREDENTIALS_FILE"]?.trim() ?? "";
    const configFile = env["AWS_CONFIG_FILE"]?.trim() ?? "";
    const webIdentity = env["AWS_WEB_IDENTITY_TOKEN_FILE"]?.trim() ?? "";
    registerSafeSecrets([bearerToken, secretAccessKey, sessionToken]);
    const hasExplicitEnv =
      bearerToken.length > 0 || (accessKeyId.length > 0 && secretAccessKey.length > 0);
    return {
      present: true,
      fingerprint: hashFingerprint([
        "bedrock-aws",
        bearerToken,
        accessKeyId,
        secretAccessKey,
        sessionToken,
        profile,
        region,
        credsFile,
        configFile,
        webIdentity,
      ]),
      source: hasExplicitEnv ? "env" : "none",
    };
  }

  return { present: false, fingerprint: "none", source: "none" };
}

/**
 * Re-check stored/environment credentials before dispatching a live model turn so a removed,
 * signed-out, or replaced key is never reused silently from in-memory provider state.
 */
export async function checkLiveCredentialBeforeTurn(options: {
  readonly vendor: string;
  readonly previousSnapshot: LiveCredentialSnapshot | undefined;
  readonly env?: NodeJS.ProcessEnv;
  readonly readCustomProviders?: (path: string) => string;
}): Promise<LiveCredentialCheckResult> {
  const current = await resolveLiveCredentialSnapshot(options.vendor, options.env, {
    ...(options.readCustomProviders !== undefined
      ? { readCustomProviders: options.readCustomProviders }
      : {}),
  });
  if (!current.present) {
    return {
      status: "removed",
      reason: `Credentials for "${options.vendor}" were signed out or removed. Run /login ${options.vendor} or /model to choose another configured provider.`,
    };
  }
  if (
    options.previousSnapshot !== undefined &&
    current.fingerprint !== options.previousSnapshot.fingerprint
  ) {
    return { status: "changed", snapshot: current };
  }
  return { status: "unchanged", snapshot: current };
}
