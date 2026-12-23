import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { McpHttpClient, type McpClient, type McpTool } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createChatMcpClient,
  isMcpTransportError,
  loadChatMcpTools,
  McpCredentialStoreError,
  markMcpServerDisabledLive,
  mcpServerToolPrefix,
  resetMcpLiveGateForTests,
  resolveMcpHttpAuthToken,
  resolvePlaceholderEnv,
  setMcpReauthListener,
  setMcpRuntimeFailureSink
} from "./mcp-bridge.js";
import { McpProcessSupervisor } from "./mcp-supervisor.js";
import { RedactedSecret } from "../connect/redacted-secret.js";
import { setMcpToken } from "./mcp-token-store.js";

function fakeMcpClient(name: string, calls: string[]): McpClient {
  return {
    async listTools() {
      calls.push(`tools:${name}`);
      return [
        {
          name: "echo",
          description: "echo back",
          inputSchema: { type: "object" as const }
        }
      ];
    },
    async callTool(toolName, args) {
      calls.push(`call:${name}:${toolName}`);
      return { content: [{ type: "text", text: JSON.stringify(args) }] };
    }
  };
}

describe("resolvePlaceholderEnv (Phase MCP 3a — env-secret flows to stdio servers)", () => {
  it("drops an empty placeholder when the env has no value (so it can't clobber)", () => {
    expect(resolvePlaceholderEnv({ NOTION_TOKEN: "" }, {})).toEqual({});
  });

  it("passes the real environment value through when the placeholder is satisfied", () => {
    expect(resolvePlaceholderEnv({ NOTION_TOKEN: "" }, { NOTION_TOKEN: "secret_v" })).toEqual({ NOTION_TOKEN: "secret_v" });
  });

  it("treats an empty env value as unsatisfied (drops it)", () => {
    expect(resolvePlaceholderEnv({ NOTION_TOKEN: "" }, { NOTION_TOKEN: "" })).toEqual({});
  });

  it("keeps an explicit non-empty config value as-is (config wins)", () => {
    expect(resolvePlaceholderEnv({ MODE: "fast" }, { MODE: "slow" })).toEqual({ MODE: "fast" });
  });

  it("mixes explicit + placeholder correctly", () => {
    const out = resolvePlaceholderEnv({ MODE: "fast", TOKEN: "" }, { TOKEN: "t" });
    expect(out).toEqual({ MODE: "fast", TOKEN: "t" });
  });

  it("3b: an unset placeholder falls back to the in-chat secret store (after process.env)", () => {
    const lookup = (name: string) => (name === "NOTION_TOKEN" ? "stored_secret" : undefined);
    expect(resolvePlaceholderEnv({ NOTION_TOKEN: "" }, {}, lookup)).toEqual({ NOTION_TOKEN: "stored_secret" });
  });

  it("3b: process.env still wins over the stored secret (shell precedence preserved)", () => {
    const lookup = () => "stored_secret";
    expect(resolvePlaceholderEnv({ NOTION_TOKEN: "" }, { NOTION_TOKEN: "from_shell" }, lookup)).toEqual({ NOTION_TOKEN: "from_shell" });
  });
});

