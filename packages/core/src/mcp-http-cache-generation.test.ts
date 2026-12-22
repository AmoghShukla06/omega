import { describe, expect, it } from "vitest";
import { McpHttpClient } from "./mcp.js";

type Post = { id: number; method: string; session: string | null; params: { name?: string; cursor?: string } };
type Handler = (post: Post, ordinal: number) => Response | Promise<Response>;
const tools = (name: string) => [{ name }];
const reply = ({ id }: Post, result: unknown, session?: string) => Response.json({ jsonrpc: "2.0", id, result },
  session ? { headers: { "mcp-session-id": session } } : undefined);
const missing = () => new Response(null, { status: 404 });
const change = { jsonrpc: "2.0", method: "notifications/tools/list_changed" };
const events = (post: Post) => [change, { jsonrpc: "2.0", id: post.id, result: { content: [] } }]
  .map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("");

function gate() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => { open = resolve; });
  return { open, promise };
}

function fixture(handlers: { initialize?: Handler; list?: Handler; call?: Handler }, cacheToolsList?: boolean,
  headers?: Record<string, string>) {
  const trace: Post[] = [];
  const sessions = (method: string) => trace.filter(p => p.method === method).map(p => p.session);
  const client = new McpHttpClient({
    url: "https://fixture.invalid/mcp", ...(cacheToolsList === undefined ? {} : { cacheToolsList }),
    ...(headers === undefined ? {} : { headers }),
    fetch: async (_url, init) => {
      const post: Post = { ...JSON.parse(String(init?.body)), session: new Headers(init?.headers).get("mcp-session-id") };
      trace.push(post);
      const ordinal = sessions(post.method).length;
      switch (post.method) {
        case "initialize": return handlers.initialize?.(post, ordinal) ?? reply(post, {}, `session-${ordinal}`);
        case "notifications/initialized": return new Response(null, { status: 202 });
        case "tools/list": return handlers.list?.(post, ordinal) ?? reply(post, { tools: tools(`list-${ordinal}`) });
        case "tools/call": return handlers.call?.(post, ordinal) ?? reply(post, { content: [] });
        default: throw new Error(`Unexpected method ${post.method}`);
      }
    }
  });
  return { client, sessions };
}

