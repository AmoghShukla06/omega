import { describe, expect, it } from "vitest";
import { createSocietyLaneTree, createSocietyLaneTreeHooks } from "./society-lane-tree.js";
import {
  buildMcpInventory,
  formatAgentsStatus,
  formatDebugStatus,
  formatFrameworkStatus,
  formatPermissionsStatus,
  formatProcessStatus,
  formatSessionStatus,
  formatUsageStatus,
  formatCapabilityInventory,
  formatMcpInventory,
  formatMcpReviewSurface,
  formatIntegrationStatus,
  formatHooksStatus,
  formatSkillsStatus,
  type ChatStatusBackgroundTask
} from "./status-formatters.js";
import type { ChatOperatorSnapshot, ChatPermissionMode } from "./operator-state.js";
import { buildWorkflowCockpitSummary } from "./workflow-cockpit-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";
import {
  CHAT_M1_ROUTE_BRIDGE_INSPECTION_COMMANDS,
  CHAT_M1_TEAM_SOCIETY_COMMAND_ONLY_INSPECTION_COMMANDS
} from "./m1-acceptance-verification.js";

const cancelledTask: ChatStatusBackgroundTask = {
  id: "bg-1",
  target: "coder",
  task: "inspect release proof",
  status: "cancelled",
  startedAt: "2026-06-21T00:00:00.000Z",
  completedAt: "2026-06-21T00:01:00.000Z",
  carriedTurns: 0,
  error: "cancelled by operator"
};

const sentinel = {
  level: "ok" as const,
  repeatStreak: 0,
  stallStreak: 0,
  totalTokens: 0,
  totalCostUsd: 0,
  summary: "healthy"
};

function workflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "frontier implementation",
      signalCount: 3,
      signals: ["frontier", "tools", "society"],
      suggestedTool: "run_task_tree"
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status-1",
        ok: false,
        fullCapabilityVisible: true,
        taskTreeCoreReady: true,
        statusOrgansReady: false,
        threeLaneToolsReady: true,
        missingStatusOrgans: ["workflow_status"],
        nextActions: ["Re-run /route last --json before claiming the organism is ready."]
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

