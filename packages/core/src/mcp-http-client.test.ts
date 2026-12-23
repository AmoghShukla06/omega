import { describe, expect, it } from "vitest";
import { McpHttpClient, describeMcpError, importMcpTools } from "./index.js";
import { MCP_MAX_LIST_PAGES } from "./mcp.js";

/**
 * Remote MCP over Streamable HTTP. A mock fetch stands in for a hosted MCP server: it answers the
 * JSON-RPC handshake (initialize → notifications/initialized → tools/list → tools/call), threads an
 * Mcp-Session-Id, and is asserted to carry the auth header. Covers both the application/json reply
 * path and the text/event-stream (SSE) reply path.
 */
function mockServer(opts: { sse?: boolean } = {}) {
  const seen: { authorization?: string; sessionIds: string[] } = { sessionIds: [] };
  const handler = (method: string, id: number | undefined, params: Record<string, unknown> = {}): unknown => {
    if (method === "initialize") {
      return { jsonrpc: "2.0", id, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "mock", version: "1" } } };
    }
    if (method === "tools/list") {
      return {
        jsonrpc: "2.0",
        id,
        result: { tools: [{ name: "search", description: "Search the web.", inputSchema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] } }] }
      };
    }
    if (method === "tools/call") {
      return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "result for the query" }] } };
    }
    if (method === "resources/list") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          resources: [
            {
              uri: "https://example.com/guide.md",
              name: "guide",
              description: "Guide.",
              mimeType: "text/markdown"
            }
          ]
        }
      };
    }
    if (method === "resources/read") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          contents: [
            {
              uri: params.uri,
              mimeType: "text/markdown",
              text: "# Guide"
            }
          ]
        }
      };
    }
    if (method === "resources/templates/list") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          resourceTemplates: [
            {
              uriTemplate: "https://example.com/{slug}.md",
              name: "guide-template",
              mimeType: "text/markdown"
            }
          ]
        }
      };
    }
    if (method === "prompts/list") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          prompts: [
            {
              name: "summarize",
              description: "Summarize a resource.",
              arguments: [{ name: "topic", required: true }]
            }
          ]
        }
      };
    }
    if (method === "prompts/get") {
      const args = typeof params.arguments === "object" && params.arguments !== null ? params.arguments as Record<string, unknown> : {};
      return {
        jsonrpc: "2.0",
        id,
        result: {
          description: "Summarize prompt.",
          messages: [
            {
              role: "user",
              content: {
                type: "text",
                text: `Summarize ${String(args.topic ?? "the resource")}.`
              }
            }
          ]
        }
      };
    }
    return undefined;
  };
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    const headers = new Headers(init.headers);
    const auth = headers.get("authorization");
    if (auth) seen.authorization = auth;
    const sid = headers.get("mcp-session-id");
    if (sid) seen.sessionIds.push(sid);
    const body = JSON.parse(String(init.body)) as { method: string; id?: number; params?: Record<string, unknown> };
    if (body.method === "notifications/initialized") {
      return new Response(null, { status: 202 });
    }
    const payload = handler(body.method, body.id, body.params);
    if (opts.sse) {
      const text = `event: message\ndata: ${JSON.stringify(payload)}\n\n`;
      return new Response(text, { status: 200, headers: { "content-type": "text/event-stream", "mcp-session-id": "sess-1" } });
    }
    return new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json", "mcp-session-id": "sess-1" } });
  }) as unknown as typeof fetch;
  return { fetchImpl, seen };
}

function streamedResponse(
  chunks: readonly string[],
  init: ResponseInit,
  options: { readonly stallAfterChunks?: boolean; readonly onCancel?: () => void } = {}
): Response {
  const encoder = new TextEncoder();
  let index = 0;
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        const chunk = chunks[index];
        if (chunk !== undefined) {
          index += 1;
          controller.enqueue(encoder.encode(chunk));
          return;
        }
        if (!options.stallAfterChunks) controller.close();
      },
      cancel() {
        options.onCancel?.();
      }
    }),
    init
  );
}

