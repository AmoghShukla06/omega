import { CONNECT_VENDORS } from "../../connect/backend.js";
import { overlayCustomProviders } from "../../connect/model-registry-providers.js";
import { loadCustomProviders as loadProvidersFile } from "./load.js";
import type { CustomProviderDef } from "./types.js";

/**
 * The chat's custom providers: providers.json first, then the providers of the model registry overlay
 * (~/.omega/models.json, and a trusted project's .omega/models.json); a providers.json entry with the same id wins.
 * An injected `read` is a test pinning providers.json alone, so the overlay is left out.
 */
export function loadCustomProviders(
  env: NodeJS.ProcessEnv = process.env,
  read?: (path: string) => string,
): readonly CustomProviderDef[] {
  const fromFile = read !== undefined ? loadProvidersFile(env, read) : loadProvidersFile(env);
  if (read !== undefined) return fromFile;
  const reserved = new Set<string>(CONNECT_VENDORS.map((vendor) => vendor.toLowerCase()));
  const seen = new Set(fromFile.map((def) => def.id.toLowerCase()));
  const fromOverlay = overlayCustomProviders(env).filter(
    (def) => !seen.has(def.id.toLowerCase()) && !reserved.has(def.id.toLowerCase()),
  );
  return [...fromFile, ...fromOverlay];
}
