import type { ChildProcess } from "node:child_process";
import { McpStdioClient, type McpClient, type ToolDefinition } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadChatMcpTools, resetMcpLiveGateForTests } from "./mcp-bridge.js";

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** An MCP server that answers every request with an error and stays running. */
const REFUSES_EVERYTHING = `
  require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
    const { id } = JSON.parse(line);
    if (id !== undefined) console.log(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: "not today" } }));
  });
  setInterval(() => {}, 1000);`;

describe("clients of servers that are no longer used", () => {
  beforeEach(resetMcpLiveGateForTests);
  afterEach(resetMcpLiveGateForTests);

  it("stops the process of a server that starts but gives no tool list", async () => {
    let pid = 0;
    const result = await loadChatMcpTools([{ name: "silent", command: "node" }], {
      env: process.env,
      mcpClientFactory: () => {
        const client = new McpStdioClient({
          command: process.execPath,
          args: ["-e", REFUSES_EVERYTHING],
        });
        return {
          async listTools() {
            const list = client.listTools();
            await Promise.resolve();
            pid = (client as unknown as { child: ChildProcess }).child.pid!;
            return await list;
          },
          async callTool() {
            return {};
          },
          close: () => client.close(),
        };
      },
    });
    expect(result.diagnostics[0]!.status).toBe("unavailable");
    expect(pid).toBeGreaterThan(0);
    await vi.waitFor(() => expect(alive(pid)).toBe(false), { timeout: 5_000 });
  }, 15_000);

  it("refuses a tool the server no longer offers after it is loaded again, without using the old client", async () => {
    const calls: string[] = [];
    const version = (label: string, names: readonly string[]): McpClient => ({
      async listTools() {
        return names.map((name) => ({ name, inputSchema: { type: "object" as const } }));
      },
      async callTool(name) {
        calls.push(`${label}:${name}`);
        return { content: [] };
      },
    });
    const load = async (client: McpClient): Promise<ToolDefinition[]> =>
      (await loadChatMcpTools([{ name: "s", command: "x" }], { mcpClientFactory: () => client }))
        .tools;
    const [kept, dropped] = await load(version("v1", ["kept", "dropped"]));
    await load(version("v2", ["kept"]));
    await kept!.execute({}, {} as never);
    expect(await dropped!.isAvailable!({} as never)).toBe(false);
    await expect((async () => dropped!.execute({}, {} as never))()).rejects.toThrow(
      /"s" no longer offers the tool "s_dropped"/u,
    );
    expect(calls).toEqual(["v2:kept"]);
  });
});