describe("chat status formatters", () => {
  const m1ComponentIds = [
    "setup-onboarding",
    "command-orientation",
    "context-workflow",
    "tools-mcp-apps",
    "memory-learning",
    "realtime-notifications",
    "society-team",
    "safety-health",
    "session-handoff"
  ] as const;

  it("includes the terminal operator loop in session status receipts", () => {
    const baseStatus = {
      sessionId: "status-loop-1",
      agentId: "omega-chat",
      model: "fixture-model",
      provider: "fixture-provider",
      projectId: "project",
      workspaceRoot: "/workspace",
      turns: 2,
      cost: { inputTokens: 10, outputTokens: 5, usd: 0, priced: false },
      operator: {
        rawMode: false,
        verboseMode: false,
        fastMode: false,
        effort: "medium" as const,
        personality: "default",
        goal: undefined,
        title: undefined,
        theme: "auto" as const,
        statusline: true,
        keymap: "default" as const,
        vimMode: false,
        activeAgent: undefined,
        sideNotes: [],
        feedbackCount: 0,
        approvedCommands: [],
        extraReadDirs: [],
        archivedAt: undefined
      }
    };

    const parsed = JSON.parse(formatSessionStatus(baseStatus, true)) as {
      status: {
        operatorLoop: {
          protocol: string;
          nowCommand: string;
          activityCommand: string;
          activityAliases: string[];
          terminalSetupCommand: string;
          homeCommand: string;
          interruptCommands: string[];
          queuePolicy: {
            summary: string;
            commandOnlySlashDrainsAfterTurn: boolean;
            promptTextQueuesAfterTurn: boolean;
            modelTurnSlashQueuesAfterTurn: boolean;
            unknownSlashQueuesAfterTurn: boolean;
          };
          stopCancel: { summary: string; commands: string[]; queuesCommand: boolean };
          recovery: { afterFailure: string; afterInterrupt: string; commands: string[] };
          stateGuide: Array<{ state: string; lifecycle: string; indicatorState: string; terminal: string; userHint: string; commands: readonly string[] }>;
          safety: Record<string, boolean>;
        };
        liveTerminalUx: {
          protocol: string;
          sourceCommand: string;
          priorityStage: string;
          loadingStates: string[];
          queuePolicy: Record<string, string>;
          stopCommands: string[];
          failureRecoveryCommands: string[];
          safety: Record<string, boolean>;
        };
      };
    };

    expect(parsed.status.operatorLoop).toMatchObject({
      protocol: "omega-chat-status-operator-loop/v0",
      nowCommand: "/now --json",
      activityCommand: "/activity --json",
      activityAliases: ["/loading", "/working"],
      terminalSetupCommand: "/terminal-setup --json",
      homeCommand: "/home",
      interruptCommands: ["/stop", "/cancel"],
      queuePolicy: {
        summary: "during an active turn, command-only slash input drains after the turn; text/model slash/unknown slash input queues as the next turn",
        commandOnlySlashDrainsAfterTurn: true,
        promptTextQueuesAfterTurn: true,
        modelTurnSlashQueuesAfterTurn: true,
        unknownSlashQueuesAfterTurn: true
      },
      stopCancel: {
        summary: "/stop and /cancel abort the active turn and are not queued",
        commands: ["/stop", "/cancel"],
        queuesCommand: false
      },
      recovery: {
        afterFailure: "use /retry to queue the latest request again, or /retry --json to preview before retrying",
        afterInterrupt: "after Ctrl-C, /stop, or /cancel, revise the next prompt or inspect history; no stopped command is replayed",
        commands: ["/retry", "/retry --json", "/history --json", "/last", "/rewind 1 --json", "/status --json", "/activity --json", "/now --json"]
      },
      stateGuide: [
        expect.objectContaining({ state: "waiting", lifecycle: "active", indicatorState: "queued" }),
        expect.objectContaining({ state: "thinking", lifecycle: "active", indicatorState: "running" }),
        expect.objectContaining({ state: "streaming", lifecycle: "active", indicatorState: "streaming" }),
        expect.objectContaining({ state: "tool", lifecycle: "active", indicatorState: "running", userHint: expect.stringContaining("no background server job") }),
        expect.objectContaining({ state: "retrying", lifecycle: "active", indicatorState: "retrying" }),
        expect.objectContaining({ state: "failed", lifecycle: "settled", indicatorState: "blocked", commands: expect.arrayContaining(["/retry", "/activity --json"]) }),
        expect.objectContaining({ state: "interrupted", lifecycle: "settled", indicatorState: "blocked", commands: expect.arrayContaining(["/retry", "/rewind 1 --json"]) })
      ],
      safety: {
        receiptOnly: true,
        commandOnly: true,
        runsCommands: false,
        runsShell: false,
        writes: false,
        liveNetwork: false,
        readsSecrets: false,
        modelTurn: false
      }
    });
    expect(parsed.status.liveTerminalUx).toMatchObject({
      protocol: "omega-chat-live-terminal-ux/v0",
      sourceCommand: "/status --json",
      priorityStage: "chat-ux",
      loadingStates: ["waiting", "thinking", "tool", "composing", "retrying", "blocked"],
      queuePolicy: expect.objectContaining({
        commandOnlySlash: "drain-after-active-turn",
        promptText: "queue-next-turn",
        stopCancel: "abort-active-turn"
      }),
      stopCommands: ["/stop", "/cancel"],
      failureRecoveryCommands: expect.arrayContaining(["/retry --json", "/status --json", "/activity --json", "/now --json"]),
      safety: expect.objectContaining({ commandOnly: true, runsCommands: false, liveNetwork: false, modelTurn: false })
    });
    expect("messagingHandoff" in parsed.status).toBe(false);

    const human = formatSessionStatus(baseStatus, false);
    expect(human).toContain("operator loop: /now --json · /activity --json (/loading, /working)");
    expect(human).toContain("stop /stop | /cancel");
    expect(human).toContain("queues command-only slash after turn");
    expect(human).toContain("live ux: loading waiting -> thinking -> tool -> composing -> retrying -> blocked");
    expect(human).toContain("states: waiting=queued | thinking=running | streaming=streaming | tool=running | retrying=retrying | failed=settled | interrupted=settled");
    expect(human).toContain("recovery: /retry | /retry --json | /history --json | /last | /rewind 1 --json | /status --json | /activity --json | /now --json");
    expect(human).not.toContain("/connect messaging");
    expect(human).not.toContain("handoff:");
  });

  it("shows the lead versus side request ledger in text and JSON usage", () => {
    const usage = {
      protocol: "omega-chat-usage/v1" as const,
      lead: { requests: 2, inputTokens: 100, outputTokens: 20 },
      side: {
        lanes: { requests: 1, inputTokens: 30, outputTokens: 4 },
        compaction: { requests: 1, inputTokens: 40, outputTokens: 5 },
        recovery: { requests: 0, inputTokens: 0, outputTokens: 0 },
        failover: { requests: 0, inputTokens: 0, outputTokens: 0 },
        society: { requests: 0, inputTokens: 0, outputTokens: 0 },
        other: { requests: 0, inputTokens: 0, outputTokens: 0 }
      }
    };
    const input = { turn: 2, historyMessages: 4, cost: { inputTokens: 170, outputTokens: 29, usd: 0, priced: false, usage }, sentinel, backgroundTasks: [] };
    expect(formatUsageStatus({ ...input, json: false })).toContain("model calls       : lead 2 (100 in · 20 out) · side 2 (70 in · 9 out; lanes 1, compaction 1)");
    expect(JSON.parse(formatUsageStatus({ ...input, json: true })).usage.calls).toEqual(usage);
  });

  it("reports cancelled background lanes in usage and agent surfaces", () => {
    const usage = formatUsageStatus({
      json: false,
      turn: 1,
      historyMessages: 2,
      cost: { inputTokens: 10, outputTokens: 5, usd: 0, priced: false },
      sentinel,
      backgroundTasks: [cancelledTask]
    });
    expect(usage).toContain("1 cancelled");

    const providerUsage = formatUsageStatus({
      json: false,
      turn: 1,
      historyMessages: 2,
      cost: { inputTokens: 10, outputTokens: 5, usd: 0, priced: false },
      sentinel,
      backgroundTasks: [],
      providerUsage: {
        limitRequests: 100,
        remainingRequests: 7,
        limitTokens: 10000,
        remainingTokens: 250,
        resetAtMs: Date.parse("2026-10-08T10:02:00Z")
      }
    });
    expect(providerUsage).toContain("provider allowance");
    expect(providerUsage).toContain("7 of 100 requests");
    expect(providerUsage).toContain("250 of 10000 tokens");
    const providerJson = JSON.parse(formatUsageStatus({
      json: true,
      turn: 1,
      historyMessages: 2,
      cost: { inputTokens: 10, outputTokens: 5, usd: 0, priced: false },
      sentinel,
      backgroundTasks: [],
      providerUsage: { remainingRequests: 7, resetAtMs: Date.parse("2026-10-08T10:02:00Z") }
    })) as { usage: { providerUsage: { remainingRequests: number } } };
    expect(providerJson.usage.providerUsage.remainingRequests).toBe(7);

    const agentsHuman = formatAgentsStatus({
      json: false,
      mainAgentId: "omega-chat",
      model: "echo",
      delegateToolEnabled: true,
      manualSubagents: [{ id: "coder", name: "Coder", scope: "all" }],
      backgroundTasks: [cancelledTask]
    });
    expect(agentsHuman).toContain("/cancel-task <id>");
    expect(agentsHuman).toContain("1 cancelled");

    const agentsJson = JSON.parse(formatAgentsStatus({
      json: true,
      mainAgentId: "omega-chat",
      model: "echo",
      delegateToolEnabled: true,
      manualSubagents: [{ id: "coder", name: "Coder", scope: "all" }],
      backgroundTasks: [cancelledTask]
    })) as { agents: { background: { total: number; cancelled: number } } };
    expect(agentsJson.agents.background).toMatchObject({ total: 1, cancelled: 1 });

    const processJson = JSON.parse(formatProcessStatus({
      json: true,
      turn: 1,
      backgroundTasks: [cancelledTask]
    })) as { ps: { backgroundCounts: { total: number; cancelled: number }; commands: { cancel: string } } };
    expect(processJson.ps.backgroundCounts).toMatchObject({ total: 1, cancelled: 1 });
    expect(processJson.ps.commands.cancel).toBe("/cancel-task <id>");
  });

  it("includes cancel-task in framework society/team workflow guidance", () => {
    const workflow = buildWorkflowCockpitSummary(workflowReceipt());
    const frameworkJson = JSON.parse(formatFrameworkStatus({
      json: true,
      workspaceRoot: "/work/project",
      projectId: "cli",
      sessionId: "chat-1",
      model: "echo",
      providerId: "echo",
      learningEnabled: true,
      rsiEnabled: false,
      flagshipOrgans: true,
      forgeEnabled: false,
      preactionDeny: true,
      toolCount: 1,
      mcpToolCount: 0,
      memoryStore: ".omega/chat-memory.json",
      sessionStore: ".omega/chat-sessions.json",
      backgroundTasks: [cancelledTask],
      sentinel,
      lastRunId: undefined,
      lastTraceEvents: 0,
      setupConfigured: true,
      workflow,
      mcpConfigured: 0
    })) as {
      framework: {
        workflow: {
          summary: string;
          blocker?: string;
          inspect: string;
          control: string;
          last: { available: boolean; summary: readonly string[] };
        };
        surfaceAudit: {
          status: string;
          wiringStatus: string;
          sessionStatus: string;
          wiring: { wired: number; missing: number; total: number; allWired: boolean };
          sessionReadiness: { ready: number; available: number; needsAction: number; blockers: string[] };
          bridgeCoverage: { status: string; expected: number; present: number; missing: number; expectedCommands: string[]; missingCommands: string[] };
          groups: Array<{ id: string; inspectionCommands: string[]; workflowCommands: string[] }>;
        };
        release: {
          protocol: string;
          ownerRoute: string;
          sourceCommand: string;
          versionIdentity: {
            releaseVersion: string;
            packageVersionsSynced: boolean;
            packageVersionMarker: string;
          };
          coverage: {
            total: number;
            versioned: number;
            missingDefinitions: number;
            missingRouteGroups: number;
          };
          missingDefinitions: string[];
          missingRouteGroups: string[];
          localWiringAudit: {
            backendBoundaries: Array<{
              id: string;
              status: string;
              defaultSurface: string;
              commands: string[];
              localFallback: string[];
              reason: string;
            }>;
          };
          components: Array<{
            id: string;
            releaseVersionId: string;
            componentVersionId: string;
            versionIdentity: { releaseVersion: string };
            ownerRoute: string;
            safety: { deterministic: boolean; runsCommands: boolean };
            summary: string;
          }>;
          safety: { deterministic: boolean; runsCommands: boolean };
        };
      };
    };

    expect(frameworkJson.framework.workflow).toMatchObject({
      summary: "needs setup: next action Re-run /route last --json before claiming the organism is ready.",
      blocker: "needs setup: next action Re-run /route last --json before claiming the organism is ready.",
      inspect: "/route last --json",
      control: "/route elastic|auto|direct|organism|society",
      last: { available: true }
    });
    expect(frameworkJson.framework.workflow.last.summary).toEqual(expect.arrayContaining([
      "organism-status: called yes; ok no; full capability yes; status organs no; three lanes yes; missing workflow_status; next action Re-run /route last --json before claiming the organism is ready.",
      "lanes: background 2; society 1; direct 1; nodes 4; full mix yes"
    ]));
    expect(frameworkJson.framework.surfaceAudit.groups.map((group) => group.id)).toEqual([...m1ComponentIds]);
    expect(frameworkJson.framework.surfaceAudit).toMatchObject({
      status: "wired",
      wiringStatus: "wired",
      sessionStatus: "ready",
      wiring: {
        wired: 9,
        missing: 0,
        total: 9,
        allWired: true
      },
      sessionReadiness: {
        ready: 8,
        available: 1,
        needsAction: 0,
        blockers: []
      },
      bridgeCoverage: {
        status: "complete",
        expected: CHAT_M1_ROUTE_BRIDGE_INSPECTION_COMMANDS.length,
        present: CHAT_M1_ROUTE_BRIDGE_INSPECTION_COMMANDS.length,
        missing: 0,
        expectedCommands: [...CHAT_M1_ROUTE_BRIDGE_INSPECTION_COMMANDS],
        missingCommands: []
      }
    });
    expect(frameworkJson.framework.release).toMatchObject({
      protocol: "omega-chat-m1-component-release-manifest/v0",
      ownerRoute: "/components --json",
      sourceCommand: "/framework --json",
      versionIdentity: {
        releaseVersion: "0.1.0",
        packageVersionsSynced: false,
        packageVersionMarker: "0.0.1"
      },
      coverage: {
        total: 9,
        versioned: 9,
        missingDefinitions: 0,
        missingRouteGroups: 0
      },
      missingDefinitions: [],
      missingRouteGroups: [],
      safety: {
        deterministic: true,
        runsCommands: false
      }
    });
    expect(frameworkJson.framework.release.localWiringAudit.backendBoundaries.find((boundary) => boundary.id === "messaging-app-delivery")).toMatchObject({
      status: "receipt-only",
      defaultSurface: "hidden",
      commands: [],
      localFallback: ["/copy-context --json", "/handoff --json", "/channels --json", "/notifications --json"],
      reason: expect.stringContaining("backend routing")
    });
    expect(frameworkJson.framework.release.localWiringAudit.backendBoundaries.find((boundary) => boundary.id === "cloud-backend-orchestration")).toMatchObject({
      status: "not-available",
      defaultSurface: "hidden",
      commands: []
    });
    expect(frameworkJson.framework.release.components.map((component) => component.id)).toEqual([...m1ComponentIds]);
    expect(frameworkJson.framework.release.components.every((component) => {
      return component.releaseVersionId === "m1-r0"
        && component.componentVersionId === `omega-chat.${component.id}@m1-r0`
        && component.versionIdentity.releaseVersion === "0.1.0"
        && component.ownerRoute === "/components --json"
        && component.safety.deterministic === true
        && component.safety.runsCommands === false;
    })).toBe(true);

    const team = frameworkJson.framework.surfaceAudit.groups.find((group) => group.id === "society-team");
    expect(team?.inspectionCommands).toEqual(expect.arrayContaining([...CHAT_M1_TEAM_SOCIETY_COMMAND_ONLY_INSPECTION_COMMANDS]));
    expect(team?.workflowCommands).toEqual(expect.arrayContaining(["/cancel-task <id>", "/merge-task <id>"]));
    expect(frameworkJson.framework.surfaceAudit.groups.find((group) => group.id === "context-workflow")?.inspectionCommands).toEqual(expect.arrayContaining(["/context next --json", "/handoff --json", "/pr-comments --json"]));
    expect(frameworkJson.framework.surfaceAudit.groups.find((group) => group.id === "memory-learning")?.inspectionCommands).toEqual(expect.arrayContaining(["/memory search chat --json", "/memory conflicts --json", "/memory conflict policy --json"]));
    expect(frameworkJson.framework.surfaceAudit.groups.find((group) => group.id === "realtime-notifications")?.inspectionCommands).toEqual(expect.arrayContaining(["/realtime --json", "/realtime list --json", "/framework --json"]));
    expect(frameworkJson.framework.surfaceAudit.groups.find((group) => group.id === "safety-health")?.inspectionCommands).toEqual(expect.arrayContaining(["/permissions queue --json", "/permissions grants --json"]));
    expect(frameworkJson.framework.release.components.find((component) => component.id === "society-team")).toMatchObject({
      componentVersionId: "omega-chat.society-team@m1-r0",
      status: "ready"
    });

    const frameworkHuman = formatFrameworkStatus({
      json: false,
      workspaceRoot: "/work/project",
      projectId: "cli",
      sessionId: "chat-1",
      model: "echo",
      providerId: "echo",
      learningEnabled: true,
      rsiEnabled: false,
      flagshipOrgans: true,
      forgeEnabled: false,
      preactionDeny: true,
      toolCount: 1,
      mcpToolCount: 0,
      memoryStore: ".omega/chat-memory.json",
      sessionStore: ".omega/chat-sessions.json",
      backgroundTasks: [cancelledTask],
      sentinel,
      lastRunId: undefined,
      lastTraceEvents: 0,
      setupConfigured: true,
      workflow,
      mcpConfigured: 0
    });
    expect(frameworkHuman).toContain("1 cancelled");
    expect(frameworkHuman).toContain("surface wiring : wired (9/9 wired, 0 missing) · session ready");
    expect(frameworkHuman).toContain("workflow       : needs setup: next action Re-run /route last --json before claiming the organism is ready. | inspect=/route last --json | control=/route elastic|auto|direct|organism|society");
    expect(frameworkHuman).toContain("notification delivery is receipt-only in chat");
    expect(frameworkHuman).not.toContain("notifications via `omega permissions watch --notify`");
  });

  it("separates framework surface wiring from setup-local readiness", () => {
    const frameworkJson = JSON.parse(formatFrameworkStatus({
      json: true,
      workspaceRoot: "/work/project",
      projectId: "cli",
      sessionId: "chat-setup-missing",
      model: "echo",
      providerId: "echo",
      learningEnabled: true,
      rsiEnabled: false,
      flagshipOrgans: true,
      forgeEnabled: false,
      preactionDeny: false,
      toolCount: 1,
      mcpToolCount: 0,
      memoryStore: ".omega/chat-memory.json",
      sessionStore: ".omega/chat-sessions.json",
      backgroundTasks: [],
      sentinel,
      lastRunId: undefined,
      lastTraceEvents: 0,
      setupConfigured: false,
      mcpConfigured: 0
    })) as {
      framework: {
        surfaceAudit: {
          status: string;
          wiringStatus: string;
          sessionStatus: string;
          coverage: { wired: number; total: number; ready: number; available: number; needsAction: number };
          wiring: { wired: number; missing: number; total: number; allWired: boolean };
          sessionReadiness: { ready: number; available: number; needsAction: number; blockers: string[] };
          bridgeCoverage: { status: string; expected: number; present: number; missing: number; missingCommands: string[] };
        };
      };
    };

    expect(frameworkJson.framework.surfaceAudit).toMatchObject({
      status: "needs-action",
      wiringStatus: "wired",
      sessionStatus: "needs-action",
      coverage: {
        wired: 9,
        total: 9,
        ready: 7,
        available: 1,
        needsAction: 1
      },
      wiring: {
        wired: 9,
        missing: 0,
        total: 9,
        allWired: true
      },
      sessionReadiness: {
        ready: 7,
        available: 1,
        needsAction: 1,
        blockers: ["setup-onboarding"]
      },
      bridgeCoverage: {
        status: "complete",
        expected: CHAT_M1_ROUTE_BRIDGE_INSPECTION_COMMANDS.length,
        present: CHAT_M1_ROUTE_BRIDGE_INSPECTION_COMMANDS.length,
        missing: 0,
        missingCommands: []
      }
    });
  });
});

