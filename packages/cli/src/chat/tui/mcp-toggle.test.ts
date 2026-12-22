import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { McpClient, ToolDefinition } from "@omega/core";
import {
  TOOL_SEARCH_TOOL_NAME,
  formatMcpDisabledNote,
  formatMcpEnabledNote,
  mcpServerToolNames,
  rebuildToolSearchIndex,
  tuiMcpToggleOf,
  unloadMcpServerTools
} from "./mcp-toggle.js";
import { resolveTuiSlash } from "./slash.js";
import { loadChatMcpTools, resetMcpLiveGateForTests } from "../mcp-bridge.js";
import { addMcpServer, mcpCommand, readServers, setMcpServerEnabled } from "../../mcp-command.js";
import { createToolSearchTool, failureMemoryFromToolResult, InMemoryMemoryStore, McpStdioClient, recordOperationalLesson } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { createLiveTuiController } from "./live-controller.js";
import type { TuiEventHandlers, TuiMessage, TuiTool } from "./types.js";

function tool(name: string, description = `${name} tool`): ToolDefinition {
  return {
    name,
    description,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    async execute() {
      return { ok: true };
    }
  } as ToolDefinition;
}

describe("mcpServerToolNames — which live tools a server owns", () => {
  const mcp = new Set(["notion_search", "notion_write", "notion_search_db", "gh_issues", "gh_enterprise_audit"]);

  it("matches only MCP-bridged tools with the server's `${name}_` prefix", () => {
    const live = ["terminal_exec", "notion_search", "notion_write", "gh_issues", "notionish_other"];
    expect(mcpServerToolNames("notion", live, mcp)).toEqual(["notion_search", "notion_write"]);
    // A built-in that merely LOOKS prefixed is not in the MCP name set → never unloaded.
    expect(mcpServerToolNames("terminal", live, mcp)).toEqual([]);
  });

  it("does not let a short server name claim a longer-named server's tools", () => {
    const live = ["gh_issues", "gh_enterprise_audit"];
    expect(mcpServerToolNames("gh", live, mcp, ["gh", "gh_enterprise"])).toEqual(["gh_issues"]);
    expect(mcpServerToolNames("gh_enterprise", live, mcp, ["gh", "gh_enterprise"])).toEqual(["gh_enterprise_audit"]);
  });
});

describe("unloadMcpServerTools — the live disable path", () => {
  it("splices the server's tools out of the live array and the MCP name set, leaving the rest", () => {
    const tools = [tool("terminal_exec"), tool("notion_search"), tool("notion_write"), tool("gh_issues")];
    const mcpNames = new Set(["notion_search", "notion_write", "gh_issues"]);

    const removed = unloadMcpServerTools("notion", tools, mcpNames);

    expect(removed).toEqual(["notion_search", "notion_write"]);
    expect(tools.map((t) => t.name)).toEqual(["terminal_exec", "gh_issues"]);
    expect([...mcpNames]).toEqual(["gh_issues"]);
  });

  it("is a no-op (empty result) for a server with nothing bridged", () => {
    const tools = [tool("terminal_exec")];
    const mcpNames = new Set<string>();
    expect(unloadMcpServerTools("notion", tools, mcpNames)).toEqual([]);
    expect(tools).toHaveLength(1);
  });
});