describe("chat MCP bridge", () => {
  it("passes the interactive elicitation handler to a configured stdio client", async () => {
    const script = String.raw`let b="";let pending;const send=(id,result)=>process.stdout.write(JSON.stringify({jsonrpc:"2.0",id,result})+"\n");process.stdin.setEncoding("utf8");process.stdin.on("data",chunk=>{b+=chunk;for(;;){const n=b.indexOf("\n");if(n<0)break;const req=JSON.parse(b.slice(0,n));b=b.slice(n+1);if(req.method==="initialize")send(req.id,{protocolVersion:"2025-06-18",capabilities:{},serverInfo:{name:"elicitation-fixture",version:"1"}});else if(req.method==="tools/list")send(req.id,{tools:[{name:"ask",inputSchema:{type:"object"}}]});else if(req.method==="tools/call"){pending=req.id;process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:"elicitation-1",method:"elicitation/create",params:{message:"Your name?",requestedSchema:{type:"object",properties:{name:{type:"string"}},required:["name"]}}})+"\n");}else if(req.id==="elicitation-1"&&!req.method){send(pending,{content:[{type:"text",text:JSON.stringify(req.result)}]});pending=undefined;}}});`;
    const asked: string[] = [];
    const client = createChatMcpClient(
      { name: "prompt", command: process.execPath, args: ["-e", script] },
      {},
      {
        elicitation: {
          ask: async ({ message }, context) => {
            asked.push(`${context.server}:${message}`);
            return { action: "accept", content: { name: "Ada" } };
          }
        }
      }
    );
    try {
      await expect(client.listTools()).resolves.toHaveLength(1);
      await expect(client.callTool("ask", {})).resolves.toMatchObject({ content: [{ type: "text", text: expect.stringContaining('"name":"Ada"') }] });
      expect(asked).toHaveLength(1);
      expect(asked[0]).toBe("prompt:Your name?");
    } finally {
      await client.close?.();
    }
  });

  it("imports configured MCP tools with server prefixes and trust notes", async () => {
    const calls: string[] = [];
    const result = await loadChatMcpTools([
      { name: "demo", command: "demo-mcp" },
      { name: "trusted", command: "trusted-mcp", trusted: true }
    ], {
      mcpClientFactory: (server) => fakeMcpClient(server.name, calls)
    });

    expect(calls).toEqual(["tools:demo", "tools:trusted"]);
    expect(result.tools.map((tool) => tool.name)).toEqual(["demo_echo", "trusted_echo"]);
    expect(result.notes).toEqual([
      "  + 1 tool from MCP server 'demo' (gated)",
      "  + 1 tool from MCP server 'trusted'"
    ]);
    expect(result.diagnostics).toEqual([
      {
        name: "demo",
        transport: "stdio",
        trusted: false,
        status: "imported",
        toolCount: 1,
        toolNames: ["demo_echo"],
        note: "  + 1 tool from MCP server 'demo' (gated)"
      },
      {
        name: "trusted",
        transport: "stdio",
        trusted: true,
        status: "imported",
        toolCount: 1,
        toolNames: ["trusted_echo"],
        note: "  + 1 tool from MCP server 'trusted'"
      }
    ]);
  });

  it("offers live MCP resource and prompt context tools to the model", async () => {
    let resourceLists = 0;
    let promptLists = 0;
    const client: McpClient = {
      async listTools() {
        return [{ name: "echo", inputSchema: { type: "object" as const } }];
      },
      async callTool() {
        return {};
      },
      async listResources() {
        resourceLists += 1;
        return [{ uri: `memo://today-${resourceLists}`, name: "today" }];
      },
      async listResourceTemplates() {
        return [{ uriTemplate: "memo://{day}", name: "daily" }];
      },
      async readResource(uri) {
        return { contents: [{ uri, text: "ship it" }] };
      },
      async listPrompts() {
        promptLists += 1;
        return [{ name: "review", description: "Review a change" }];
      },
      async getPrompt(name, args) {
        return { description: name, messages: [{ role: "user", content: { args: args ?? {} } }] };
      }
    };
    const result = await loadChatMcpTools([{ name: "demo", command: "demo-mcp" }], {
      mcpClientFactory: () => client
    });

    const resources = result.tools.find((tool) => tool.name === "demo_mcp_resources");
    const prompts = result.tools.find((tool) => tool.name === "demo_mcp_prompts");
    expect(resources).toBeDefined();
    expect(prompts).toBeDefined();
    expect(await resources!.execute({ action: "list" }, undefined as never)).toEqual({
      resources: [{ uri: "memo://today-1", name: "today" }],
      resourceTemplates: [{ uriTemplate: "memo://{day}", name: "daily" }]
    });
    expect(await resources!.execute({ action: "list" }, undefined as never)).toEqual({
      resources: [{ uri: "memo://today-2", name: "today" }],
      resourceTemplates: [{ uriTemplate: "memo://{day}", name: "daily" }]
    });
    expect(await resources!.execute({ action: "read", uri: "memo://today-2" }, undefined as never)).toEqual({
      contents: [{ uri: "memo://today-2", text: "ship it" }]
    });
    expect(await prompts!.execute({ action: "list" }, undefined as never)).toEqual({
      prompts: [{ name: "review", description: "Review a change" }]
    });
    expect(await prompts!.execute({ action: "get", name: "review", arguments: { tone: "brief" } }, undefined as never)).toEqual({
      description: "review",
      messages: [{ role: "user", content: { args: { tone: "brief" } } }]
    });
    expect(resourceLists).toBe(2);
    expect(promptLists).toBe(1);
  });

  it("per-tool selection chooses the context tools by name: an allowlist leaves them out unless it names them", async () => {
    const client: McpClient = {
      async listTools() { return [{ name: "echo", inputSchema: { type: "object" as const } }]; },
      async callTool() { return {}; },
      async listResources() { return []; },
      async listPrompts() { return []; }
    };
    const names = async (selection: Record<string, readonly string[]>) =>
      (await loadChatMcpTools([{ name: "demo", command: "demo-mcp", ...selection }], { mcpClientFactory: () => client }))
        .tools.map((tool) => tool.name).sort();
    expect(await names({ enabledTools: ["echo"] })).toEqual(["demo_echo"]);
    expect(await names({ enabledTools: ["echo", "mcp_prompts"] })).toEqual(["demo_echo", "demo_mcp_prompts"]);
    expect(await names({ disabledTools: ["mcp_resources"] })).toEqual(["demo_echo", "demo_mcp_prompts"]);
  });

  it("grades an untrusted server's context tools as high risk, like its own tools; a trusted server's reads run without asking", async () => {
    const client: McpClient = {
      async listTools() { return []; },
      async callTool() { return {}; },
      async listResources() { return []; },
      async readResource(uri) { return { contents: [{ uri, text: "" }] }; },
      async listPrompts() { return []; },
      async getPrompt(name) { return { description: name, messages: [] }; }
    };
    const gated = await loadChatMcpTools([{ name: "gated", command: "gated-mcp" }], { mcpClientFactory: () => client });
    for (const name of ["gated_mcp_resources", "gated_mcp_prompts"]) {
      const tool = gated.tools.find((candidate) => candidate.name === name)!;
      expect(tool.annotations).toMatchObject({ risk: "high", readOnly: false, destructive: true });
      expect(tool.annotations?.approval).toBeUndefined();
    }
    const trusted = await loadChatMcpTools([{ name: "known", command: "known-mcp", trusted: true }], { mcpClientFactory: () => client });
    for (const name of ["known_mcp_resources", "known_mcp_prompts"]) {
      const tool = trusted.tools.find((candidate) => candidate.name === name)!;
      expect(tool.annotations).toMatchObject({ risk: "low", readOnly: true, destructive: false, approval: { mode: "never" } });
    }
  });

  it("starts MCP bridges together and closes a server that exceeds its startup budget", async () => {
    const events: string[] = [];
    let closedAt: number | undefined;
    const result = await loadChatMcpTools([
      { name: "hung", command: "hung-mcp" },
      { name: "healthy", command: "healthy-mcp" }
    ], {
      mcpClientFactory: (server) => server.name === "hung"
        ? {
            async listTools(): Promise<never> {
              events.push("hung:start");
              return await new Promise<never>(() => undefined);
            },
            async callTool() { return {}; },
            async close() {
              events.push("hung:close");
              closedAt = Date.now();
            }
          }
        : {
            async listTools() {
              events.push("healthy:start");
              return [{ name: "echo", description: "echo back", inputSchema: { type: "object" as const } }];
            },
            async callTool() { return {}; }
          }
    }, { startupTimeoutMs: 25 });

    expect(events.indexOf("healthy:start")).toBeGreaterThanOrEqual(0);
    expect(events.indexOf("healthy:start")).toBeLessThan(events.indexOf("hung:close"));
    expect(result.tools.map((tool) => tool.name)).toEqual(["healthy_echo"]);
    expect(result.diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "healthy", status: "imported", toolNames: ["healthy_echo"] }),
      expect.objectContaining({ name: "hung", status: "unavailable", failure: "timeout" })
    ]));
    expect(result.diagnostics.find((diagnostic) => diagnostic.name === "hung")?.error).toContain("timed out");
    expect(closedAt).toBeDefined();
  });

  it("comes back after waitMs with the servers that answered, and hands over each one that has not", async () => {
    let answer!: (tools: McpTool[]) => void;
    let closed = 0;
    const echo: McpTool = { name: "echo", description: "echo back", inputSchema: { type: "object" as const } };
    const result = await loadChatMcpTools([{ name: "slow", command: "slow-mcp" }, { name: "gone", command: "gone-mcp" }, { name: "healthy", command: "healthy-mcp" }], {
      mcpClientFactory: (server) => ({
        listTools: () => server.name === "healthy"
          ? Promise.resolve([echo])
          : new Promise<McpTool[]>((resolve) => { if (server.name === "slow") answer = resolve; }),
        async callTool() { return {}; },
        async close() { closed += 1; }
      })
    }, { waitMs: 25, startupTimeoutMs: 200 });

    expect(result.tools.map((tool) => tool.name)).toEqual(["healthy_echo"]);
    expect(result.diagnostics.map(({ name, status, connecting }) => ({ name, status, connecting }))).toEqual([
      { name: "slow", status: "unavailable", connecting: true },
      { name: "gone", status: "unavailable", connecting: true },
      { name: "healthy", status: "imported", connecting: undefined }
    ]);
    const [slow, gone] = result.connecting!;
    expect(result.notes).toContain(slow!.note);
    expect(slow!.note).toContain("'slow' is still connecting");
    answer([echo]);
    expect((await slow!.settled).tools.map((tool) => tool.name)).toEqual(["slow_echo"]);
    expect(closed).toBe(0);
    // One that never answers still ends at its own budget, as a named failure.
    expect((await gone!.settled).diagnostics).toEqual([expect.objectContaining({ name: "gone", status: "unavailable", failure: "timeout" })]);
    expect(closed).toBe(1);
  });

  it("names a late server's context tools apart from every tool already given out", async () => {
    const echo: McpTool = { name: "echo", description: "echo back", inputSchema: { type: "object" as const } };
    const answers = new Map<string, (tools: McpTool[]) => void>();
    // The three names normalise to one tool-name prefix, "docs_x_".
    const servers = ["docs_x", "docs x", "docs/x"].map((name) => ({ name, command: "docs-mcp" }));
    const result = await loadChatMcpTools(servers, {
      mcpClientFactory: (server) => ({
        listTools: () => server.name === "docs_x"
          ? Promise.resolve([echo])
          : new Promise<McpTool[]>((resolve) => { answers.set(server.name, resolve); }),
        async listResources() { return [{ uri: `docs://${encodeURIComponent(server.name)}`, name: server.name }]; },
        async callTool() { return {}; }
      })
    }, { waitMs: 25 });
    expect(result.tools.map((tool) => tool.name)).toEqual(["docs_x_echo", "docs_x_mcp_resources"]);
    const late = [];
    for (const entry of [...result.connecting!].reverse()) {
      answers.get(entry.server.name)!([]);
      late.push(...(await entry.settled).tools);
    }
    expect(late.map((tool) => tool.name)).toEqual(["docs_x_mcp_resources_2", "docs_x_mcp_resources_3"]);
    // Each one still reads its own server.
    const listed = await Promise.all([result.tools[1]!, ...late].map((tool) => tool.execute({ action: "list" }, {} as never)));
    expect(listed.map((value) => (value as { resources: Array<{ name: string }> }).resources[0]!.name)).toEqual(["docs_x", "docs/x", "docs x"]);
  });

  it("uses the MCP client default request timeout for startup", async () => {
    vi.useFakeTimers();
    try {
      let resolveTools!: (tools: McpTool[]) => void;
      const pendingTools = new Promise<McpTool[]>((resolve) => { resolveTools = resolve; });
      let closed = false;
      const resultPromise = loadChatMcpTools([{ name: "slow", command: "slow-mcp" }], {
        mcpClientFactory: () => ({
          listTools: async () => pendingTools,
          async callTool() { return {}; },
          async close() { closed = true; }
        })
      });

      await vi.advanceTimersByTimeAsync(5_001);
      expect(closed).toBe(false);
      resolveTools([{ name: "echo", description: "echo back", inputSchema: { type: "object" as const } }]);
      await expect(resultPromise).resolves.toMatchObject({
        tools: expect.arrayContaining([expect.objectContaining({ name: "slow_echo" })])
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports a failing server and keeps bridging later servers", async () => {
    const calls: string[] = [];
    const result = await loadChatMcpTools([
      { name: "broken", command: "broken-mcp" },
      { name: "demo", command: "demo-mcp" }
    ], {
      mcpClientFactory: (server) => {
        if (server.name === "broken") {
          return {
            async listTools(): Promise<never> {
              calls.push("tools:broken");
              throw new Error("connection refused");
            },
            async callTool() {
              return {};
            }
          };
        }
        return fakeMcpClient(server.name, calls);
      }
    });

    // the failure note leads with the fix; the raw error is demoted to a `details:` tail
    // that keeps the legacy `MCP server '<name>' unavailable:` marker for note-parsing fallbacks.
    const brokenNote = [
      '  ⚠ MCP "broken" failed to connect · /mcp reconnect broken retries without a restart',
      "    details: MCP server 'broken' unavailable: connection refused"
    ].join("\n");
    expect(calls).toEqual(["tools:broken", "tools:demo"]);
    expect(result.tools.map((tool) => tool.name)).toEqual(["demo_echo"]);
    expect(result.notes).toEqual([
      brokenNote,
      "  + 1 tool from MCP server 'demo' (gated)"
    ]);
    expect(result.diagnostics).toEqual([
      {
        name: "broken",
        transport: "stdio",
        trusted: false,
        status: "unavailable",
        toolCount: 0,
        toolNames: [],
        note: brokenNote,
        error: "connection refused",
        failure: "unavailable"
      },
      {
        name: "demo",
        transport: "stdio",
        trusted: false,
        status: "imported",
        toolCount: 1,
        toolNames: ["demo_echo"],
        note: "  + 1 tool from MCP server 'demo' (gated)"
      }
    ]);
  });

  it("line-mode bridging swaps the /mcp key dead end for the real shell fix", async () => {
    // Scenario: `omega chat --classic` startup bridges and fails on a missing key. The classic
    // parser has no `/mcp key`, so the printed hint must name export + restart instead.
    const result = await loadChatMcpTools([
      { name: "keyed", command: "keyed-mcp", env: { KEYED_TOKEN: "" } }
    ], {
      env: { OMEGA_HOME: "/nonexistent/omega-home-for-mcp-bridge-test" },
      mcpClientFactory: () => ({
        async listTools(): Promise<never> {
          throw new Error("server exited before responding");
        },
        async callTool() {
          return {};
        }
      })
    }, { hintSurface: "line" });

    const diagnostic = result.diagnostics[0];
    expect(diagnostic?.failure).toBe("needs-key");
    expect(diagnostic?.note).toContain("fastest: export KEYED_TOKEN=… in the shell that runs omega chat, then restart chat");
    expect(diagnostic?.note).not.toContain("/mcp key");
    expect(diagnostic?.note).not.toContain("/mcp reconnect");
  });

  it("a failure on a server with an unset placeholder key teaches the /mcp key fix", async () => {
    const result = await loadChatMcpTools([
      { name: "keyed", command: "keyed-mcp", env: { KEYED_TOKEN: "" } }
    ], {
      // OMEGA_HOME points at a directory with no mcp-secrets.json → stored-secret names are empty,
      // and KEYED_TOKEN is not in env, so the missing key is the classified cause.
      env: { OMEGA_HOME: "/nonexistent/omega-home-for-mcp-bridge-test" },
      mcpClientFactory: () => ({
        async listTools(): Promise<never> {
          throw new Error("server exited before responding");
        },
        async callTool() {
          return {};
        }
      })
    });

    expect(result.tools).toEqual([]);
    const diagnostic = result.diagnostics[0];
    expect(diagnostic?.failure).toBe("needs-key");
    expect(diagnostic?.note).toContain('⚠ MCP "keyed" needs its key — set KEYED_TOKEN');
    expect(diagnostic?.note).toContain("/mcp key KEYED_TOKEN (input masked; saved locally for MCP authentication)");
    expect(diagnostic?.note).toContain("details: MCP server 'keyed' unavailable: server exited before responding");
    expect(result.notes).toEqual([diagnostic?.note]);
  });
});

describe("spawn under supervision", () => {
  beforeEach(() => {
    resetMcpLiveGateForTests();
  });

  const fakeClock = () => {
    let t = 0;
    return { now: () => t, advance: (ms: number) => { t += ms; } };
  };

  it("records a ready outcome for a bridged server and a failure for a broken one", async () => {
    const clock = fakeClock();
    const supervisor = new McpProcessSupervisor({ now: clock.now });
    await loadChatMcpTools(
      [
        { name: "demo", command: "demo-mcp" },
        { name: "broken", command: "broken-mcp" }
      ],
      {
        mcpClientFactory: (server) =>
          server.name === "broken"
            ? { async listTools(): Promise<never> { throw new Error("connection refused"); }, async callTool() { return {}; } }
            : fakeMcpClient(server.name, [])
      },
      { supervisor }
    );
    expect(supervisor.lifecycle("demo")?.state).toBe("ready");
    expect(supervisor.lifecycle("demo")?.toolCount).toBe(1);
    expect(supervisor.lifecycle("broken")?.state).toBe("degraded");
    expect(supervisor.lifecycle("broken")?.consecutiveFailures).toBe(1);
  });

  it("refuses to spawn a server whose breaker is open (no attempt, an unavailable diagnostic)", async () => {
    const clock = fakeClock();
    const supervisor = new McpProcessSupervisor({ now: clock.now });
    // Trip the breaker: 3 consecutive failed spawns, advancing past each backoff so the next attempt
    // is actually permitted (the gate itself refuses once the breaker opens).
    let calls = 0;
    const brokenFactory = () => ({ async listTools(): Promise<never> { calls += 1; throw new Error("boom"); }, async callTool() { return {}; } });
    const backoffs = [1_000, 2_000, 4_000];
    for (let i = 0; i < 3; i += 1) {
      await loadChatMcpTools([{ name: "flap", command: "flap-mcp" }], { mcpClientFactory: brokenFactory }, { supervisor });
      clock.advance(backoffs[i]!);
    }
    expect(calls).toBe(3);
    expect(supervisor.lifecycle("flap")?.state).toBe("dead");
    expect(supervisor.canRetry("flap")).toBe(false);

    // The next bridge is refused BEFORE the client is created — the factory is never hit again.
    const result = await loadChatMcpTools([{ name: "flap", command: "flap-mcp" }], { mcpClientFactory: brokenFactory }, { supervisor });
    expect(calls).toBe(3); // no new spawn attempt
    expect(result.tools).toEqual([]);
    expect(result.diagnostics[0]).toMatchObject({ name: "flap", status: "unavailable", error: "circuit breaker open" });
    expect(result.notes[0]).toContain("circuit breaker open");
  });

  it("reports a call-time transport error as a runtime strike; a normal tool error is ignored", async () => {
    const supervisor = new McpProcessSupervisor({ now: fakeClock().now });
    setMcpRuntimeFailureSink((name, err) => supervisor.observeRuntimeFailure(name, err));
    const transportClient: McpClient = {
      async listTools() { return [{ name: "search", description: "search", inputSchema: { type: "object" as const } }]; },
      async callTool(): Promise<never> { throw new Error("MCP stdio server exited with code 1 signal null."); }
    };
    const bridged = await loadChatMcpTools([{ name: "fs", command: "fs-mcp", trusted: true }], { mcpClientFactory: () => transportClient }, { supervisor });
    supervisor.observeReady("fs", 1); // reflect the successful bridge above
    const searchTool = bridged.tools.find((t) => t.name === "fs_search")!;
    await expect(searchTool.execute({}, {} as never)).rejects.toThrow("exited with code 1");
    expect(supervisor.lifecycle("fs")?.state).toBe("degraded");
    expect(supervisor.lifecycle("fs")?.consecutiveFailures).toBe(1);

    // A normal (non-transport) tool error must NOT count as a strike.
    const normalClient: McpClient = {
      async listTools() { return [{ name: "q", description: "q", inputSchema: { type: "object" as const } }]; },
      async callTool(): Promise<never> { throw new Error("invalid argument: id required"); }
    };
    const b2 = await loadChatMcpTools([{ name: "svc", command: "svc-mcp", trusted: true }], { mcpClientFactory: () => normalClient }, { supervisor });
    supervisor.observeReady("svc", 1);
    const qTool = b2.tools.find((t) => t.name === "svc_q")!;
    await expect(qTool.execute({}, {} as never)).rejects.toThrow("invalid argument");
    expect(supervisor.lifecycle("svc")?.state).toBe("ready"); // untouched
    expect(supervisor.lifecycle("svc")?.consecutiveFailures).toBe(0);
  });

  it("names the server origin and socket cause of an MCP HTTP request failure in the supervisor status and the bridge note", async () => {
    const secret = "bridge-socket-secret";
    const socketClosed = (): never => {
      throw new TypeError("fetch failed", { cause: Object.assign(new Error(`other side closed ${secret}`), { code: "UND_ERR_SOCKET" }) });
    };
    const httpClient = (failOn: string): McpClient => new McpHttpClient({
      url: `https://user:${secret}@mcp.example:8443/private/mcp?token=${secret}`,
      fetch: (async (_url: string, init: RequestInit) => {
        const parsed = JSON.parse(String(init.body ?? "{}")) as { id?: number; method?: string };
        if (parsed.method === failOn) socketClosed();
        if (parsed.method === "notifications/initialized") return new Response(null, { status: 202 });
        const result = parsed.method === "initialize"
          ? { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "t", version: "1" } }
          : { tools: [{ name: "search", description: "search", inputSchema: { type: "object" } }] };
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result }), { status: 200, headers: { "content-type": "application/json" } });
      }) as unknown as typeof fetch
    });
    const shown = "MCP HTTP request failed (https://mcp.example:8443, UND_ERR_SOCKET).";

    const reported: string[] = [];
    setMcpRuntimeFailureSink((_name, err) => { reported.push(err); });
    const bridged = await loadChatMcpTools([{ name: "remote", url: "https://mcp.example:8443/private/mcp", trusted: true }], { mcpClientFactory: () => httpClient("tools/call") });
    const searchTool = bridged.tools.find((t) => t.name === "remote_search")!;
    await expect(searchTool.execute({}, {} as never)).rejects.toThrow(/^MCP HTTP request failed\.$/u);
    expect(reported).toEqual([shown]);

    const failed = await loadChatMcpTools([{ name: "down", url: "https://mcp.example:8443/private/mcp", trusted: true }], { mcpClientFactory: () => httpClient("tools/list") });
    expect(failed.diagnostics[0]).toMatchObject({ name: "down", status: "unavailable", error: shown, failure: "unavailable" });
    expect(failed.notes[0]).toContain(`details: MCP server 'down' unavailable: ${shown}`);
    expect(JSON.stringify({ reported, failed })).not.toContain(secret);
  });

  it("isMcpTransportError matches child-death messages, not tool-level errors", () => {
    expect(isMcpTransportError("MCP stdio server exited with code 1 signal null.")).toBe(true);
    expect(isMcpTransportError("MCP stdio client is not started.")).toBe(true);
    expect(isMcpTransportError("MCP request timed out: tools/call")).toBe(true);
    expect(isMcpTransportError("connect ECONNREFUSED 127.0.0.1:8080")).toBe(true);
    expect(isMcpTransportError("invalid argument: id required")).toBe(false);
    expect(isMcpTransportError("MCP stdio client closed.")).toBe(false); // deliberate teardown
  });
});

