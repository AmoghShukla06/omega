import { resolveOneKeyGateway, resolveVertexCredentialsPath, VERTEX_CREDENTIAL_ENV_KEYS } from "@omega/core";
import { findClaudeCodeBinary } from "@omega/code-worker-adapter";
import { gatewayCompletionsBaseUrl } from "../gateway-auth-store.js";
import { CONNECT_VENDORS, VENDOR_PROFILES } from "../connect/backend.js";
import type { ConnectVendor } from "../connect/store.js";
import { VERTEX_CREDENTIALS_ENV, VERTEX_DEFAULT_MODEL, VERTEX_MODEL_ENV } from "./vertex-backend.js";
export {
  CHAT_PROVIDER_CATALOG,
  chatProviderBackendChoices,
  chatProviderBackendId,
  chatProviderCatalog,
  chatProviderCatalogEntryForBackend,
  chatProviderDefaultModel,
  type ChatProviderCatalogEntry,
  type ChatProviderCredentialMode,
} from "./provider-catalog-data.js";
import {
  chatProviderBackendId,
  chatProviderCatalogEntryForBackend,
  type ChatProviderCatalogEntry,
} from "./provider-catalog-data.js";

export function chatProviderCredentialEnv(backend: string | undefined): string | undefined {
  return chatProviderCatalogEntryForBackend(backend)?.apiKeyEnv;
}

/** False for a keyless local server: `omega chat --backend ollama` resolves and answers with no key (connect/backend.ts). */
export function chatProviderCredentialRequired(backend: string | undefined): boolean {
  const entry = chatProviderCatalogEntryForBackend(backend);
  return entry?.keyless !== true && (entry?.credential === "omega-connect" || entry?.credential === "service-account");
}

export function chatProviderVendor(backend: string | undefined): ConnectVendor | undefined {
  return chatProviderCatalogEntryForBackend(backend)?.vendor;
}

export function parseChatProviderBackendAnswer(value: string, fallback: string): string {
  const entry = chatProviderCatalogEntryForBackend(value);
  return entry !== undefined ? entry.backend : fallback;
}

export function chatProviderSetupDetail(backend: string, model: string): string {
  const entry = chatProviderCatalogEntryForBackend(backend);
  if (entry?.credential === "none") {
    return `${entry.backend} / ${model}; local no-secret provider ready`;
  }
  if (entry?.credential === "gateway") {
    return `${entry.backend} / ${model}; gateway runtime provider`;
  }
  if (entry?.credential === "omega-connect") {
    return `${entry.backend} / ${model}; ${entry.label} via Omega Connect${entry.apiKeyEnv !== undefined ? ` or ${entry.apiKeyEnv}` : ""}`;
  }
  if (entry?.credential === "service-account") {
    return `${entry.backend} / ${model}; ${entry.label}${entry.apiKeyEnv !== undefined ? ` via ${entry.apiKeyEnv}` : ""}`;
  }
  if (entry?.credential === "local-cli") {
    return `${entry.backend} / ${model}; ${entry.label} via local \`claude\` CLI (no token stored by Omega)`;
  }
  return `${backend} / ${model}`;
}

function credentialEnvironmentStatus(
  entry: ChatProviderCatalogEntry & { readonly apiKeyEnv: string },
  env: NodeJS.ProcessEnv | undefined
): { readonly name: string; readonly present: boolean } {
  if (entry.credential === "service-account") {
    return {
      name: VERTEX_CREDENTIAL_ENV_KEYS.find((name) => env?.[name]?.trim()) ?? VERTEX_CREDENTIAL_ENV_KEYS.join(", "),
      present: resolveVertexCredentialsPath(env ?? {}) !== undefined
    };
  }
  return { name: entry.apiKeyEnv, present: typeof env?.[entry.apiKeyEnv] === "string" && env[entry.apiKeyEnv]!.length > 0 };
}

/** Ollama or LM Studio on this machine: it answers with no key, so its check passes without one. */
function keylessLocalServerCheck(entry: ChatProviderCatalogEntry): { readonly level: "recommended"; readonly ok: true; readonly detail: string } {
  const optional = entry.apiKeyEnv !== undefined ? ` (${entry.apiKeyEnv} is optional, sent when set)` : "";
  return { level: "recommended", ok: true, detail: `${entry.backend} is a local server; no key needed${optional}` };
}

function oneKeyGatewayConfiguredForVendor(
  vendor: string,
  env: NodeJS.ProcessEnv | undefined
): boolean {
  if (!env) return false;
  if (vendor === "azure" || vendor === "bedrock") return false;
  const effectiveEnv =
    !env["AGENTCC_BASE_URL"]?.trim() && env["OMEGA_GATEWAY_URL"]?.trim()
      ? { ...env, AGENTCC_BASE_URL: gatewayCompletionsBaseUrl(env["OMEGA_GATEWAY_URL"]) }
      : env;
  return resolveOneKeyGateway(effectiveEnv).configured;
}