describe("REVIEW-23 — exotic server names: unload matches core's NORMALIZED bridged names", () => {
  beforeEach(() => {
    resetMcpLiveGateForTests();
  });

  it('the scenario: `/mcp disable café` unloads the real `caf__*` tools and the receipt reports the true count', async () => {
    // Bridge through the REAL import path so the tool names carry core's normalization
    // (`café_` → `caf__`), exactly what a live session holds.
    const bridged = await loadChatMcpTools([{ name: "café", command: "cafe-mcp" }], {
      mcpClientFactory: () => ({
        listTools: async () => [
          { name: "search", description: "search pages", inputSchema: { type: "object" as const } },
          { name: "write", description: "write pages", inputSchema: { type: "object" as const } }
        ],
        callTool: async () => ({ content: [] })
      }) as never
    });
    const tools = [...bridged.tools];
    const mcpNames = new Set(tools.map((t) => t.name));
    expect(tools.map((t) => t.name)).toEqual(["caf__search", "caf__write"]);

    // The raw `${name}_` prefix ("café_") matches nothing; ownership must use the normalized prefix.
    expect(mcpServerToolNames("café", tools.map((t) => t.name), mcpNames, ["café"]))
      .toEqual(["caf__search", "caf__write"]);

    const removed = unloadMcpServerTools("café", tools, mcpNames, ["café"]);
    expect(removed).toEqual(["caf__search", "caf__write"]);
    expect(tools).toEqual([]);
    expect([...mcpNames]).toEqual([]);
    // Honest receipt: the true unload count, never "no tools were loaded this session".
    expect(formatMcpDisabledNote("café", removed.length)).toContain("2 tools unloaded from this session");
  });
});

describe("REVIEW-10 — disable bites at the EXECUTION layer, not just the tool menu", () => {
  beforeEach(() => {
    resetMcpLiveGateForTests();
  });

  it("the scenario: a tool used in early turns refuses after /mcp disable even through the registry's kept closure, and /mcp enable re-bridges fresh", async () => {
    const calls: string[] = [];
    const clientFor = (marker: string) => () =>
      ({
        listTools: async () => [{ name: "search", description: "search issues", inputSchema: { type: "object" as const } }],
        callTool: async (toolName: string) => {
          calls.push(`${marker}:${toolName}`);
          return { content: [{ type: "text", text: marker }] };
        }
      }) as never;

    // Startup bridge of a trusted server; the model calls github_search in an early turn.
    const bridged = await loadChatMcpTools([{ name: "github", command: "gh-mcp", trusted: true }], {
      mcpClientFactory: clientFor("v1")
    });
    const tools = [...bridged.tools];
    const mcpNames = new Set(tools.map((t) => t.name));
    // Core's registerToolIfMissing keeps the FIRST registered closure forever — model dispatch
    // resolves this object even after the live array is spliced.
    const registryKept = bridged.tools[0]!;
    await registryKept.execute({}, {} as never);
    expect(calls).toEqual(["v1:search"]);

    // `/mcp disable github` → splice (schema visibility) + execution gate (this fix).
    const removed = unloadMcpServerTools("github", tools, mcpNames);
    expect(removed).toEqual(["github_search"]);
    // A later turn replays the remembered name straight into the kept closure → a structured
    // refusal naming the exact re-enable command; the disabled server is NEVER silently executed.
    expect(() => registryKept.execute({}, {} as never)).toThrow(
      'MCP server "github" is disabled — /mcp enable github re-loads it.'
    );
    expect(calls).toEqual(["v1:search"]);

    // `/mcp enable github` → the hot re-bridge lifts the gate AND repoints the stale closure at
    // the fresh client, so a config change between disable/enable actually takes effect.
    await loadChatMcpTools([{ name: "github", command: "gh-mcp", args: ["--fixed"], trusted: true }], {
      mcpClientFactory: clientFor("v2")
    });
    await registryKept.execute({}, {} as never);
    expect(calls).toEqual(["v1:search", "v2:search"]);
  });
});

