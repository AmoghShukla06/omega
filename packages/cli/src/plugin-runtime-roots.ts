import { resolveOmegaPluginAvailability } from "@omega/core";
import { omegaCliVersion, pluginIntegrityCheck, readPluginRegistry } from "./plugin-store.js";

/** Installed, enabled plugin roots whose approved tree is still intact. */
export interface InstalledPluginRoot {
  readonly id: string;
  readonly root: string;
}

export function installedPluginRoots(
  env: NodeJS.ProcessEnv = process.env,
  options: { readonly includeNeedsConfig?: boolean } = {},
): readonly InstalledPluginRoot[] {
  const roots: InstalledPluginRoot[] = [];
  for (const plugin of readPluginRegistry(env).plugins) {
    const availability = resolveOmegaPluginAvailability(plugin, {
      env: env as Record<string, string | undefined>,
      omegaVersion: omegaCliVersion(),
      integrityOf: pluginIntegrityCheck,
    });
    if (
      availability.status !== "available" &&
      !(options.includeNeedsConfig === true && availability.status === "needs-config")
    )
      continue;
    roots.push({ id: plugin.id, root: plugin.root });
  }
  return roots;
}