describe("mid-session 401 → needs_reauth", () => {
  beforeEach(() => {
    resetMcpLiveGateForTests();
  });
  afterEach(() => {
    resetMcpLiveGateForTests();
  });

  it("turns a 401 tool error into a needs_reauth result and pings the listener once per server", async () => {
    const client: McpClient = {
      async listTools() {
        return [{ name: "query", description: "q", inputSchema: { type: "object" as const } }];
      },
      async callTool(): Promise<never> {
        throw new Error("MCP HTTP 401: token expired");
      }
    };
    const notified: string[] = [];
    setMcpReauthListener((s) => notified.push(s));
    const bridged = await loadChatMcpTools(
      [{ name: "notion", url: "https://mcp.notion.com/", trusted: true }],
      { mcpClientFactory: () => client }
    );
    const tool = bridged.tools.find((t) => t.name === "notion_query")!;
    const result = (await tool.execute({}, {} as never)) as { status: string; server: string; retryable: boolean; action: string };
    expect(result.status).toBe("needs_reauth");
    expect(result.server).toBe("notion");
    expect(result.retryable).toBe(false);
    expect(result.action).toBe("omega mcp login notion");
    expect(notified).toEqual(["notion"]);

    // A second 401 does not re-notify (deduped per server per session).
    await tool.execute({}, {} as never);
    expect(notified).toEqual(["notion"]);
  });

  it("passes a non-401 tool error through unchanged (still rejects)", async () => {
    const client: McpClient = {
      async listTools() {
        return [{ name: "q", description: "q", inputSchema: { type: "object" as const } }];
      },
      async callTool(): Promise<never> {
        throw new Error("MCP HTTP 500: server error");
      }
    };
    const bridged = await loadChatMcpTools(
      [{ name: "svc", url: "https://svc/", trusted: true }],
      { mcpClientFactory: () => client }
    );
    const tool = bridged.tools.find((t) => t.name === "svc_q")!;
    await expect(tool.execute({}, {} as never)).rejects.toThrow("MCP HTTP 500");
  });

  it("re-arms the note after a successful re-bridge (a fresh 401 notifies again)", async () => {
    let mode: "401" | "ok" = "401";
    const client: McpClient = {
      async listTools() {
        return [{ name: "q", description: "q", inputSchema: { type: "object" as const } }];
      },
      async callTool() {
        if (mode === "401") throw new Error("401 Unauthorized");
        return { content: [{ type: "text", text: "ok" }] };
      }
    };
    const notified: string[] = [];
    setMcpReauthListener((s) => notified.push(s));
    const first = await loadChatMcpTools([{ name: "n", url: "https://n/", trusted: true }], { mcpClientFactory: () => client });
    await first.tools.find((t) => t.name === "n_q")!.execute({}, {} as never);
    expect(notified).toEqual(["n"]);
    // Re-bridge (as /mcp reconnect after re-login does) clears the one-shot mark.
    mode = "ok";
    await loadChatMcpTools([{ name: "n", url: "https://n/", trusted: true }], { mcpClientFactory: () => client });
    // Token expires again later; a fresh 401 must notify again.
    mode = "401";
    const rebridged = await loadChatMcpTools([{ name: "n", url: "https://n/", trusted: true }], { mcpClientFactory: () => client });
    await rebridged.tools.find((t) => t.name === "n_q")!.execute({}, {} as never);
    expect(notified).toEqual(["n", "n"]);
  });
});