describe("rebuildToolSearchIndex — search never advertises an unloaded tool", () => {
  it("replaces tool_search in place so unloaded tools drop out of results and remaining tools stay findable", async () => {
    const searchable = [
      { name: "notion_search", description: "Search bananazebra pages in Notion" },
      { name: "gh_issues", description: "List bananazebra issues on GitHub" }
    ];
    const tools = [tool("gh_issues", "List bananazebra issues on GitHub"), createToolSearchTool(searchable), tool("notion_search")];

    // Simulate the disable: notion_search left the live array; rebuild over what remains.
    tools.splice(2, 1);
    rebuildToolSearchIndex(tools);

    expect(tools.map((t) => t.name)).toEqual(["gh_issues", TOOL_SEARCH_TOOL_NAME]); // same position, new instance
    const search = tools.find((t) => t.name === TOOL_SEARCH_TOOL_NAME)!;
    const out = await search.execute({ query: "bananazebra", limit: 10 }, {} as never) as unknown as {
      readonly results: readonly { readonly name: string }[];
    };
    expect(out.results.map((r) => r.name)).toEqual(["gh_issues"]);
  });

  it("no-ops when there is no tool_search tool", () => {
    const tools = [tool("terminal_exec")];
    rebuildToolSearchIndex(tools);
    expect(tools.map((t) => t.name)).toEqual(["terminal_exec"]);
  });
});

describe("receipt copy — true counts, config kept, no remove guidance", () => {
  it("disable receipt states the real unload count and the exact re-enable command", () => {
    expect(formatMcpDisabledNote("notion", 12)).toBe(
      "✓ disabled \"notion\" — 12 tools unloaded from this session; config kept. /mcp enable notion re-loads them."
    );
    expect(formatMcpDisabledNote("gh", 1)).toContain("1 tool unloaded");
    expect(formatMcpDisabledNote("gh", 0)).toContain("no tools were loaded this session");
    expect(formatMcpDisabledNote("gh", 0)).not.toContain("remove");
  });

  it("enable receipt claims a tool delta only when the re-bridge really added tools", () => {
    expect(formatMcpEnabledNote("notion", { ok: true, note: "reconnected", added: 12 })).toBe(
      "✓ enabled \"notion\" — +12 tools loaded. Callable now — no restart."
    );
    const failed = formatMcpEnabledNote("notion", { ok: false, note: "reconnect added no new tools: spawn failed" });
    expect(failed).toContain("✓ enabled \"notion\" in config");
    expect(failed).toContain("spawn failed");
    expect(failed).not.toContain("+");
  });
});

describe("tuiMcpToggleOf — narrowing the controller's exposed toggle", () => {
  it("returns the attached function and undefined for controllers without one", async () => {
    const controller = {
      setMcpServerEnabled: async (name: string, enabled: boolean) => ({ ok: true, note: `${name}:${enabled}` })
    };
    const toggle = tuiMcpToggleOf(controller)!;
    expect((await toggle("notion", false)).note).toBe("notion:false");
    expect(tuiMcpToggleOf({})).toBeUndefined();
    expect(tuiMcpToggleOf(undefined)).toBeUndefined();
    expect(tuiMcpToggleOf({ setMcpServerEnabled: "nope" })).toBeUndefined();
  });
});

describe("slash routing — /mcp enable|disable is TUI-native with a name, passthrough without", () => {
  it("routes named enable/disable to the live toggle", () => {
    expect(resolveTuiSlash("/mcp disable notion")).toEqual({ kind: "mcpToggle", enable: false, target: "notion" });
    expect(resolveTuiSlash("/mcp enable notion")).toEqual({ kind: "mcpToggle", enable: true, target: "notion" });
    // Flags never become the server name; the real toggle still runs.
    expect(resolveTuiSlash("/mcp disable --json notion")).toEqual({ kind: "mcpToggle", enable: false, target: "notion" });
  });

  it("keeps bare enable/disable on the backend surface (which lists configured names)", () => {
    expect(resolveTuiSlash("/mcp disable")).toEqual({ kind: "passthrough", text: "/mcp disable" });
    expect(resolveTuiSlash("/mcp enable --json")).toEqual({ kind: "passthrough", text: "/mcp enable --json" });
  });
});