describe("McpHttpClient (remote MCP over Streamable HTTP)", () => {
  it("requires finite positive response and deadline limits", () => {
    expect(() => new McpHttpClient({ url: "https://mcp.example/mcp", maxResponseBytes: Number.POSITIVE_INFINITY })).toThrow(
      "maxResponseBytes must be a positive integer"
    );
    expect(() => new McpHttpClient({ url: "https://mcp.example/mcp", requestTimeoutMs: 0 })).toThrow(
      "requestTimeoutMs must be a positive integer"
    );
  });

  it("handshakes, lists tools, and calls a tool over application/json", async () => {
    const { fetchImpl, seen } = mockServer();
    const client = new McpHttpClient({ url: "https://mcp.example/mcp", authToken: "secret-token", fetch: fetchImpl });
    const tools = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(["search"]);
    const result = await client.callTool("search", { q: "omega" });
    expect(JSON.stringify(result.content)).toContain("result for the query");
    expect(seen.authorization).toBe("Bearer secret-token"); // auth header threaded
    expect(seen.sessionIds).toContain("sess-1"); // session id captured from initialize + sent back
  });

  it("runs one incremental consent step for an insufficient-scope challenge, then retries", async () => {
    const reasons: Array<{ reason: string; scopes?: readonly string[] }> = [];
    const authHeaders: string[] = [];
    let scopeDenied = true;
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      const headers = new Headers(init.headers);
      authHeaders.push(headers.get("authorization") ?? "");
      const body = JSON.parse(String(init.body)) as { method: string; id?: number };
      if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (body.method === "tools/list" && scopeDenied) {
        scopeDenied = false;
        return new Response(null, {
          status: 403,
          headers: { "www-authenticate": 'Bearer error="insufficient_scope", scope="files.read files.write"' }
        });
      }
      const result = body.method === "initialize"
        ? { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "step-up", version: "1" } }
        : { tools: [{ name: "search", description: "Search.", inputSchema: { type: "object" } }] };
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), {
        status: 200,
        headers: { "content-type": "application/json", "mcp-session-id": "step-up-session" }
      });
    }) as unknown as typeof fetch;
    const client = new McpHttpClient({
      url: "https://mcp.example/mcp",
      fetch: fetchImpl,
      authTokenProvider: async (context) => {
        reasons.push({ reason: context.reason, ...(context.scopes === undefined ? {} : { scopes: context.scopes }) });
        return context.reason === "initial" ? "stale-token" : "granted-token";
      }
    });

    await expect(client.listTools()).resolves.toHaveLength(1);
    expect(reasons).toEqual([
      { reason: "initial" },
      { reason: "insufficient_scope", scopes: ["files.read", "files.write"] }
    ]);
    expect(authHeaders).toContain("Bearer stale-token");
    expect(authHeaders).toContain("Bearer granted-token");
  });

  it("also works over a text/event-stream (SSE) reply", async () => {
    const { fetchImpl } = mockServer({ sse: true });
    const client = new McpHttpClient({ url: "https://mcp.example/mcp", fetch: fetchImpl });
    const tools = await client.listTools();
    expect(tools[0]?.name).toBe("search");
  });

  it("lists and reads remote resources and prompts", async () => {
    const { fetchImpl } = mockServer();
    const client = new McpHttpClient({ url: "https://mcp.example/mcp", fetch: fetchImpl });

    await expect(client.listResources()).resolves.toEqual([
      {
        uri: "https://example.com/guide.md",
        name: "guide",
        description: "Guide.",
        mimeType: "text/markdown"
      }
    ]);
    await expect(client.readResource("https://example.com/guide.md")).resolves.toEqual({
      contents: [
        {
          uri: "https://example.com/guide.md",
          mimeType: "text/markdown",
          text: "# Guide"
        }
      ]
    });
    await expect(client.listResourceTemplates()).resolves.toEqual([
      {
        uriTemplate: "https://example.com/{slug}.md",
        name: "guide-template",
        mimeType: "text/markdown"
      }
    ]);
    await expect(client.listPrompts()).resolves.toEqual([
      {
        name: "summarize",
        description: "Summarize a resource.",
        arguments: [{ name: "topic", required: true }]
      }
    ]);
    await expect(client.getPrompt("summarize", { topic: "omega" })).resolves.toEqual({
      description: "Summarize prompt.",
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: "Summarize omega."
          }
        }
      ]
    });
  });

  it("bridges remote tools into the governed tool set via importMcpTools (same as stdio)", async () => {
    const { fetchImpl } = mockServer();
    const client = new McpHttpClient({ url: "https://mcp.example/mcp", fetch: fetchImpl });
    const bridged = await importMcpTools(client, { namePrefix: "web_", source: "web" });
    expect(bridged.map((t) => t.name)).toEqual(["web_search"]); // name-prefixed + governed, like a local server
  });

  it("surfaces a JSON-RPC error", async () => {
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32601, message: "method not found" } }), {
        status: 200,
        headers: { "content-type": "application/json" }
      })) as unknown as typeof fetch;
    const client = new McpHttpClient({ url: "https://mcp.example/mcp", fetch: fetchImpl });
    await expect(client.listTools()).rejects.toThrow(/method not found/);
  });

  it("caps a streamed JSON success body before parsing it", async () => {
    let cancelled = false;
    const fetchImpl = (async () =>
      streamedResponse(["{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":\"", "x".repeat(64), "\"}"], {
        status: 200,
        headers: { "content-type": "application/json" }
      }, { onCancel: () => { cancelled = true; } })) as unknown as typeof fetch;
    const client = new McpHttpClient({ url: "https://mcp.example/mcp", fetch: fetchImpl, maxResponseBytes: 48 });

    await expect(client.listTools()).rejects.toThrow("MCP HTTP response exceeds the 48-byte limit.");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(cancelled).toBe(true);
  });

  it("caps and discards oversized non-2xx text without retaining its remote contents", async () => {
    const secret = "api-key-that-must-not-escape";
    const fetchImpl = (async () =>
      streamedResponse([`remote failure api_key=${secret} `, "x".repeat(64)], {
        status: 502,
        headers: { "content-type": "text/plain" }
      })) as unknown as typeof fetch;
    const client = new McpHttpClient({
      url: "https://mcp.example/mcp",
      headers: { "x-api-key": secret },
      fetch: fetchImpl,
      maxResponseBytes: 48
    });

    const error = await client.listTools().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("48-byte limit");
    expect((error as Error).message).not.toContain(secret);
  });

  it("caps an SSE stream even when no complete event boundary arrives", async () => {
    const fetchImpl = (async () =>
      streamedResponse([`data: ${"x".repeat(80)}`], {
        status: 200,
        headers: { "content-type": "text/event-stream; charset=utf-8" }
      })) as unknown as typeof fetch;
    const client = new McpHttpClient({ url: "https://mcp.example/mcp", fetch: fetchImpl, maxResponseBytes: 32 });

    await expect(client.listTools()).rejects.toThrow("MCP HTTP response exceeds the 32-byte limit.");
  });

  it("caps a successful notification body before issuing the next request", async () => {
    let requestCount = 0;
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      requestCount += 1;
      const request = JSON.parse(String(init.body)) as { readonly id?: number };
      if (request.id !== undefined) {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: {} }), {
          status: 200,
          headers: { "content-type": "application/json" }
        });
      }
      return streamedResponse(["x".repeat(256)], {
        status: 202,
        headers: { "content-type": "text/plain" }
      });
    }) as unknown as typeof fetch;
    const client = new McpHttpClient({ url: "https://mcp.example/mcp", fetch: fetchImpl, maxResponseBytes: 128 });

    await expect(client.listTools()).rejects.toThrow("MCP HTTP response exceeds the 128-byte limit.");
    expect(requestCount).toBe(2);
  });

  it("rejects a bounded but protocol-invalid notification body", async () => {
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      const request = JSON.parse(String(init.body)) as { readonly id?: number };
      if (request.id !== undefined) {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: {} }), {
          status: 200,
          headers: { "content-type": "application/json" }
        });
      }
      return new Response("unexpected", { status: 202, headers: { "content-type": "text/plain" } });
    }) as unknown as typeof fetch;
    const client = new McpHttpClient({ url: "https://mcp.example/mcp", fetch: fetchImpl });

    await expect(client.listTools()).rejects.toThrow("MCP HTTP notification response contained an unexpected body.");
  });

  it("rejects an oversized declared content length before retaining the body", async () => {
    let cancelled = false;
    const fetchImpl = (async () =>
      streamedResponse(["{}"], {
        status: 200,
        headers: { "content-type": "application/json", "content-length": "4096" }
      }, { onCancel: () => { cancelled = true; } })) as unknown as typeof fetch;
    const client = new McpHttpClient({ url: "https://mcp.example/mcp", fetch: fetchImpl, maxResponseBytes: 64 });

    await expect(client.listTools()).rejects.toThrow("MCP HTTP response exceeds the 64-byte limit.");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(cancelled).toBe(true);
  });

  it("enforces the hard deadline when fetch ignores AbortSignal", async () => {
    const fetchImpl = (() => new Promise<Response>(() => undefined)) as unknown as typeof fetch;
    const client = new McpHttpClient({ url: "https://mcp.example/mcp", fetch: fetchImpl, requestTimeoutMs: 20 });

    await expect(client.listTools()).rejects.toThrow("MCP HTTP request timed out.");
  });

  it.each([
    ["application/json", "{\"jsonrpc\":\"2.0\""],
    ["text/event-stream", "event: message\ndata:"]
  ])("enforces the hard deadline on a stalled %s body", async (contentType, prefix) => {
    let cancelled = false;
    const fetchImpl = (async () =>
      streamedResponse([prefix], {
        status: 200,
        headers: { "content-type": contentType }
      }, { stallAfterChunks: true, onCancel: () => { cancelled = true; } })) as unknown as typeof fetch;
    const client = new McpHttpClient({ url: "https://mcp.example/mcp", fetch: fetchImpl, requestTimeoutMs: 20 });

    await expect(client.listTools()).rejects.toThrow("MCP HTTP request timed out.");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(cancelled).toBe(true);
  });

  it("redacts bearer, API-key, and OAuth values reflected by a JSON-RPC error", async () => {
    const bearer = "bearer-secret-value";
    const apiKey = "api-secret-value";
    const sessionId = "session-secret-value";
    const fetchImpl = (async () =>
      new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          error: {
            code: -32_000,
            message: `Bearer ${bearer}; api_key=${apiKey}; access_token=${bearer}; session=${sessionId}`
          }
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      )) as unknown as typeof fetch;
    const client = new McpHttpClient({
      url: "https://mcp.example/mcp",
      authToken: bearer,
      headers: { "x-api-key": apiKey, "x-session-id": sessionId },
      fetch: fetchImpl
    });

    const error = await client.listTools().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("[REDACTED]");
    expect((error as Error).message).not.toContain(bearer);
    expect((error as Error).message).not.toContain(apiKey);
    expect((error as Error).message).not.toContain(sessionId);
    expect((error as Error).stack).not.toContain(bearer);
    expect((error as Error).stack).not.toContain(apiKey);
    expect((error as Error).stack).not.toContain(sessionId);
  });

  it("exempts only declared settings from failure masking and keeps authentication protected", async () => {
    const realm = "synthetic-visible-realm";
    const secret = "synthetic-protected-header";
    const unknown = "synthetic-unknown-private-header";
    const authorization = "synthetic-protected-authorization";
    const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body));
      if (request.method === "notifications/initialized") return new Response(null, { status: 202 });
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: request.method === "initialize" ? {} : {
        isError: true, content: [{ type: "text", text: `${realm} ${secret} ${unknown} ${authorization}` }]
      } }), { headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const client = new McpHttpClient({
      url: "https://mcp.example/mcp", fetch: fetchImpl,
      headers: { "X-Realm": realm, "X-Access": secret, "X-Custom": unknown, Authorization: `Bearer ${authorization}` },
      // Explicit credentials and recognized auth headers remain secret even if misdeclared here.
      nonSecretHeaders: ["x-realm", "X-Access", "Authorization"], redact: [secret]
    });
    try {
      const result = await client.callTool("synthetic_probe", {});
      expect(result.isError).toBe(true);
      const text = JSON.stringify(result);
      expect(text).toContain(realm);
      for (const value of [secret, unknown, authorization]) expect(text).not.toContain(value);
      expect(text).toContain("[redacted]");
    } finally { await client.close(); }
  });

  it("uses explicit redact values for bare-key errors and failure results from an unrecognized header", async () => {
    const secret = "synthetic-workspace-redaction-fixture";
    const sent: boolean[] = [];
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      const headers = new Headers(init.headers);
      sent.push(headers.get("X-Workspace-Access") === `Key ${secret}` && !headers.has("authorization"));
      const request = JSON.parse(String(init.body)) as { id?: number; method: string };
      if (request.method === "notifications/initialized") return new Response(null, { status: 202 });
      const reply = request.method === "tools/list"
        ? { jsonrpc: "2.0", id: request.id, error: { code: -32_000, message: `synthetic denial: ${secret}` } }
        : { jsonrpc: "2.0", id: request.id, result: request.method === "initialize" ? {} : {
          isError: true, content: [{ type: "text", text: `synthetic denial: ${secret}` }]
        } };
      return new Response(JSON.stringify(reply), { headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    const client = new McpHttpClient({
      url: "https://mcp.example/mcp",
      headers: { "X-Workspace-Access": `Key ${secret}` },
      redact: [secret],
      fetch: fetchImpl
    });

    try {
      const error = await client.listTools().catch((caught: unknown) => caught);
      expect(error instanceof Error).toBe(true);
      const errorText = error instanceof Error ? `${error.message}\n${error.stack ?? ""}\n${JSON.stringify(error)}` : String(error);
      expect(errorText.includes(secret)).toBe(false);
      expect(errorText.includes("synthetic denial: [REDACTED]")).toBe(true);
      const result = await client.callTool("synthetic_probe", {}).catch(() => {
        throw new Error("synthetic MCP call failed before failure-result redaction assertions");
      });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result).includes(secret)).toBe(false);
      // Failure results use the shared masker, whose placeholder is lowercase.
      expect(JSON.stringify(result).includes("[redacted]")).toBe(true);
      expect(sent.length).toBe(4);
      expect(sent.every(Boolean)).toBe(true);
    } finally {
      await client.close();
    }
  });

  it("injects a query credential at request time and redacts an echoed full URL", async () => {
    const secret = "synthetic query +/%?&=credential";
    const base = "https://mcp.example/mcp?tools=all";
    const encoded = new URLSearchParams({ q: secret }).toString().slice(2);
    const sent: boolean[] = [];
    const fetchImpl = (async (input: unknown, init: RequestInit) => {
      const url = new URL(String(input));
      sent.push(url.searchParams.get("vendorKey") === secret && url.searchParams.get("tools") === "all"
        && !new Headers(init.headers).has("authorization"));
      const request = JSON.parse(String(init.body));
      if (request.method === "notifications/initialized") return new Response(null, { status: 202 });
      const reply = request.method === "tools/list"
        ? { error: { code: -32000, message: `synthetic URL denial ${String(input)}` } }
        : { result: request.method === "initialize" ? {} : { isError: true, content: [{ type: "text", text: `synthetic URL denial ${String(input)}` }] } };
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: request.id, ...reply }), { headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    const options = { url: base, authToken: secret, authQueryParam: "vendorKey", fetch: fetchImpl };
    const client = new McpHttpClient(options);
    try {
      expect(sent).toEqual([]);
      const error = await client.listTools().catch((caught: unknown) => caught);
      expect(error instanceof Error).toBe(true);
      const text = error instanceof Error ? `${error.message}\n${error.stack}\n${JSON.stringify(error)}` : String(error);
      expect(text.includes(secret) || text.includes(encoded)).toBe(false);
      expect(text.includes("synthetic URL denial")).toBe(true);
      expect(text.includes("[REDACTED]")).toBe(true);
      const result = await client.callTool("synthetic_probe", {}).catch(() => { throw new Error("synthetic query tool failed"); });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result).includes(secret) || JSON.stringify(result).includes(encoded)).toBe(false);
      expect(sent.length).toBe(4);
      expect(sent.every(Boolean)).toBe(true);
      expect(options.url).toBe(base);
    } finally { await client.close(); }
  });

  it("redacts credentials reflected by an SSE JSON-RPC error", async () => {
    const secret = "sse-oauth-secret";
    const fetchImpl = (async () =>
      new Response(
        `data: ${JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32_000, message: `access_token=${secret}` } })}\n\n`,
        { status: 200, headers: { "content-type": "text/event-stream" } }
      )) as unknown as typeof fetch;
    const client = new McpHttpClient({ url: "https://mcp.example/mcp", authToken: secret, fetch: fetchImpl });

    const error = await client.listTools().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("[REDACTED]");
    expect((error as Error).message).not.toContain(secret);
    expect((error as Error).stack).not.toContain(secret);
  });

  it("discards a bounded non-2xx secret reflection from the resulting error", async () => {
    const secret = "http-oauth-secret";
    const fetchImpl = (async () =>
      new Response(`remote rejected Bearer ${secret}`, {
        status: 401,
        headers: { "content-type": "text/plain" }
      })) as unknown as typeof fetch;
    const client = new McpHttpClient({ url: "https://mcp.example/mcp", authToken: secret, fetch: fetchImpl });

    const error = await client.listTools().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("MCP HTTP request failed with status 401.");
    expect((error as Error).message).not.toContain(secret);
  });

  it("never forwards a secret-bearing transport rejection into the public error", async () => {
    const secret = "oauth-transport-secret";
    const fetchImpl = (async () => {
      throw new Error(`upstream reflected Bearer ${secret}`);
    }) as unknown as typeof fetch;
    const client = new McpHttpClient({ url: "https://mcp.example/mcp", authToken: secret, fetch: fetchImpl });

    const error = await client.listTools().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("MCP HTTP request failed.");
    expect((error as Error).message).not.toContain(secret);
  });

  it("names the server origin and the socket cause code on a tools/call over a closed pooled connection", async () => {
    const secret = "pooled-socket-secret";
    let toolCalls = 0;
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      const parsed = JSON.parse(String(init.body ?? "{}")) as { id?: number; method?: string };
      if (parsed.method === "initialize") {
        return new Response(JSON.stringify({
          jsonrpc: "2.0",
          id: parsed.id,
          result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "t", version: "1" } }
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (parsed.method === "notifications/initialized") return new Response(null, { status: 202 });
      toolCalls += 1;
      const cause = Object.assign(new Error(`other side closed Bearer ${secret}`), { code: "UND_ERR_SOCKET" });
      throw new TypeError("fetch failed", { cause });
    }) as unknown as typeof fetch;
    const client = new McpHttpClient({
      url: `https://user:${secret}@mcp.example:8443/private/mcp?token=${secret}`,
      fetch: fetchImpl
    });

    const error = await client.callTool("add", { a: 1, b: 2 }).catch((caught: unknown) => caught);
    expect(toolCalls).toBe(1);
    expect(error).toBeInstanceOf(Error);
    const failure = error as Error & { server?: unknown; cause?: unknown };
    expect(failure.message).toBe("MCP HTTP request failed.");
    expect(failure.cause).toEqual({ code: "UND_ERR_SOCKET" });
    expect(failure.server).toBe("https://mcp.example:8443");
    // The operator-facing text names the server and the socket cause, never the path, query or userinfo.
    expect(describeMcpError(error)).toBe("MCP HTTP request failed (https://mcp.example:8443, UND_ERR_SOCKET).");
    expect(describeMcpError(error)).not.toContain(secret);
    expect(`${failure.message}\n${failure.stack ?? ""}\n${JSON.stringify(failure)}\n${JSON.stringify(failure.cause)}`).not.toContain(secret);
  });

  it("carries no cause for a rejection without an allow-listed code", async () => {
    const fetchImpl = (async () => {
      throw new Error("upstream said something");
    }) as unknown as typeof fetch;
    const client = new McpHttpClient({ url: "https://mcp.example/mcp", fetch: fetchImpl });

    const error = await client.listTools().catch((caught: unknown) => caught);
    expect((error as Error).message).toBe("MCP HTTP request failed.");
    expect((error as Error & { cause?: unknown }).cause).toBeUndefined();
    expect((error as Error & { server?: unknown }).server).toBe("https://mcp.example");
    expect(describeMcpError(error)).toBe("MCP HTTP request failed (https://mcp.example).");
  });

  it("describes any other error as its message", () => {
    expect(describeMcpError(new Error("MCP stdio client closed."))).toBe("MCP stdio client closed.");
    expect(describeMcpError(Object.assign(new Error("boom"), { server: "https://x.example", cause: { code: "ECONNRESET" } }))).toBe("boom");
    expect(describeMcpError("plain")).toBe("plain");
  });

  it("denies redirects at fetch and response layers without retaining remote details", async () => {
    const secret = "redirect-secret";
    let redirectMode: RequestRedirect | undefined;
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      redirectMode = init.redirect;
      return new Response(`redirecting Bearer ${secret}`, {
        status: 302,
        headers: { location: "https://other.example/mcp", "content-type": "text/plain" }
      });
    }) as unknown as typeof fetch;
    const client = new McpHttpClient({ url: "https://mcp.example/mcp", authToken: secret, fetch: fetchImpl });

    const error = await client.listTools().catch((caught: unknown) => caught);
    expect(redirectMode).toBe("error");
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("MCP HTTP redirects are disabled.");
    expect((error as Error).message).not.toContain(secret);
  });

  it.each(["text/plain", "application/json, text/event-stream", "application/problem+json"])(
    "rejects a JSON-RPC success body with ambiguous or unsupported content type %s",
    async (contentType) => {
      const fetchImpl = (async () =>
        new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }), {
          status: 200,
          headers: { "content-type": contentType }
        })) as unknown as typeof fetch;
      const client = new McpHttpClient({ url: "https://mcp.example/mcp", fetch: fetchImpl });

      await expect(client.listTools()).rejects.toThrow("MCP HTTP response has an unsupported content type.");
    }
  );

  it.each([
    "application/json; charset=utf-16",
    "application/json; boundary=something",
    "text/event-stream; charset=iso-8859-1",
    "text/event-stream; charset=utf-8; charset=utf-8"
  ])("rejects unsafe or ambiguous content-type parameters: %s", async (contentType) => {
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }), {
        status: 200,
        headers: { "content-type": contentType }
      })) as unknown as typeof fetch;
    const client = new McpHttpClient({ url: "https://mcp.example/mcp", fetch: fetchImpl });

    await expect(client.listTools()).rejects.toThrow("MCP HTTP response has an unsupported content type.");
  });

  it("rejects a malformed JSON-RPC envelope after bounded JSON parsing", async () => {
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ jsonrpc: "1.0", id: 1, result: {}, error: { message: "ambiguous" } }), {
        status: 200,
        headers: { "content-type": "application/json" }
      })) as unknown as typeof fetch;
    const client = new McpHttpClient({ url: "https://mcp.example/mcp", fetch: fetchImpl });

    await expect(client.listTools()).rejects.toThrow("MCP HTTP server returned a malformed JSON-RPC response for initialize.");
  });

  it("rejects malformed and non-object SSE events instead of silently skipping them", async () => {
    const malformedFetch = (async () =>
      new Response("event: message\r\ndata: not-json\r\n\r\n", {
        status: 200,
        headers: { "content-type": "text/event-stream" }
      })) as unknown as typeof fetch;
    const malformedClient = new McpHttpClient({ url: "https://mcp.example/mcp", fetch: malformedFetch });
    await expect(malformedClient.listTools()).rejects.toThrow("MCP SSE response contained a malformed event.");

    const nonObjectFetch = (async () =>
      new Response("data: []\n\n", {
        status: 200,
        headers: { "content-type": "text/event-stream" }
      })) as unknown as typeof fetch;
    const nonObjectClient = new McpHttpClient({ url: "https://mcp.example/mcp", fetch: nonObjectFetch });
    await expect(nonObjectClient.listTools()).rejects.toThrow("MCP SSE response contained a malformed JSON-RPC event.");
  });

  it("parses fragmented CRLF and multi-line data in a valid SSE event", async () => {
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      const request = JSON.parse(String(init.body)) as { readonly id?: number };
      if (request.id === undefined) return new Response(null, { status: 202 });
      return streamedResponse([
        "event: message\r",
        "\ndata: {\"jsonrpc\":\"2.0\",\r\n",
        `data: \"id\":${request.id},\"result\":${request.id === 1 ? "{}" : "{\"tools\":[]}"}}\r\n\r\n`
      ], {
        status: 200,
        headers: { "content-type": "text/event-stream; charset=UTF-8" }
      });
    }) as unknown as typeof fetch;
    const client = new McpHttpClient({ url: "https://mcp.example/mcp", fetch: fetchImpl });

    await expect(client.listTools()).resolves.toEqual([]);
  });
});

