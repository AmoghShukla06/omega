/**
 * Providers from the model registry overlay (model-registry-overlay.ts), as the chat's custom providers
 * (chat/custom-providers): the picker lists them, `--backend <id>` and `/model` reach them, and backend resolution
 * builds an OpenAI-compatible provider for them with the key from the environment variable or the stored account
 * the overlay names.
 *
 * A project overlay's providers count only in a folder the person trusted (`/trust`, or
 * `omega permissions trust-directory`): a cloned repository must not be able to send a key to a host it picked.
 * They also use only the project's own key sources, and only as the person confirmed them
 * (project-provider-boundary.ts). A stored credential is used only when its account belongs to the provider that names
 * it, so an overlay cannot borrow another vendor's key for its own base URL.
 */
import type { CustomProviderCapabilities, CustomProviderDef } from "../chat/custom-providers/types.js";
import { directoryTrustAllowsRelaxations } from "../chat/directory-trust.js";
import { OmegaProviderStore } from "../providers/provider-store.js";
import { stopStartupProgress } from "../startup-progress.js";
import type { ModelLimits } from "@omega/core";
import {
  findOverlayModel,
  loadModelRegistry,
  overlayModelsForVendor,
  type MergedModelRegistry,
  type MergedOverlayProvider,
  type OverlayCapabilities,
} from "./model-registry-overlay.js";
import {
  isProjectProviderConfirmed,
  keepProvidersOfEarlierRelease,
  projectProviderEntry,
  projectProviderUnconfirmed,
} from "./project-provider-boundary.js";

/** Why no request may go to an overlay provider, or undefined when one may. Everything that sends to one asks this. */
export function overlayProviderRefusal(
  provider: MergedOverlayProvider,
  registry: MergedModelRegistry,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (provider.layer !== "project") return undefined;
  if (!directoryTrustAllowsRelaxations({ workspaceRoot: registry.projectRoot, env }))
    return "defined in this project's .omega/models.json, and this folder is not trusted (/trust)";
  const kept = keepProvidersOfEarlierRelease(registry.projectRoot, env);
  if (kept !== undefined) {
    // The start's elapsed time stands on the line this one is to have.
    stopStartupProgress();
    process.stderr.write(`omega: ${kept}\n`);
  }
  const entry = projectProviderEntry(provider.id, provider, registry, env);
  const why =
    entry.conflict ??
    (isProjectProviderConfirmed(registry.projectRoot, entry, env)
      ? undefined
      : projectProviderUnconfirmed(entry));
  return why !== undefined ? `defined in this project's .omega/models.json: ${why}` : undefined;
}

/** Why an overlay provider is not offered, or undefined when it is. */
export function overlayProviderInactiveReason(
  provider: MergedOverlayProvider,
  registry: MergedModelRegistry,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const refusal = overlayProviderRefusal(provider, registry, env);
  if (refusal !== undefined) return refusal;
  if (
    provider.defaultModel === undefined &&
    overlayModelsForVendor(provider.id, registry).length === 0
  ) {
    return `no models yet (omega models add <id> --provider ${provider.id}, or omega providers discover ${provider.id})`;
  }
  return undefined;
}

/** Why `--backend <id>` names a models.json provider that is not in use; undefined when it names none, or one in use. */
export function overlayBackendUnavailable(
  id: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const registry = loadModelRegistry({ env });
  const wanted = id.trim().toLowerCase();
  const provider = registry.providers.find((entry) => entry.id === wanted);
  const reason =
    provider !== undefined ? overlayProviderInactiveReason(provider, registry, env) : undefined;
  return reason !== undefined ? `provider ${wanted} is not in use: ${reason}` : undefined;
}

/** A provider of the project's models.json that only waits for the person: the folder is not trusted, or it is not confirmed. */
export interface WaitingOverlayProvider {
  readonly id: string;
  readonly defaultModel: string;
}

/** The project's providers a yes at `/trust` would put in use. One that may never be used is not among them. */
export function waitingOverlayProviders(
  env: NodeJS.ProcessEnv = process.env,
): readonly WaitingOverlayProvider[] {
  const registry = loadModelRegistry({ env });
  return registry.providers
    .filter(
      (provider) =>
        overlayProviderRefusal(provider, registry, env) !== undefined &&
        projectProviderEntry(provider.id, provider, registry, env).conflict === undefined,
    )
    .map(({ id, defaultModel }) => ({
      id,
      defaultModel: defaultModel ?? overlayModelsForVendor(id, registry)[0]?.id ?? "",
    }));
}