describe("bridge startup skip — enabled:false never spawns, config kept", () => {
  it("skips a disabled server without touching its client and notes the re-enable command", async () => {
    const attempted: string[] = [];
    const result = await loadChatMcpTools(
      [
        { name: "notion", command: "notion-mcp", enabled: false },
        { name: "docs", command: "docs-mcp" }
      ],
      {
        env: {} as NodeJS.ProcessEnv,
        mcpClientFactory: (server) => {
          attempted.push(server.name);
          return {
            listTools: async () => [{ name: "search", description: "Search docs" }],
            callTool: async () => ({ content: [] })
          } as never;
        }
      }
    );

    expect(attempted).toEqual(["docs"]); // the disabled server was never connected
    expect(result.notes).toContain("  · notion disabled (config kept) — /mcp enable notion");
    // disabled ≠ failed: no diagnostic row is emitted for a skipped server.
    expect(result.diagnostics.map((d) => d.name)).toEqual(["docs"]);
    expect(result.tools.map((t) => t.name)).toEqual(["docs_search"]);
  });
});

describe("omega mcp enable|disable — non-destructive config toggle", () => {
  let dir: string;
  const out: string[] = [];
  const io = () => ({ cwd: dir, stdout: (t: string) => out.push(t) });

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "omega-mcp-toggle-"));
    out.length = 0;
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const cfg = () => path.join(dir, ".omega", "chat.config.json");

  it("disable keeps the full entry (command/args/env) and only adds enabled:false; enable removes it", async () => {
    await mcpCommand(["add", "fs", "npx", "-y", "pkg", "--env", "TOK=x", "--scope", "project"], io());

    out.length = 0;
    expect(await mcpCommand(["disable", "fs", "--scope", "project"], io())).toBe(0);
    expect(out.join("")).toContain("Disabled 'fs' (config kept). Chat skips it until you enable.");
    expect(out.join("")).not.toContain("remove");
    const disabled = JSON.parse(await readFile(cfg(), "utf8"));
    expect(disabled.mcpServers[0]).toEqual({ name: "fs", command: "npx", args: ["-y", "pkg"], env: { TOK: "x" }, enabled: false });

    out.length = 0;
    expect(await mcpCommand(["enable", "fs", "--scope", "project"], io())).toBe(0);
    // A project-scope server is recorded but never auto-loads, and the enable message says so (F-049).
    expect(out.join("")).toContain("Enabled 'fs' (project scope).");
    expect(out.join("")).toContain("project-scope servers never auto-load");
    const enabled = JSON.parse(await readFile(cfg(), "utf8"));
    expect(enabled.mcpServers[0]).toEqual({ name: "fs", command: "npx", args: ["-y", "pkg"], env: { TOK: "x" } });
  });

  it("fails closed on an unknown name and requires a name", async () => {
    expect(await mcpCommand(["disable", "ghost", "--scope", "project"], io())).toBe(1);
    expect(out.join("")).toContain("No MCP server 'ghost'");
    out.length = 0;
    expect(await mcpCommand(["disable", "--scope", "project"], io())).toBe(2);
    expect(out.join("")).toContain("usage: omega mcp disable <name>");
  });

  it("setMcpServerEnabled matches case-insensitively and reports found/changed honestly", async () => {
    await mcpCommand(["add", "Notion", "npx", "pkg", "--scope", "project"], io());
    const first = setMcpServerEnabled("notion", false, "project", io());
    expect(first).toEqual({ found: true, changed: true, name: "Notion" });
    expect(readServers(cfg())[0]!.enabled).toBe(false);
    // Idempotent second disable: found but unchanged.
    expect(setMcpServerEnabled("NOTION", false, "project", io())).toEqual({ found: true, changed: false, name: "Notion" });
    expect(setMcpServerEnabled("missing", false, "project", io())).toEqual({ found: false, changed: false, name: "missing" });
  });
});