describe("McpHttpClient tool-list cache connection generations", () => {
  it("retires the assigned session and retries once on a tools/call HTTP 404", async () => {
    const { client, sessions } = fixture({ call: missing }, true);
    expect(await client.listTools()).toEqual(tools("list-1"));
    await expect(client.callTool("expire", {})).rejects.toThrow("status 404");
    expect(await client.listTools()).toEqual(tools("list-2"));
    expect(await client.listTools()).toEqual(tools("list-2"));
    expect(sessions("initialize")).toEqual([null, null, null]);
    expect(sessions("tools/list")).toEqual(["session-1", "session-3"]);
    expect(sessions("tools/call")).toEqual(["session-1", "session-2"]);
  });

  it.each([undefined, false])("retires and recovers once on HTTP 404 with cacheToolsList=%s", async (enabled) => {
    const { client, sessions } = fixture({ call: missing }, enabled);
    await client.listTools();
    await expect(client.callTool("expire", {})).rejects.toThrow("status 404");
    expect(await client.listTools()).toEqual(tools("list-2"));
    expect(sessions("initialize")).toEqual([null, null, null]);
    expect(sessions("tools/list")).toEqual(["session-1", "session-3"]);
    expect(sessions("tools/call")).toEqual(["session-1", "session-2"]);
  });

  it("does not let a late 404 retire a replacement even if its session ID was reused", async () => {
    const started = gate(), finish = gate();
    const { client, sessions } = fixture({
      initialize: post => reply(post, {}, "same-id"),
      call: async () => { started.open(); await finish.promise; return missing(); }
    }, true);
    await client.listTools();
    const late = expect(client.callTool("late", {})).rejects.toThrow("MCP HTTP connection was closed.");
    await started.promise;
    try {
      await client.close();
      expect(await client.listTools()).toEqual(tools("list-2"));
    } finally { finish.open(); await late; }
    expect(await client.listTools()).toEqual(tools("list-2"));
    expect(sessions("initialize")).toHaveLength(2);
    expect(sessions("tools/list")).toEqual(["same-id", "same-id"]);
  });

  it("does not expire a rotated session on a late 404 from its previous ID", async () => {
    const started = gate(), finish = gate();
    const { client, sessions } = fixture({
      call: async post => {
        if (post.params.name === "rotate") return reply(post, { content: [] }, "rotated");
        started.open(); await finish.promise; return missing();
      }
    }, true);
    await client.listTools();
    const late = expect(client.callTool("late", {})).rejects.toThrow("status 404");
    await started.promise;
    try {
      await client.callTool("rotate", {});
      client.invalidateToolsList();
      expect(await client.listTools()).toEqual(tools("list-2"));
    } finally { finish.open(); await late; }
    expect(await client.listTools()).toEqual(tools("list-2"));
    expect(sessions("tools/list")).toEqual(["session-1", "rotated"]);
    expect(sessions("initialize")).toHaveLength(1);
  });

  it.each(["404", "session header", "SSE list_changed"])("ignores a stale %s from the first A after A → B → A", async kind => {
    const started = gate(), finish = gate();
    const { client, sessions } = fixture({
      initialize: post => reply(post, {}, "A"),
      call: async post => {
        if (post.params.name === "to-B") return reply(post, {}, "B");
        if (post.params.name === "to-A") return reply(post, {}, "A");
        if (post.params.name !== "late") return reply(post, {});
        if (kind === "SSE list_changed") {
          // Accept the headers on the first A, but deliver the notification on the second A.
          return new Response(new ReadableStream<Uint8Array>({
            async pull(controller) {
              started.open(); await finish.promise;
              controller.enqueue(new TextEncoder().encode(events(post)));
              controller.close();
            }
          }, { highWaterMark: 0 }), { headers: { "content-type": "text/event-stream" } });
        }
        started.open(); await finish.promise;
        return kind === "404" ? missing() : reply(post, {}, "obsolete");
      }
    }, true);
    await client.listTools();
    const late = Promise.allSettled([client.callTool("late", {})]);
    await started.promise;
    try {
      await client.callTool("to-B", {});
      await client.callTool("to-A", {});
      expect(await client.listTools()).toEqual(tools("list-2"));
    } finally { finish.open(); await late; }
    if (kind === "404") expect(await late).toMatchObject([{ status: "rejected", reason: { message: expect.stringContaining("404") } }]);
    await client.callTool("probe", {});
    expect(await client.listTools()).toEqual(tools("list-2"));
    expect(sessions("initialize")).toEqual([null]);
    expect(sessions("tools/list")).toEqual(["A", "A"]);
    expect(sessions("tools/call")).toEqual(["A", "A", "B", "A"]);
  });

  it("starts an independent replacement when closed during initialize", async () => {
    const started = gate(), finish = gate();
    const { client, sessions } = fixture({
      initialize: async (post, n) => {
        if (n === 1) { started.open(); await finish.promise; }
        return reply(post, {}, `session-${n}`);
      },
      list: post => reply(post, { tools: tools(String(post.session)) })
    }, true);
    const retired = Promise.allSettled([client.listTools()]);
    await started.promise;
    await client.close();
    const replacement = client.listTools();
    try {
      // All unblocked fetches are local promises. Let them run without releasing the old handshake.
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(sessions("initialize")).toEqual([null, null]);
      expect(sessions("tools/list")).toEqual(["session-2"]);
    } finally { finish.open(); await Promise.allSettled([retired, replacement]); }
    expect(await replacement).toEqual(tools("session-2"));
    expect(await client.listTools()).toEqual(tools("session-2"));
    await client.callTool("probe", {});
    expect(sessions("tools/call")).toEqual(["session-2"]);
  });

  it("ignores a retired response's session header after replacement", async () => {
    const started = gate(), finish = gate();
    const { client, sessions } = fixture({
      call: async post => {
        if (post.params.name !== "late") return reply(post, { content: [] });
        started.open(); await finish.promise;
        return reply(post, { content: [] }, "obsolete");
      }
    }, true);
    const retired = Promise.allSettled([client.callTool("late", {})]);
    await started.promise;
    try { await client.close(); await client.listTools(); }
    finally { finish.open(); await retired; }
    await client.callTool("probe", {});
    expect(sessions("tools/call")).toEqual(["session-1", "session-2"]);
  });

  it("ignores a retired SSE list_changed while the replacement discovery is pending", async () => {
    const reading = gate(), send = gate(), listing = gate(), finish = gate();
    const { client, sessions } = fixture({
      call: post => new Response(new ReadableStream<Uint8Array>({
        async pull(controller) {
          reading.open(); await send.promise;
          controller.enqueue(new TextEncoder().encode(events(post)));
          controller.close();
        }
      }, { highWaterMark: 0 }), { headers: { "content-type": "text/event-stream" } }),
      list: async (post, n) => {
        listing.open(); await finish.promise;
        return reply(post, { tools: tools(`list-${n}`) });
      }
    }, true);
    const retired = Promise.allSettled([client.callTool("late", {})]);
    await reading.promise;
    await client.close();
    const replacement = client.listTools();
    try {
      await listing.promise;
      send.open(); await retired;
      const joined = client.listTools();
      finish.open();
      expect(await Promise.all([replacement, joined])).toEqual([tools("list-1"), tools("list-1")]);
    } finally { send.open(); finish.open(); await Promise.allSettled([retired, replacement]); }
    expect(await client.listTools()).toEqual(tools("list-1"));
    expect(sessions("tools/list")).toEqual(["session-2"]);
  });

  it("does not send a pagination cursor across a rotation or return a mixed list to the caller", async () => {
    const started = gate(), finish = gate();
    const pages: [string | null, string | undefined][] = [];
    const { client } = fixture({
      initialize: post => reply(post, {}, "A"),
      call: post => reply(post, {}, "B"),
      list: async post => {
        pages.push([post.session, post.params.cursor]);
        if (post.session === "A") {
          started.open(); await finish.promise;
          return reply(post, { tools: tools("A-first"), nextCursor: "A-only" });
        }
        return reply(post, { tools: tools(post.params.cursor ? "B-continuation" : "B-fresh") });
      }
    }, true);
    const pending = Promise.allSettled([client.listTools()]);
    await started.promise;
    try { await client.callTool("rotate", {}); }
    finally { finish.open(); }
    const [discovery] = await pending;
    // Rejecting the interrupted list or restarting it on B is safe. Dropping just the
    // cache entry is not: the original caller must not receive A-first + B-continuation.
    if (discovery.status === "fulfilled") expect(discovery.value).toEqual(tools("B-fresh"));
    expect(await client.listTools()).toEqual(tools("B-fresh"));
    expect(pages).not.toContainEqual(["B", "A-only"]);
  });

  it("does not return a mixed list when the final page itself announces a rotation", async () => {
    const { client } = fixture({
      initialize: post => reply(post, {}, "A"),
      list: post => {
        if (post.session === "B") return reply(post, { tools: tools("B-fresh") });
        if (post.params.cursor) return reply(post, { tools: tools("B-last") }, "B");
        return reply(post, { tools: tools("A-first"), nextCursor: "last" });
      }
    }, true);
    const [discovery] = await Promise.allSettled([client.listTools()]);
    if (discovery.status === "fulfilled") expect(discovery.value).toEqual(tools("B-fresh"));
    expect(await client.listTools()).toEqual(tools("B-fresh"));
  });

  it("retains the initiating discovery when initialize first assigns a session", async () => {
    const { client, sessions } = fixture({}, true);
    expect(await client.listTools()).toEqual(tools("list-1"));
    expect(await client.listTools()).toEqual(tools("list-1"));
    expect(sessions("initialize")).toEqual([null]);
    expect(sessions("notifications/initialized")).toEqual(["session-1"]);
    expect(sessions("tools/list")).toEqual(["session-1"]);
  });

  it("invalidates unassigned discovery when a post-initialization call first assigns a session", async () => {
    const { client, sessions } = fixture({ initialize: post => reply(post, {}), call: post => reply(post, {}, "assigned") }, true);
    expect(await client.listTools()).toEqual(tools("list-1"));
    await client.callTool("assign", {});
    expect(await client.listTools()).toEqual(tools("list-2"));
    expect(await client.listTools()).toEqual(tools("list-2"));
    expect(sessions("initialize")).toEqual([null]);
    expect(sessions("tools/list")).toEqual([null, "assigned"]);
  });

  it.each(["404", "close"])("retires a case-insensitive initial session header on %s without a server echo", async reason => {
    const { client, sessions } = fixture({ initialize: post => reply(post, {}), call: missing }, true,
      { "mCp-SeSsIoN-iD": "provided" });
    expect(await client.listTools()).toEqual(tools("list-1"));
    if (reason === "close") await client.close();
    else await expect(client.callTool("expire", {})).rejects.toThrow("status 404");
    expect(await client.listTools()).toEqual(tools("list-2"));
    expect(await client.listTools()).toEqual(tools("list-2"));
    expect(sessions("initialize")).toEqual(["provided", null]);
    expect(sessions("notifications/initialized")).toEqual(["provided", null]);
    expect(sessions("tools/list")).toEqual(["provided", null]);
    expect(sessions("tools/call")).toEqual(reason === "close" ? [] : ["provided", null]);
  });

  it.each([undefined, false])("retires a case-insensitive initial session header on 404 and close with cacheToolsList=%s", async enabled => {
    const { client, sessions } = fixture({ initialize: post => reply(post, {}), call: missing }, enabled,
      { "mCp-SeSsIoN-iD": "provided" });
    await client.listTools();
    await expect(client.callTool("expire", {})).rejects.toThrow("status 404");
    expect(await client.listTools()).toEqual(tools("list-2"));
    expect(sessions("initialize")).toEqual(["provided", null]);
    await client.close();
    expect(await client.listTools()).toEqual(tools("list-3"));
    expect(sessions("initialize")).toEqual(["provided", null, null]);
    expect(sessions("tools/list")).toEqual(["provided", null, null]);
    expect(sessions("tools/call")).toEqual(["provided", null]);
  });

  it("honors same-generation list_changed while pagination is pending", async () => {
    const paging = gate(), finish = gate();
    const { client, sessions } = fixture({
      call: post => new Response(events(post), { headers: { "content-type": "text/event-stream" } }),
      list: async (post, n) => {
        if (n === 1) return reply(post, { tools: tools("first"), nextCursor: "page-two" });
        if (post.params.cursor === "page-two") {
          paging.open(); await finish.promise; return reply(post, { tools: tools("second") });
        }
        return reply(post, { tools: tools("fresh") });
      }
    }, true);
    const old = client.listTools();
    await paging.promise;
    try {
      await client.callTool("changed", {});
      const fresh = client.listTools();
      finish.open();
      expect(await fresh).toEqual(tools("fresh"));
    } finally { finish.open(); await old; }
    expect(await old).toEqual([...tools("first"), ...tools("second")]);
    expect(await client.listTools()).toEqual(tools("fresh"));
    expect(sessions("tools/list")).toEqual(["session-1", "session-1", "session-1"]);
  });
});