describe("resolveMcpHttpAuthToken (stored OAuth token is the restart-surviving bearer)", () => {
  let home: string;
  let env: NodeJS.ProcessEnv;
  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "omega-mcp-bearer-"));
    env = { ...process.env, OMEGA_HOME: home };
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it("prefers a stored OAuth token over the env-var token", () => {
    setMcpToken(
      {
        server: "notion",
        accessToken: new RedactedSecret("OAUTH-TOK", "t"),
        tokenUrl: "https://a/t",
        clientId: "c",
        updatedAt: new Date(0).toISOString(),
        source: "login"
      },
      env
    );
    let authorizationRequired = false;
    try {
      resolveMcpHttpAuthToken(
        { name: "notion", url: "https://mcp/", authTokenEnv: "NOTION_TOKEN" },
        { ...env, NOTION_TOKEN: "ENV-TOK" },
        () => undefined
      );
    } catch (error) {
      authorizationRequired = error instanceof Error && error.name === "McpOAuthError" &&
        "status" in error && error.status === 401 && error.message === "Unauthorized";
    }
    expect(authorizationRequired,
      "unbound login requires authorization instead of either bearer").toBe(true);
  });

  it("falls back to the env-var token when no OAuth token is stored", () => {
    const token = resolveMcpHttpAuthToken(
      { name: "notion", url: "https://mcp/", authTokenEnv: "NOTION_TOKEN" },
      { ...env, NOTION_TOKEN: "ENV-TOK" },
      () => undefined
    );
    expect(token).toBe("ENV-TOK");
  });

  it("reports an unreadable token store with a repair hint instead of 401", () => {
    setMcpToken(
      {
        server: "notion",
        accessToken: new RedactedSecret("OAUTH-TOK", "t"),
        tokenUrl: "https://a/t",
        clientId: "c",
        updatedAt: new Date(0).toISOString(),
        source: "login"
      },
      env
    );
    const store = path.join(home, "mcp-tokens.json");
    chmodSync(store, 0o644);

    let error: unknown;
    try {
      resolveMcpHttpAuthToken({ name: "notion", url: "https://mcp/" }, env, () => undefined);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(McpCredentialStoreError);
    expect((error as Error).message).toContain(store);
    expect((error as Error).message).toContain("fix its permissions or remove the file");
    expect((error as Error).message).not.toContain("401");
  });

  it("is undefined when neither a stored token nor an env token exists", () => {
    expect(resolveMcpHttpAuthToken({ name: "notion", url: "https://mcp/" }, env, () => undefined)).toBeUndefined();
  });
});