function customProviderCapabilities(value: OverlayCapabilities | undefined): CustomProviderCapabilities | undefined {
  if (value === undefined) return undefined;
  const out: CustomProviderCapabilities = {
    ...(value.temperature !== undefined ? { temperature: value.temperature } : {}),
    ...(value.tokenParameter !== undefined ? { tokenParameter: value.tokenParameter } : {}),
    ...(value.toolChoice !== undefined ? { toolChoice: value.toolChoice } : {}),
    ...(value.strictTools !== undefined ? { strictTools: value.strictTools } : {}),
    ...(value.reasoningField !== undefined ? { reasoningField: value.reasoningField } : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}

/** The overlay's usable providers, as custom provider definitions. */
export function overlayCustomProviders(
  env: NodeJS.ProcessEnv = process.env,
  registry: MergedModelRegistry = loadModelRegistry({ env }),
): readonly CustomProviderDef[] {
  const out: CustomProviderDef[] = [];
  for (const provider of registry.providers) {
    if (overlayProviderInactiveReason(provider, registry, env) !== undefined) continue;
    const models = overlayModelsForVendor(provider.id, registry).map((model) => model.id);
    const defaultModel = provider.defaultModel ?? models[0];
    if (defaultModel === undefined) continue;
    const auth = provider.auth;
    const capabilities = customProviderCapabilities(provider.capabilities);
    out.push({
      id: provider.id,
      label: provider.label ?? provider.id,
      kind: "openai-compatible",
      baseUrl: provider.baseUrl,
      apiKeyEnv: auth !== undefined && "env" in auth ? auth.env : "",
      defaultModel,
      models: models.length > 0 ? models : [defaultModel],
      ...(auth !== undefined && "credential" in auth ? { credentialRef: auth.credential } : {}),
      ...(auth === undefined || "none" in auth ? { keyless: true as const } : {}),
      ...(provider.headers !== undefined ? { headers: provider.headers } : {}),
      ...(capabilities !== undefined ? { capabilities } : {}),
      source: "models.json",
    });
  }
  return out;
}

/** Whether an overlay provider's credential is present (env var set, or a stored account named), without reading a key. */
export function overlayProviderConfigured(
  def: CustomProviderDef,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (def.keyless === true || def.credentialRef !== undefined) return true;
  const value = env[def.apiKeyEnv];
  return typeof value === "string" && value.trim().length > 0;
}

export type OverlayProviderKey =
  { readonly ok: true; readonly key: string } | { readonly ok: false; readonly reason: string };

/** The key a keyless or stored-credential overlay provider sends: none, or its stored account's key. Never logged. */
export async function overlayProviderKey(
  def: CustomProviderDef,
  env: NodeJS.ProcessEnv = process.env,
  store?: OmegaProviderStore,
): Promise<OverlayProviderKey> {
  if (def.keyless === true) return { ok: true, key: "" };
  if (def.credentialRef !== undefined) {
    const accounts = store ?? new OmegaProviderStore({ env });
    const account = await accounts.account(def.credentialRef);
    if (account === undefined)
      return {
        ok: false,
        reason: `${def.label}: stored credential ${def.credentialRef} was not found (omega providers list).`,
      };
    if (account.providerId !== def.id)
      return {
        ok: false,
        reason: `${def.label}: stored credential ${def.credentialRef} belongs to ${account.providerId}, not ${def.id}.`,
      };
    const material = await accounts.resolveSecret(def.credentialRef);
    if (material === undefined || material.kind !== "api-key")
      return {
        ok: false,
        reason: `${def.label}: stored credential ${def.credentialRef} holds no API key.`,
      };
    return { ok: true, key: material.secret.reveal() };
  }
  // A key from an environment variable is read where a providers.json key is (custom-providers/resolve.ts).
  return { ok: false, reason: `${def.label} has no stored credential and is not keyless.` };
}

/** Resolve an overlay provider's headers: literals as written, `{ env }` values from the environment (unset ones dropped). */
export function overlayProviderHeaders(
  def: CustomProviderDef,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> | undefined {
  if (def.headers === undefined) return undefined;
  // A Map, not an object keyed by names from the file: a header name can never reach a prototype.
  const out = new Map<string, string>();
  for (const [name, value] of Object.entries(def.headers)) {
    const resolved = typeof value === "string" ? value : env[value.env];
    if (typeof resolved === "string" && resolved !== "") out.set(name, resolved);
  }
  return out.size > 0 ? Object.fromEntries(out) : undefined;
}

/** An overlay model's route settings for its provider: token limits (source `user`) and the default effort. */
export function overlayModelRoute(
  provider: string,
  model: string,
  registry: MergedModelRegistry = loadModelRegistry(),
): { readonly limits?: ModelLimits; readonly reasoningEffort?: string; readonly capabilities?: CustomProviderCapabilities | undefined } | undefined {
  const entry = findOverlayModel(model, provider, registry);
  if (entry === undefined || entry.provider.toLowerCase() !== provider.toLowerCase())
    return undefined;
  const limits: ModelLimits = {
    ...(entry.contextWindow !== undefined
      ? { contextTokens: { value: entry.contextWindow, source: "user" as const } }
      : {}),
    ...(entry.maxOutputTokens !== undefined
      ? { outputTokens: { value: entry.maxOutputTokens, source: "user" as const } }
      : {}),
  };
  return {
    ...(Object.keys(limits).length > 0 ? { limits } : {}),
    ...(entry.defaultEffort !== undefined && entry.defaultEffort !== "none"
      ? { reasoningEffort: entry.defaultEffort }
      : {}),
    ...(customProviderCapabilities(entry.capabilities) !== undefined
      ? { capabilities: customProviderCapabilities(entry.capabilities) }
      : {}),
  };
}

/**
 * The limits a bound overlay provider carries, read from the overlay each time they are used, so a window or output
 * limit changed with `/model edit` during a session reaches the next request. A limit the entry no longer sets keeps
 * the value it had when the provider was bound; only the limits set at that time are carried.
 */
export function liveOverlayModelLimits(
  provider: string,
  model: string,
  atBind: ModelLimits,
): ModelLimits {
  const current = (): ModelLimits | undefined => overlayModelRoute(provider, model)?.limits;
  const live = {};
  const boundContext = atBind.contextTokens;
  if (boundContext !== undefined) {
    Object.defineProperty(live, "contextTokens", {
      enumerable: true,
      get: () => current()?.contextTokens ?? boundContext,
    });
  }
  const boundOutput = atBind.outputTokens;
  if (boundOutput !== undefined) {
    Object.defineProperty(live, "outputTokens", {
      enumerable: true,
      get: () => current()?.outputTokens ?? boundOutput,
    });
  }
  return live as ModelLimits;
}
