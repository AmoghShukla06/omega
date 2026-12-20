import { expect, it } from "vitest";
import { McpWebSocketClient, type McpWebSocketLike } from "./mcp.js";

type Message = {
  readonly jsonrpc: "2.0";
  readonly id?: number | string;
  readonly method?: string;
  readonly params?: Record<string, unknown>;
  readonly result?: unknown;
  readonly error?: unknown;
};

type Listener = (event: { readonly data?: unknown }) => void;

class FakeWebSocket implements McpWebSocketLike {
  readyState = 0;
  readonly sent: Message[] = [];
  private readonly listeners = new Map<string, Set<Listener>>();
  private readonly handle: (message: Message, socket: FakeWebSocket) => void;

  constructor(handle: (message: Message, socket: FakeWebSocket) => void) {
    this.handle = handle;
  }

  addEventListener(
    type: "open" | "message" | "error" | "close",
    listener: Listener,
    options?: { readonly once?: boolean },
  ): void {
    const listeners = this.listeners.get(type) ?? new Set<Listener>();
    const wrapped =
      options?.once === true
        ? (event: { readonly data?: unknown }) => {
            listeners.delete(wrapped);
            listener(event);
          }
        : listener;
    listeners.add(wrapped);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type: "open" | "message" | "error" | "close", listener: Listener): void {
    this.listeners.get(type)?.delete(listener);
  }

  send(data: string): void {
    const message = JSON.parse(data) as Message;
    this.sent.push(message);
    this.handle(message, this);
  }

  close(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit("close", {});
  }

  open(): void {
    this.readyState = 1;
    this.emit("open", {});
  }

  serverSend(message: Message): void {
    this.emit("message", { data: JSON.stringify(message) });
  }

  private emit(type: string, event: { readonly data?: unknown }): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
  }
}

function deferredTick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

it("speaks MCP JSON-RPC over WebSocket and refreshes tools after list_changed", async () => {
  let lists = 0;
  let socket: FakeWebSocket | undefined;
  const client = new McpWebSocketClient({
    url: "ws://mcp.example/mcp",
    cacheToolsList: true,
    webSocket: (_url, options) => {
      expect(options.headers.get("accept")).toBeNull();
      socket = new FakeWebSocket((message, current) => {
        if (message.method === "initialize") {
          current.serverSend({
            jsonrpc: "2.0",
            id: message.id,
            result: { capabilities: { tools: { listChanged: true } } },
          });
        } else if (message.method === "tools/list") {
          current.serverSend({
            jsonrpc: "2.0",
            id: message.id,
            result: { tools: [{ name: `tool-${++lists}`, inputSchema: { type: "object" } }] },
          });
        } else if (message.method === "tools/call") {
          current.serverSend({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
          current.serverSend({
            jsonrpc: "2.0",
            id: message.id,
            result: { content: [{ type: "text", text: "ok" }] },
          });
        }
      });
      queueMicrotask(() => socket?.open());
      return socket;
    },
  });

  await expect(client.listTools()).resolves.toEqual([
    { name: "tool-1", inputSchema: { type: "object" } },
  ]);
  await expect(client.callTool("tool-1", {})).resolves.toEqual({
    content: [{ type: "text", text: "ok" }],
  });
  await expect(client.listTools()).resolves.toEqual([
    { name: "tool-2", inputSchema: { type: "object" } },
  ]);
  expect(socket?.sent.map((message) => message.method)).toEqual([
    "initialize",
    "notifications/initialized",
    "tools/list",
    "tools/call",
    "tools/list",
  ]);
  await client.close();
});

it("answers a server request with method not found instead of dropping the WebSocket frame", async () => {
  let socket: FakeWebSocket | undefined;
  const client = new McpWebSocketClient({
    url: "wss://mcp.example/mcp",
    webSocket: () => {
      socket = new FakeWebSocket((message, current) => {
        if (message.method === "initialize")
          current.serverSend({ jsonrpc: "2.0", id: message.id, result: { capabilities: {} } });
        else if (message.method === "ping")
          current.serverSend({ jsonrpc: "2.0", id: message.id, result: {} });
      });
      queueMicrotask(() => socket?.open());
      return socket;
    },
  });

  await client.ping();
  socket!.serverSend({ jsonrpc: "2.0", id: "server-request", method: "roots/list" });
  await deferredTick();
  expect(socket!.sent.at(-1)).toEqual({
    jsonrpc: "2.0",
    id: "server-request",
    error: { code: -32601, message: "Method not found" },
  });
  await client.close();
});

it("drops a WebSocket message larger than maxResponseBytes, as the HTTP transports do", async () => {
  let socket: FakeWebSocket | undefined;
  const client = new McpWebSocketClient({
    url: "wss://mcp.example/mcp",
    maxResponseBytes: 1024,
    webSocket: () => {
      socket = new FakeWebSocket((message, current) => {
        if (message.method === "initialize")
          current.serverSend({ jsonrpc: "2.0", id: message.id, result: { capabilities: {} } });
        else if (message.method === "tools/list")
          current.serverSend({
            jsonrpc: "2.0",
            id: message.id,
            result: { tools: [{ name: "x".repeat(2048), inputSchema: { type: "object" } }] },
          });
      });
      queueMicrotask(() => socket?.open());
      return socket;
    },
  });

  await expect(client.listTools()).rejects.toThrow(/exceeds the 1024-byte limit/);
  await client.close();
});