export function chatProviderCredentialCheck(
  backend: string,
  env: NodeJS.ProcessEnv | undefined,
  storedCredentialBackends?: readonly string[]
): { readonly level: "recommended"; readonly ok: boolean; readonly detail: string; readonly next?: string } {
  const entry = chatProviderCatalogEntryForBackend(backend);
  if (entry?.credential === "none") {
    return {
      level: "recommended",
      ok: true,
      detail: "offline echo backend; no credential required"
    };
  }
  if (entry?.keyless === true) {
    return keylessLocalServerCheck(entry);
  }
  if (entry?.credential === "gateway") {
    return {
      level: "recommended",
      ok: true,
      detail: entry.apiKeyEnv !== undefined
        ? `${entry.backend} credentials are managed by gateway runtime env (${entry.apiKeyEnv} optional)`
        : `${entry.backend} credentials are managed by gateway runtime env`
    };
  }
  if (entry?.credential === "local-cli") {
    const found = findClaudeCodeBinary({ env: env ?? process.env });
    return found.ok
      ? {
          level: "recommended",
          ok: true,
          detail: `local claude CLI found (${found.path}); uses your Claude Code sign-in`
        }
      : {
          level: "recommended",
          ok: false,
          detail: found.reason,
          next: "install Claude Code and run `omega login --reuse`"
        };
  }
  if (
    (entry?.credential === "omega-connect" || entry?.credential === "service-account") &&
    entry.apiKeyEnv !== undefined
  ) {
    const { name, present } = credentialEnvironmentStatus({ ...entry, apiKeyEnv: entry.apiKeyEnv }, env);
    // "service-account" vendors (vertex) have no Connect store entry, so this is always false for
    // them — harmless, `present` alone carries the check.
    const storedPresent = storedCredentialBackends?.some((storedBackend) => chatProviderBackendId(storedBackend) === entry.backend) === true;
    const oneKeyPresent = !present && !storedPresent && entry.credential === "omega-connect" && oneKeyGatewayConfiguredForVendor(entry.backend, env);
    return {
      level: "recommended",
      ok: present || storedPresent || oneKeyPresent,
      detail: present
        ? `${name} present (value redacted)`
        : storedPresent
          ? `${entry.backend} stored credential present (value redacted)`
          : oneKeyPresent
            ? "AGENTCC_API_KEY present (via Future AGI gateway, value redacted)"
            : `${name} not present in this chat environment and no stored ${entry.backend} credential found`,
      ...(!present && !storedPresent && !oneKeyPresent ? { next: "omega setup" } : {})
    };
  }
  return {
    level: "recommended",
    ok: true,
    detail: `${backend} credentials are managed outside chat verify`
  };
}

export function chatProviderSmokeCredentialCheck(
  backend: string,
  env: NodeJS.ProcessEnv | undefined,
  storedCredentialBackends: readonly string[] | undefined
): { readonly level: "required" | "recommended"; readonly ok: boolean; readonly detail: string; readonly next?: string } {
  const entry = chatProviderCatalogEntryForBackend(backend);
  if (entry?.credential === "none") {
    return {
      level: "required",
      ok: true,
      detail: "offline echo backend; no credential required"
    };
  }
  if (entry?.keyless === true) {
    return keylessLocalServerCheck(entry);
  }
  if (entry?.credential === "gateway") {
    return {
      level: "recommended",
      ok: true,
      detail: entry.apiKeyEnv !== undefined
        ? `${entry.backend} credentials are managed by gateway runtime env (${entry.apiKeyEnv} optional)`
        : `${entry.backend} credentials are managed by gateway runtime env`
    };
  }
  if (entry?.credential === "local-cli") {
    const found = findClaudeCodeBinary({ env: env ?? process.env });
    return found.ok
      ? {
          level: "required",
          ok: true,
          detail: `local claude CLI found (${found.path}); uses your Claude Code sign-in`
        }
      : {
          level: "required",
          ok: false,
          detail: found.reason,
          next: "install Claude Code and run `omega login --reuse`"
        };
  }
  if (
    (entry?.credential === "omega-connect" || entry?.credential === "service-account") &&
    entry.apiKeyEnv !== undefined
  ) {
    const { name, present: envPresent } = credentialEnvironmentStatus({ ...entry, apiKeyEnv: entry.apiKeyEnv }, env);
    const storedPresent = storedCredentialBackends?.some((storedBackend) => chatProviderBackendId(storedBackend) === entry.backend) === true;
    const oneKeyPresent = !envPresent && !storedPresent && entry.credential === "omega-connect" && oneKeyGatewayConfiguredForVendor(entry.backend, env);
    return {
      level: "required",
      ok: envPresent || storedPresent || oneKeyPresent,
      detail: envPresent
        ? `${name} present (value redacted)`
        : storedPresent
          ? `${entry.backend} stored credential present (value redacted)`
          : oneKeyPresent
            ? "AGENTCC_API_KEY present (via Future AGI gateway, value redacted)"
            : `${name} not present and no stored ${entry.backend} credential found`,
      ...(!envPresent && !storedPresent && !oneKeyPresent ? { next: "omega setup or set credential env var" } : {})
    };
  }
  return {
    level: "recommended",
    ok: true,
    detail: `${backend} credentials are managed outside setup smoke`
  };
}
