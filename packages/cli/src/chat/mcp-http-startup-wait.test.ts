import type { McpClient } from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import type { ChatMcpServerConfig } from "./config.js";
import { loadChatMcpTools, resetMcpLiveGateForTests } from "./mcp-bridge.js";

describe("the wait for a remote server when a chat starts", () => {
  afterEach(resetMcpLiveGateForTests);

  it("is the short one for a remote server only", async () => {
    const answersAfter = (ms: number): McpClient => ({
      async listTools() {
        await new Promise((resolve) => {
          setTimeout(resolve, ms);
        });
        return [{ name: "t", inputSchema: { type: "object" as const } }];
      },
      async callTool() {
        return {};
      },
    });
    const servers: ChatMcpServerConfig[] = [
      { name: "remote", url: "https://mcp.test/x" },
      { name: "quick", url: "https://mcp.test/y" },
      { name: "local", command: "x" },
      // A plugin's server cannot be loaded later by name, so it keeps the full wait.
      { name: "plugin", url: "https://mcp.test/z", pluginId: "p" },
    ];
    const result = await loadChatMcpTools(
      servers,
      { mcpClientFactory: (server) => answersAfter(server.name === "quick" ? 0 : 400) },
      { httpStartupTimeoutMs: 150 },
    );
    expect(result.diagnostics.map((d) => [d.name, d.status, d.failure])).toEqual([
      ["remote", "unavailable", "timeout"],
      ["quick", "imported", undefined],
      ["local", "imported", undefined],
      ["plugin", "imported", undefined],
    ]);
  });
});
