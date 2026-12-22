import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { OMEGA_PLUGIN_MANIFEST_PROTOCOL, type McpClient, type ToolDefinition } from "@omega/core";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { ChatSlashRegistry, type ChatSlashCommand } from "../chat-slash-registry.js";
import { pluginCommand } from "../plugin-command.js";
import { createCapabilitySlashCommands, type ChatCapabilitySlashCommands } from "./capability-surface.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function capture(): { readonly stdout: { write(value: string): boolean }; readonly text: () => string } {
  const buffer: string[] = [];
  return {
    stdout: {
      write(value: string): boolean {
        buffer.push(value);
        return true;
      }
    },
    text: () => buffer.join("")
  };
}

function capabilityCommands(input: {
  readonly json?: boolean;
  readonly workspaceRoot?: string;
  readonly createMcpClient?: (server: { readonly name: string }) => McpClient;
  readonly mcpLiveProbeTimeoutMs?: number;
  readonly color?: boolean;
  readonly columns?: number;
  readonly mcpServers?: readonly {
    readonly name: string;
    readonly command?: string;
    readonly args?: readonly string[];
    readonly env?: Readonly<Record<string, string>>;
  }[];
  readonly mcpToolNames?: ReadonlySet<string>;
  readonly mcpDiagnostics?: readonly {
    readonly name: string;
    readonly transport: "stdio" | "http";
    readonly trusted: boolean;
    readonly status: "imported" | "unavailable";
    readonly toolCount: number;
    readonly toolNames: readonly string[];
    readonly note: string;
  }[];
  readonly lastWorkflowReceipt?: ChatWorkflowTurnReceipt;
  /** W1-08 — extra io env (e.g. OMEGA_HOME → a temp dir so the real enable/disable write stays sandboxed). */
  readonly env?: NodeJS.ProcessEnv;
  /** f0000 — the live configured-server reader (a server added after startup). */
  readonly getMcpServers?: () => readonly { readonly name: string; readonly command?: string; readonly enabled?: boolean }[];
} = {}) {
  const out = capture();
  const tools: ToolDefinition[] = [
    {
      name: "file_read",
      description: "read fixture files",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "workspace-relative path" }
        },
        required: ["path"],
        additionalProperties: false
      },
      annotations: { readOnly: true, risk: "low" },
      execute: async () => ({ ok: true })
    },
    {
      name: "demo_echo",
      description: "echo through MCP",
      inputSchema: {
        type: "object",
        properties: {
          message: { type: "string", description: "message to echo" },
          style: { enum: ["plain", "json"] }
        },
        required: ["message"]
      },
      annotations: { readOnly: true, risk: "low" },
      execute: async () => ({ ok: true })
    },
    {
      name: "terminal_exec",
      description: "run a shell command",
      inputSchema: {
        type: "object",
        properties: {
          command: { type: "string", description: "shell command to run" }
        },
        required: ["command"]
      },
      annotations: { readOnly: false, risk: "high", destructive: true },
      execute: async () => ({ ok: true })
    }
  ];
  const stdout = input.columns !== undefined
    ? { ...out.stdout, columns: input.columns }
    : out.stdout;
  const colorEnv = input.color === true
    ? { FORCE_COLOR: "1" }
    : input.color === false
      ? { FORCE_COLOR: "0" }
      : undefined;
  const env = colorEnv !== undefined || input.env !== undefined
    ? { ...(colorEnv ?? {}), ...(input.env ?? {}) }
    : undefined;
  const commands = createCapabilitySlashCommands<undefined>({
    io: { stdout, ...(input.color !== undefined ? { color: input.color } : {}), ...(env !== undefined ? { env } : {}) },
    json: input.json ?? false,
    workspaceRoot: input.workspaceRoot ?? "/fixture/workspace",
    projectId: "fixture-project",
    config: {
      mcpServers: input.mcpServers ?? [
        { name: "demo", command: "demo-mcp" }
      ]
    },
    ...(input.getMcpServers !== undefined ? { getMcpServers: input.getMcpServers } : {}),
    tools,
    mcpToolNames: input.mcpToolNames ?? new Set(["demo_echo"]),
    mcpNotes: [],
    mcpDiagnostics: input.mcpDiagnostics ?? [{
      name: "demo",
      transport: "stdio",
      trusted: false,
      status: "imported",
      toolCount: 1,
      toolNames: ["demo_echo"],
      note: "  + 1 tool from MCP server 'demo' (gated)"
    }],
    ...(input.createMcpClient !== undefined ? { createMcpClient: input.createMcpClient } : {}),
    ...(input.mcpLiveProbeTimeoutMs !== undefined ? { mcpLiveProbeTimeoutMs: input.mcpLiveProbeTimeoutMs } : {}),
    subagents: [{ id: "researcher", name: "Researcher", scope: "read-only" }],
    learningEnabled: true,
    rsiEnabled: true,
    forgeEnabled: false,
    flagshipOrgans: true,
    preactionDeny: false,
    sandboxDeniedCommands: ["rm -rf /"],
    sandboxForbiddenPaths: ["/etc"],
    getModel: () => "fixture-model",
    getProviderId: () => "fixture-provider",
    getSentinel: () => ({
      level: "ok",
      repeatStreak: 0,
      stallStreak: 0,
      totalTokens: 0,
      totalCostUsd: 0,
      summary: "ok"
    }),
    whyAvailable: () => true,
    ...(input.lastWorkflowReceipt !== undefined ? { getLastWorkflowReceipt: () => input.lastWorkflowReceipt } : {}),
    getHookState: () => ({ approvals: [], extraReadDirs: [], statusline: false }),
    getIdeState: () => ({ keymap: "default", vimMode: false })
  });
  return { commands, out };
}

function allCommands(commands: ChatCapabilitySlashCommands<undefined>): readonly ChatSlashCommand<undefined>[] {
  return [
    ...commands.early,
    ...commands.mcp,
    commands.skills,
    ...commands.integrations
  ];
}

async function dispatchCapabilityCommand(
  commands: ChatCapabilitySlashCommands<undefined>,
  line: string
): Promise<boolean> {
  const registry = new ChatSlashRegistry<undefined>();
  registry.registerAll(allCommands(commands));
  return registry.dispatch(line, undefined);
}

function parseOnlyJsonLine(text: string): unknown {
  const lines = text.trim().split("\n").filter((line) => line.trim().length > 0);
  expect(lines).toHaveLength(1);
  return JSON.parse(lines[0]!);
}

function parseJsonLines(text: string): unknown[] {
  return text.trim().split("\n").filter((line) => line.trim().length > 0).map((line) => JSON.parse(line) as unknown);
}

function expectedMcpReleaseLink(sourceCommand: string): Record<string, unknown> {
  return {
    protocol: "omega-chat-mcp-release-link/v0",
    componentId: "tools-mcp-apps",
    sourceCommand,
    status: "linked",
    commands: {
      cockpit: "/now --json",
      components: "/components --json",
      actions: "/actions --json",
      help: "/help mcp"
    },
    safety: {
      receiptOnly: true,
      commandOnly: true,
      runsCommands: false,
      liveNetwork: false,
      writes: false,
      modelTurn: false
    }
  };
}

function workflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "capability integration work",
      signalCount: 3,
      signals: ["capabilities", "tools", "society"],
      suggestedTool: "run_task_tree"
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status-capabilities",
        ok: false,
        fullCapabilityVisible: false,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        nextActions: ["Inspect /capabilities --json and /tools --json before claiming full capability integration."]
      },
      taskTree: {
        expected: true,
        toolCalled: true,
        toolName: "drive_task_tree",
        phase: "drive",
        stopReason: "preflight-blocked",
        laneMix: {
          nodeCount: 4,
          lanes: ["researcher", "coder", "direct", "society"],
          researcherLaneCount: 1,
          coderLaneCount: 1,
          societyLaneCount: 1,
          directLaneCount: 1,
          backgroundLaneCount: 2,
          fullOrganismLaneMix: true
        }
      }
    }
  };
}

function tempWorkspace(): string {
  const root = mkdtempSync(path.join(tmpdir(), "omega-chat-capability-"));
  tempRoots.push(root);
  return root;
}

