import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { McpAutoClient, McpHttpClient } from "./mcp.js";

interface SlowServer {
  readonly url: string;
  readonly seen: string[];
  readonly open: Set<ServerResponse>;
}

describe("closing an HTTP MCP client ends the requests it is waiting for", () => {
  const servers: Server[] = [];
  afterEach(async () => {
    for (const server of servers.splice(0)) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  /** Answers `answered` methods and leaves every other request open. */
  const slowServer = async (answered: readonly string[]): Promise<SlowServer> => {
    const seen: string[] = [];
    const open = new Set<ServerResponse>();
    const reply = (res: ServerResponse, id: unknown, result: unknown): void => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
    };
    const server = createServer((req, res) => {
      open.add(res);
      res.on("close", () => open.delete(res));
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        const { id, method } =
          body === "" ? { id: undefined, method: req.method! } : JSON.parse(body);
        seen.push(method);
        if (method === "notifications/initialized") {
          res.statusCode = 202;
          res.end();
          return;
        }
        if (!answered.includes(method)) return;
        reply(
          res,
          id,
          method === "initialize"
            ? {
                protocolVersion: "2025-06-18",
                capabilities: { tools: {} },
                serverInfo: { name: "slow", version: "1" },
              }
            : { tools: [] },
        );
      });
    });
    servers.push(server);
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`, seen, open };
  };
  const settleTime = async (
    request: Promise<unknown>,
  ): Promise<{ message: string; ms: number }> => {
    const started = performance.now();
    const message = await request.then(
      () => "answered",
      (error: Error) => error.message,
    );
    return { message, ms: performance.now() - started };
  };

  it("ends a tool call at once", async () => {
    const server = await slowServer(["initialize", "tools/list"]);
    const client = new McpHttpClient({ url: server.url });
    await client.listTools();
    const call = client.callTool("slow", {});
    call.catch(() => undefined);
    await vi.waitFor(() => expect(server.seen).toContain("tools/call"));
    const settled = settleTime(call);
    await client.close();
    const { message, ms } = await settled;
    expect(message).toBe("MCP HTTP connection was closed.");
    expect(ms).toBeLessThan(1_000);
  });

  it.each([
    ["McpHttpClient", (url: string) => new McpHttpClient({ url })],
    ["McpAutoClient", (url: string) => new McpAutoClient({ url })],
  ])(
    "ends a connection that the server never answered soon after (%s)",
    async (_name, create) => {
      const server = await slowServer([]);
      const client = create(server.url);
      const list = client.listTools();
      list.catch(() => undefined);
      await vi.waitFor(() => expect(server.seen).toEqual(["initialize"]));
      const settled = settleTime(list);
      await client.close();
      const { message, ms } = await settled;
      expect(message).toBe("MCP HTTP connection was closed.");
      expect(ms).toBeLessThan(4_000);
      await vi.waitFor(() => expect(server.open.size).toBe(0), { timeout: 2_000 });
      expect(server.seen).toEqual(["initialize"]);
    },
    10_000,
  );

  it("can be used again after it was closed", async () => {
    const server = await slowServer(["initialize", "tools/list"]);
    const client = new McpHttpClient({ url: server.url });
    await client.listTools();
    await client.close();
    expect(await client.listTools()).toEqual([]);
  });
});