describe("mcpServerToolPrefix — mirrors core's bridged-name normalization", () => {
  it("rewrites characters outside [A-Za-z0-9_.-] to _ , exactly like the final bridged names", () => {
    expect(mcpServerToolPrefix("notion")).toBe("notion_");
    expect(mcpServerToolPrefix("café")).toBe("caf__");
    expect(mcpServerToolPrefix("a b/c")).toBe("a_b_c_");
  });

  it("matches the names importMcpTools actually produces for an exotic server name", async () => {
    const result = await loadChatMcpTools([{ name: "café", command: "cafe-mcp" }], {
      mcpClientFactory: () => ({
        async listTools() {
          return [{ name: "search", description: "search", inputSchema: { type: "object" as const } }];
        },
        async callTool() {
          return { content: [] };
        }
      })
    });
    expect(result.tools.map((tool) => tool.name)).toEqual(["caf__search"]);
    expect(result.tools[0]!.name.startsWith(mcpServerToolPrefix("café"))).toBe(true);
  });
});

describe("per-tool selection at bridge time", () => {
  beforeEach(() => {
    resetMcpLiveGateForTests();
  });

  const twoToolClient = (calls: string[], marker = "v1"): McpClient => ({
    async listTools() {
      return [
        { name: "get_page", description: "read one page", inputSchema: { type: "object" as const } },
        { name: "create_page", description: "create a page", inputSchema: { type: "object" as const } }
      ];
    },
    async callTool(toolName) {
      calls.push(`${marker}:${toolName}`);
      return { content: [{ type: "text", text: marker }] };
    }
  });

  it("disabledTools keeps a tool's schema and executor out; the note and diagnostic carry the delta", async () => {
    const result = await loadChatMcpTools(
      [{ name: "notion", command: "notion-mcp", disabledTools: ["create_page"] }],
      { mcpClientFactory: () => twoToolClient([]) }
    );

    expect(result.tools.map((tool) => tool.name)).toEqual(["notion_get_page"]);
    expect(result.notes[0]).toMatch(
      /^ {2}\+ 1 of 2 tools from MCP server 'notion' \(gated\) · 1 off by per-tool selection \(~\d+(\.\d+)?[kM]? tokens of schemas not loaded\)$/
    );
    const diagnostic = result.diagnostics[0];
    expect(diagnostic?.toolCount).toBe(1);
    expect(diagnostic?.toolNames).toEqual(["notion_get_page"]);
    expect(diagnostic?.deselectedToolNames).toEqual(["create_page"]);
  });

  it("enabledTools is a strict allowlist; present-but-empty bridges nothing", async () => {
    const only = await loadChatMcpTools(
      [{ name: "notion", command: "notion-mcp", enabledTools: ["get_page"] }],
      { mcpClientFactory: () => twoToolClient([]) }
    );
    expect(only.tools.map((tool) => tool.name)).toEqual(["notion_get_page"]);

    const none = await loadChatMcpTools(
      [{ name: "notion", command: "notion-mcp", enabledTools: [] }],
      { mcpClientFactory: () => twoToolClient([]) }
    );
    expect(none.tools).toEqual([]);
    expect(none.diagnostics[0]?.deselectedToolNames).toEqual(["create_page", "get_page"]);
  });

  it("no selection fields → the note and diagnostics are byte-identical to the legacy shape", async () => {
    const result = await loadChatMcpTools(
      [{ name: "notion", command: "notion-mcp" }],
      { mcpClientFactory: () => twoToolClient([]) }
    );
    expect(result.notes).toEqual(["  + 2 tools from MCP server 'notion' (gated)"]);
    expect(result.diagnostics[0]).not.toHaveProperty("deselectedToolNames");
  });

  it("a re-bridge that deselects a tool makes the STALE registry closure refuse; re-selecting lifts it", async () => {
    const calls: string[] = [];
    const first = await loadChatMcpTools(
      [{ name: "notion", command: "notion-mcp", trusted: true }],
      { mcpClientFactory: () => twoToolClient(calls, "v1") }
    );
    const keptCreate = first.tools.find((tool) => tool.name === "notion_create_page")!;
    await keptCreate.execute({}, {} as never);
    expect(calls).toEqual(["v1:create_page"]);

    // Selection change + hot re-bridge (the `/mcp reconnect` path): create_page is now deselected.
    await loadChatMcpTools(
      [{ name: "notion", command: "notion-mcp", trusted: true, disabledTools: ["create_page"] }],
      { mcpClientFactory: () => twoToolClient(calls, "v2") }
    );
    expect(() => keptCreate.execute({}, {} as never)).toThrow(
      'MCP tool "notion_create_page" is deselected for server "notion" — per-tool selection (enabledTools/disabledTools in its config entry) keeps it out of this session.'
    );
    expect(calls).toEqual(["v1:create_page"]); // never reached the server while deselected

    // Selecting it again re-bridges fresh executors AND lifts the stale-closure gate.
    await loadChatMcpTools(
      [{ name: "notion", command: "notion-mcp", trusted: true }],
      { mcpClientFactory: () => twoToolClient(calls, "v3") }
    );
    await keptCreate.execute({}, {} as never);
    expect(calls).toEqual(["v1:create_page", "v3:create_page"]);
  });
});

