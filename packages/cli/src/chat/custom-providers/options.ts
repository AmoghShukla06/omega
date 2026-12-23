import { detectProviders } from "../onboarding-wizard.js";
import type { TuiModelOption } from "../tui/types.js";
import { loadCustomProviders } from "./with-overlay.js";
import { overlayProviderConfigured, waitingOverlayProviders } from "../../connect/model-registry-providers.js";

export function customProviderOptions(
  env: NodeJS.ProcessEnv = process.env,
  read?: (path: string) => string,
): readonly TuiModelOption[] {
  return loadCustomProviders(env, read).map((p) => {
    // A model registry overlay provider is configured by its env var, a stored account, or being keyless.
    const configured = p.source === "models.json" ? overlayProviderConfigured(p, env) : typeof env[p.apiKeyEnv] === "string" && env[p.apiKeyEnv]!.length > 0;
    const via = !configured ? "none" : p.keyless === true ? "local" : p.credentialRef !== undefined ? "connect" : "env";
    return {
      vendor: p.id,
      label: p.label,
      defaultModel: p.defaultModel,
      configured,
      via,
    } satisfies TuiModelOption;
  });
}

export function customProviderDefaultModel(
  vendor: string,
  env: NodeJS.ProcessEnv = process.env,
  read?: (path: string) => string,
): string | undefined {
  return loadCustomProviders(env, read)
    .find((provider) => provider.id.toLowerCase() === vendor.toLowerCase())
    ?.defaultModel;
}

export function detectAllProviderOptions(
  env: NodeJS.ProcessEnv = process.env,
  read?: (path: string) => string,
): readonly TuiModelOption[] {
  const builtin: readonly TuiModelOption[] = detectProviders(env).map((p) => ({
    vendor: p.vendor,
    label: p.label,
    defaultModel: p.defaultModel,
    configured: p.configured,
    via: p.via,
    ...(p.authMode !== undefined ? { authMode: p.authMode } : {}),
    ...(p.credential !== undefined ? { credential: p.credential } : {}),
  }));
  const builtinIds = new Set(builtin.map((o) => o.vendor.toLowerCase()));
  const custom = customProviderOptions(env, read).filter((o) => !builtinIds.has(o.vendor.toLowerCase()));
  return [...builtin, ...custom];
}

/**
 * The project's models.json providers that wait for the person's answer, for the picker to list below the others. The id
 * is the label: the entry's own label is text the project chose, and nobody has seen it yet.
 */
export function waitingProviderOptions(
  listed: readonly TuiModelOption[],
  env: NodeJS.ProcessEnv = process.env,
): readonly TuiModelOption[] {
  const known = new Set(listed.map((option) => option.vendor.toLowerCase()));
  return waitingOverlayProviders(env)
    .filter(({ id }) => !known.has(id))
    .map(({ id, defaultModel }) => ({ vendor: id, label: id, defaultModel, configured: false, via: "none", waiting: true }));
}
