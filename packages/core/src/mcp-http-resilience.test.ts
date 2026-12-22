import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { McpAutoClient, McpHttpClient } from "./mcp.js";

function createStatefulMcpHttpServer(options: {
  readonly paginatedTools?: boolean;
  readonly deleteStatus?: number;
} = {}) {
  const liveSessions = new Set<string>();
  let nextSessionNum = 0;
  let initializeCount = 0;
  let deleteCount = 0;
  let forceNextToolCall404 = false;
  const initializeHeaders: Array<string | null> = [];
  const toolCalls: Array<{ sessionId: string; args: unknown }> = [];
  const listCalls: Array<{ sessionId: string; cursor: unknown }> = [];

  const server = createServer((req, res) => {
    const sid = typeof req.headers["mcp-session-id"] === "string" ? req.headers["mcp-session-id"] : undefined;
    if (req.method === "DELETE") {
      deleteCount += 1;
      if (options.deleteStatus !== undefined) {
        if (sid) liveSessions.delete(sid);
        res.writeHead(options.deleteStatus).end();
        return;
      }
      if (sid && liveSessions.delete(sid)) {
        res.writeHead(204).end();
      } else {
        res.writeHead(404).end();
      }
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405).end();
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        id?: number;
        method?: string;
        params?: Record<string, unknown>;
      };
      if (body.method === "initialize") {
        initializeCount += 1;
        initializeHeaders.push(sid ?? null);
        const created = `sess-${++nextSessionNum}`;
        liveSessions.add(created);
        res.writeHead(200, {
          "content-type": "application/json",
          "mcp-session-id": created
        });
        res.end(JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            protocolVersion: "2025-03-26",
            capabilities: { tools: {}, resources: {}, prompts: {} },
            serverInfo: { name: "test-mcp", version: "1.0.0" }
          }
        }));
        return;
      }
      if (!sid || !liveSessions.has(sid)) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "session not found" }));
        return;
      }
      if (body.method === "notifications/initialized" || body.method === "notifications/cancelled") {
        res.writeHead(202).end();
        return;
      }
      if (body.method === "ping") {
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": sid });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {} }));
        return;
      }
      if (body.method === "tools/list") {
        const cursor = body.params?.cursor;
        listCalls.push({ sessionId: sid, cursor });
        if (options.paginatedTools) {
          if (cursor === undefined) {
            res.writeHead(200, { "content-type": "application/json", "mcp-session-id": sid });
            res.end(JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: {
                tools: [{ name: `page1-${sid}`, description: "First", inputSchema: { type: "object" } }],
                nextCursor: `cursor-${sid}`
              }
            }));
            return;
          }
          if (cursor !== `cursor-${sid}`) {
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "stale cursor across session" }));
            return;
          }
          res.writeHead(200, { "content-type": "application/json", "mcp-session-id": sid });
          res.end(JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              tools: [{ name: `page2-${sid}`, description: "Second", inputSchema: { type: "object" } }]
            }
          }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": sid });
        res.end(JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            tools: [{ name: "add", description: "Add two numbers", inputSchema: { type: "object" } }]
          }
        }));
        return;
      }
      if (body.method === "tools/call") {
        if (forceNextToolCall404) {
          forceNextToolCall404 = false;
          liveSessions.delete(sid);
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "session expired" }));
          return;
        }
        const params = (body.params ?? {}) as { name?: string; arguments?: { a?: number; b?: number } };
        toolCalls.push({ sessionId: sid, args: params.arguments });
        const sum = Number(params.arguments?.a ?? 0) + Number(params.arguments?.b ?? 0);
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": sid });
        res.end(JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: { content: [{ type: "text", text: String(sum) }] }
        }));
        return;
      }
      if (body.method === "resources/list") {
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": sid });
        res.end(JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: { resources: [{ uri: "mem://item", name: "item" }] }
        }));
        return;
      }
      if (body.method === "resources/read") {
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": sid });
        res.end(JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: { contents: [{ uri: String(body.params?.uri ?? ""), text: "hello" }] }
        }));
        return;
      }
      if (body.method === "resources/templates/list") {
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": sid });
        res.end(JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: { resourceTemplates: [{ uriTemplate: "mem://{id}", name: "tmpl" }] }
        }));
        return;
      }
      if (body.method === "prompts/list") {
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": sid });
        res.end(JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: { prompts: [{ name: "greet" }] }
        }));
        return;
      }
      if (body.method === "prompts/get") {
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": sid });
        res.end(JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: { messages: [{ role: "user", content: { type: "text", text: "hi" } }] }
        }));
        return;
      }
      res.writeHead(400).end();
    });
  });

  return {
    server,
    liveSessions,
    toolCalls,
    listCalls,
    initializeHeaders,
    get initializeCount() { return initializeCount; },
    get deleteCount() { return deleteCount; },
    dropAllSessions() { liveSessions.clear(); },
    expireNextToolCall() { forceNextToolCall404 = true; }
  };
}

