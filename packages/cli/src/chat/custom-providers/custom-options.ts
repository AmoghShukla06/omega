import { overlayProviderConfigured } from "../../connect/model-registry-providers.js";
import type { TuiModelOption } from "../tui/types.js";
import { loadCustomProviders } from "./with-overlay.js";

/** The providers the user added, as the model options every picker and both setup wizards list. */
export function customProviderOptions(
  env: NodeJS.ProcessEnv = process.env,
  read?: (path: string) => string,
): readonly TuiModelOption[] {
  return loadCustomProviders(env, read).map((p) => {
    // A model registry overlay provider is configured by its env var, a stored account, or being keyless.
    const configured =
      p.source === "models.json"
        ? overlayProviderConfigured(p, env)
        : typeof env[p.apiKeyEnv] === "string" && env[p.apiKeyEnv]!.length > 0;
    const via = !configured
      ? "none"
      : p.keyless === true
        ? "local"
        : p.credentialRef !== undefined
          ? "connect"
          : "env";
    return {
      vendor: p.id,
      label: p.label,
      defaultModel: p.defaultModel,
      configured,
      via,
    } satisfies TuiModelOption;
  });
}