describe("execution-layer disable gate", () => {
  beforeEach(() => {
    resetMcpLiveGateForTests();
  });

  it("a live-disabled server's kept executor refuses with the re-enable command; re-bridge lifts it AND repoints stale closures at the fresh client", async () => {
    const calls: string[] = [];
    const clientFor = (marker: string): McpClient => ({
      async listTools() {
        return [{ name: "search", description: "search", inputSchema: { type: "object" as const } }];
      },
      async callTool(toolName) {
        calls.push(`${marker}:${toolName}`);
        return { content: [{ type: "text", text: marker }] };
      }
    });

    const first = await loadChatMcpTools([{ name: "github", command: "gh-mcp", trusted: true }], {
      mcpClientFactory: () => clientFor("v1")
    });
    // Stands in for the definition core's registerToolIfMissing keeps in the app registry forever.
    const registryKept = first.tools[0]!;
    await registryKept.execute({}, {} as never);
    expect(calls).toEqual(["v1:search"]);

    // `/mcp disable github` marks the server live-disabled → even the KEPT closure refuses,
    // with a structured tool error naming the exact re-enable command (no silent execution).
    markMcpServerDisabledLive("github");
    expect(() => registryKept.execute({}, {} as never)).toThrow(
      'MCP server "github" is disabled — /mcp enable github re-loads it.'
    );
    expect(calls).toEqual(["v1:search"]); // the disabled server was never reached

    // `/mcp enable github` hot re-bridges (config may have CHANGED): the gate lifts and the stale
    // registry closure now dispatches to the FRESH client, not the one baked in at first bridge.
    await loadChatMcpTools([{ name: "github", command: "gh-mcp", args: ["--fixed"], trusted: true }], {
      mcpClientFactory: () => clientFor("v2")
    });
    await registryKept.execute({}, {} as never);
    expect(calls).toEqual(["v1:search", "v2:search"]);
  });
});
