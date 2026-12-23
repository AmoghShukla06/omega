import { Readable } from "node:stream";
import * as http from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  OMEGA_PLUGIN_MANIFEST_PROTOCOL,
  OMEGA_PLUGIN_REGISTRY_PROTOCOL,
  type Message,
  type ModelProvider,
  type OmegaPluginRegistry,
  type ToolDefinition,
} from "@omega/core";
import { createRetrySlashCommand, type RetrySlashContext } from "./retry-surface.js";
import { transcriptRowTurns } from "./transcript-turns.js";
import {
  buildChatHealthSnapshot,
  buildMcpInventory,
  formatSessionStatus,
  formatConfigStatus,
  formatDoctorStatus,
  formatHealthStatus,
} from "./status-formatters.js";
import { createCapabilitySlashCommands } from "./capability-surface.js";
import { createHealthSlashCommands } from "./health-surface.js";
import { createDefaultChatOperatorState, operatorSnapshot } from "./operator-state.js";
import { createTrajectDbBridge } from "./trajectdb-bridge.js";
import { renderSuccessfulTurnOutput } from "./turn-output.js";
import { runWorkspaceLifecycleHooks } from "./lifecycle-hooks.js";
import { createChatToolRuntime } from "./tool-runtime.js";
import { checkProjectHooksConfig } from "../doctor/checks.js";
import { formatDoctorSandboxReport, type DoctorSandboxReport } from "../doctor/sandbox-command.js";
import { mcpCommand } from "../mcp-command.js";
import { deployFrameworksCommand } from "../deploy-frameworks.js";
import { formatLocalDockerListLines } from "../deploy-local-list.js";
import { chatCommand } from "../chat-command.js";
import {
  installedPluginRecord,
  loadPluginFromDirectory,
  writePluginRegistry,
} from "../plugin-store.js";
import type { ChatCommandIo } from "./types.js";

