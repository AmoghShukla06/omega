import { describe, expect, it } from "vitest";
import type { ToolCall, ToolDefinition } from "@omega/core";
import {
  createOfflineNetworkToolsMiddleware,
  filterOfflineNetworkTools,
  isOmegaOffline,
  offlineMcpToolPrefix,
  OFFLINE_NETWORK_REFUSAL,
} from "./offline-network-tools.js";

const tool = (name: string): ToolDefinition => ({
  name,
  description: name,
  inputSchema: { type: "object" },
  execute: () => ({ ok: true }),
});

const call = (name: string): ToolCall => ({ id: `${name}-1`, name, arguments: {} });

describe("OMEGA_OFFLINE network tool policy", () => {
  it("recognizes only the explicit offline switch", () => {
    expect(isOmegaOffline({ OMEGA_OFFLINE: "1" })).toBe(true);
    expect(isOmegaOffline({ OMEGA_OFFLINE: "true" })).toBe(false);
    expect(isOmegaOffline({})).toBe(false);
  });

  it("removes built-in web and browser tools while retaining local tools", () => {
    const result = filterOfflineNetworkTools([
      tool("file_read"),
      tool("web_search"),
      tool("web_fetch"),
      tool("web_fetch_many"),
      tool("fetch_url"),
      tool("browser_navigate"),
    ]);
    expect(result.tools.map((entry) => entry.name)).toEqual(["file_read"]);
    expect(result.removed).toEqual([
      "web_search",
      "web_fetch",
      "web_fetch_many",
      "fetch_url",
      "browser_navigate",
    ]);
  });

  it("returns a clear refusal for a stale web or remote MCP call", async () => {
    const middleware = createOfflineNetworkToolsMiddleware([offlineMcpToolPrefix("docs")]);
    for (const name of ["web_search", "web_fetch", "docs_lookup"]) {
      const result = await middleware.beforeTool!(call(name), {
        turn: 0,
        state: new Map(),
      } as never);
      expect(result).toMatchObject({ result: { ok: false, name, error: OFFLINE_NETWORK_REFUSAL } });
    }
    expect(
      await middleware.beforeTool!(call("file_read"), { turn: 0, state: new Map() } as never),
    ).toBeUndefined();
  });
});