describe("full-screen MCP withdrawal", () => {
  let dir: string;
  let workspace: string;
  let env: NodeJS.ProcessEnv;
  let controller: ReturnType<typeof createLiveTuiController> | undefined;
  const serverName = "stub";
  const toolName = "stub_lookup";
  const agentId = "omega-chat";
  const workspaceId = "mcp-toggle-fixture";
  beforeEach(async () => {
    resetMcpLiveGateForTests();
    dir = await mkdtemp(path.join(tmpdir(), "omega-mcp-withdrawal-tui-"));
    workspace = path.join(dir, "workspace");
    await mkdir(workspace);
    env = { ...process.env, HOME: dir, OMEGA_HOME: path.join(dir, "home"), OMEGA_FI_TRACING: "off" };
    addMcpServer({ name: serverName, command: "fixture-command", trusted: true }, "user", { env, cwd: workspace });
  });
  afterEach(async () => {
    await controller?.shutdown?.();
    controller = undefined;
    resetMcpLiveGateForTests();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  async function start(options: {
    provider?: ReturnType<typeof functionModel>;
    memory?: InMemoryMemoryStore;
    client?: McpStdioClient;
    newClient?: () => McpStdioClient;
    clientFor?: (serverName: string) => McpClient;
  } = {}) {
    const messages: TuiMessage[] = [];
    const cards: TuiTool[] = [];
    const handlers: TuiEventHandlers = {
      onMessage: (row) => messages.push(row), onTool: (card) => cards.push(card),
      onStreamDelta() {}, onStreamEnd() {}, onThinking() {}, onStatus() {},
      onApproval() {}, onModelOptions() {}, onSocietyTree() {}, onExit() {}
    };
    const callTool = vi.fn(async () => ({ content: [{ type: "text" as const, text: "fixture result" }] }));
    const live = createLiveTuiController({
      io: { env, workspace, provider: options.provider ?? functionModel({ id: "fixture", respond: () => "Ready." }),
        memory: options.memory ?? new InMemoryMemoryStore(),
        mcpClientFactory: (server: { readonly name: string }) => options.clientFor?.(server.name) ?? options.newClient?.() ?? options.client ?? ({
          listTools: async () => [{ name: "lookup", annotations: { readOnlyHint: true }, inputSchema: { type: "object" } }], callTool
        }) },
      args: ["--model", "fixture", "--no-society-auto", "--project", workspaceId], workspaceRoot: workspace
    });
    controller = live;
    await live.start(handlers);
    return { live, messages, cards, callTool };
  }

  it("shows an idle child outage in both slash inventories", async () => {
    const server = fileURLToPath(new URL("../../../../agent-harness/src/agents/fixtures/mcp-records-server.mjs", import.meta.url));
    const client = new McpStdioClient({ command: process.execPath, args: [server, path.join(dir, "state.json"), path.join(dir, "events.jsonl")], requestTimeoutMs: 2_000 });
    const { live, messages } = await start({ client });
    const child = (client as unknown as { child: ChildProcess }).child;
    const exited = once(child, "exit");
    child.kill();
    await exited;

    const line = `MCP stub: restarting — withheld tools: stub_delete_record, stub_lookup, stub_slow_lookup. /mcp reconnect stub retries the connection in full-screen chat.`;
    for (const command of ["/mcp", "/tools --mcp"]) {
      const before = messages.length;
      live.dispatchSlash!(command);
      await vi.waitFor(() => expect(messages.slice(before).some(({ text }) => text.includes(line)), command).toBe(true), { timeout: 2_000 });
    }
  }, 30000);

  it("notifies the model and refuses a disabled tool through runtime withdrawal", async () => {
    const provider = functionModel({ id: "fixture", stream: true, respond: (_request, { call }) => call === 2
      ? { toolCalls: [{ id: "stale-lookup", name: toolName, arguments: {} }] } : "Done." });
    const { live, cards, callTool } = await start({ provider });
    live.submit("Inspect the tools for this turn.");
    await vi.waitFor(() => expect(provider.requests[0]?.tools.map(({ name }) => name)).toContain(toolName), { timeout: 5000 });
    expect((await tuiMcpToggleOf(live)!(serverName, false)).ok).toBe(true);
    live.submit("Check the disabled lookup.");
    await vi.waitFor(() => expect(provider.requests.length).toBeGreaterThanOrEqual(3), { timeout: 8000 });

    expect.soft(provider.requests[1]!.tools.map(({ name }) => name)).not.toContain(toolName);
    expect.soft(provider.requests[1]!.messages.some(({ role, content }) => role === "system" && typeof content === "string" && content.includes(`Tool ${toolName} is `) && content.includes("(removed)"))).toBe(true);
    const result = provider.requests[2]!.messages.find(({ role, toolCallId }) => role === "tool" && toolCallId === "stale-lookup");
    expect.soft(JSON.parse(result?.content as string)).toEqual({ error: "tool withdrawn", tool: toolName, reason: "removed" });
    const card = cards.filter(({ id }) => id === "stale-lookup").at(-1);
    expect.soft(card?.output).toBe("Tool stub_lookup: tool withdrawn. Check /mcp or /tools before retrying.");
    expect.soft(card?.output).not.toContain("TUI-TOOL-001");
    expect(callTool).not.toHaveBeenCalled();
  }, 30000);

  it("loads a remote server that was too slow for the start once it answers, and says so", async () => {
    addMcpServer({ name: "late", url: "https://mcp.test/x" }, "user", { env, cwd: workspace });
    let lateStarts = 0;
    const tools = async () => [{ name: "lookup", inputSchema: { type: "object" as const } }];
    const { live, messages } = await start({ clientFor: (name) => ({
      async listTools() {
        if (name !== "late") return await tools();
        lateStarts += 1;
        if (lateStarts === 1) throw new Error("MCP HTTP request timed out.");
        return await tools();
      },
      async callTool() { return {}; }
    }) });
    await vi.waitFor(() => expect(messages.map(({ text }) => text).join("\n")).toMatch(/MCP "late" answered after the chat started: 1 tool loaded/u), { timeout: 5_000 });
    expect(lateStarts).toBe(2);

    // `/mcp` says what the server did last, not what it did at the start.
    const inventory = async (): Promise<string> => {
      const before = messages.length;
      live.dispatchSlash!("/mcp --json");
      await vi.waitFor(() => expect(messages.slice(before).some(({ text }) => text.includes("omega-chat-mcp-inventory"))).toBe(true), { timeout: 5_000 });
      return messages.slice(before).map(({ text }) => text).join("\n");
    };
    const loaded = await inventory();
    expect(loaded).toContain("+ 1 tool from MCP server 'late'");
    expect(loaded).not.toMatch(/timed out|unavailable/iu);
    expect((await tuiMcpToggleOf(live)!("late", false)).note).toContain("1 tool unloaded");
    expect(await inventory()).not.toContain("from MCP server 'late'");
  }, 30_000);

  /** Remote servers that miss the startup wait; each later load waits until the test answers it. */
  async function startWithLateServers(names: readonly string[], provider?: ReturnType<typeof functionModel>) {
    for (const name of names) addMcpServer({ name, url: `https://mcp.test/${name}` }, "user", { env, cwd: workspace });
    const loads = new Map<string, { answer(): void; closed: boolean }[]>(names.map((name) => [name, []]));
    const started = new Set<string>();
    const lookup = [{ name: "lookup", inputSchema: { type: "object" as const } }];
    const { live, messages } = await start({ ...(provider === undefined ? {} : { provider }), clientFor: (name) => {
      if (!loads.has(name)) return { listTools: async () => lookup, callTool: async () => ({}) };
      if (!started.has(name)) {
        started.add(name);
        return { listTools: async () => { throw new Error("MCP HTTP request timed out."); }, callTool: async () => ({}) };
      }
      let answer!: () => void;
      let end!: (error: Error) => void;
      const answered = new Promise<void>((resolve, reject) => { answer = resolve; end = reject; });
      answered.catch(() => undefined);
      const load = { answer, closed: false };
      loads.get(name)!.push(load);
      return {
        listTools: async () => { await answered; return lookup; },
        callTool: async () => ({}),
        close: async () => { load.closed = true; end(new Error("MCP HTTP connection was closed.")); }
      };
    } });
    const loadsOf = async (name: string, count: number) => {
      await vi.waitFor(() => expect(loads.get(name)).toHaveLength(count), { timeout: 5_000 });
      return loads.get(name)!;
    };
    return { live, messages, loadsOf };
  }

  it("lets a reconnect wait for the load that is already waiting for the same server", async () => {
    const provider = functionModel({ id: "fixture", stream: true, respond: () => "Done." });
    const { live, messages, loadsOf } = await startWithLateServers(["late"], provider);
    const [background] = await loadsOf("late", 1);
    const typed = [live.reconnectMcp!("late"), live.reconnectMcp!("LATE")];
    background!.answer();
    (await loadsOf("late", 2))[1]!.answer();
    (await loadsOf("late", 3))[2]!.answer();
    for (const result of await Promise.all(typed)) expect(result).toMatchObject({ ok: true, note: expect.stringContaining("+1 tool ") });
    expect((await loadsOf("late", 3)).map(({ closed }) => closed)).toEqual([true, true, false]);
    expect(messages.map(({ text }) => text).join("\n")).toMatch(/MCP "late" answered after the chat started: 1 tool loaded/u);

    live.submit("Inspect the tools for this turn.");
    await vi.waitFor(() => expect(provider.requests.length).toBeGreaterThan(0), { timeout: 8_000 });
    expect(provider.requests[0]!.tools.filter(({ name }) => name === "late_lookup")).toHaveLength(1);
    expect((await tuiMcpToggleOf(live)!("late", false)).note).toContain("1 tool unloaded");
  }, 30_000);

  it("ends a load that is still waiting when its server is disabled", async () => {
    const { live, messages, loadsOf } = await startWithLateServers(["late"]);
    const loads = await loadsOf("late", 1);
    const typed = live.reconnectMcp!("late");
    expect((await tuiMcpToggleOf(live)!("late", false)).note).toContain("no tools were loaded this session");
    expect(await typed).toMatchObject({ ok: false, note: expect.stringContaining('"late" is disabled') });
    expect(loads.map(({ closed }) => closed)).toEqual([true]);
    expect(messages.map(({ text }) => text).join("\n")).not.toContain("answered after the chat started");
  }, 30_000);

  it("does not load a late server again when a reconnect was first", async () => {
    const { live, messages, loadsOf } = await startWithLateServers(["late", "later"]);
    const [background] = await loadsOf("late", 1);
    const typed = live.reconnectMcp!("later");
    const [reconnect] = await loadsOf("later", 1);
    background!.answer();
    await vi.waitFor(() => expect(messages.map(({ text }) => text).join("\n")).toContain('MCP "late" answered'), { timeout: 5_000 });
    reconnect!.answer();
    expect(await typed).toMatchObject({ ok: true });
    await new Promise((resolve) => { setTimeout(resolve, 200); });
    expect((await loadsOf("later", 1)).map(({ closed }) => closed)).toEqual([false]);
  }, 30_000);

  it("stops the server's process on disable, on reconnect and at the end of the session", async () => {
    const server = fileURLToPath(new URL("../../../../agent-harness/src/agents/fixtures/mcp-records-server.mjs", import.meta.url));
    const clients: McpStdioClient[] = [];
    const pid = (at: number): number => (clients[at] as unknown as { child: ChildProcess }).child.pid!;
    const alive = (process_: number): boolean => { try { process.kill(process_, 0); return true; } catch { return false; } };
    const { live } = await start({ newClient: () => {
      const client = new McpStdioClient({ command: process.execPath, args: [server, path.join(dir, "state.json"), path.join(dir, "events.jsonl")], requestTimeoutMs: 5_000 });
      clients.push(client);
      return client;
    } });
    const first = pid(0);
    expect(alive(first)).toBe(true);
    expect((await live.reconnectMcp!(serverName)).ok).toBe(true);
    const second = pid(1);
    await vi.waitFor(() => expect([first, second].map(alive)).toEqual([false, true]), { timeout: 5_000 });

    expect((await tuiMcpToggleOf(live)!(serverName, false)).ok).toBe(true);
    await vi.waitFor(() => expect(alive(second)).toBe(false), { timeout: 5_000 });

    expect((await tuiMcpToggleOf(live)!(serverName, true)).ok).toBe(true);
    const third = pid(2);
    expect(alive(third)).toBe(true);
    await live.shutdown!();
    controller = undefined;
    await vi.waitFor(() => expect(alive(third)).toBe(false), { timeout: 5_000 });
  }, 60_000);

  it("keeps a loaded server's tools when a server whose name differs only in case is toggled", async () => {
    const config = path.join(env.OMEGA_HOME!, "config.json");
    await writeFile(config, JSON.stringify({ mcpServers: [{ name: serverName, command: "one" }, { name: "Stub", command: "two" }] }));
    const provider = functionModel({ id: "fixture", stream: true, respond: () => "Done." });
    const { live } = await start({ provider });
    const toggle = tuiMcpToggleOf(live)!;

    expect(await toggle("Stub", false)).toMatchObject({ ok: true, note: expect.stringContaining("no tools were loaded this session") });
    expect(readServers(config).map((server) => server.enabled)).toEqual([undefined, false]);
    const enabled = await toggle("Stub", true);
    expect(enabled.ok).toBe(false);
    expect(enabled.note).toMatch(/enabled "Stub" in config.*"stub".*capital letters/u);
    expect((await live.reconnectMcp!("Stub")).ok).toBe(false);
    expect((await live.reconnectMcp!()).note).toContain("already connected");

    live.submit("Inspect the tools for this turn.");
    await vi.waitFor(() => expect(provider.requests.length).toBeGreaterThan(0), { timeout: 8000 });
    expect(provider.requests[0]!.tools.map(({ name }) => name)).toContain(toolName);

    expect((await toggle(serverName, false)).note).toContain("1 tool unloaded");
    expect(readServers(config).map((server) => server.enabled)).toEqual([false, undefined]);
  }, 30000);

  it("refuses /mcp add for a name whose tools would be named like a configured server's", async () => {
    const { live } = await start();
    const other = await live.probeAddMcpServer!({ name: "a b", command: "x" });
    expect(other.ok).toBe(true);
    const refused = await live.probeAddMcpServer!({ name: "a_b", command: "x" });
    expect(refused).toMatchObject({ ok: false, connected: false });
    expect(refused.note).toMatch(/"a_b".*"a b".*a_b_<tool>/u);
  }, 30000);

  it("drops failure cautions for a server's restored tools", async () => {
    const memory = new InMemoryMemoryStore();
    for (const name of [toolName, "unrelated_lookup"]) {
      const lesson = failureMemoryFromToolResult({ id: name, name, ok: false, error: "backend disconnected", content: "backend disconnected" })!;
      await recordOperationalLesson(memory, { ...lesson, agentId, workspaceId });
    }
    const provider = functionModel({ id: "fixture", stream: true, respond: () => "Done." });
    const { live } = await start({ memory, provider });
    expect((await tuiMcpToggleOf(live)!(serverName, false)).ok).toBe(true);
    expect((await tuiMcpToggleOf(live)!(serverName, true)).ok).toBe(true);
    live.submit("Check stub_lookup and unrelated_lookup; both reported backend disconnected.");
    await vi.waitFor(() => expect(provider.requests.length).toBeGreaterThan(0), { timeout: 8000 });
    const input = provider.requests[0]!.messages.map(({ content }) => content).join("\n");
    expect.soft(input).not.toContain("AVOID: command `stub_lookup` FAILED");
    expect(input).toContain("AVOID: command `unrelated_lookup` FAILED");
  }, 30000);
});