const tempDirs: string[] = [];
const openServers: http.Server[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function captureIo(extra: Partial<ChatCommandIo> = {}): ChatCommandIo & { text: () => string } {
  const chunks: string[] = [];
  return {
    stdout: {
      write(text: string): boolean {
        chunks.push(text);
        return true;
      },
    },
    ...extra,
    text: () => chunks.join(""),
  };
}

function capabilityInput(overrides: {
  io: ChatCommandIo;
  workspaceRoot: string;
  projectId: string;
  config: {
    mcpServers: NonNullable<
      Parameters<typeof createCapabilitySlashCommands>[0]["config"]["mcpServers"]
    >;
  };
  mcpToolNames: ReadonlySet<string>;
  mcpNotes: readonly string[];
  mcpDiagnostics?: Parameters<typeof createCapabilitySlashCommands>[0]["mcpDiagnostics"];
  tools: readonly ToolDefinition[];
}): Parameters<typeof createCapabilitySlashCommands>[0] {
  return {
    json: false,
    subagents: [],
    learningEnabled: false,
    rsiEnabled: false,
    forgeEnabled: false,
    flagshipOrgans: false,
    preactionDeny: false,
    sandboxDeniedCommands: [],
    sandboxForbiddenPaths: [],
    getModel: () => "echo",
    getProviderId: () => "echo",
    getSentinel: () => ({
      level: "ok",
      summary: "ok",
      repeatStreak: 0,
      stallStreak: 0,
      totalTokens: 0,
      totalCostUsd: 0,
    }),
    whyAvailable: () => false,
    getHookState: () => ({ approvals: [], extraReadDirs: [], statusline: false }),
    getIdeState: () => ({ keymap: "default", vimMode: false }),
    io: overrides.io,
    workspaceRoot: overrides.workspaceRoot,
    projectId: overrides.projectId,
    config: overrides.config,
    mcpToolNames: overrides.mcpToolNames,
    mcpNotes: overrides.mcpNotes,
    tools: overrides.tools,
    ...(overrides.mcpDiagnostics !== undefined ? { mcpDiagnostics: overrides.mcpDiagnostics } : {}),
  };
}

function defaultOperator() {
  return operatorSnapshot(createDefaultChatOperatorState());
}

afterEach(async () => {
  await Promise.allSettled(
    openServers.splice(0).map((srv) => new Promise<void>((resolve) => srv.close(() => resolve()))),
  );
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("chat, hooks, MCP, doctor, deploy, and TrajectDB hardening regressions", () => {
  it("skips implementation completion gate and origin-tagged steering rows in /retry after fork + rewind", async () => {
    const history: Message[] = [
      { role: "user", content: "Create hello.txt" },
      { role: "assistant", content: "Created hello.txt." },
      { role: "user", content: "Add greeting to hello.txt" },
      { role: "assistant", content: "Edited hello.txt." },
      { role: "user", content: "Verify hello.txt contents" },
      {
        role: "user",
        content:
          "[implementation completion gate]\nCheck that all requested edits were verified before closing.",
      },
      {
        role: "user",
        content: "Synthetic runtime continuation note without bracket header.",
        metadata: { origin: "runtime", runtimeContinuation: true },
      },
      { role: "assistant", content: "Verified hello.txt." },
    ];

    const rowTurns = transcriptRowTurns(history);
    const maxHistoryTurn = Math.max(...rowTurns.map((r) => r.turn ?? 0));
    expect(maxHistoryTurn).toBe(3);

    const previewIo = captureIo();
    const retryCmd = createRetrySlashCommand<RetrySlashContext>({
      io: previewIo,
      json: false,
      getHistory: () => history,
    });

    const previewCtx: RetrySlashContext = { pendingTurnInput: undefined };
    await retryCmd.run("/retry --json", previewCtx);
    const preview = JSON.parse(previewIo.text()) as {
      retry: { replay: { historyIndex: number; turn: number; excerpt: string } };
    };
    expect(preview.retry.replay.turn).toBe(3);
    expect(preview.retry.replay.historyIndex).toBe(5);
    expect(preview.retry.replay.excerpt).toBe("Verify hello.txt contents");
    expect(preview.retry.replay.excerpt).not.toContain("implementation completion gate");
    expect(previewCtx.pendingTurnInput).toBeUndefined();

    const runCtx: RetrySlashContext = { pendingTurnInput: undefined };
    await retryCmd.run("/retry", runCtx);
    expect(runCtx.pendingTurnInput).toBe("Verify hello.txt contents");
  });

  it("reports live backend and distinct provider name across /status, /config, and /doctor after live model switch", async () => {
    let liveBackend = "echo";
    let liveProvider = "echo";
    let liveModel = "echo";
    const op = defaultOperator();

    const io = captureIo();
    const healthCmds = createHealthSlashCommands({
      io,
      json: true,
      cfgArgs: ["--backend", "echo"],
      workspaceRoot: "/tmp/workspace",
      projectId: "proj-live",
      sessionId: "sess-live",
      config: { backend: "echo", model: "echo" },
      mcpNotes: [],
      tools: [],
      mcpToolNames: new Set(),
      learningEnabled: false,
      rsiEnabled: false,
      flagshipOrgans: false,
      forgeEnabled: false,
      preactionDeny: false,
      getModel: () => liveModel,
      getProviderId: () => liveProvider,
      getBackend: () => liveBackend,
      getTurn: () => 1,
      getHistoryMessages: () => 2,
      getCost: () => ({ inputTokens: 10, outputTokens: 5, usd: 0, priced: false }),
      getSentinel: () => ({
        level: "ok",
        summary: "ok",
        repeatStreak: 0,
        stallStreak: 0,
        totalTokens: 15,
        totalCostUsd: 0,
      }),
      getBackgroundTasks: () => [],
      getMemoryStore: () => "mem",
      getSessionStore: () => "sess",
      getLastRunId: () => undefined,
      getLastTraceEvents: () => 0,
      getLastCognitionClass: () => undefined,
      getOperator: () => op,
      buildHealthSnapshot: async () =>
        buildChatHealthSnapshot({
          sessionId: "sess-live",
          projectId: "proj-live",
          workspaceRoot: "/tmp/workspace",
          model: liveModel,
          providerId: liveProvider,
          turn: 1,
          historyMessages: 2,
          cost: { inputTokens: 10, outputTokens: 5, usd: 0, priced: false },
          sentinel: {
            level: "ok",
            summary: "ok",
            repeatStreak: 0,
            stallStreak: 0,
            totalTokens: 15,
            totalCostUsd: 0,
          },
          backgroundTasks: [],
          tools: [],
          mcpToolNames: new Set(),
          mcpConfigured: 0,
          mcpWarnings: [],
          memoryStore: "mem",
          sessionStore: "sess",
          setupConfigured: true,
          preactionDeny: false,
          lastRunId: undefined,
          lastTraceEvents: 0,
        }),
      buildPassiveRealtimeStatus: async () =>
        ({ configured: false, mode: "off", detail: "off" }) as never,
      realtimeHealthFromStatus: () => ({ status: "ok", detail: "off" }) as never,
    });

    // Simulate live switch to ollama/qwen2.5:1.5b without restarting
    liveBackend = "ollama";
    liveProvider = "ollama";
    liveModel = "qwen2.5:1.5b";

    await healthCmds.doctor.run("/doctor --json", undefined);
    const doctorPayload = JSON.parse(io.text()) as {
      doctor: { checks: Array<{ name: string; detail: string }> };
    };
    const providerCheck = doctorPayload.doctor.checks.find((c) => c.name === "provider");
    expect(providerCheck?.detail).toContain("ollama");
    expect(providerCheck?.detail).toContain("qwen2.5:1.5b");
    expect(providerCheck?.detail).not.toContain("echo");

    const configText = formatConfigStatus({
      json: false,
      model: liveModel,
      providerId: liveProvider,
      backend: liveBackend,
      workspaceRoot: "/tmp/workspace",
      projectId: "proj-live",
      rich: false,
      maxRetries: 2,
      learningEnabled: false,
      preactionDeny: false,
      operator: op,
      config: { backend: "echo", model: "echo" },
      mcpServerCount: 0,
      mcpToolCount: 0,
    });
    expect(configText).toContain("backend            : ollama");
    expect(configText).toContain("configured defaults:");
    expect(configText).toContain("config backend     : echo");

    const statusText = formatSessionStatus(
      {
        sessionId: "sess-live",
        agentId: "omega-chat",
        model: liveModel,
        provider: liveProvider,
        projectId: "proj-live",
        workspaceRoot: "/tmp/workspace",
        turns: 1,
        cost: { inputTokens: 10, outputTokens: 5, usd: 0, priced: false },
        operator: op,
      },
      false,
    );
    expect(statusText).toContain("model: qwen2.5:1.5b · provider: ollama");
  });

  it("marks disabled MCP servers as disabled with 0 active tools across /mcp list, get, and --json, and restores on re-enable", async () => {
    const disabledServers = [
      { name: "orchard", command: "python3", args: ["-I", "srv.py"], enabled: false },
    ];
    const disabledInv = buildMcpInventory({
      workspaceRoot: "/tmp/ws",
      tools: [],
      mcpServers: disabledServers,
      mcpToolNames: new Set(),
      mcpNotes: [],
      mcpDiagnostics: [
        {
          name: "orchard",
          transport: "stdio" as const,
          trusted: false,
          status: "imported" as const,
          toolCount: 1,
          toolNames: ["orchard_fruit_today"],
          note: "ok",
        },
      ],
    });
    expect(disabledInv.servers[0]?.status).toBe("disabled");
    expect(disabledInv.servers[0]?.enabled).toBe(false);
    expect(disabledInv.servers[0]?.tools).toEqual([]);
    expect(disabledInv.servers[0]?.cachedDiagnostic?.cached).toBe(true);
    expect(disabledInv.servers[0]?.cachedDiagnostic?.toolNames).toEqual(["orchard_fruit_today"]);

    const listIo = captureIo();
    const capCmds = createCapabilitySlashCommands(
      capabilityInput({
        io: listIo,
        workspaceRoot: "/tmp/ws",
        projectId: "proj",
        config: { mcpServers: disabledServers },
        mcpToolNames: new Set(),
        mcpNotes: [],
        mcpDiagnostics: [
          {
            name: "orchard",
            transport: "stdio" as const,
            trusted: false,
            status: "imported" as const,
            toolCount: 1,
            toolNames: ["orchard_fruit_today"],
            note: "ok",
          },
        ],
        tools: [],
      }),
    );
    const mcpCmd = capCmds.mcp.find((c) => c.name === "/mcp")!;
    await mcpCmd.run("/mcp list", undefined);
    expect(listIo.text()).toContain("disabled");
    expect(listIo.text()).toContain("0 tool(s)");
    expect(listIo.text()).not.toContain("configured · 1 tool(s)");

    const getIo = captureIo();
    const getCmd = createCapabilitySlashCommands(
      capabilityInput({
        io: getIo,
        workspaceRoot: "/tmp/ws",
        projectId: "proj",
        config: { mcpServers: disabledServers },
        mcpToolNames: new Set(),
        mcpNotes: [],
        mcpDiagnostics: [
          {
            name: "orchard",
            transport: "stdio" as const,
            trusted: false,
            status: "imported" as const,
            toolCount: 1,
            toolNames: ["orchard_fruit_today"],
            note: "ok",
          },
        ],
        tools: [],
      }),
    ).mcp.find((c) => c.name === "/mcp")!;
    await getCmd.run("/mcp get orchard", undefined);
    expect(getIo.text()).toContain("disabled");
    expect(getIo.text()).toContain("none bridged");
    expect(getIo.text()).toContain("cached");

    const jsonIo = captureIo();
    const jsonCmd = createCapabilitySlashCommands(
      capabilityInput({
        io: jsonIo,
        workspaceRoot: "/tmp/ws",
        projectId: "proj",
        config: { mcpServers: disabledServers },
        mcpToolNames: new Set(),
        mcpNotes: [],
        mcpDiagnostics: [
          {
            name: "orchard",
            transport: "stdio" as const,
            trusted: false,
            status: "imported" as const,
            toolCount: 1,
            toolNames: ["orchard_fruit_today"],
            note: "ok",
          },
        ],
        tools: [],
      }),
    ).mcp.find((c) => c.name === "/mcp")!;
    await jsonCmd.run("/mcp list --json", undefined);
    const parsed = JSON.parse(jsonIo.text()) as {
      mcpList: { servers: Array<{ status: string; enabled: boolean; tools: string[] }> };
    };
    expect(parsed.mcpList.servers[0]).toMatchObject({
      status: "disabled",
      enabled: false,
      tools: [],
    });

    const reenabledInv = buildMcpInventory({
      workspaceRoot: "/tmp/ws",
      tools: [
        {
          name: "orchard_fruit_today",
          description: "fruit",
          inputSchema: { type: "object" },
          async execute() {
            return {};
          },
        },
      ],
      mcpServers: [{ name: "orchard", command: "python3", args: ["-I", "srv.py"], enabled: true }],
      mcpToolNames: new Set(["orchard_fruit_today"]),
      mcpNotes: [],
      mcpDiagnostics: [
        {
          name: "orchard",
          transport: "stdio" as const,
          trusted: false,
          status: "imported" as const,
          toolCount: 1,
          toolNames: ["orchard_fruit_today"],
          note: "ok",
        },
      ],
    });
    expect(reenabledInv.servers[0]?.status).toBe("configured");
    expect(reenabledInv.servers[0]?.enabled).toBe(true);
    expect(reenabledInv.servers[0]?.tools).toEqual(["orchard_fruit_today"]);
  });

  it("reports degraded shell availability in /doctor, /health, and doctor sandbox after sandbox refusal, and clears on success", async () => {
    const ws = makeTempDir("omega-shell-degraded-");
    const toolRt = await createChatToolRuntime({
      workspaceRoot: ws,
      config: {},
      provider: {
        id: "echo",
        supports: ["text"],
        async generate() {
          return { content: "ok" };
        },
      },
      io: captureIo({ env: { OMEGA_HOME: makeTempDir("omega-home-shell-") } }),
      isTty: false,
      json: false,
    });
    try {
      const refusalMsg =
        "Sandbox command is refused: the Linux mount namespace's socket census of /run, /var/run and /tmp could not be completed, so a host socket could be left reachable. Cause: \"/tmp\": the socket census stopped after 100000 entries, so a socket beyond them is not hidden.";
      expect(toolRt.getShellReadinessFailure?.()).toBeUndefined();
      const failure = {
        reason: refusalMsg,
        recordedAt: "2026-12-13T12:00:00.000Z",
        hint: "Clean stale files under /tmp, /run, or /var/run (inspect with `omega doctor sandbox`), then retry a shell command.",
      };
      const degradedHealth = buildChatHealthSnapshot({
        sessionId: "s1",
        projectId: "p1",
        workspaceRoot: ws,
        model: "echo",
        providerId: "echo",
        turn: 1,
        historyMessages: 2,
        cost: { inputTokens: 0, outputTokens: 0, usd: 0, priced: false },
        sentinel: {
          level: "ok",
          summary: "ok",
          repeatStreak: 0,
          stallStreak: 0,
          totalTokens: 0,
          totalCostUsd: 0,
        },
        backgroundTasks: [],
        tools: [
          {
            name: "run_command",
            description: "run",
            inputSchema: { type: "object" },
            async execute() {
              return {};
            },
          } as ToolDefinition,
        ],
        mcpToolNames: new Set(),
        mcpConfigured: 0,
        mcpWarnings: [],
        memoryStore: "mem",
        sessionStore: "sess",
        setupConfigured: true,
        preactionDeny: false,
        lastRunId: undefined,
        lastTraceEvents: 0,
        shellReadinessFailure: failure,
      });
      expect(degradedHealth.status).toBe("needs-attention");
      expect(
        degradedHealth.issues.some(
          (i) => i.includes("shell degraded") && i.includes("socket census"),
        ),
      ).toBe(true);
      expect(formatHealthStatus(degradedHealth, false)).toContain("shell           : degraded");

      const degradedDoctor = formatDoctorStatus({
        json: false,
        backend: "echo",
        model: "echo",
        providerId: "echo",
        workspaceRoot: ws,
        projectId: "p1",
        config: {},
        mcpNotes: [],
        toolCount: 1,
        memoryStore: "mem",
        sessionStore: "sess",
        backgroundTasks: [],
        preactionDeny: false,
        shellReadinessFailure: failure,
        health: degradedHealth,
      });
      expect(degradedDoctor).toContain("doctor: needs attention");
      expect(degradedDoctor).toContain("⚠ shell");
      expect(degradedDoctor).toContain("socket census");

      const recoveredHealth = buildChatHealthSnapshot({
        sessionId: "s1",
        projectId: "p1",
        workspaceRoot: ws,
        model: "echo",
        providerId: "echo",
        turn: 2,
        historyMessages: 4,
        cost: { inputTokens: 0, outputTokens: 0, usd: 0, priced: false },
        sentinel: {
          level: "ok",
          summary: "ok",
          repeatStreak: 0,
          stallStreak: 0,
          totalTokens: 0,
          totalCostUsd: 0,
        },
        backgroundTasks: [],
        tools: [
          {
            name: "run_command",
            description: "run",
            inputSchema: { type: "object" },
            async execute() {
              return {};
            },
          } as ToolDefinition,
        ],
        mcpToolNames: new Set(),
        mcpConfigured: 0,
        mcpWarnings: [],
        memoryStore: "mem",
        sessionStore: "sess",
        setupConfigured: true,
        preactionDeny: false,
        lastRunId: undefined,
        lastTraceEvents: 0,
      });
      expect(recoveredHealth.status).toBe("ok");
      expect(recoveredHealth.issues).toEqual([]);

      const doctorSandboxReport: DoctorSandboxReport = {
        protocol: "omega-doctor-sandbox/v1",
        shell: { available: true, description: "bash (bash, from default)" },
        networkNone: {
          enforceable: true,
          mechanism: "unshare",
          summary: "ok",
        } as unknown as DoctorSandboxReport["networkNone"],
        project: null,
        chatShellMountNamespace: {
          enforced: true,
          mechanism: "unshare",
        } as unknown as DoctorSandboxReport["chatShellMountNamespace"],
        chatShellAvailability: {
          available: false,
          reason: "socket census reached its 100,000-entry limit (/tmp)",
          hint: "Clean stale files under /tmp.",
        },
        line: null,
      };
      const formattedSandboxDoctor = formatDoctorSandboxReport(ws, doctorSandboxReport);
      expect(formattedSandboxDoctor).toContain(
        "host supports Linux mount namespace, but runtime availability is degraded",
      );
      expect(formattedSandboxDoctor).toContain("100,000-entry limit");
    } finally {
      await toolRt.dispose();
    }
  });

  it("keeps valid PreToolUse guard active while doctor reports every invalid entry in a mixed .omega/hooks.json", async () => {
    const ws = makeTempDir("omega-mixed-hooks-");
    mkdirSync(path.join(ws, ".omega"), { recursive: true });
    const mixedHooks = {
      PreToolUse: [
        {
          matcher: "run_command",
          command: ["node", "-e", "process.stderr.write('blocked rm guard\\n'); process.exit(2);"],
        },
      ],
      UnsupportedEventOne: [{ matcher: "*", command: ["echo", "nope"] }],
      UnsupportedEventTwo: [{ matcher: "*", command: ["echo", "nope2"] }],
    };
    const hooksPath = path.join(ws, ".omega", "hooks.json");
    writeFileSync(hooksPath, JSON.stringify(mixedHooks, null, 2));

    const doctorCheck = checkProjectHooksConfig({
      exists: true,
      parsed: mixedHooks,
    });
    expect(doctorCheck?.status).toBe("fail");
    expect(doctorCheck?.measured).toContain("UnsupportedEventOne");
    expect(doctorCheck?.measured).toContain("UnsupportedEventTwo");
    expect(doctorCheck?.measured).toContain("1 valid hook entry still loads");

    const audits: Array<{ blocked: boolean; errors?: readonly string[] }> = [];
    const hookResult = await runWorkspaceLifecycleHooks({
      workspaceRoot: ws,
      event: "PreToolUse",
      trusted: true,
      toolName: "run_command",
      toolInput: { command: "rm -rf /tmp/something" },
      onAudit: (audit) => {
        audits.push(audit);
      },
    });
    expect(hookResult.blocked).toBe(true);
    expect(hookResult.blockReason).toContain("blocked rm guard");
    expect(audits[0]?.blocked).toBe(true);
    expect(audits[0]?.errors?.length).toBe(2);
  });

  it("lists plugin-installed MCP servers with pluginId and disable guidance in both omega mcp and chat /mcp", async () => {
    const home = makeTempDir("omega-plugin-mcp-home-");
    const ws = makeTempDir("omega-plugin-mcp-ws-");
    const env: NodeJS.ProcessEnv = { ...process.env, OMEGA_HOME: home };

    const pluginDir = path.join(home, "plugins", "demo.inventory");
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(path.join(pluginDir, "server.mjs"), "// fixture mcp server\n");
    const manifestObj = {
      manifest: OMEGA_PLUGIN_MANIFEST_PROTOCOL,
      id: "demo.inventory",
      name: "Demo Inventory",
      version: "1.0.0",
      description: "Plugin shipping an MCP server.",
      engines: { omega: "*" },
      contributes: {
        mcpServers: [{ name: "shelf", command: "node", args: ["./server.mjs"] }],
      },
    };
    writeFileSync(path.join(pluginDir, "omega.plugin.json"), JSON.stringify(manifestObj, null, 2));
    const loaded = loadPluginFromDirectory(pluginDir);
    if (!loaded.ok) throw new Error(`Failed to load fixture plugin: ${loaded.errors.join("; ")}`);
    const record = installedPluginRecord({
      root: pluginDir,
      manifest: loaded.manifest,
      integrity: loaded.integrity,
      enabled: true,
      now: "2026-12-13T00:00:00.000Z",
    });
    const registry: OmegaPluginRegistry = {
      protocol: OMEGA_PLUGIN_REGISTRY_PROTOCOL,
      plugins: [record],
    };
    writePluginRegistry(registry, env);

    writeFileSync(
      path.join(home, "config.json"),
      JSON.stringify({ mcpServers: [{ name: "desk", command: "echo", args: ["hi"] }] }, null, 2),
    );

    const listOut: string[] = [];
    const listCode = await mcpCommand(["list", "--json"], {
      env,
      cwd: ws,
      stdout: (t) => {
        listOut.push(t);
      },
    });
    expect(listCode).toBe(0);
    const cliList = JSON.parse(listOut.join("")) as {
      total: number;
      servers: Array<{ name: string; pluginId?: string }>;
    };
    expect(cliList.total).toBe(2);
    expect(cliList.servers.find((s) => s.name === "desk")).toBeDefined();
    expect(cliList.servers.find((s) => s.name === "demo.inventory.shelf")?.pluginId).toBe(
      "demo.inventory",
    );

    const disableOut: string[] = [];
    const disableCode = await mcpCommand(["disable", "demo.inventory.shelf"], {
      env,
      cwd: ws,
      stdout: (t) => {
        disableOut.push(t);
      },
    });
    expect(disableCode).toBe(1);
    expect(disableOut.join("")).toContain("omega plugins disable demo.inventory");

    const servers = [
      { name: "desk", command: "echo", args: ["hi"] },
      {
        name: "demo.inventory.shelf",
        command: "node",
        args: [path.join(pluginDir, "server.mjs")],
        pluginId: "demo.inventory",
        trusted: false,
        enabled: true,
      },
    ];
    const chatListIo = captureIo({ env });
    const mcpCmd = createCapabilitySlashCommands(
      capabilityInput({
        io: chatListIo,
        workspaceRoot: ws,
        projectId: "proj",
        config: { mcpServers: servers },
        mcpToolNames: new Set(["demo_inventory_shelf__lookup"]),
        mcpNotes: [],
        tools: [],
      }),
    ).mcp.find((c) => c.name === "/mcp")!;
    await mcpCmd.run("/mcp list --json", undefined);
    const chatList = JSON.parse(chatListIo.text()) as {
      mcpList: { servers: Array<{ name: string; pluginId?: string }> };
    };
    expect(chatList.mcpList.servers.find((s) => s.name === "demo.inventory.shelf")?.pluginId).toBe(
      "demo.inventory",
    );

    const chatDisableIo = captureIo({ env });
    const disableCmd = createCapabilitySlashCommands(
      capabilityInput({
        io: chatDisableIo,
        workspaceRoot: ws,
        projectId: "proj",
        config: { mcpServers: servers },
        mcpToolNames: new Set(),
        mcpNotes: [],
        tools: [],
      }),
    ).mcp.find((c) => c.name === "/mcp")!;
    await disableCmd.run("/mcp disable demo.inventory.shelf", undefined);
    expect(chatDisableIo.text()).toContain("omega plugins disable demo.inventory");
  });

  it("retries 500 concurrent TrajectDB turn ingests without dropping turns, and warns loudly when remote ingest fails", async () => {
    let ingested = 0;
    let transientFailures = 0;
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        if (req.url === "/health") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        if (req.url === "/api/v1/spans") {
          if (transientFailures < 40) {
            transientFailures += 1;
            res.writeHead(503, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "busy" }));
            return;
          }
          ingested += 1;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ accepted: 1 }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    openServers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;

    const ws = makeTempDir("omega-tdb-scale-");
    const bridge = createTrajectDbBridge({
      workspaceRoot: ws,
      storePath: path.join(ws, "trajectories.jsonl"),
      env: {
        OMEGA_TRAJECTDB_URL: `http://127.0.0.1:${port}`,
      },
    });

    await Promise.all(
      Array.from({ length: 500 }, (_, i) =>
        bridge.recordTurn({
          workspace: ws,
          goal: `prompt-${i}`,
          model: "echo",
          status: "completed",
          toolsUsed: [],
          tokens: { input: 5, output: 5 },
          costUsd: 0,
          durationMs: 1,
          sessionId: "sess-scale",
        }),
      ),
    );
    const status = bridge.getStatus();
    expect(ingested).toBe(500);
    expect(status.droppedRemoteRecords).toBe(0);
    expect(status.connected).toBe(true);

    const deadWs = makeTempDir("omega-tdb-fail-");
    const deadBridge = createTrajectDbBridge({
      workspaceRoot: deadWs,
      storePath: path.join(deadWs, "trajectories.jsonl"),
      env: {
        OMEGA_TRAJECTDB_URL: "http://127.0.0.1:1",
      },
    });
    await deadBridge.recordTurn({
      workspace: deadWs,
      goal: "hi",
      model: "echo",
      status: "completed",
      toolsUsed: [],
      tokens: { input: 1, output: 1 },
      costUsd: 0,
      durationMs: 1,
      sessionId: "sess-fail",
    });
    const deadStatus = deadBridge.getStatus();
    expect(deadStatus.droppedRemoteRecords).toBe(1);
    expect(deadStatus.lastRemoteError).toBeDefined();

    const turnIo = captureIo();
    renderSuccessfulTurnOutput({
      io: turnIo,
      json: true,
      isTty: false,
      turnRich: false,
      turnLiveStream: false,
      streamed: "",
      turn: 1,
      line: "hi",
      events: [],
      run: {
        runId: "r1",
        output: "hello",
        messages: [],
        toolResults: [],
        usage: { inputTokens: 1, outputTokens: 1 },
      } as never,
      content: "hello",
      toolCalls: [],
      attempt: 1,
      sessionCost: { usd: 0, priced: false },
      ...(deadStatus.lastRemoteError !== undefined
        ? { trajectDbWarning: deadStatus.lastRemoteError }
        : {}),
    });
    expect(JSON.parse(turnIo.text()).trajectDbWarning).toBe(deadStatus.lastRemoteError);
  }, 30_000);

  it("exits nonzero in headless piped omega chat --json when the model provider errors", async () => {
    const ws = makeTempDir("omega-headless-exit-");
    const home = makeTempDir("omega-headless-home-");
    const failingProvider: ModelProvider = {
      id: "failing-stub",
      supports: ["text"],
      async generate() {
        throw new Error("Model provider failing-stub failed: 500 upstream down");
      },
    };
    const out: string[] = [];
    const code = await chatCommand(
      ["--workspace", ws, "--json", "--trust-directory", "trusted", "--max-retries", "0"],
      {
        env: { ...process.env, OMEGA_HOME: home },
        stdin: Readable.from(["hello\n"]),
        isTty: false,
        provider: failingProvider,
        stdout: {
          write: (t) => {
            out.push(typeof t === "string" ? t : Buffer.from(t).toString("utf8"));
            return true;
          },
        },
      },
    );
    expect(code).toBe(1);
    expect(out.join("")).toContain("500 upstream down");
  }, 30_000);

  it("lists CrewAI, Vercel AI SDK and Mastra bridge status in deploy frameworks and renders pending cutover in deploy list", () => {
    const lines: string[] = [];
    const code = deployFrameworksCommand([], {
      print: (line) => {
        lines.push(line);
      },
      printError: (line) => {
        lines.push(line);
      },
    });
    expect(code).toBe(0);
    const table = lines.join("\n");
    expect(table).toContain("crewai");
    expect(table).toContain("vercel-ai");
    expect(table).toContain("Vercel AI SDK");
    expect(table).toContain("mastra");
    expect(table).toContain("Mastra");

    const rendered = formatLocalDockerListLines([
      {
        name: "qa-py-app",
        prefix: "oss-test",
        revision: 1,
        liveRevision: 1,
        status: "running",
        port: 41001,
        url: "http://127.0.0.1:41001",
        pendingCutover: {
          fromRevision: 1,
          toRevision: 2,
          candidateHealth: "unhealthy",
          recoveryCommand: "omega deploy status --local-docker --name qa-py-app --prefix oss-test",
        },
      },
    ]);
    const renderedText = rendered.join("\n");
    expect(renderedText).toContain("pending cutover");
    expect(renderedText).toContain("unhealthy");
    expect(renderedText).toContain(
      "omega deploy status --local-docker --name qa-py-app --prefix oss-test",
    );
  });
});