describe("capability chat surface", () => {
  it("keeps bare global JSON and explicit --json capability receipts identical", async () => {
    for (const command of [
      "/tools",
      "/capabilities",
      "/capability",
      "/autonomy",
      "/mcp",
      "/resources",
      "/prompts",
      "/skills",
      "/apps",
      "/plugins",
      "/hooks",
      "/ide"
    ]) {
      const bare = capabilityCommands({ json: true });
      await expect(dispatchCapabilityCommand(bare.commands, command)).resolves.toBe(true);

      const explicit = capabilityCommands();
      await expect(dispatchCapabilityCommand(explicit.commands, `${command} --json`)).resolves.toBe(true);

      expect(parseOnlyJsonLine(explicit.out.text())).toEqual(parseOnlyJsonLine(bare.out.text()));
    }
  });

  it("threads latest workflow receipt into the /capabilities inventory", async () => {
    const json = capabilityCommands({ lastWorkflowReceipt: workflowReceipt() });
    await expect(dispatchCapabilityCommand(json.commands, "/capabilities --json")).resolves.toBe(true);

    const parsed = parseOnlyJsonLine(json.out.text()) as {
      capabilities: {
        workflow: {
          summary: string;
          blocker?: string;
          inspect: string;
          control: string;
          last: { available: boolean; summary: readonly string[] };
        };
      };
    };
    expect(parsed.capabilities.workflow).toMatchObject({
      summary: "needs setup: next action Inspect /capabilities --json and /tools --json before claiming full capability integration.",
      blocker: "needs setup: next action Inspect /capabilities --json and /tools --json before claiming full capability integration.",
      inspect: "/route last --json",
      control: "/route elastic|auto|direct|organism|society",
      last: { available: true }
    });
    expect(parsed.capabilities.workflow.last.summary).toEqual(expect.arrayContaining([
      "organism-status: called yes; ok no; full capability no; status organs yes; three lanes yes; next action Inspect /capabilities --json and /tools --json before claiming full capability integration.",
      "lanes: background 2; society 1; direct 1; nodes 4; full mix yes"
    ]));

    const human = capabilityCommands({ lastWorkflowReceipt: workflowReceipt() });
    await expect(dispatchCapabilityCommand(human.commands, "/capabilities")).resolves.toBe(true);
    expect(human.out.text()).toContain("needs setup: next action Inspect /capabilities --json and /tools --json before claiming full capability integration.");
    expect(human.out.text()).toContain("inspect=/route last --json");
  });

  it("threads latest workflow receipt into the /tools inventory", async () => {
    const json = capabilityCommands({ lastWorkflowReceipt: workflowReceipt() });
    await expect(dispatchCapabilityCommand(json.commands, "/tools --json")).resolves.toBe(true);

    const parsed = parseOnlyJsonLine(json.out.text()) as {
      workflow: {
        summary: string;
        blocker?: string;
        inspect: string;
        control: string;
        last: { available: boolean; summary: readonly string[] };
      };
    };
    expect(parsed.workflow).toMatchObject({
      summary: "needs setup: next action Inspect /capabilities --json and /tools --json before claiming full capability integration.",
      blocker: "needs setup: next action Inspect /capabilities --json and /tools --json before claiming full capability integration.",
      inspect: "/route last --json",
      control: "/route elastic|auto|direct|organism|society",
      last: { available: true }
    });
    expect(parsed.workflow.last.summary).toEqual(expect.arrayContaining([
      "organism-status: called yes; ok no; full capability no; status organs yes; three lanes yes; next action Inspect /capabilities --json and /tools --json before claiming full capability integration.",
      "lanes: background 2; society 1; direct 1; nodes 4; full mix yes"
    ]));

    const human = capabilityCommands({ lastWorkflowReceipt: workflowReceipt() });
    await expect(dispatchCapabilityCommand(human.commands, "/tools")).resolves.toBe(true);
    expect(human.out.text()).toContain("workflow needs setup: next action Inspect /capabilities --json and /tools --json before claiming full capability integration.");
    expect(human.out.text()).toContain("inspect=/route last --json");
  });

  it("threads latest workflow receipt into the /mcp inventory", async () => {
    const json = capabilityCommands({ lastWorkflowReceipt: workflowReceipt() });
    await expect(dispatchCapabilityCommand(json.commands, "/mcp --json")).resolves.toBe(true);

    const parsed = parseOnlyJsonLine(json.out.text()) as {
      mcp: {
        workflow: {
          summary: string;
          blocker?: string;
          inspect: string;
          control: string;
          last: { available: boolean; summary: readonly string[] };
        };
      };
    };
    expect(parsed.mcp.workflow).toMatchObject({
      summary: "needs setup: next action Inspect /capabilities --json and /tools --json before claiming full capability integration.",
      blocker: "needs setup: next action Inspect /capabilities --json and /tools --json before claiming full capability integration.",
      inspect: "/route last --json",
      control: "/route elastic|auto|direct|organism|society",
      last: { available: true }
    });
    expect(parsed.mcp.workflow.last.summary).toEqual(expect.arrayContaining([
      "organism-status: called yes; ok no; full capability no; status organs yes; three lanes yes; next action Inspect /capabilities --json and /tools --json before claiming full capability integration.",
      "lanes: background 2; society 1; direct 1; nodes 4; full mix yes"
    ]));

    const human = capabilityCommands({ lastWorkflowReceipt: workflowReceipt() });
    await expect(dispatchCapabilityCommand(human.commands, "/mcp")).resolves.toBe(true);
    expect(human.out.text()).toContain("workflow");
    expect(human.out.text()).toContain("needs setup: next action Inspect /capabilities --json and /tools --json before claiming full capability integration.");
    expect(human.out.text()).toContain("inspect=/route last --json");
  });

  it("threads latest workflow receipt into the /autonomy status", async () => {
    const json = capabilityCommands({ lastWorkflowReceipt: workflowReceipt() });
    await expect(dispatchCapabilityCommand(json.commands, "/autonomy --json")).resolves.toBe(true);

    const parsed = parseOnlyJsonLine(json.out.text()) as {
      autonomy: {
        workflow: {
          summary: string;
          blocker?: string;
          inspect: string;
          control: string;
          last: { available: boolean; summary: readonly string[] };
        };
      };
    };
    expect(parsed.autonomy.workflow).toMatchObject({
      summary: "needs setup: next action Inspect /capabilities --json and /tools --json before claiming full capability integration.",
      blocker: "needs setup: next action Inspect /capabilities --json and /tools --json before claiming full capability integration.",
      inspect: "/route last --json",
      control: "/route elastic|auto|direct|organism|society",
      last: { available: true }
    });
    expect(parsed.autonomy.workflow.last.summary).toEqual(expect.arrayContaining([
      "organism-status: called yes; ok no; full capability no; status organs yes; three lanes yes; next action Inspect /capabilities --json and /tools --json before claiming full capability integration.",
      "lanes: background 2; society 1; direct 1; nodes 4; full mix yes"
    ]));

    const human = capabilityCommands({ lastWorkflowReceipt: workflowReceipt() });
    await expect(dispatchCapabilityCommand(human.commands, "/autonomy")).resolves.toBe(true);
    expect(human.out.text()).toContain("workflow       : needs setup: next action Inspect /capabilities --json and /tools --json before claiming full capability integration.");
    expect(human.out.text()).toContain("inspect=/route last --json");
  });

  it("rejects invalid capability args as handled command errors without emitting receipts", async () => {
    for (const { line, token, forbiddenReceipt } of [
      { line: "/capabilities extra --json", token: "/capabilities", forbiddenReceipt: "omega-chat-capabilities/v0" },
      { line: "/mcp foo --json", token: "/mcp", forbiddenReceipt: "omega-chat-mcp-inventory/v0" },
      { line: "/mcp get --json", token: "/mcp", forbiddenReceipt: "omega-chat-mcp-server/v0" },
      { line: "/mcp reconnect --json", token: "/mcp", forbiddenReceipt: "omega-chat-mcp-control/v0" },
      { line: "/resources list --json", token: "/resources", forbiddenReceipt: "omega-chat-mcp-resources/v0" },
      { line: "/prompts list --json", token: "/prompts", forbiddenReceipt: "omega-chat-mcp-prompts/v0" },
      { line: "/prompts registry get --json", token: "/prompts", forbiddenReceipt: "omega-chat-prompt-registry-guidance/v0" },
      { line: "/apps x --json", token: "/apps", forbiddenReceipt: "\"apps\"" },
      { line: "/plugins x --json", token: "/plugins", forbiddenReceipt: "\"plugins\"" },
      { line: "/skills x --json", token: "/skills", forbiddenReceipt: "\"skills\"" },
      { line: "/hooks x --json", token: "/hooks", forbiddenReceipt: "\"hooks\"" },
      { line: "/ide x --json", token: "/ide", forbiddenReceipt: "\"ide\"" }
    ]) {
      const { commands, out } = capabilityCommands();
      await expect(dispatchCapabilityCommand(commands, line)).resolves.toBe(true);

      const text = out.text();
      expect(text).not.toContain(forbiddenReceipt);
      expect(parseOnlyJsonLine(text)).toEqual({
        commandError: expect.objectContaining({
          protocol: "omega-chat-command-error/v0",
          input: line,
          token,
          reason: "invalid-arguments",
          args: line.trim().split(/\s+/).slice(1).join(" ")
        })
      });
    }
  });

  it("annotates each /mcp list server with read-only auth-state (names + presence, never a value)", async () => {
    const { commands, out } = capabilityCommands();
    await expect(dispatchCapabilityCommand(commands, "/mcp list --json")).resolves.toBe(true);
    const { mcpList } = parseOnlyJsonLine(out.text()) as {
      mcpList: { servers: Array<{ name: string; auth: { state: string; requiresEnv: string[]; missingEnv: string[]; hint?: string } }> };
    };
    const demo = mcpList.servers.find((s) => s.name === "demo")!;
    // the demo server needs no credentials → ready; the field is present + shaped (names only)
    expect(demo.auth.state).toBe("ready");
    expect(demo.auth.requiresEnv).toEqual([]);
  });

  it("uses catalog auth guidance for alias-named imported MCP servers", async () => {
    const { commands, out } = capabilityCommands({
      mcpServers: [
        { name: "github-mcp", command: "npx", args: ["-y", "@modelcontextprotocol/server-github"] },
      ],
      mcpToolNames: new Set(),
      mcpDiagnostics: [],
    });

    await expect(dispatchCapabilityCommand(commands, "/mcp list --json")).resolves.toBe(true);
    const { mcpList } = parseOnlyJsonLine(out.text()) as {
      mcpList: { servers: Array<{ name: string; auth: { state: string; requiresEnv: string[]; missingEnv: string[]; hint?: string } }> };
    };
    const github = mcpList.servers.find((s) => s.name === "github-mcp")!;

    expect(github.auth.state).toBe("needs-key");
    expect(github.auth.requiresEnv).toEqual(["GITHUB_PERSONAL_ACCESS_TOKEN"]);
    expect(github.auth.missingEnv).toEqual(["GITHUB_PERSONAL_ACCESS_TOKEN"]);
    expect(github.auth.hint).toContain("never paste a secret in chat");
  });

  it("/mcp list and the MCP counts read the LIVE configured servers when a reader is wired (f0000)", async () => {
    // The startup config knows only `demo`; `p3mcpa` was added (saved disabled) after startup.
    let servers: readonly { name: string; command?: string; enabled?: boolean }[] = [{ name: "demo", command: "demo-mcp" }];
    const { commands, out } = capabilityCommands({ getMcpServers: () => servers });
    servers = [...servers, { name: "p3mcpa", command: "false", enabled: false }];
    await expect(dispatchCapabilityCommand(commands, "/mcp list --json")).resolves.toBe(true);
    const { mcpList } = parseOnlyJsonLine(out.text()) as { mcpList: { servers: Array<{ name: string }> } };
    expect(mcpList.servers.map((server) => server.name)).toEqual(["demo", "p3mcpa"]);
    const before = out.text().length;
    await expect(dispatchCapabilityCommand(commands, "/apps --json")).resolves.toBe(true);
    expect(out.text().slice(before)).toContain('"mcpServers":2');
  });

  it("the text /mcp list shows an auth tag per server", async () => {
    const { commands, out } = capabilityCommands();
    await expect(dispatchCapabilityCommand(commands, "/mcp list")).resolves.toBe(true);
    expect(out.text()).toContain("auth ok"); // demo needs no credentials
  });

  it("exposes read-only MCP list and server receipts without live probes or secrets", async () => {
    const { commands, out } = capabilityCommands();

    await expect(dispatchCapabilityCommand(commands, "/mcp list --json")).resolves.toBe(true);
    await expect(dispatchCapabilityCommand(commands, "/mcp get demo --json")).resolves.toBe(true);
    await expect(dispatchCapabilityCommand(commands, "/mcp get missing --json")).resolves.toBe(true);

    const [list, get, missing] = parseJsonLines(out.text()) as Array<{
      mcpList?: {
        protocol: string;
        status: string;
        action: { type: string };
        servers: Array<{
          name: string;
          transport: string;
          trusted: boolean;
          tools: string[];
          diagnostic?: { status: string; toolCount: number; toolNames: string[] };
          config: { envKeys: string[]; headerNames: string[] };
        }>;
        bridgedTools: string[];
        diagnostics: Array<{ name: string; status: string; toolCount: number; toolNames: string[] }>;
        counts: { servers: number; bridgedTools: number };
        safety: { autoStartsServers: boolean; probesNetworkByDefault: boolean; secretValuesPrinted: boolean; modelTurn: boolean };
        source: { protocol: string; command: string };
        releaseLink: Record<string, unknown>;
        bridge: {
          protocol: string;
          command: string;
          sourceCommand: string;
          status: string;
          topLevelCommand: string;
          topLevelCommandNotRun: boolean;
          mode: string;
          chatExecutes: string;
          serverAutoStart: boolean;
          defaultNetworkProbe: boolean;
          commandExecution: boolean;
        };
      };
      mcpServer?: {
        protocol: string;
        status: string;
        action: { type: string; name: string };
        server?: {
          name: string;
          transport: string;
          trusted: boolean;
          tools: string[];
          diagnostic?: { status: string; toolCount: number; toolNames: string[] };
          config: { commandConfigured: boolean; envKeys: string[]; headerNames: string[] };
        };
        safety: { autoStartsServers: boolean; probesNetworkByDefault: boolean; secretValuesPrinted: boolean; modelTurn: boolean };
        releaseLink: Record<string, unknown>;
        next: string[];
      };
    }>;

    expect(list?.mcpList).toEqual(expect.objectContaining({
      protocol: "omega-chat-mcp-list/v0",
      status: "listed",
      action: { type: "list" },
      bridgedTools: ["demo_echo"],
      counts: { servers: 1, bridgedTools: 1 },
      source: { protocol: "omega-chat-mcp-inventory/v0", command: "/mcp --json" },
      bridge: {
        protocol: "omega-chat-mcp-list-bridge/v0",
        command: "/mcp list --json",
        sourceCommand: "/mcp list --json",
        status: "listed",
        topLevelCommand: "omega mcp list --json",
        topLevelCommandNotRun: true,
        mode: "read-only-mcp-inventory-inspection",
        chatExecutes: "local-chat-mcp-inventory-read",
        serverAutoStart: false,
        defaultNetworkProbe: false,
        commandExecution: false
      },
      diagnostics: [expect.objectContaining({ name: "demo", status: "imported", toolCount: 1, toolNames: ["demo_echo"] })],
      safety: expect.objectContaining({
        autoStartsServers: false,
        probesNetworkByDefault: false,
        secretValuesPrinted: false,
        modelTurn: false
      })
    }));
    expect(list?.mcpList?.releaseLink).toEqual(expectedMcpReleaseLink("/mcp list --json"));
    expect(list?.mcpList?.servers).toEqual([
      expect.objectContaining({
        name: "demo",
        transport: "stdio",
        trusted: false,
        tools: ["demo_echo"],
        diagnostic: { status: "imported", toolCount: 1, toolNames: ["demo_echo"] },
        config: expect.objectContaining({ envKeys: [], headerNames: [] })
      })
    ]);

    expect(get?.mcpServer).toEqual(expect.objectContaining({
      protocol: "omega-chat-mcp-server/v0",
      status: "found",
      action: { type: "get", name: "demo" },
      server: expect.objectContaining({
        name: "demo",
        transport: "stdio",
        trusted: false,
        tools: ["demo_echo"],
        diagnostic: { status: "imported", toolCount: 1, toolNames: ["demo_echo"] },
        config: expect.objectContaining({ commandConfigured: true, envKeys: [], headerNames: [] })
      }),
      safety: expect.objectContaining({ modelTurn: false, secretValuesPrinted: false }),
      releaseLink: expectedMcpReleaseLink("/mcp get demo --json"),
      next: expect.arrayContaining(["/resources --json", "/prompts --json"])
    }));

    expect(missing?.mcpServer).toEqual(expect.objectContaining({
      protocol: "omega-chat-mcp-server/v0",
      status: "not-found",
      action: { type: "get", name: "missing" },
      safety: expect.objectContaining({ modelTurn: false, secretValuesPrinted: false }),
      releaseLink: expectedMcpReleaseLink("/mcp get missing --json"),
      next: ["/mcp list --json", "omega mcp list --json"]
    }));
    expect(missing?.mcpServer?.server).toBeUndefined();
  });

  it("writes `/mcp add` in line mode through the shared user config writer", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-capability-mcp-add-home-"));
    tempRoots.push(home);
    const { commands, out } = capabilityCommands({ json: true, env: { OMEGA_HOME: home } });
    await expect(dispatchCapabilityCommand(commands, "/mcp add foo npx -y pkg --json")).resolves.toBe(true);
    const receipt = parseOnlyJsonLine(out.text()) as { protocol: string; status: string; server: string; scope: string };
    expect(receipt).toEqual({ protocol: "omega-chat-mcp-add/v1", status: "added", server: "foo", scope: "user", trusted: false, toolsLoad: "next-start" });
    expect(JSON.parse(readFileSync(path.join(home, "config.json"), "utf8"))).toMatchObject({ mcpServers: [{ name: "foo", command: "npx", args: ["-y", "pkg"], trusted: false }] });
  });

  it("reports line-mode `/mcp add` parse errors instead of writing guidance", async () => {
    const { commands, out } = capabilityCommands({ json: true });
    await expect(dispatchCapabilityCommand(commands, "/mcp add foo --wat")).resolves.toBe(true);
    expect(parseOnlyJsonLine(out.text())).toEqual({ protocol: "omega-chat-mcp-add/v1", status: "invalid", error: expect.stringContaining("unknown flag") });
  });

  it("W1-08: reconnect stays guidance; enable|disable <name> execute a REAL config toggle (kept, never removed)", async () => {
    // Real user-scope writes are sandboxed to a temp OMEGA_HOME holding the "demo" server.
    const home = mkdtempSync(path.join(tmpdir(), "omega-capability-mcp-home-"));
    tempRoots.push(home);
    const configFile = path.join(home, "config.json");
    writeFileSync(configFile, `${JSON.stringify({ mcpServers: [{ name: "demo", command: "demo-mcp" }] }, null, 2)}\n`);
    const { commands, out } = capabilityCommands({ env: { OMEGA_HOME: home } });

    await expect(dispatchCapabilityCommand(commands, "/mcp reconnect demo --json")).resolves.toBe(true);
    await expect(dispatchCapabilityCommand(commands, "/mcp enable all --json")).resolves.toBe(true);
    await expect(dispatchCapabilityCommand(commands, "/mcp disable demo --json")).resolves.toBe(true);
    await expect(dispatchCapabilityCommand(commands, "/mcp enable demo --json")).resolves.toBe(true);
    await expect(dispatchCapabilityCommand(commands, "/mcp disable ghost --json")).resolves.toBe(true);

    const [reconnect, enableAll, disable, enable, notFound] = parseJsonLines(out.text()) as Array<{
      mcpControl?: {
        protocol: string;
        command: string;
        status: string;
        action: { type: string; operation: string; target: string };
        target?: string;
        targetConfigured?: boolean;
        targetServer?: { name: string };
        configKept?: boolean;
        configMutation?: boolean;
        enabled?: boolean;
        toolCountDelta?: number;
        servers?: string[];
        note?: string;
        topLevelCommand?: string;
        releaseLink: Record<string, unknown>;
        safety?: Record<string, unknown>;
        next: string[];
      };
    }>;

    // Reconnect is unchanged: guidance-only, no config write, no server start.
    expect(reconnect?.mcpControl).toEqual(expect.objectContaining({
      protocol: "omega-chat-mcp-control/v0",
      status: "external-action-required",
      action: { type: "control", operation: "reconnect", target: "demo" },
      target: "demo",
      targetConfigured: true,
      targetServer: expect.objectContaining({ name: "demo" }),
      // REVIEW-20 — guidance advertises only commands that execute HERE: on this non-TUI surface
      // `/mcp reconnect` never runs, so the receipt points at inspect + restart (and names the TUI
      // as where the live re-bridge exists) instead of the command that just refused.
      topLevelCommand: "omega mcp get demo --json # inspect; restart chat to re-bridge here (the interactive TUI reconnects live)",
      topLevelCommandNotRun: true,
      supportedTopLevelCommand: false,
      mode: "mcp-management-guidance",
      chatExecutes: "none",
      releaseLink: expectedMcpReleaseLink("/mcp reconnect demo --json"),
      safety: {
        receiptOnly: true,
        serverAutoStart: false,
        configMutation: false,
        commandExecution: false,
        probesNetworkByDefault: false,
        secretValuesPrinted: false,
        modelTurn: false
      },
      next: ["omega mcp get demo --json", "/mcp list --json"]
    }));
    // REVIEW-20 — the circular hint is gone: no field of the refusing receipt tells the user to run
    // `/mcp reconnect` again on the one surface where that command never executes.
    expect(reconnect?.mcpControl?.topLevelCommand).not.toContain("/mcp reconnect");
    expect(reconnect?.mcpControl?.next).not.toContain("/mcp reconnect demo");

    // No mass toggling: bare enable asks for a name and offers only real per-name commands (no remove).
    expect(enableAll?.mcpControl).toEqual(expect.objectContaining({
      protocol: "omega-chat-mcp-control/v0",
      status: "name-required",
      action: { type: "control", operation: "enable", target: "all" },
      configKept: true,
      configMutation: false,
      servers: ["demo"],
      releaseLink: expectedMcpReleaseLink("/mcp enable --json"),
      next: ["/mcp enable demo", "/mcp list --json"]
    }));

    // Disable EXECUTED: the entry is kept with enabled:false; the receipt reports the real next-start delta.
    expect(disable?.mcpControl).toEqual(expect.objectContaining({
      protocol: "omega-chat-mcp-control/v0",
      status: "disabled",
      target: "demo",
      configKept: true,
      configMutation: true,
      enabled: false,
      toolCountDelta: -1,
      releaseLink: expectedMcpReleaseLink("/mcp disable demo --json"),
      next: ["/mcp enable demo", "/mcp list --json", "omega mcp enable demo"]
    }));
    expect(JSON.stringify(disable?.mcpControl)).not.toContain("mcp remove");

    // Enable EXECUTED: the flag comes back off and the config entry survived both toggles intact.
    expect(enable?.mcpControl).toEqual(expect.objectContaining({
      status: "enabled",
      target: "demo",
      configKept: true,
      configMutation: true,
      enabled: true
    }));
    const persisted = JSON.parse(readFileSync(configFile, "utf8")) as { mcpServers: unknown[] };
    expect(persisted.mcpServers).toEqual([{ name: "demo", command: "demo-mcp" }]);

    // Unknown name fails closed with pointers, no write.
    expect(notFound?.mcpControl).toEqual(expect.objectContaining({
      status: "not-found",
      configMutation: false,
      next: ["/mcp list --json"]
    }));
  });

  it("prints MCP release-flow links in human receipts", async () => {
    vi.stubEnv("OMEGA_MAINTAINER", "1"); // OT-FIX-TUI-1-c: this view names maintainer commands only for OMEGA_MAINTAINER=1 (maintainer-gate-named-views.test.ts covers it without).
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const { commands, out } = capabilityCommands();

    await expect(dispatchCapabilityCommand(commands, "/mcp list")).resolves.toBe(true);
    await expect(dispatchCapabilityCommand(commands, "/mcp get demo")).resolves.toBe(true);
    await expect(dispatchCapabilityCommand(commands, "/mcp reconnect demo")).resolves.toBe(true);

    expect(out.text()).toContain("release /now --json · /components --json · /actions --json · /help mcp");
    expect(out.text()).toContain("receipt omega-chat-mcp-list/v0");
    expect(out.text()).toContain("receipt omega-chat-mcp-server/v0");
    expect(out.text()).toContain("receipt omega-chat-mcp-control/v0");
  });

  it("renders MCP and prompt-registry human receipts as a premium list (section rule, dotted rows, footer)", async () => {
    const { commands, out } = capabilityCommands();

    await expect(dispatchCapabilityCommand(commands, "/mcp list")).resolves.toBe(true);
    await expect(dispatchCapabilityCommand(commands, "/mcp get demo")).resolves.toBe(true);
    await expect(dispatchCapabilityCommand(commands, "/mcp reconnect demo")).resolves.toBe(true);
    await expect(dispatchCapabilityCommand(commands, "/prompts registry")).resolves.toBe(true);

    const text = out.text();
    // section-rule headers with counts/identity
    expect(text).toContain("── mcp servers · 1 ");
    expect(text).toContain("── mcp server · demo ");
    expect(text).toContain("── mcp reconnect · demo ");
    expect(text).toContain("── prompt registry · ");
    // server row keeps all data (name + transport/trust/status/tool count)
    expect(text).toContain("· demo");
    expect(text).toContain("stdio · gated · configured · 1 tool(s)");
    // detail row data preserved on /mcp get
    expect(text).toContain("config     command=yes · url=no · args=0 · env keys=0 · headers=0");
    // muted footers carry safety + next actions
    expect(text).toContain("safety: no auto-start · no network probe · no secrets · no model turn");
    expect(text).toContain("/mcp get <name> --json  ·  /resources --json");
  });

  it("emits no ANSI in MCP human receipts when color is off and styles them when color is on", async () => {
    const plain = capabilityCommands({ color: false });
    await expect(dispatchCapabilityCommand(plain.commands, "/mcp list")).resolves.toBe(true);
    expect(plain.out.text()).not.toContain("\x1b[");
    expect(plain.out.text()).toContain("── mcp servers · 1 ");

    const colored = capabilityCommands({ color: true });
    await expect(dispatchCapabilityCommand(colored.commands, "/mcp list")).resolves.toBe(true);
    expect(colored.out.text()).toContain("\x1b[");
    expect(colored.out.text()).toContain("mcp servers · 1");
  });

  it("emits guidance-only prompt registry receipts without reading registry files", async () => {
    const { commands, out } = capabilityCommands();

    await expect(dispatchCapabilityCommand(commands, "/prompts registry --json")).resolves.toBe(true);
    await expect(dispatchCapabilityCommand(commands, "/prompts registry list --json")).resolves.toBe(true);
    await expect(dispatchCapabilityCommand(commands, "/prompts registry get support-triage --json")).resolves.toBe(true);

    const [overview, list, get] = parseJsonLines(out.text()) as Array<{
      promptRegistry?: {
        protocol: string;
        status: string;
        action: { type: string; name?: string };
        commands: string[];
        bridge: {
          protocol: string;
          command: string;
          sourceCommand: string;
          kind: string;
          action: { type: string; name?: string };
          store: string;
          topLevelCommand: string;
          topLevelCommandNotRun: boolean;
          mode: string;
          chatExecutes: string;
          registryFilesRead: boolean;
          promptInjected: boolean;
          commandExecution: boolean;
          activationExecuted: boolean;
        };
        activationPlan: {
          protocol: string;
          surface: string;
          target: { kind: string; id: string; name: string; path: string; source: string };
          canActivate: boolean;
          activationSupportedNow: boolean;
          activationCommand: string | null;
          inspectCommand: string;
          unsupportedReason: string;
          safety: {
            noWrites: boolean;
            noLiveNetwork: boolean;
            noServerStart: boolean;
            noSecretReads: boolean;
            modelTurn: boolean;
            registryFilesRead: boolean;
          };
        };
        safety: {
          noWrites: boolean;
          noLiveNetwork: boolean;
          noServerStart: boolean;
          noSecretReads: boolean;
          modelTurn: boolean;
          registryFilesRead: boolean;
          commandExecution: boolean;
          topLevelCommandNotRun: boolean;
          promptInjected: boolean;
        };
        source: { chatCommand: string; cli: string };
      };
    }>;

    for (const receipt of [overview?.promptRegistry, list?.promptRegistry, get?.promptRegistry]) {
      expect(receipt).toEqual(expect.objectContaining({
        protocol: "omega-chat-prompt-registry-guidance/v0",
        status: "guidance-only",
        safety: expect.objectContaining({
          noWrites: true,
          noLiveNetwork: true,
          noServerStart: true,
          noSecretReads: true,
          modelTurn: false,
          registryFilesRead: false,
          commandExecution: false,
          topLevelCommandNotRun: true,
          promptInjected: false
        })
      }));
    }
    expect(overview?.promptRegistry?.source).toEqual({ chatCommand: "/prompts registry --json", cli: "omega prompt" });
    expect(list?.promptRegistry?.source).toEqual({ chatCommand: "/prompts registry list --json", cli: "omega prompt" });
    expect(get?.promptRegistry?.source).toEqual({ chatCommand: "/prompts registry get support-triage --json", cli: "omega prompt" });
    expect(overview?.promptRegistry?.action).toEqual({ type: "overview" });
    expect(list?.promptRegistry?.action).toEqual({ type: "list" });
    expect(get?.promptRegistry?.action).toEqual({ type: "get", name: "support-triage" });
    expect(overview?.promptRegistry?.bridge).toEqual({
      protocol: "omega-chat-prompt-registry-bridge/v0",
      command: "/prompts registry --json",
      sourceCommand: "/prompts registry --json",
      kind: "prompt-registry",
      action: { type: "overview" },
      store: ".omega/prompts.json",
      topLevelCommand: "omega prompt list --store .omega/prompts.json --json",
      topLevelCommandNotRun: true,
      mode: "guidance-only-prompt-registry-inspection",
      chatExecutes: "no-registry-file-read",
      registryFilesRead: false,
      promptInjected: false,
      commandExecution: false,
      activationExecuted: false
    });
    expect(list?.promptRegistry?.bridge).toEqual(expect.objectContaining({
      protocol: "omega-chat-prompt-registry-bridge/v0",
      sourceCommand: "/prompts registry list --json",
      action: { type: "list" },
      topLevelCommand: "omega prompt list --store .omega/prompts.json --json",
      topLevelCommandNotRun: true,
      commandExecution: false
    }));
    expect(get?.promptRegistry?.bridge).toEqual(expect.objectContaining({
      protocol: "omega-chat-prompt-registry-bridge/v0",
      sourceCommand: "/prompts registry get support-triage --json",
      action: { type: "get", name: "support-triage" },
      topLevelCommand: "omega prompt get support-triage --json",
      topLevelCommandNotRun: true,
      promptInjected: false,
      activationExecuted: false
    }));
    expect(overview?.promptRegistry?.activationPlan).toEqual(expect.objectContaining({
      protocol: "omega-chat-activation-plan/v0",
      surface: "prompt-registry",
      target: {
        kind: "prompt-registry",
        id: "registry",
        name: "registry",
        path: ".omega/prompts.json",
        source: "local-prompt-registry"
      },
      canActivate: false,
      activationSupportedNow: false,
      activationCommand: null,
      inspectCommand: "omega prompt list --store .omega/prompts.json --json",
      unsupportedReason: "terminal chat has MCP prompt review wired, but the local file prompt registry is not injected into this chat session",
      safety: expect.objectContaining({ registryFilesRead: false, modelTurn: false })
    }));
    expect(get?.promptRegistry?.activationPlan).toEqual(expect.objectContaining({
      protocol: "omega-chat-activation-plan/v0",
      surface: "prompt-registry",
      target: {
        kind: "prompt",
        id: "support-triage",
        name: "support-triage",
        path: ".omega/prompts.json",
        source: "local-prompt-registry"
      },
      canActivate: true,
      activationSupportedNow: false,
      activationCommand: null,
      inspectCommand: "omega prompt get latest --prompt-id support-triage --json",
      unsupportedReason: "terminal chat has MCP prompt review wired, but the local file prompt registry is not injected into this chat session"
    }));
    expect(list?.promptRegistry?.commands).toEqual(expect.arrayContaining([
      "omega prompt list --store .omega/prompts.json --json",
      "omega prompt get <versionId|latest> [--prompt-id <id>] --json"
    ]));
    expect(get?.promptRegistry?.commands).toEqual(expect.arrayContaining([
      "omega prompt get support-triage --json",
      "omega prompt get latest --prompt-id support-triage --json"
    ]));
    expect(out.text()).not.toContain("omega-chat-mcp-prompts/v0");
  });

  it("/plugins lists the installed plugins with their state, as omega plugins list does", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-chat-plugins-"));
    tempRoots.push(root);
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: root, OMEGA_HOME: path.join(root, ".omega") };
    const dir = path.join(root, "notes");
    mkdirSync(dir);
    writeFileSync(path.join(dir, "server.mjs"), "// server\n");
    writeFileSync(path.join(dir, "omega.plugin.json"), JSON.stringify({
      manifest: OMEGA_PLUGIN_MANIFEST_PROTOCOL,
      id: "acme.notes",
      name: "Acme Notes",
      version: "1.0.0",
      description: "Notes over MCP.",
      engines: { omega: "*" },
      contributes: { mcpServers: [{ name: "notes", command: "node", args: ["./server.mjs"] }], commands: [{ name: "note", summary: "Take a note", prompt: "Write this down." }], hooks: [{ name: "x" }] },
    }));

    const none = capabilityCommands({ env });
    await dispatchCapabilityCommand(none.commands, "/plugins");
    expect(none.out.text()).toContain("plugins · 0 installed");
    expect(none.out.text()).toContain("no plugins installed · install one with: omega plugins add <dir>");

    const quiet = { env, stdout: () => {} };
    expect(await pluginCommand(["add", dir, "--yes"], quiet)).toBe(0);
    for (const line of ["/plugins", "/plugins list"]) {
      const { commands, out } = capabilityCommands({ env });
      await dispatchCapabilityCommand(commands, line);
      expect(out.text(), line).toContain("plugins · 1 installed");
      expect(out.text(), line).toContain("acme.notes@1.0.0 · available");
      expect(out.text(), line).toContain("Acme Notes · servers: acme.notes.notes");
      expect(out.text(), line).toContain("commands: /plugin:acme.notes:note");
      expect(out.text(), line).toContain("declared, NOT loaded: hooks");
    }

    // Files changed after the install: the same answer as the shell command, and as the next chat start.
    writeFileSync(path.join(dir, "server.mjs"), "// changed\n");
    let listed = "";
    await pluginCommand(["list", "--json"], { env, stdout: (text) => { listed += text; } });
    const { commands, out } = capabilityCommands({ env });
    await dispatchCapabilityCommand(commands, "/plugins --json");
    const [receipt] = parseJsonLines(out.text()) as Array<{ plugins: { installed: Array<{ availability: { status: string } }> } }>;
    expect(receipt?.plugins.installed).toEqual((JSON.parse(listed) as { plugins: unknown }).plugins);
    expect(receipt?.plugins.installed[0]?.availability.status).toBe("drifted");
  });

  it("exposes integration, skill, hook, and IDE posture receipts with trust and probe metadata", async () => {
    const { commands, out } = capabilityCommands();
    for (const line of [
      "/apps --json",
      "/plugins --json",
      "/skills --json",
      "/hooks --json",
      "/ide --json"
    ]) {
      await expect(dispatchCapabilityCommand(commands, line)).resolves.toBe(true);
    }

    const [apps, plugins, skills, hooks, ide] = parseJsonLines(out.text()) as Array<{
      apps?: {
        protocol: string;
        posture: { source: string; trust: string; access: string; risk: string; liveProbe: string; modelTurn: boolean };
        surfaces: Array<{ id: string; source: string; trust: string; risk: string; liveProbe: string; enabled: boolean }>;
        safety: { noServerStart: boolean; noSecretReads: boolean; noLiveNetwork: boolean; modelTurn: boolean };
      };
      plugins?: {
        protocol: string;
        posture: { modelTurn: boolean };
        surfaces: Array<{ id: string; source: string; trust: string; risk: string; liveProbe: string; enabled: boolean }>;
      };
      skills?: {
        protocol: string;
        posture: { modelTurn: boolean };
        surfaces: Array<{ id: string; source: string; trust: string; risk: string; liveProbe: string; enabled: boolean }>;
        safety: { modelTurn: boolean; noLiveNetwork: boolean };
      };
      hooks?: {
        protocol: string;
        posture: { modelTurn: boolean };
        surfaces: Array<{ id: string; source: string; trust: string; risk: string; liveProbe: string; enabled: boolean }>;
      };
      ide?: {
        protocol: string;
        posture: { modelTurn: boolean };
        surfaces: Array<{ id: string; source: string; trust: string; risk: string; liveProbe: string; enabled: boolean }>;
      };
    }>;

    expect(apps?.apps).toEqual(expect.objectContaining({
      protocol: "omega-chat-apps/v0",
      posture: expect.objectContaining({
        source: "builtin-chat",
        trust: "local",
        access: "read-only status",
        risk: "low",
        liveProbe: "none",
        modelTurn: false
      }),
      safety: expect.objectContaining({
        noServerStart: true,
        noSecretReads: true,
        noLiveNetwork: true,
        modelTurn: false
      }),
      surfaces: expect.arrayContaining([
        expect.objectContaining({ id: "terminal-chat", source: "builtin-chat", trust: "local", risk: "low", liveProbe: "none", enabled: true }),
        expect.objectContaining({ id: "mcp-bridge", source: "project-mcp-config", trust: "human-review", risk: "medium", liveProbe: "none by default", enabled: true })
      ])
    }));
    expect(JSON.stringify(apps?.apps)).not.toContain("/install-slack-app");
    expect(JSON.stringify(apps?.apps)).not.toContain("/cloud");
    expect(plugins?.plugins).toEqual(expect.objectContaining({
      protocol: "omega-chat-plugins/v0",
      posture: expect.objectContaining({ modelTurn: false }),
      surfaces: expect.arrayContaining([
        expect.objectContaining({ id: "project-slash-manifests", source: "workspace", trust: "human-review", liveProbe: "none" }),
        expect.objectContaining({ id: "mcp-tools-after-restart", source: "project-mcp-config", trust: "human-review", liveProbe: "none by default" })
      ])
    }));
    expect(JSON.stringify(plugins?.plugins)).not.toContain("/install-slack-app");
    expect(JSON.stringify(plugins?.plugins)).not.toContain("/cloud");
    expect(skills?.skills).toEqual(expect.objectContaining({
      protocol: "omega-chat-skills/v0",
      posture: expect.objectContaining({ modelTurn: false }),
      safety: expect.objectContaining({ modelTurn: false, noLiveNetwork: true }),
      surfaces: expect.arrayContaining([
        expect.objectContaining({ id: "learned-conventions", source: "project-memory", trust: "project-scoped", risk: "medium" }),
        expect.objectContaining({ id: "subagents", source: "chat-team-surface", trust: "human-review", risk: "medium" }),
        expect.objectContaining({ id: "recursive-self-improvement", source: "runtime-organs", trust: "human-review", risk: "high" })
      ])
    }));
    expect(hooks?.hooks).toEqual(expect.objectContaining({
      protocol: "omega-chat-hooks/v0",
      posture: expect.objectContaining({ modelTurn: false }),
      surfaces: expect.arrayContaining([
        expect.objectContaining({ id: "tool-approval", source: "approval-gate" }),
        expect.objectContaining({ id: "preaction-deny", enabled: false, source: "safety-config" })
      ])
    }));
    expect(ide?.ide).toEqual(expect.objectContaining({
      protocol: "omega-chat-ide/v0",
      posture: expect.objectContaining({ modelTurn: false }),
      surfaces: expect.arrayContaining([
        expect.objectContaining({ id: "terminal-bridge", source: "terminal" }),
        expect.objectContaining({ id: "keymap", source: "terminal-preferences" })
      ])
    }));
  });

  it("adds read-only file-backed skill inventory without reading markdown bodies or activating skills", async () => {
    const workspaceRoot = tempWorkspace();
    const skillRoot = path.join(workspaceRoot, ".omega", "skills");
    mkdirSync(path.join(skillRoot, "legacy-skill"), { recursive: true });
    writeFileSync(path.join(skillRoot, "signed.json"), JSON.stringify({
      protocol: "omega-skill-artifact/v0",
      skill: { name: "signed-reviewer", version: "1.2.0", description: "review safely" },
      permissions: { allowedTools: ["file_read"], allowExec: false, allowNetwork: false, memoryScopes: ["workspace"] },
      provenance: { keyFingerprint: "key-abc", fingerprint: "sha256-abc" }
    }));
    writeFileSync(path.join(skillRoot, "unsigned.json"), JSON.stringify({
      protocol: "omega-skill-artifact/v0",
      skill: { name: "unsigned-local" },
      permissions: { allowedTools: ["terminal_exec"] }
    }));
    writeFileSync(path.join(skillRoot, "bad.json"), "{nope");
    writeFileSync(path.join(skillRoot, "legacy-skill", "SKILL.md"), "SECRET_BODY_SHOULD_NOT_RENDER\n# Legacy");

    const { commands, out } = capabilityCommands({ workspaceRoot });

    await expect(dispatchCapabilityCommand(commands, "/skills --json")).resolves.toBe(true);

    const parsed = parseOnlyJsonLine(out.text()) as {
      skills: {
        inventory: {
          protocol: string;
          counts: { files: number; accepted: number; blocked: number; invalid: number };
          rows: Array<{
            name: string;
            source: string;
            path: string;
            contentIncluded: boolean;
            verification: { ok: boolean; blockedReason?: string };
            activationPlan: {
              protocol: string;
              surface: string;
              canActivate: boolean;
              activationSupportedNow: boolean;
              activationCommand: string | null;
              inspectCommand: string;
              unsupportedReason: string;
            };
            launchable?: boolean;
          }>;
          activationPlans: Array<{
            protocol: string;
            surface: string;
            canActivate: boolean;
            activationSupportedNow: boolean;
            activationCommand: string | null;
            inspectCommand: string;
            unsupportedReason: string;
          }>;
          notes: Array<{ path?: string; message: string }>;
          safety: { readFiles: boolean; readMarkdownBodies: boolean; writesFiles: boolean; noLiveNetwork: boolean; modelTurn: boolean };
        };
      };
    };
    expect(parsed.skills.inventory).toEqual(expect.objectContaining({
      protocol: "omega-chat-skill-inventory/v0",
      counts: expect.objectContaining({ files: 4, accepted: 1, blocked: 2, invalid: 1 }),
      safety: expect.objectContaining({
        readFiles: true,
        readMarkdownBodies: false,
        writesFiles: false,
        noLiveNetwork: true,
        modelTurn: false
      }),
      rows: expect.arrayContaining([
        expect.objectContaining({
          name: "signed-reviewer",
          source: "omega-skill-artifact",
          path: ".omega/skills/signed.json",
          contentIncluded: false,
          verification: { ok: true },
          activationPlan: expect.objectContaining({
            protocol: "omega-chat-activation-plan/v0",
            surface: "skill",
            canActivate: true,
            activationSupportedNow: false,
            activationCommand: null,
            inspectCommand: "omega skill verify .omega/skills/signed.json --json",
            unsupportedReason: "chat /skills is inventory-only; no skill activation command is wired in this session"
          })
        }),
        expect.objectContaining({
          name: "unsigned-local",
          verification: expect.objectContaining({ ok: false, blockedReason: "unsigned skill artifact (provenance is required before activation)" }),
          activationPlan: expect.objectContaining({
            canActivate: false,
            activationSupportedNow: false,
            unsupportedReason: "unsigned skill artifact (provenance is required before activation)"
          })
        }),
        expect.objectContaining({
          name: "legacy-skill",
          source: "skill-md",
          path: ".omega/skills/legacy-skill/SKILL.md",
          contentIncluded: false,
          verification: expect.objectContaining({ ok: false }),
          activationPlan: expect.objectContaining({
            canActivate: false,
            inspectCommand: "/skills --json",
            unsupportedReason: "no omega-skill-artifact permission manifest, so it grants nothing; a SKILL.md loads as guidance only (load state in the Skill files list)"
          })
        })
      ]),
      activationPlans: expect.arrayContaining([
        expect.objectContaining({
          protocol: "omega-chat-activation-plan/v0",
          surface: "skill",
          canActivate: true,
          activationSupportedNow: false,
          inspectCommand: "omega skill verify .omega/skills/signed.json --json"
        })
      ]),
      notes: [expect.objectContaining({ path: ".omega/skills/bad.json" })]
    }));
    expect(out.text()).not.toContain("SECRET_BODY_SHOULD_NOT_RENDER");
  });

  it("filters /tools by query, source, risk, and access while keeping it a handled command", async () => {
	    const byQuery = capabilityCommands();
	    await expect(dispatchCapabilityCommand(byQuery.commands, "/tools echo --json")).resolves.toBe(true);
	    expect(parseOnlyJsonLine(byQuery.out.text())).toEqual({
	      protocol: "omega-chat-tools/v0",
	      command: "/tools --json",
	      tools: [
	        expect.objectContaining({
          name: "demo_echo",
          source: "mcp",
          inputSchema: {
            type: "object",
            required: ["message"],
            propertyCount: 2,
            rawSchemaIncluded: false,
            properties: [
              { name: "message", type: "string", required: true, description: "message to echo" },
              { name: "style", type: "enum", required: false, enumCount: 2 }
            ]
          }
        })
      ],
      total: 1,
	      available: 3,
	      viaMcp: 1,
	      query: {
	        input: "echo",
	        matched: 1,
	        total: 3
	      },
	      safety: {
	        runsCommands: false,
	        readsSecrets: false,
	        writes: false,
	        startsServer: false,
	        liveNetwork: false,
	        modelTurn: false,
	        rawSchemasIncluded: false
	      },
	      next: [
	        "/tools --mcp --json",
	        "/tools --risk low --read-only --json",
	        "/capabilities --json",
	        "/mcp --json",
	        "/resources --json",
	        "/prompts --json",
	        "/commands tools --json"
	      ]
	    });

    const bySource = capabilityCommands();
    await expect(dispatchCapabilityCommand(bySource.commands, "/tools --mcp --json")).resolves.toBe(true);
	    expect(parseOnlyJsonLine(bySource.out.text())).toEqual(expect.objectContaining({
	      protocol: "omega-chat-tools/v0",
	      tools: [expect.objectContaining({ name: "demo_echo", source: "mcp" })],
	      query: expect.objectContaining({ source: "mcp", matched: 1, total: 3 }),
	      safety: expect.objectContaining({ modelTurn: false, rawSchemasIncluded: false }),
	      next: expect.arrayContaining(["/capabilities --json", "/resources --json", "/prompts --json"])
	    }));

    const byRiskAccess = capabilityCommands();
    await expect(dispatchCapabilityCommand(byRiskAccess.commands, "/tools --risk high --writes --json")).resolves.toBe(true);
    expect(parseOnlyJsonLine(byRiskAccess.out.text())).toEqual(expect.objectContaining({
      tools: [
        expect.objectContaining({
          name: "terminal_exec",
          risk: "high",
          readOnly: false,
          inputSchema: expect.objectContaining({
            required: ["command"],
            propertyCount: 1,
            rawSchemaIncluded: false
          })
        })
      ],
      total: 1,
      viaMcp: 0,
      query: expect.objectContaining({ risk: "high", access: "writes", matched: 1, total: 3 })
    }));

    const byReadOnlyAlias = capabilityCommands();
    await expect(dispatchCapabilityCommand(byReadOnlyAlias.commands, "/tools --readonly --json")).resolves.toBe(true);
    expect(parseOnlyJsonLine(byReadOnlyAlias.out.text())).toEqual(expect.objectContaining({
      total: 2,
      query: expect.objectContaining({ access: "read-only", matched: 2, total: 3 })
    }));

    const byActsAlias = capabilityCommands();
    await expect(dispatchCapabilityCommand(byActsAlias.commands, "/tools --risk high --acts --json")).resolves.toBe(true);
    expect(parseOnlyJsonLine(byActsAlias.out.text())).toEqual(expect.objectContaining({
      tools: [expect.objectContaining({ name: "terminal_exec", risk: "high", readOnly: false })],
      query: expect.objectContaining({ risk: "high", access: "writes", matched: 1, total: 3 })
    }));
  });

  it("rejects malformed /tools filters with typed command errors", async () => {
    for (const line of [
      "/tools --unknown --json",
      "/tools --mcp --builtin --json",
      "/tools --risk --json",
      "/tools --read-only --writes --json"
    ]) {
      const { commands, out } = capabilityCommands();
      await expect(dispatchCapabilityCommand(commands, line)).resolves.toBe(true);
	      expect(parseOnlyJsonLine(out.text())).toEqual({
	        commandError: expect.objectContaining({
	          protocol: "omega-chat-command-error/v0",
	          input: line,
	          token: "/tools",
	          reason: "invalid-arguments",
	          next: expect.objectContaining({
	            examples: expect.arrayContaining([
	              "/tools --risk low --read-only --json",
	              "/tools --risk high --acts --json"
	            ])
	          })
	        })
	      });
    }
  });

  it("runs explicit live MCP resource and prompt probes without changing default posture receipts", async () => {
    const calls: string[] = [];
    const { commands, out } = capabilityCommands({
      createMcpClient: (server) => ({
        async listTools() {
          return [];
        },
        async callTool() {
          return {};
        },
        async listResources() {
          calls.push(`resources:${server.name}`);
          return [{ uri: "file:///guide.md", name: "guide", mimeType: "text/markdown" }];
        },
        async listResourceTemplates() {
          calls.push(`templates:${server.name}`);
          return [{ uriTemplate: "file:///{slug}.md", name: "doc-template" }];
        },
        async listPrompts() {
          calls.push(`prompts:${server.name}`);
          return [{ name: "summarize", arguments: [{ name: "topic", required: true }] }];
        },
        async close() {
          calls.push(`close:${server.name}`);
        }
      })
    });

    await expect(dispatchCapabilityCommand(commands, "/resources --json")).resolves.toBe(true);
    expect(parseOnlyJsonLine(out.text())).toEqual(expect.objectContaining({
      resources: expect.objectContaining({
        status: "not-probed",
        safety: expect.objectContaining({ probesNetworkByDefault: false })
      })
    }));
    expect(calls).toEqual([]);

    const liveResources = capabilityCommands({
      createMcpClient: (server) => ({
        async listTools() {
          return [];
        },
        async callTool() {
          return {};
        },
        async listResources() {
          calls.push(`resources:${server.name}`);
          return [{ uri: "file:///guide.md", name: "guide", mimeType: "text/markdown" }];
        },
        async listResourceTemplates() {
          calls.push(`templates:${server.name}`);
          return [{ uriTemplate: "file:///{slug}.md", name: "doc-template" }];
        },
        async close() {
          calls.push(`close:${server.name}`);
        }
      })
    });
    await expect(dispatchCapabilityCommand(liveResources.commands, "/resources --live --json")).resolves.toBe(true);
    expect(parseOnlyJsonLine(liveResources.out.text())).toEqual({
      resources: expect.objectContaining({
        status: "live",
        safety: expect.objectContaining({ probesNetworkByDefault: false, liveProbeExplicit: true, serverSuppliedMetadataPrinted: true }),
        servers: [
          expect.objectContaining({
            name: "demo",
            status: "ok",
            resources: [expect.objectContaining({ uri: "file:///guide.md", name: "guide" })],
            resourceTemplates: [expect.objectContaining({ uriTemplate: "file:///{slug}.md", name: "doc-template" })],
            counts: { resources: 1, resourceTemplates: 1 }
          })
        ]
      })
    });

    const livePrompts = capabilityCommands({
      createMcpClient: (server) => ({
        async listTools() {
          return [];
        },
        async callTool() {
          return {};
        },
        async listPrompts() {
          calls.push(`prompts:${server.name}`);
          return [{ name: "summarize", arguments: [{ name: "topic", required: true }] }];
        },
        async close() {
          calls.push(`close:${server.name}`);
        }
      })
    });
    await expect(dispatchCapabilityCommand(livePrompts.commands, "/prompts --probe --json")).resolves.toBe(true);
    expect(parseOnlyJsonLine(livePrompts.out.text())).toEqual({
      prompts: expect.objectContaining({
        status: "live",
        servers: [
          expect.objectContaining({
            name: "demo",
            status: "ok",
            prompts: [expect.objectContaining({ name: "summarize", arguments: [expect.objectContaining({ name: "topic", required: true })] })],
            counts: { prompts: 1 }
          })
        ]
      })
    });
    expect(calls).toEqual(["resources:demo", "templates:demo", "close:demo", "prompts:demo", "close:demo"]);
  });

  it("probes configured MCP servers concurrently for /resources --live, keeping config order", async () => {
    // Before: one slow or dead server held `running /resources` for the SUM of every server's probe
    // (each request carries a 30 s timeout), sequentially. Now the wall time is the slowest server's.
    const delayMs = 250;
    const started: string[] = [];
    const { commands, out } = capabilityCommands({
      mcpServers: [
        { name: "alpha", command: "alpha-mcp" },
        { name: "beta", command: "beta-mcp" },
        { name: "gamma", command: "gamma-mcp" },
      ],
      createMcpClient: (server) => ({
        async listTools() {
          return [];
        },
        async callTool() {
          return {};
        },
        async listResources() {
          started.push(server.name);
          await new Promise((resolve) => setTimeout(resolve, server.name === "alpha" ? delayMs * 2 : delayMs));
          if (server.name === "beta") throw new Error("beta is down");
          return [{ uri: `file:///${server.name}.md`, name: server.name }];
        },
        async close() {}
      })
    });
    const began = Date.now();
    await expect(dispatchCapabilityCommand(commands, "/resources --live --json")).resolves.toBe(true);
    const elapsed = Date.now() - began;

    expect(elapsed).toBeLessThan(delayMs * 3);
    expect(started.sort()).toEqual(["alpha", "beta", "gamma"]);
    const review = parseOnlyJsonLine(out.text()) as { resources: { servers: { name: string; status: string }[] } };
    expect(review.resources.servers.map((row) => [row.name, row.status])).toEqual([
      ["alpha", "ok"],
      ["beta", "error"],
      ["gamma", "ok"],
    ]);
  });

  it("bounds each server's live probe: a hung server gets an error row and is closed, the rest report", async () => {
    // Before: a server whose request never answered (an injected client with no request timeout, or
    // one that needs three 30 s requests) held `running /resources` until it answered, if ever.
    const closed: string[] = [];
    const { commands, out } = capabilityCommands({
      mcpServers: [
        { name: "hung", command: "hung-mcp" },
        { name: "demo", command: "demo-mcp" },
      ],
      mcpLiveProbeTimeoutMs: 150,
      createMcpClient: (server) => ({
        async listTools() {
          return [];
        },
        async callTool() {
          return {};
        },
        async listResources() {
          if (server.name === "hung") await new Promise(() => undefined);
          return [{ uri: "file:///demo.md", name: "demo" }];
        },
        async close() {
          closed.push(server.name);
        }
      })
    });
    const began = Date.now();
    await expect(dispatchCapabilityCommand(commands, "/resources --live --json")).resolves.toBe(true);

    expect(Date.now() - began).toBeLessThan(2_000);
    const review = parseOnlyJsonLine(out.text()) as {
      resources: { servers: { name: string; status: string; error?: string; counts: Record<string, number> }[] };
    };
    expect(review.resources.servers.map((row) => [row.name, row.status])).toEqual([
      ["hung", "error"],
      ["demo", "ok"],
    ]);
    expect(review.resources.servers[0]?.error).toContain("no answer within 1 s");
    expect(review.resources.servers[0]?.counts).toEqual({ resources: 0, resourceTemplates: 0 });
    expect(closed.sort()).toEqual(["demo", "hung"]);
  });

  it("rejects MCP resource reads and prompt gets without explicit live review", async () => {
    const calls: string[] = [];
    const { commands, out } = capabilityCommands({
      createMcpClient: (server) => ({
        async listTools() {
          return [];
        },
        async callTool() {
          return {};
        },
        async readResource(uri: string) {
          calls.push(`read:${server.name}:${uri}`);
          return { contents: [{ uri, text: "should not be read" }] };
        },
        async getPrompt(name: string) {
          calls.push(`get:${server.name}:${name}`);
          return { messages: [{ role: "user", content: { type: "text", text: "should not be fetched" } }] };
        },
        async close() {
          calls.push(`close:${server.name}`);
        }
      })
    });

    await expect(dispatchCapabilityCommand(commands, "/resources read file:///guide.md --server demo --json")).resolves.toBe(true);
    await expect(dispatchCapabilityCommand(commands, "/prompts get summarize --server demo --arg topic=omega --json")).resolves.toBe(true);

    expect(parseJsonLines(out.text())).toEqual([
      {
        commandError: expect.objectContaining({
          protocol: "omega-chat-command-error/v0",
          input: "/resources read file:///guide.md --server demo --json",
          token: "/resources",
          reason: "invalid-arguments",
          args: "read file:///guide.md --server demo --json"
        })
      },
      {
        commandError: expect.objectContaining({
          protocol: "omega-chat-command-error/v0",
          input: "/prompts get summarize --server demo --arg topic=omega --json",
          token: "/prompts",
          reason: "invalid-arguments",
          args: "get summarize --server demo --arg topic=omega --json"
        })
      }
    ]);
    expect(out.text()).not.toContain("omega-chat-mcp-resources/v0");
    expect(out.text()).not.toContain("omega-chat-mcp-prompts/v0");
    expect(calls).toEqual([]);
  });

  it("reads an explicit live MCP resource with capped preview content and closes the client", async () => {
    const calls: string[] = [];
    const secretTail = "RESOURCE_SECRET_AFTER_PREVIEW_SHOULD_NOT_PRINT";
    const serverText = `Guide preview\n${"r".repeat(4100)}${secretTail}`;
    const { commands, out } = capabilityCommands({
      createMcpClient: (server) => ({
        async listTools() {
          return [];
        },
        async callTool() {
          return {};
        },
        async readResource(uri: string) {
          calls.push(`read:${server.name}:${uri}`);
          return {
            contents: [
              { uri, mimeType: "text/markdown", text: serverText }
            ]
          };
        },
        async close() {
          calls.push(`close:${server.name}`);
        }
      })
    });

    await expect(dispatchCapabilityCommand(commands, "/resources read file:///guide.md --server demo --live --json")).resolves.toBe(true);

    const parsed = parseOnlyJsonLine(out.text()) as {
      resources: {
        action: unknown;
        safety: { serverSuppliedContentPreviewPrinted: boolean };
        servers: Array<{
          name: string;
          status: string;
          resourceRead?: { uri: string; contents: Array<{ uri: string; mimeType?: string; textPreview?: string; textBytes?: number; truncated?: boolean }> };
          counts: { contents?: number };
        }>;
      };
    };
    expect(parsed.resources.action).toEqual({ type: "read", uri: "file:///guide.md", server: "demo" });
    expect(parsed.resources.safety.serverSuppliedContentPreviewPrinted).toBe(true);
    expect(parsed.resources.servers).toEqual([
      expect.objectContaining({
        name: "demo",
        status: "ok",
        resourceRead: {
          uri: "file:///guide.md",
          contents: [
            expect.objectContaining({
              uri: "file:///guide.md",
              mimeType: "text/markdown",
              textPreview: expect.stringContaining("Guide preview"),
              textBytes: serverText.length,
              truncated: true
            })
          ]
        },
        counts: { contents: 1 }
      })
    ]);
    expect(parsed.resources.servers[0]?.resourceRead?.contents[0]?.textPreview).toHaveLength(4000);
    expect(out.text()).not.toContain(secretTail);
    expect(calls).toEqual(["read:demo:file:///guide.md", "close:demo"]);
  });

  it("gets an explicit live MCP prompt with args, capped message preview, and client close", async () => {
    const calls: string[] = [];
    const secretTail = "PROMPT_SECRET_AFTER_PREVIEW_SHOULD_NOT_PRINT";
    const promptText = `Summarize omega\n${"p".repeat(4100)}${secretTail}`;
    const { commands, out } = capabilityCommands({
      createMcpClient: (server) => ({
        async listTools() {
          return [];
        },
        async callTool() {
          return {};
        },
        async getPrompt(name: string, args?: Record<string, unknown>) {
          calls.push(`get:${server.name}:${name}:${JSON.stringify(args)}`);
          return {
            description: "Summarize a topic",
            messages: [
              { role: "user", content: { type: "text", text: promptText } }
            ]
          };
        },
        async close() {
          calls.push(`close:${server.name}`);
        }
      })
    });

    await expect(dispatchCapabilityCommand(commands, "/prompts get summarize --server demo --arg topic=omega --live --json")).resolves.toBe(true);

    const parsed = parseOnlyJsonLine(out.text()) as {
      prompts: {
        action: unknown;
        safety: { serverSuppliedContentPreviewPrinted: boolean };
        servers: Array<{
          name: string;
          status: string;
          promptGet?: { name: string; messages: Array<{ role: string; contentType?: string; contentKeys: string[]; textPreview?: string; textBytes?: number; truncated?: boolean }> };
          counts: { messages?: number };
        }>;
      };
    };
    expect(parsed.prompts.action).toEqual({ type: "get", name: "summarize", server: "demo", args: { topic: "omega" } });
    expect(parsed.prompts.safety.serverSuppliedContentPreviewPrinted).toBe(true);
    expect(parsed.prompts.servers).toEqual([
      expect.objectContaining({
        name: "demo",
        status: "ok",
        promptGet: {
          name: "summarize",
          description: "Summarize a topic",
          messages: [
            expect.objectContaining({
              role: "user",
              contentType: "text",
              contentKeys: ["text", "type"],
              textPreview: expect.stringContaining("Summarize omega"),
              textBytes: promptText.length,
              truncated: true
            })
          ]
        },
        counts: { messages: 1 }
      })
    ]);
    expect(parsed.prompts.servers[0]?.promptGet?.messages[0]?.textPreview).toHaveLength(4000);
    expect(out.text()).not.toContain(secretTail);
    expect(calls).toEqual(["get:demo:summarize:{\"topic\":\"omega\"}", "close:demo"]);
  });

  it("accepts MCP resource and prompt action aliases with explicit live probing", async () => {
    const calls: string[] = [];
    const { commands, out } = capabilityCommands({
      createMcpClient: (server) => ({
        async listTools() {
          return [];
        },
        async callTool() {
          return {};
        },
        async readResource(uri: string) {
          calls.push(`read:${server.name}:${uri}`);
          return { contents: [{ uri, text: "guide" }] };
        },
        async getPrompt(name: string, args?: Record<string, unknown>) {
          calls.push(`get:${server.name}:${name}:${JSON.stringify(args)}`);
          return { messages: [{ role: "user", content: { type: "text", text: "prompt" } }] };
        },
        async close() {
          calls.push(`close:${server.name}`);
        }
      })
    });

    await expect(dispatchCapabilityCommand(commands, "/resources cat file:///guide.md --server demo --live --json")).resolves.toBe(true);
    await expect(dispatchCapabilityCommand(commands, "/prompts show summarize --server demo --arg topic=omega --live --json")).resolves.toBe(true);

    const [resources, prompts] = parseJsonLines(out.text()) as Array<{
      resources?: { action: unknown };
      prompts?: { action: unknown };
    }>;
    expect(resources?.resources?.action).toEqual({ type: "read", uri: "file:///guide.md", server: "demo" });
    expect(prompts?.prompts?.action).toEqual({ type: "get", name: "summarize", server: "demo", args: { topic: "omega" } });
    expect(calls).toEqual([
      "read:demo:file:///guide.md",
      "close:demo",
      "get:demo:summarize:{\"topic\":\"omega\"}",
      "close:demo"
    ]);
  });
});