describe("themed capability inventories — single visual language (Phase 7 scale-out)", () => {
  // Strip SGR color codes to recover the VISIBLE text of a render.
  const stripAnsi = (text: string): string => text.replace(/\u001b\[[0-9;]*m/g, "");

  // Each case renders one formatter at a fixed width. The two invariants below are what make the
  // restyle SAFE (not just pretty): (1) the colored render strips back to byte-identical visible
  // text as the colorless render — proving no padEnd-over-ANSI column shear; (2) the `--json`
  // branch is unaffected by color/width and carries no ANSI.
  const cases: ReadonlyArray<{ readonly name: string; readonly render: (opts: { color: boolean; width: number; json: boolean }) => string }> = [
    {
      name: "/capabilities",
      render: ({ color, width, json }) => formatCapabilityInventory({
        json, color, width,
        workspaceRoot: "/ws", projectId: "proj",
        tools: [], mcpToolNames: new Set<string>(), mcpServers: [], mcpNotes: [],
        learningEnabled: true, rsiEnabled: false, forgeEnabled: true, flagshipOrgans: false,
        subagents: [{ id: "scout", name: "scout", scope: "read-only" }],
        preactionDeny: true, whyAvailable: false
      })
    },
    {
      name: "/mcp",
      render: ({ color, width, json }) => formatMcpInventory({
        json, color, width,
        workspaceRoot: "/ws", tools: [], mcpToolNames: new Set<string>(),
        mcpServers: [{ name: "filesystem", command: "npx", args: ["-y", "srv"], trusted: true }],
        mcpNotes: ["a note"]
      })
    },
    {
      name: "/apps",
      render: ({ color, width, json }) => formatIntegrationStatus("apps", {
        json, color, width, workspaceRoot: "/ws", mcpServerCount: 2, mcpToolCount: 9, notes: ["terminal chat"]
      })
    },
    {
      name: "/plugins",
      render: ({ color, width, json }) => formatIntegrationStatus("plugins", {
        json, color, width, workspaceRoot: "/ws", mcpServerCount: 0, mcpToolCount: 0, notes: []
      })
    },
    {
      name: "/hooks",
      render: ({ color, width, json }) => formatHooksStatus({
        json, color, width, preactionDeny: true, approvals: ["edit_file"], extraReadDirs: ["/tmp"], statusline: false
      })
    },
    {
      name: "/skills",
      render: ({ color, width, json }) => formatSkillsStatus({
        json, color, width,
        learningEnabled: true, rsiEnabled: false, forgeEnabled: true, flagshipOrgans: true,
        subagents: [{ id: "scout", name: "scout", scope: "read-only" }],
        toolSearchEnabled: true, whyAvailable: true
      })
    },
    {
      name: "/resources",
      render: ({ color, width, json }) => formatMcpReviewSurface({
        json, color, width, kind: "resources",
        workspaceRoot: "/ws", tools: [], mcpToolNames: new Set<string>(),
        mcpServers: [{ name: "filesystem", command: "npx", trusted: true }], mcpNotes: []
      })
    },
    {
      name: "/prompts (live probe)",
      render: ({ color, width, json }) => formatMcpReviewSurface({
        json, color, width, kind: "prompts",
        workspaceRoot: "/ws", tools: [], mcpToolNames: new Set<string>(), mcpServers: [], mcpNotes: [],
        live: {
          command: "/prompts --live",
          action: { type: "list" },
          servers: [{ name: "srv", transport: "stdio", trusted: false, status: "ok", bridgedTools: [], gate: "human-review", counts: { prompts: 2 } }]
        }
      })
    }
  ];

  for (const { name, render } of cases) {
    it(`${name}: colored render strips to the colorless render (no ANSI width shear)`, () => {
      const plain = render({ color: false, width: 80, json: false });
      const colored = render({ color: true, width: 80, json: false });
      expect(colored).not.toBe(plain); // color was actually applied
      expect(colored).toMatch(/\u001b\[/); // carries SGR codes
      expect(stripAnsi(colored)).toBe(plain); // ...but the VISIBLE columns are identical
    });

    it(`${name}: the --json branch ignores color/width and carries no ANSI`, () => {
      const j1 = render({ color: true, width: 40, json: true });
      const j2 = render({ color: false, width: 120, json: true });
      expect(j1).toBe(j2); // json is presentation-independent
      expect(j1).not.toMatch(/\u001b\[/); // never colorized
      expect(() => JSON.parse(j1.trim())).not.toThrow(); // still valid JSON
    });
  }

  it("renders the themed section rule + markers when color is on", () => {
    const hooks = formatHooksStatus({
      json: false, color: true, width: 80, preactionDeny: true, approvals: [], extraReadDirs: [], statusline: true
    });
    expect(stripAnsi(hooks)).toContain("── hooks ·"); // the single-visual-language rule
  });
});

describe("/permissions derives from the LIVE operator mode (never a static policy string)", () => {
  function operatorFixture(permissionMode: ChatPermissionMode): ChatOperatorSnapshot {
    return {
      rawMode: false,
      verboseMode: false,
      fastMode: false,
      effort: "medium",
      personality: "default",
      goal: undefined,
      title: undefined,
      theme: "auto",
      statusline: true,
      keymap: "default",
      vimMode: false,
      activeAgent: undefined,
      sideNotes: [],
      feedbackCount: 0,
      approvedCommands: [],
      extraReadDirs: [],
      archivedAt: undefined,
      permissionMode
    };
  }

  function permissionsInput(permissionMode: ChatPermissionMode, json: boolean) {
    return {
      json,
      workspaceRoot: "/workspace",
      preactionDeny: false,
      deniedCommands: ["rm -rf /"],
      forbiddenPaths: ["/etc"],
      tools: [],
      mcpToolNames: new Set<string>(),
      operator: operatorFixture(permissionMode)
    };
  }

  it("prints a different, honest report per mode — full-access admits nothing will ask", () => {
    const byMode = new Map<ChatPermissionMode, string>();
    for (const mode of ["default", "auto-edit", "plan", "full-access"] as const) {
      byMode.set(mode, formatPermissionsStatus(permissionsInput(mode, false)));
    }
    // Four modes -> four distinct reports. The old defect was one byte-identical string for all.
    expect(new Set(byMode.values()).size).toBe(4);
    expect(byMode.get("default")).toContain("Omega asks before");
    expect(byMode.get("auto-edit")).toContain("file edits run without asking");
    expect(byMode.get("plan")).toContain("read-only");
    expect(byMode.get("full-access")).toContain("WITHOUT asking");
    expect(byMode.get("full-access")).toContain("/mode default"); // the way back out is named
  });

  it("keeps the human card short and free of internal grader vocabulary", () => {
    // A host whose local sandbox holds network "none" (the receipt's host seam, as in sandbox-network-none-notice):
    // where a host cannot hold it, the card gains its one `Network "none":` line, which that file pins.
    const text = formatPermissionsStatus({ ...permissionsInput("default", false), networkHost: { platform: "darwin", hasExecutable: () => true } });
    const contentLines = text.split("\n").filter((line) => line.trim().length > 0);
    expect(contentLines.length).toBeLessThanOrEqual(7); // header + <=6 plain lines
    expect(text).not.toMatch(/fail-closed|preaction-deny|posture|low\/moderate/i);
  });

  it("emits mode-derived approval JSON with no hardcoded threshold", () => {
    const raw = formatPermissionsStatus(permissionsInput("full-access", true));
    const parsed = JSON.parse(raw) as {
      permissions: { approval: { mode: string; fileEdits: string; threshold?: string } };
    };
    expect(parsed.permissions.approval.mode).toBe("full-access");
    expect(parsed.permissions.approval.threshold).toBeUndefined(); // was hardcoded "high"
    expect(parsed.permissions.approval.fileEdits).toContain("without asking");
  });
});

describe("buildMcpInventory — honest reconnect copy + normalized tool ownership", () => {
  it("REVIEW-23: the no-diagnostic fallback counts an exotic server's NORMALIZED tool names", () => {
    // Live sessions bridge server "café" as `caf__*` (core normalization); the fallback matcher
    // must find those, not the raw `café_*` prefix that never exists.
    const inventory = buildMcpInventory({
      workspaceRoot: "/ws",
      tools: [],
      mcpToolNames: new Set(["caf__search", "caf__write", "other_tool"]),
      mcpServers: [{ name: "café", command: "cafe-mcp" }],
      mcpNotes: []
    });
    expect(inventory.servers[0]!.tools).toEqual(["caf__search", "caf__write"]);
  });

  it("REVIEW-19: per-server reconnect copy promises ONE verb for both connection states (true since W2-06)", () => {
    // W2-06 landed the deferred REVIEW-19 behavior: a targeted `/mcp reconnect` on an
    // ALREADY-CONNECTED server tears its tools down and re-bridges from current disk config, so
    // the receipt can promise reconnect unconditionally — no disable→enable dance.
    const inventory = buildMcpInventory({
      workspaceRoot: "/ws",
      tools: [],
      mcpToolNames: new Set<string>(),
      mcpServers: [{ name: "notion", command: "notion-mcp" }],
      mcpNotes: []
    });
    const server = inventory.servers[0]!;
    expect(server.restartRequiredAfterConfigChange).toBe(false);
    expect(server.reconnect).toBe(
      "/mcp reconnect notion re-applies config live — loads it if unloaded, tears down + re-bridges if connected; no restart"
    );
  });
});

describe("/debug replays this session's redacted failures", () => {
  function debugInput(json: boolean, recentFailures?: readonly { atMs: number; stage: string; detail: string }[]) {
    return {
      json,
      sessionId: "chat-1",
      projectId: "proj-1",
      model: "model-x",
      providerId: "echo",
      turn: 1,
      historyMessages: 2,
      tools: [],
      mcpToolNames: new Set<string>(),
      lastRunId: undefined,
      lastTraceEvents: 0,
      lastCognitionClass: undefined,
      backgroundTasks: [],
      sentinel,
      operator: {
        rawMode: false, verboseMode: false, fastMode: false, effort: "medium" as const,
        personality: "default", goal: undefined, title: undefined, theme: "auto" as const,
        statusline: true, keymap: "default" as const, vimMode: false, activeAgent: undefined,
        sideNotes: [], feedbackCount: 0, approvedCommands: [], extraReadDirs: [],
        archivedAt: undefined, permissionMode: "default" as const
      },
      ...(recentFailures !== undefined ? { recentFailures } : {})
    };
  }

  const failures = [
    { atMs: Date.UTC(2026, 6, 25, 4, 38, 35), stage: "turn.error", detail: "Error: provider refused the request" }
  ];

  it("prints the cause an operator needs, newest first", () => {
    const text = formatDebugStatus(debugInput(false, failures));
    expect(text).toContain("failures         : 1 this session (newest first, redacted)");
    expect(text).toContain("2026-07-25T04:38:35.000Z turn.error — Error: provider refused the request");
  });

  it("says 'none this session' rather than staying silent when nothing failed", () => {
    expect(formatDebugStatus(debugInput(false, []))).toContain("failures         : none this session");
  });

  it("omits the field entirely when the surface keeps no record, so silence is never mistaken for health", () => {
    const text = formatDebugStatus(debugInput(false));
    expect(text).not.toContain("failures");
    expect(JSON.parse(formatDebugStatus(debugInput(true))).debug).not.toHaveProperty("recentFailures");
  });

  it("carries the failures into the machine-readable receipt", () => {
    const parsed = JSON.parse(formatDebugStatus(debugInput(true, failures))) as {
      debug: { recentFailures: readonly { stage: string; detail: string }[] };
    };
    expect(parsed.debug.recentFailures).toEqual(failures);
  });
});

describe("framework status — local society lanes", () => {
  const frameworkInput = (societyLanes?: ReturnType<ReturnType<typeof createSocietyLaneTree>["summary"]>) => ({
    json: false,
    workspaceRoot: "/work/project",
    projectId: "cli",
    sessionId: "chat-1",
    model: "echo",
    providerId: "echo",
    learningEnabled: true,
    rsiEnabled: false,
    flagshipOrgans: true,
    forgeEnabled: false,
    preactionDeny: true,
    toolCount: 1,
    mcpToolCount: 0,
    memoryStore: ".omega/chat-memory.json",
    sessionStore: ".omega/chat-sessions.json",
    backgroundTasks: [cancelledTask],
    sentinel,
    lastRunId: undefined,
    lastTraceEvents: 0,
    setupConfigured: true,
    mcpConfigured: 0,
    ...(societyLanes !== undefined ? { societyLanes } : {}),
  });

  it("reports society lane counts beside the background counts, never folded into them", () => {
    const tree = createSocietyLaneTree();
    const hooks = createSocietyLaneTreeHooks(tree);
    hooks.beforeNode({ runId: "r", nodeId: "n1", goal: "ship it", depth: 0 });
    hooks.beforeMemberTask({ runId: "r", nodeId: "n1", taskId: "t1", subtaskId: "s1", objective: "research", depth: 0 });
    hooks.afterMemberTask({
      runId: "r", nodeId: "n1", taskId: "t1", subtaskId: "s1", objective: "research", depth: 0,
      outcome: "completed", evidenceSummary: "done",
    });

    const text = formatFrameworkStatus(frameworkInput(tree.summary()));
    // Background counts survive untouched; lanes are reported as their own thing.
    expect(text).toContain("1 cancelled");
    expect(text).toContain("lanes: 2 lanes, 1 running, 1 done");
  });

  it("leaves the society line byte-identical when no lane tree is supplied", () => {
    const text = formatFrameworkStatus(frameworkInput());
    expect(text).toContain("society        : delegate_to_society on · researcher/coder lanes · bg:");
    expect(text).not.toContain("lanes:");
  });

  it("includes observed lane counts and degraded state in JSON separately from background tasks", () => {
    const tree = createSocietyLaneTree();
    const hooks = createSocietyLaneTreeHooks(tree);
    hooks.beforeNode({ runId: "r", nodeId: "n1", goal: "review", depth: 0 });
    hooks.beforeMemberTask({ runId: "r", nodeId: "n1", taskId: "t1", subtaskId: "s1", objective: "inspect", depth: 0 });
    hooks.afterMemberTask({
      runId: "r", nodeId: "n1", taskId: "t1", subtaskId: "s1", objective: "inspect", depth: 0,
      outcome: "failed", evidenceSummary: "unavailable",
    });
    tree.markDegraded("A bookkeeping hook failed");

    const parsed = JSON.parse(formatFrameworkStatus({ ...frameworkInput(tree.summary()), json: true }));
    expect(parsed.framework.society.lanes).toEqual({
      total: 2, running: 1, succeeded: 0, failed: 1, canceled: 0, stale: 0,
      nodes: 1, members: 1, degraded: true,
    });
    expect(parsed.framework.society.background.cancelled).toBe(1);
  });

  it("distinguishes an observed empty lane tree from an absent observer in JSON", () => {
    const summary = createSocietyLaneTree().summary();
    const observed = JSON.parse(formatFrameworkStatus({ ...frameworkInput(summary), json: true }));
    const absent = JSON.parse(formatFrameworkStatus({ ...frameworkInput(), json: true }));
    expect(observed.framework.society.lanes).toEqual(summary);
    expect(absent.framework.society).not.toHaveProperty("lanes");
  });
});

describe("formatSkillsStatus file rows", () => {
  it("lists each SKILL.md with the reason it is blocked", () => {
    const text = formatSkillsStatus({
      json: false, learningEnabled: false, rsiEnabled: false, forgeEnabled: false, flagshipOrgans: false,
      subagents: [], toolSearchEnabled: false, whyAvailable: false,
      inventory: {
        counts: { files: 1, accepted: 0, blocked: 1, invalid: 0, disabled: 0 },
        rows: [{ name: "x", path: ".omega/skills/x/SKILL.md", verification: { ok: false, blockedReason: "no permission manifest" } }]
      } as never
    });
    expect(text).toContain(".omega/skills/x/SKILL.md");
    expect(text).toContain("blocked: no permission manifest");
  });
});
