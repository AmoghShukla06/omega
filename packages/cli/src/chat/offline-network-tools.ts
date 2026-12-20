import type { RuntimeMiddleware, ToolCall, ToolDefinition, ToolResult } from "@omega/core";

export const OFFLINE_NETWORK_TOOL_NAMES = new Set([
  "web_search",
  "web_fetch",
  "web_fetch_many",
  "fetch_url",
]);

export const OFFLINE_NETWORK_REFUSAL =
  "OMEGA_OFFLINE=1 blocks network tools: web search, web fetch, browser tools, and remote MCP tools are disabled. Unset OMEGA_OFFLINE to enable this tool.";

export function isOmegaOffline(env: Readonly<Record<string, string | undefined>>): boolean {
  return env.OMEGA_OFFLINE === "1";
}

export function filterOfflineNetworkTools(tools: readonly ToolDefinition[]): {
  readonly tools: ToolDefinition[];
  readonly removed: readonly string[];
} {
  const removed: string[] = [];
  const kept = tools.filter((tool) => {
    const blocked = OFFLINE_NETWORK_TOOL_NAMES.has(tool.name) || tool.name.startsWith("browser_");
    if (blocked) removed.push(tool.name);
    return !blocked;
  });
  return { tools: kept, removed };
}

export function offlineMcpToolPrefix(serverName: string): string {
  return `${serverName.replace(/[^A-Za-z0-9_.-]/g, "_")}_`;
}

function isBlockedOfflineTool(name: string, mcpPrefixes: readonly string[]): boolean {
  return (
    OFFLINE_NETWORK_TOOL_NAMES.has(name) ||
    name.startsWith("browser_") ||
    mcpPrefixes.some((prefix) => name.startsWith(prefix))
  );
}

export function createOfflineNetworkToolsMiddleware(
  mcpPrefixes: readonly string[] = [],
): RuntimeMiddleware {
  return {
    name: "omega-offline-network-tools",
    beforeTool(call: ToolCall): { readonly result: ToolResult } | undefined {
      if (!isBlockedOfflineTool(call.name, mcpPrefixes)) return undefined;
      return {
        result: {
          id: call.id,
          name: call.name,
          ok: false,
          content: { error: OFFLINE_NETWORK_REFUSAL },
          error: OFFLINE_NETWORK_REFUSAL,
          metadata: { offlineNetworkTool: true },
        },
      };
    },
  };
}
