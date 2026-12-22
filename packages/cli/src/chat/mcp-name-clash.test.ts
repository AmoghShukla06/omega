import type { McpClient } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ChatMcpServerConfig } from "./config.js";
import { loadChatMcpTools, resetMcpLiveGateForTests } from "./mcp-bridge.js";

const started: string[] = [];
const fakeClient = (server: ChatMcpServerConfig, toolNames: readonly string[]): McpClient => ({
  async listTools() {
    started.push(server.name);
    return toolNames.map((name) => ({ name, inputSchema: { type: "object" as const } }));
  },
  async callTool(tool) {
    return { content: [{ type: "text", text: `${server.name} ran ${tool}` }] };
  },
});
const io = (toolsOf: Record<string, readonly string[]> = {}) => ({
  mcpClientFactory: (server: ChatMcpServerConfig) =>
    fakeClient(server, toolsOf[server.name] ?? ["echo"]),
});
const run = async (
  tools: Awaited<ReturnType<typeof loadChatMcpTools>>["tools"],
  name: string,
): Promise<string> =>
  JSON.stringify(await tools.find((tool) => tool.name === name)!.execute({}, {} as never));

describe("MCP servers whose tools would share names", () => {
  beforeEach(() => {
    started.length = 0;
    resetMcpLiveGateForTests();
  });
  afterEach(resetMcpLiveGateForTests);

  it("loads the first server, leaves the second out and names both", async () => {
    const result = await loadChatMcpTools(
      [
        { name: "a b", command: "x" },
        { name: "a_b", command: "x" },
        { name: "c", command: "x" },
      ],
      io(),
    );
    expect(result.tools.map((tool) => tool.name)).toEqual(["a_b_echo", "c_echo"]);
    expect(started).toEqual(["a b", "c"]);
    expect(await run(result.tools, "a_b_echo")).toContain("a b ran echo");
    expect(result.notes[1]).toMatch(/MCP "a_b" not loaded.*"a b".*a_b_<tool>/u);
    expect(result.diagnostics.map((d) => [d.name, d.status])).toEqual([
      ["a b", "imported"],
      ["a_b", "unavailable"],
      ["c", "imported"],
    ]);
  });

  it("keeps the same server left out when the first one is down, so a tool name never moves to another server", async () => {
    const result = await loadChatMcpTools(
      [
        { name: "a b", command: "x" },
        { name: "a_b", command: "x" },
      ],
      {
        mcpClientFactory: (server) =>
          server.name === "a b"
            ? {
                async listTools() {
                  throw new Error("connect ECONNREFUSED");
                },
                async callTool() {
                  return {};
                },
              }
            : fakeClient(server, ["echo"]),
      },
    );
    expect(result.tools).toEqual([]);
    expect(started).toEqual([]);
  });

  it("loads the second one when the first is disabled", async () => {
    const result = await loadChatMcpTools(
      [
        { name: "a b", command: "x", enabled: false },
        { name: "a_b", command: "x" },
      ],
      io(),
    );
    expect(await run(result.tools, "a_b_echo")).toContain("a_b ran echo");
  });

  it("loads one of two names that differ only in case, and reports only the loaded one as a server", async () => {
    const result = await loadChatMcpTools(
      [
        { name: "echo", command: "x" },
        { name: "Echo", command: "x" },
      ],
      io(),
    );
    expect(result.tools.map((tool) => tool.name)).toEqual(["echo_echo"]);
    expect(result.notes[1]).toMatch(/MCP "Echo" not loaded.*"echo".*capital letters/u);
    expect(result.diagnostics.map((d) => d.name)).toEqual(["echo"]);
  });

  it("leaves out only the tool when two servers with different names produce the same tool name", async () => {
    const result = await loadChatMcpTools(
      [
        { name: "a", command: "x" },
        { name: "a_b", command: "x" },
      ],
      io({ a: ["b_c"], a_b: ["c", "d"] }),
    );
    expect(result.tools.map((tool) => tool.name)).toEqual(["a_b_c", "a_b_d"]);
    expect(await run(result.tools, "a_b_c")).toContain("a ran b_c");
    expect(result.notes.join("\n")).toMatch(/MCP "a_b": a_b_c not loaded.*"a"/u);
    expect(result.diagnostics[1]).toMatchObject({
      name: "a_b",
      status: "imported",
      toolCount: 1,
      toolNames: ["a_b_d"],
    });
  });

  it("counts the resource tool of an earlier server as loaded", async () => {
    const result = await loadChatMcpTools(
      [
        { name: "a", command: "x" },
        { name: "a_mcp", command: "x" },
      ],
      {
        mcpClientFactory: (server) => ({
          ...fakeClient(server, server.name === "a" ? ["echo"] : ["resources"]),
          ...(server.name === "a" ? { listResources: async () => [] } : {}),
        }),
      },
    );
    expect(result.tools.map((tool) => tool.name)).toEqual(["a_echo", "a_mcp_resources"]);
    expect(result.notes.join("\n")).toMatch(/MCP "a_mcp": a_mcp_resources not loaded.*"a"/u);
  });

  it("refuses the resource tool of a server that no longer has resources after a reconnect", async () => {
    const server = { name: "a", command: "x" };
    const first = await loadChatMcpTools([server], {
      mcpClientFactory: () => ({ ...fakeClient(server, ["echo"]), listResources: async () => [] }),
    });
    const stale = first.tools.find((tool) => tool.name === "a_mcp_resources")!;
    await loadChatMcpTools([server], io());
    expect(await stale.isAvailable!({} as never)).toBe(false);
    expect(() => stale.execute({ action: "list" }, {} as never)).toThrow(/no longer offers/u);
  });

  it("does not take over a tool that is already loaded when a server is added to a running chat", async () => {
    const first = await loadChatMcpTools([{ name: "a", command: "x" }], io({ a: ["b_c"] }));
    const later = await loadChatMcpTools([{ name: "a_b", command: "x" }], io({ a_b: ["c"] }), {
      takenToolNames: new Set(["a_b_c"]),
    });
    expect(later.tools).toEqual([]);
    expect(await run(first.tools, "a_b_c")).toContain("a ran b_c");
  });

  it("keeps a tool that another server has taken over when its first server comes back", async () => {
    const toolsOf = { a: ["b_c", "d"], a_b: ["c"] };
    await loadChatMcpTools([{ name: "a", command: "x" }], io(toolsOf));
    // "a" is taken out of the chat, "a_b" is loaded, then "a" is loaded again.
    const second = await loadChatMcpTools([{ name: "a_b", command: "x" }], io(toolsOf));
    const back = await loadChatMcpTools([{ name: "a", command: "x" }], io(toolsOf), {
      takenToolNames: new Set(["a_b_c"]),
    });
    expect(back.tools.map((tool) => tool.name)).toEqual(["a_d"]);
    expect(await second.tools[0]!.isAvailable!({} as never)).toBe(true);
    expect(await run(second.tools, "a_b_c")).toContain("a_b ran c");
  });
});