describe("McpHttpClient pooled socket retry and session recovery", () => {
  it("retries once when a pooled keep-alive socket closes before any response and preserves cause on persistent failure", async () => {
    let calls = 0;
    const flakyFetch: typeof fetch = async (_input, init) => {
      calls += 1;
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method?: string };
      if (parsed.method === "initialize") {
        return new Response(JSON.stringify({
          jsonrpc: "2.0",
          id: parsed.id,
          result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "t", version: "1" } }
        }), { status: 200, headers: { "content-type": "application/json", "mcp-session-id": "s-1" } });
      }
      if (parsed.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      if (parsed.method === "tools/list" && calls === 3) {
        const cause = Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" });
        throw new TypeError("fetch failed", { cause });
      }
      if (parsed.method === "tools/list") {
        return new Response(JSON.stringify({
          jsonrpc: "2.0",
          id: parsed.id,
          result: { tools: [{ name: "add", description: "Add", inputSchema: { type: "object" } }] }
        }), { status: 200, headers: { "content-type": "application/json", "mcp-session-id": "s-1" } });
      }
      return new Response(JSON.stringify({
        jsonrpc: "2.0",
        id: parsed.id,
        result: { content: [{ type: "text", text: "ok" }] }
      }), { status: 200, headers: { "content-type": "application/json", "mcp-session-id": "s-1" } });
    };

    const client = new McpHttpClient({ url: "http://127.0.0.1:9999/mcp", fetch: flakyFetch });
    const tools = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(["add"]);
    expect(calls).toBe(4); // initialize + initialized + failed socket + retried idempotent tools/list

    // Non-idempotent tools/call is NEVER resent on ECONNRESET/EPIPE so a received tool call cannot run twice.
    let toolCallAttempts = 0;
    const noResendFetch: typeof fetch = async (_input, init) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method?: string };
      if (parsed.method === "initialize") {
        return new Response(JSON.stringify({
          jsonrpc: "2.0",
          id: parsed.id,
          result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "t", version: "1" } }
        }), { status: 200, headers: { "content-type": "application/json", "mcp-session-id": "s-1" } });
      }
      if (parsed.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      toolCallAttempts += 1;
      const cause = Object.assign(new Error("connection reset by peer"), { code: "ECONNRESET" });
      throw new TypeError("fetch failed", { cause });
    };
    const noResendClient = new McpHttpClient({ url: "http://127.0.0.1:9999/mcp", fetch: noResendFetch });
    let caught: unknown;
    try {
      await noResendClient.callTool("add", { a: 2, b: 3 });
    } catch (err) {
      caught = err;
    }
    expect(toolCallAttempts).toBe(1);
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe("MCP HTTP request failed.");
    // The operator sees why and where, as an allow-listed code and the origin only.
    expect((caught as Error & { cause?: unknown }).cause).toEqual({ code: "ECONNRESET" });
    expect((caught as Error & { server?: unknown }).server).toBe("http://127.0.0.1:9999");
  });

  it.each([false, true])(
    "recovers immediately on the first call after session drop (cacheToolsList=%s), reuses new session, and sends DELETE on close()",
    async (cacheToolsList) => {
      const fixture = createStatefulMcpHttpServer();
      await new Promise<void>((resolve) => fixture.server.listen(0, "127.0.0.1", resolve));
      const port = (fixture.server.address() as AddressInfo).port;
      const url = `http://127.0.0.1:${port}/mcp`;
      try {
        const client = new McpHttpClient({ url, ...(cacheToolsList ? { cacheToolsList: true } : {}) });
        const first = await client.callTool("add", { a: 1, b: 2 });
        expect(first.content).toEqual([{ type: "text", text: "3" }]);
        expect(fixture.initializeCount).toBe(1);

        // Simulate server restart / session expiry: the very first post-restart call recovers and succeeds.
        fixture.dropAllSessions();
        const recovered1 = await client.callTool("add", { a: 0, b: 1 });
        expect(recovered1.content).toEqual([{ type: "text", text: "1" }]);
        const recovered2 = await client.callTool("add", { a: 2, b: 3 });
        expect(recovered2.content).toEqual([{ type: "text", text: "5" }]);
        const recovered3 = await client.callTool("add", { a: 4, b: 5 });
        expect(recovered3.content).toEqual([{ type: "text", text: "9" }]);
        expect(fixture.initializeCount).toBe(2);

        const tools = await client.listTools();
        expect(tools.map((t) => t.name)).toEqual(["add"]);
        expect(fixture.initializeCount).toBe(2);

        await client.close();
        expect(fixture.deleteCount).toBe(1);
        expect(fixture.liveSessions.size).toBe(0);

        // Calling again after close() starts a fresh session with no stale Mcp-Session-Id on initialize.
        const afterClose = await client.callTool("add", { a: 6, b: 7 });
        expect(afterClose.content).toEqual([{ type: "text", text: "13" }]);
        expect(fixture.initializeCount).toBe(3);
        expect(fixture.initializeHeaders).toEqual([null, null, null]);
        await client.close();
        expect(fixture.liveSessions.size).toBe(0);
      } finally {
        await new Promise<void>((resolve) => fixture.server.close(() => resolve()));
      }
    }
  );

  it("recovers across a real loopback HTTP server close and restart on the same port (default client and McpAutoClient)", async () => {
    const server1 = createStatefulMcpHttpServer();
    await new Promise<void>((resolve) => server1.server.listen(0, "127.0.0.1", resolve));
    const port = (server1.server.address() as AddressInfo).port;
    const url = `http://127.0.0.1:${port}/mcp`;

    const defaultClient = new McpHttpClient({ url });
    const autoClient = new McpAutoClient({ url });
    try {
      expect((await defaultClient.callTool("add", { a: 1, b: 1 })).content).toEqual([{ type: "text", text: "2" }]);
      expect((await autoClient.callTool("add", { a: 2, b: 2 })).content).toEqual([{ type: "text", text: "4" }]);
      expect(server1.initializeCount).toBe(2);
    } finally {
      server1.server.closeAllConnections();
      await new Promise<void>((resolve) => server1.server.close(() => resolve()));
    }

    // Allow Node's keep-alive pool a tick to process the closed server's TCP FIN before reconnecting.
    await new Promise((resolve) => setTimeout(resolve, 30));

    // Start a brand-new stateful server bound to the same loopback port (fresh session store).
    const server2 = createStatefulMcpHttpServer();
    await new Promise<void>((resolve) => server2.server.listen(port, "127.0.0.1", resolve));
    try {
      // Criterion 1: 3 tool calls + listTools all succeed immediately after restart on default client and McpAutoClient.
      expect((await defaultClient.callTool("add", { a: 3, b: 4 })).content).toEqual([{ type: "text", text: "7" }]);
      expect((await defaultClient.callTool("add", { a: 5, b: 6 })).content).toEqual([{ type: "text", text: "11" }]);
      expect((await defaultClient.callTool("add", { a: 7, b: 8 })).content).toEqual([{ type: "text", text: "15" }]);
      expect((await defaultClient.listTools()).map((t) => t.name)).toEqual(["add"]);

      expect((await autoClient.callTool("add", { a: 9, b: 1 })).content).toEqual([{ type: "text", text: "10" }]);
      expect((await autoClient.listTools()).map((t) => t.name)).toEqual(["add"]);
      expect(server2.initializeCount).toBe(2);
      expect(server2.initializeHeaders).toEqual([null, null]);

      await defaultClient.close();
      await autoClient.close();
      expect(server2.deleteCount).toBe(2);
      expect(server2.liveSessions.size).toBe(0);
    } finally {
      server2.server.closeAllConnections();
      await new Promise<void>((resolve) => server2.server.close(() => resolve()));
    }
  });

  it("recovers listTools, resources, prompts, ping, and paginated tools/list after 404 with default config", async () => {
    const fixture = createStatefulMcpHttpServer({ paginatedTools: true });
    await new Promise<void>((resolve) => fixture.server.listen(0, "127.0.0.1", resolve));
    const port = (fixture.server.address() as AddressInfo).port;
    const url = `http://127.0.0.1:${port}/mcp`;
    try {
      const client = new McpHttpClient({ url });
      expect((await client.listTools()).map((t) => t.name)).toEqual(["page1-sess-1", "page2-sess-1"]);

      fixture.dropAllSessions();
      expect((await client.listTools()).map((t) => t.name)).toEqual(["page1-sess-2", "page2-sess-2"]);

      fixture.dropAllSessions();
      expect(await client.listResources()).toEqual([{ uri: "mem://item", name: "item" }]);

      fixture.dropAllSessions();
      expect(await client.readResource("mem://item")).toEqual({ contents: [{ uri: "mem://item", text: "hello" }] });

      fixture.dropAllSessions();
      expect(await client.listResourceTemplates()).toEqual([{ uriTemplate: "mem://{id}", name: "tmpl" }]);

      fixture.dropAllSessions();
      expect(await client.listPrompts()).toEqual([{ name: "greet" }]);

      fixture.dropAllSessions();
      expect(await client.getPrompt("greet")).toEqual({
        messages: [{ role: "user", content: { type: "text", text: "hi" } }]
      });

      fixture.dropAllSessions();
      expect(await client.ping()).toBeGreaterThanOrEqual(0);

      await client.close();
      expect(fixture.liveSessions.size).toBe(0);
    } finally {
      await new Promise<void>((resolve) => fixture.server.close(() => resolve()));
    }
  });

  it("restarts paginated tools/list from page 1 when page 2 receives 404", async () => {
    const fixture = createStatefulMcpHttpServer({ paginatedTools: true });
    let droppedPage2Once = false;
    const origEmit = fixture.server.listeners("request")[0] as (req: unknown, res: unknown) => void;
    fixture.server.removeAllListeners("request");
    fixture.server.on("request", (req, res) => {
      if (req.method === "POST") {
        const chunks: Buffer[] = [];
        const origOn = req.on.bind(req);
        req.on = ((event: string, listener: (...args: unknown[]) => void) => {
          if (event === "data") {
            return origOn("data", (chunk: Buffer) => {
              chunks.push(chunk);
              listener(chunk);
            });
          }
          if (event === "end") {
            return origOn("end", () => {
              const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { method?: string; params?: { cursor?: string } };
              if (!droppedPage2Once && parsed.method === "tools/list" && parsed.params?.cursor !== undefined) {
                droppedPage2Once = true;
                fixture.dropAllSessions();
              }
              listener();
            });
          }
          return origOn(event, listener);
        }) as typeof req.on;
      }
      origEmit(req, res);
    });

    await new Promise<void>((resolve) => fixture.server.listen(0, "127.0.0.1", resolve));
    const port = (fixture.server.address() as AddressInfo).port;
    const url = `http://127.0.0.1:${port}/mcp`;
    try {
      for (const cacheToolsList of [false, true]) {
        droppedPage2Once = false;
        const client = new McpHttpClient({ url, cacheToolsList });
        const tools = await client.listTools();
        expect(tools.map((t) => t.name)).toEqual([
          expect.stringMatching(/^page1-sess-\d+$/),
          expect.stringMatching(/^page2-sess-\d+$/)
        ]);
        // Both pages come from the same recovered session, never mixed across sessions.
        expect(tools[0]!.name.replace("page1-", "")).toBe(tools[1]!.name.replace("page2-", ""));
        await client.close();
      }
    } finally {
      await new Promise<void>((resolve) => fixture.server.close(() => resolve()));
    }
  });

  it("recovers paginated listResources on page 1 and restarts from page 1 when page 2 receives 404", async () => {
    let activeSid = "";
    let nextSid = 0;
    let dropOnPage2Once = false;
    const customFetch: typeof fetch = async (_url, init) => {
      if (init?.method === "DELETE") return new Response(null, { status: 204 });
      const body = JSON.parse(String(init?.body)) as { id?: number; method: string; params?: { cursor?: string } };
      const sid = new Headers(init?.headers).get("mcp-session-id");
      if (body.method === "initialize") {
        activeSid = `res-s-${++nextSid}`;
        return Response.json(
          { jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18", capabilities: { resources: {} }, serverInfo: { name: "t", version: "1" } } },
          { headers: { "mcp-session-id": activeSid } }
        );
      }
      if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (body.method === "resources/list") {
        if (dropOnPage2Once && body.params?.cursor !== undefined) {
          dropOnPage2Once = false;
          activeSid = "";
        }
        if (sid !== activeSid) return new Response(null, { status: 404 });
        if (body.params?.cursor === undefined) {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: { resources: [{ uri: `mem://p1-${sid}`, name: "p1" }], nextCursor: `cur-${sid}` }
          });
        }
        if (body.params.cursor !== `cur-${sid}`) {
          return new Response(JSON.stringify({ error: "stale cursor" }), { status: 400 });
        }
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: { resources: [{ uri: `mem://p2-${sid}`, name: "p2" }] }
        });
      }
      return new Response(null, { status: 400 });
    };

    const client = new McpHttpClient({ url: "https://mcp.example.test/mcp", fetch: customFetch });
    expect((await client.listResources()).map((r) => r.uri)).toEqual(["mem://p1-res-s-1", "mem://p2-res-s-1"]);

    // Page 1 404 recovery must keep page 2 on the newly initialized session.
    activeSid = "";
    expect((await client.listResources()).map((r) => r.uri)).toEqual(["mem://p1-res-s-2", "mem://p2-res-s-2"]);

    // Page 2 404 recovery must restart pagination from page 1 on the fresh session.
    dropOnPage2Once = true;
    expect((await client.listResources()).map((r) => r.uri)).toEqual(["mem://p1-res-s-3", "mem://p2-res-s-3"]);
    await client.close();
  });

  it("unconditionally clears sessionId in close() even when DELETE returns 405, 500, rejects, or times out", async () => {
    for (const mode of ["405", "500", "reject", "timeout"] as const) {
      let step = 0;
      const initSessionHeaders: Array<string | null> = [];
      const customFetch: typeof fetch = async (_url, init) => {
        if (init?.method === "DELETE") {
          if (mode === "405") return new Response(null, { status: 405 });
          if (mode === "500") return new Response(null, { status: 500 });
          if (mode === "reject") throw new Error("network down");
          return await new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          });
        }
        const body = JSON.parse(String(init?.body)) as { id?: number; method: string };
        const sid = new Headers(init?.headers).get("mcp-session-id");
        if (body.method === "initialize") {
          initSessionHeaders.push(sid);
          return Response.json(
            { jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "t", version: "1" } } },
            { headers: { "mcp-session-id": `s-${++step}` } }
          );
        }
        if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
        if (sid !== `s-${step}`) return new Response(null, { status: 404 });
        return Response.json({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: sid }] } });
      };

      const client = new McpHttpClient({ url: "https://mcp.example.test/mcp", fetch: customFetch, requestTimeoutMs: 30 });
      expect((await client.callTool("echo", {})).content).toEqual([{ type: "text", text: "s-1" }]);
      await client.close();
      // Subsequent call must start a fresh session without sending stale "s-1".
      expect((await client.callTool("echo", {})).content).toEqual([{ type: "text", text: "s-2" }]);
      expect(initSessionHeaders).toEqual([null, null]);
    }
  });

  it("coalesces concurrent 404 recovery into a single initialize and retries each call once (default and cached)", async () => {
    for (const cacheToolsList of [false, true]) {
      const fixture = createStatefulMcpHttpServer();
      await new Promise<void>((resolve) => fixture.server.listen(0, "127.0.0.1", resolve));
      const port = (fixture.server.address() as AddressInfo).port;
      const url = `http://127.0.0.1:${port}/mcp`;
      try {
        const client = new McpHttpClient({ url, cacheToolsList });
        await client.callTool("add", { a: 1, b: 1 });
        expect(fixture.initializeCount).toBe(1);

        // Drop session before launching 40 concurrent calls -> all hit 404, share 1 re-initialize, and all 40 succeed.
        fixture.dropAllSessions();
        const storm = await Promise.all(
          Array.from({ length: 40 }, (_, i) => client.callTool("add", { a: i, b: 10 }))
        );
        expect(storm.map((r) => (r.content[0] as { text: string }).text)).toEqual(
          Array.from({ length: 40 }, (_, i) => String(i + 10))
        );
        expect(fixture.initializeCount).toBe(2);
        await client.close();
        expect(fixture.liveSessions.size).toBe(0);
      } finally {
        await new Promise<void>((resolve) => fixture.server.close(() => resolve()));
      }
    }
  });

  it.each([false, true])(
    "200-agent shared-client restart wave recovers so second wave is 20 of 20 OK (cacheToolsList=%s)",
    async (cacheToolsList) => {
      const fixture = createStatefulMcpHttpServer();
      await new Promise<void>((resolve) => fixture.server.listen(0, "127.0.0.1", resolve));
      const port = (fixture.server.address() as AddressInfo).port;
      const url = `http://127.0.0.1:${port}/mcp`;
      try {
        const client = new McpHttpClient({ url, cacheToolsList });
        await client.callTool("add", { a: 0, b: 1 });

        const wave1 = Array.from({ length: 200 }, (_, i) => {
          if (i === 50) fixture.dropAllSessions();
          return client.callTool("add", { a: i, b: 1 });
        });
        await Promise.allSettled(wave1);

        const wave2 = await Promise.all(
          Array.from({ length: 20 }, (_, i) => client.callTool("add", { a: i, b: 2 }))
        );
        expect(wave2).toHaveLength(20);
        expect(wave2.map((r) => (r.content[0] as { text: string }).text)).toEqual(
          Array.from({ length: 20 }, (_, i) => String(i + 2))
        );
        expect(fixture.liveSessions.size).toBe(1);

        await client.close();
        expect(fixture.liveSessions.size).toBe(0);
      } finally {
        await new Promise<void>((resolve) => fixture.server.close(() => resolve()));
      }
    },
    30_000
  );

  it("recovers from 404 with authTokenProvider without needing a 401 refresh", async () => {
    for (const cacheToolsList of [false, true]) {
      const fixture = createStatefulMcpHttpServer();
      await new Promise<void>((resolve) => fixture.server.listen(0, "127.0.0.1", resolve));
      const port = (fixture.server.address() as AddressInfo).port;
      const url = `http://127.0.0.1:${port}/mcp`;
      let tokenAsks = 0;
      try {
        const client = new McpHttpClient({
          url,
          cacheToolsList,
          authTokenProvider: async () => {
            tokenAsks += 1;
            return "valid-token";
          }
        });
        expect((await client.callTool("add", { a: 1, b: 2 })).content).toEqual([{ type: "text", text: "3" }]);
        fixture.dropAllSessions();
        expect((await client.callTool("add", { a: 3, b: 4 })).content).toEqual([{ type: "text", text: "7" }]);
        expect(tokenAsks).toBe(1);
        expect(fixture.initializeCount).toBe(2);
        await client.close();
        expect(fixture.liveSessions.size).toBe(0);
      } finally {
        await new Promise<void>((resolve) => fixture.server.close(() => resolve()));
      }
    }
  });

  it("closes 2,000 per-run clients with DELETE leaving 0 leaked sessions on server (McpHttpClient and McpAutoClient)", async () => {
    const fixture = createStatefulMcpHttpServer();
    await new Promise<void>((resolve) => fixture.server.listen(0, "127.0.0.1", resolve));
    const port = (fixture.server.address() as AddressInfo).port;
    const url = `http://127.0.0.1:${port}/mcp`;
    try {
      const total = 2_000;
      const batchSize = 50;
      for (let base = 0; base < total; base += batchSize) {
        await Promise.all(
          Array.from({ length: batchSize }, async (_, offset) => {
            const i = base + offset;
            const c = i % 2 === 0 ? new McpHttpClient({ url }) : new McpAutoClient({ url });
            const r = await c.callTool("add", { a: i, b: 2 });
            expect(r.content).toEqual([{ type: "text", text: String(i + 2) }]);
            await c.close();
          })
        );
      }
      expect(fixture.liveSessions.size).toBe(0);
      expect(fixture.deleteCount).toBe(total);
    } finally {
      await new Promise<void>((resolve) => fixture.server.close(() => resolve()));
    }
  }, 30_000);
});
