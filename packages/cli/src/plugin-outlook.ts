/**
 * What `omega plugins` says about how a plugin's local servers run: found out by the trial start a chat makes, not read
 * from the manifest, which can only ask.
 */
import type { InstalledOmegaPlugin } from "@omega/core";
import type { ChatMcpServerConfig } from "./chat/config.js";
import { pluginServerOutlooks, type PluginServerOutlook } from "./chat/plugin-confinement.js";
import { pluginSandboxOf } from "./chat/plugin-mcp-servers.js";
import { maskForDisplay } from "./environment-variable-name.js";

/** How each local server of the plugin would run now, by the name it has in a chat. */
export async function pluginServersNow(
  plugin: InstalledOmegaPlugin,
  env: NodeJS.ProcessEnv,
): Promise<ReadonlyMap<string, PluginServerOutlook>> {
  const servers: ChatMcpServerConfig[] = plugin.manifest.contributes.mcpServers
    .filter((server) => server.command !== undefined)
    .map((server) => ({
      name: `${plugin.id}.${server.name}`,
      command: server.command!,
      pluginId: plugin.id,
      pluginSandbox: pluginSandboxOf(plugin, server, false, env),
    }));
  const outlooks = await pluginServerOutlooks(servers, env);
  return new Map(servers.map((server, index) => [server.name, outlooks[index]!]));
}

const because = (outlook: PluginServerOutlook): string =>
  outlook.cause === undefined ? "" : ` (${outlook.cause})`;

/** One line on how a server runs now. `answered`: the user said No to running it without limits. */
export function sandboxNowLine(
  outlook: PluginServerOutlook,
  network: readonly string[],
  answered: boolean,
): string {
  if (outlook.runs === "confined")
    return `confined · ${network.length > 0 ? `network only to ${maskForDisplay(network.join(", "))}` : "no network"}`;
  const asks = outlook.reason === "manifest";
  if (outlook.runs === "without-limits")
    return `none: it runs without limits, with your full access, because you allowed it${asks ? "" : ` where this computer cannot limit it${because(outlook)}`}`;
  const why = asks
    ? "asks to run without limits (confine: false), with your full access"
    : `none on this computer${because(outlook)}, so it would run without limits, with your full access`;
  if (outlook.managed)
    return `none on this computer${because(outlook)}, and managed policy keeps plugin servers confined - it does not start here`;
  return `${why} - ${answered ? "you said No, so it does not start" : "Omega asks you before it first starts"}`;
}

/** What `omega plugins enable <id> --unconfined` changed, true for this computer as it is now. */
export function allowedWithoutLimitsLine(
  outlooks: ReadonlyMap<string, PluginServerOutlook>,
): string {
  const all = [...outlooks];
  if (all.length === 0) return "It has no local server, so this changes nothing.";
  if (all[0]![1].managed)
    return "This changes nothing: managed policy keeps plugin servers confined.";
  const without = all.filter(([, { runs }]) => runs === "without-limits");
  const later = "A changed or moved plugin is asked about again.";
  if (without.length === 0)
    return `This changes nothing for now: this computer can limit its servers, so they stay in the sandbox. They run without limits, with your full access, only where that is not so. ${later}`;
  const causes = [
    ...new Set(without.flatMap(([, { cause }]) => (cause === undefined ? [] : [cause]))),
  ];
  const which =
    without.length === all.length
      ? "Its servers run"
      : `${without.map(([name]) => name).join(", ")} ${without.length === 1 ? "runs" : "run"}`;
  return `${which} without limits from the next start, with your full access${causes.length === 0 ? "" : `, because this computer cannot limit them (${causes.join("; ")})`}. ${later}`;
}
