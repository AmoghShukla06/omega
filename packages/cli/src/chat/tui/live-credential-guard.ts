import { createHash } from "node:crypto";
import { getProviderCredential, normalizeProviderId } from "../../auth/keyring.js";
import { vendorEnvApiKey } from "../../connect/backend.js";
import { registerHeldSecretValues } from "../../connect/known-secret-values.js";
import { overlayProviderKey } from "../../connect/model-registry-providers.js";
import { OmegaConnectStore, isUnusedClaudeToken } from "../../connect/store.js";
import { loadGatewayAuth } from "../../gateway-auth-store.js";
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
  readonly source: "env" | "store" | "gateway" | "custom" | "none";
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

function hashFingerprint(parts: readonly string[]): string {
  const hash = createHash("sha256");
  for (const part of parts) {
    hash.update(part);
    hash.update("\u0000");
  }
  return hash.digest("hex");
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

/**
 * Inspect current disk and environment credentials for `vendor` and return a secret-free
 * fingerprint representing the active credential material. Raw secrets are never returned.
 */
export async function resolveLiveCredentialSnapshot(
  vendor: string,
  env: NodeJS.ProcessEnv = process.env,
  options: { readonly readCustomProviders?: (path: string) => string } = {},
): Promise<LiveCredentialSnapshot> {
  const normalized = vendor.trim().toLowerCase();
  if (!isCredentialCheckedVendor(normalized)) {
    return { present: true, fingerprint: `keyless:${normalized}`, source: "none" };
  }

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
    return { present: false, fingerprint: "none", source: "none" };
  }

  if (isTuiConnectVendor(normalized)) {
    const parts: string[] = ["connect-vendor", normalized];
    let present = false;
    let source: LiveCredentialSnapshot["source"] = "none";
    const secretsToHold: string[] = [];

    const connectStore = new OmegaConnectStore({ env });
    const loaded = await connectStore.load().catch(() => undefined);
    const connectCred = loaded?.credentials[normalized];
    if (connectCred !== undefined && !isUnusedClaudeToken(normalized, connectCred.authMode)) {
      const secret = connectCred.secret.reveal();
      if (secret.length > 0) {
        present = true;
        source = "store";
        secretsToHold.push(secret);
        if (connectCred.refreshToken !== undefined) {
          secretsToHold.push(connectCred.refreshToken.reveal());
        }
        parts.push(
          "connect",
          connectCred.authMode,
          secret,
          connectCred.refreshToken?.reveal() ?? "",
        );
      }
    }

    const providerStore = env["OMEGA_PROVIDERS_FILE"]?.trim()
      ? new OmegaProviderStore({ env })
      : new OmegaProviderStore({ env, dir: connectStore.dir });
    const accounts = (await providerStore.accountsFor(normalized).catch(() => [])).filter(
      (acct) => (Object.hasOwn(acct, "provenance") ? acct.provenance : undefined) !== "connect-v1",
    );
    for (const acct of accounts) {
      const material = await providerStore.resolveSecret(acct.id).catch(() => undefined);
      if (material === undefined) continue;
      if (material.kind === "api-key") {
        const raw = material.secret.reveal();
        if (raw.length > 0) {
          present = true;
          if (source === "none") source = "store";
          secretsToHold.push(raw);
          parts.push("provider-v2", acct.id, "api-key", raw);
        }
      } else if (material.kind === "oauth") {
        const raw = material.access.reveal();
        if (raw.length > 0) {
          present = true;
          if (source === "none") source = "store";
          secretsToHold.push(raw);
          if (material.refresh !== undefined) secretsToHold.push(material.refresh.reveal());
          parts.push("provider-v2", acct.id, "oauth", raw, material.refresh?.reveal() ?? "");
        }
      }
    }

    const authProviderId = normalizeProviderId(normalized);
    if (authProviderId !== undefined) {
      const keyringCred = getProviderCredential(authProviderId, env);
      if (
        keyringCred !== undefined &&
        keyringCred.accessToken.length > 0 &&
        !isUnusedClaudeToken(
          normalized,
          keyringCred.authMethod === "oauth_pkce" || keyringCred.authMethod === "oauth_device"
            ? "oauth"
            : "apiKey",
        )
      ) {
        present = true;
        if (source === "none") source = "store";
        secretsToHold.push(keyringCred.accessToken);
        if (keyringCred.refreshToken !== undefined) secretsToHold.push(keyringCred.refreshToken);
        parts.push(
          "auth-keyring",
          keyringCred.authMethod,
          keyringCred.accessToken,
          keyringCred.refreshToken ?? "",
        );
      }
    }

    const envKey = vendorEnvApiKey(normalized, env);
    if (envKey !== undefined && envKey.value.trim().length > 0) {
      present = true;
      if (source === "none") source = "env";
      secretsToHold.push(envKey.value);
      parts.push("env", envKey.envVar, envKey.value);
    }

    registerSafeSecrets(secretsToHold);
    if (!present) {
      return { present: false, fingerprint: "none", source: "none" };
    }
    return { present: true, fingerprint: hashFingerprint(parts), source };
  }

  // Custom provider (defined in ~/.omega/models.json, .omega/models.json, or providers.json).
  const definition = loadCustomProviders(env, options.readCustomProviders).find(
    (provider) => provider.id.toLowerCase() === normalized,
  );
  if (definition === undefined) {
    return { present: false, fingerprint: "none", source: "none" };
  }
  const overlayKey =
    definition.source === "models.json" &&
    (definition.keyless === true || definition.credentialRef !== undefined)
      ? await overlayProviderKey(definition, env)
      : undefined;
  if (overlayKey !== undefined && !overlayKey.ok) {
    return { present: false, fingerprint: "none", source: "none" };
  }
  const key =
    overlayKey !== undefined && overlayKey.ok ? overlayKey.key : env[definition.apiKeyEnv]?.trim();
  if (!key && definition.keyless !== true) {
    return { present: false, fingerprint: "none", source: "none" };
  }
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