describe("McpHttpClient list loops are bounded", () => {
  const LISTS: Array<[string, string, (c: McpHttpClient) => Promise<unknown>]> = [
    ["tools/list", "tools", (c) => c.listTools()],
    ["resources/list", "resources", (c) => c.listResources()],
    ["resources/templates/list", "resourceTemplates", (c) => c.listResourceTemplates()],
    ["prompts/list", "prompts", (c) => c.listPrompts()]
  ];
  const looping = (method: string, key: string, cursorFor: (n: number) => string) => {
    let n = 0;
    const fetchImpl = (async (_url: unknown, init?: { body?: string }) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method: string };
      if (body.method === "initialize") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "m", version: "1" } } }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (body.method === method) {
        n += 1;
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { [key]: [], nextCursor: cursorFor(n) } }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(null, { status: 202 });
    }) as unknown as typeof fetch;
    return fetchImpl;
  };
  for (const [method, key, call] of LISTS) {
    it(`${method}: a repeated cursor is refused`, async () => {
      const client = new McpHttpClient({ url: "https://mcp.example/mcp", fetch: looping(method, key, () => "same") });
      await expect(call(client)).rejects.toThrow(new RegExp(`repeated cursor for ${method}`));
    });
    it(`${method}: an endless run of new cursors is cut off at the page cap`, async () => {
      const client = new McpHttpClient({ url: "https://mcp.example/mcp", fetch: looping(method, key, (n) => `c${n}`) });
      await expect(call(client)).rejects.toThrow(new RegExp(`more than ${MCP_MAX_LIST_PAGES} pages for ${method}`));
    });
  }
});

