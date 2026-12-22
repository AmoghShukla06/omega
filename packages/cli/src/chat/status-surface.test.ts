import { describe, expect, it } from "vitest";
import {
  createStatusSlashCommand,
  formatStatusSurface
} from "./status-surface.js";
import { emptyChatActiveTurnQueueSnapshot, type ChatActiveTurnQueueSnapshot } from "./active-turn-command-queue.js";
import type { ChatSessionStatus } from "./status-formatters.js";
import type { SandboxConfinementReport } from "@omega/core";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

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

function statusFixture(overrides: Partial<ChatSessionStatus> = {}): ChatSessionStatus {
  return {
    sessionId: "status-cockpit-1",
    agentId: "omega-chat",
    model: "claude-test",
    provider: "anthropic",
    projectId: "project",
    workspaceRoot: "/workspace/project",
    turns: 3,
    cost: { inputTokens: 120, outputTokens: 45, usd: 0, priced: false },
    operator: {
      rawMode: false,
      verboseMode: true,
      fastMode: false,
      effort: "medium",
      personality: "default",
      goal: undefined,
      title: undefined,
      theme: "color",
      statusline: false,
      keymap: "vim",
      vimMode: true,
      activeAgent: undefined,
      sideNotes: [],
      feedbackCount: 0,
      approvedCommands: [],
      extraReadDirs: [],
      archivedAt: undefined
    },
    ...overrides
  };
}

function parseJsonOutput(out: { readonly text: () => string }): unknown {
  const line = out.text().split("\n").find((item) => item.trim().length > 0);
  expect(line).toBeDefined();
  return JSON.parse(line!);
}

function queueSnapshotFixture(): ChatActiveTurnQueueSnapshot {
  return {
    ...emptyChatActiveTurnQueueSnapshot(),
    status: "active",
    activeTurn: true,
    totals: {
      queued: 2,
      afterTurnCommands: 1,
      nextTurnInputs: 1,
      loopCommands: 0
    },
    items: [
      {
        id: 1,
        input: "/status --json",
        preview: "/status --json",
        kind: "command-only-slash",
        disposition: "consume",
        drain: "after-active-turn",
        token: "/status",
        turnEffect: "command-only"
      },
      {
        id: 2,
        input: "write tests next",
        preview: "write tests next",
        kind: "next-turn-prompt",
        disposition: "queue",
        drain: "next-model-turn"
      }
    ]
  };
}

function workflowReceipt(overrides: Partial<ChatWorkflowTurnReceipt> = {}): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "frontier implementation",
      signalCount: 3,
      signals: ["frontier", "tools", "society"],
      suggestedTool: "run_task_tree",
    },
    routeControl: true,
    taskTreeRoute: "auto",
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      taskTree: {
        expected: true,
        toolCalled: true,
        toolName: "drive_task_tree",
        phase: "drive",
        stopReason: "background-started",
        dispatchStartedCount: 2,
        driveStepCount: 1,
        laneMix: {
          nodeCount: 4,
          lanes: ["researcher", "coder", "direct", "society"],
          researcherLaneCount: 1,
          coderLaneCount: 1,
          societyLaneCount: 1,
          directLaneCount: 1,
          backgroundLaneCount: 2,
          fullOrganismLaneMix: true,
        },
      },
    },
    ...overrides,
  };
}

describe("status chat surface", () => {
  it("reports the bound profile and its source in both status forms", () => {
    const status = statusFixture({ profile: { name: "work", source: "project" } });
    const json = JSON.parse(formatStatusSurface(status, true)) as { status: { profile: { name: string; source: string } } };
    expect(json.status.profile).toEqual({ name: "work", source: "project" });
    expect(formatStatusSurface(status, false)).toContain("profile: work · source: project");
  });

  it("names unavailable shell confinement in human and JSON status", () => {
    const sandbox = {
      shell: { writeConfinement: "unenforced", mechanism: "none", readConfinement: "unenforced" }
    } as unknown as SandboxConfinementReport;
    const human = formatStatusSurface(statusFixture({ sandbox }), false);
    expect(human).toContain("shell confinement unavailable");
    const json = JSON.parse(formatStatusSurface(statusFixture({ sandbox }), true)) as { status: { sandbox: SandboxConfinementReport } };
    expect(json.status.sandbox.shell.writeConfinement).toBe("unenforced");
  });

  it("adds a command-only cockpit receipt to /status --json without dropping the base status", () => {
    const out = capture();
    const command = createStatusSlashCommand<void>({
      io: { stdout: out.stdout },
      json: false,
      buildStatus: () => statusFixture(),
      getQueueSnapshot: queueSnapshotFixture
    });

    command.run("/status --json", undefined);

    const parsed = parseJsonOutput(out) as {
      status: {
        protocol: string;
        sessionId: string;
        model: string;
        provider: string;
        cockpit: {
          protocol: string;
          operatorLiveSummary: {
            state: string;
            activeTurn: { visible: boolean; command: string; statusline: string };
            queue: {
              status: string;
              command: string;
              totals: {
                queued: number;
                afterTurnCommands: number;
                nextTurnInputs: number;
                loopCommands: number;
              };
              nextItem: string | null;
            };
            recovery: { preview: string; run: string; stop: readonly string[]; inspect: readonly string[] };
            nextCommand: string;
            noSideEffects: Record<string, boolean>;
          };
          liveTerminal: {
            state: string;
            detail: string;
            loadingStates: string[];
            statusline: string;
            theme: string;
            keymap: string;
            inspect: string[];
          };
          setupAuth: {
            posture: string;
            provider: string;
            model: string;
            credentialState: string;
            detail: string;
            commands: string[];
          };
          queue: {
            status: string;
            activeTurnLive: boolean;
            totals: {
              queued: number;
              afterTurnCommands: number;
              nextTurnInputs: number;
              loopCommands: number;
            };
            activeTurn: string;
            promptText: string;
            stopCancel: string;
            commands: string[];
            nextItem: { id: number; kind: string; drain: string; preview: string } | null;
            inspect: {
              command: string;
              activity: string;
              status: string;
            };
          };
          next: {
            now: string[];
            setupAuth: string[];
            recovery: string[];
          };
          operatorHints: {
            loading: string;
            queue: string;
            recovery: string;
            commands: string[];
            boundary: string;
          };
          safety: {
            commandOnly: boolean;
            modelTurn: boolean;
            liveNetwork: boolean;
            readsSecrets: boolean;
            credentialStoreInspected: boolean;
          };
        };
      };
    };

    expect(parsed.status).toMatchObject({
      protocol: "omega-chat-status/v0",
      sessionId: "status-cockpit-1",
      model: "claude-test",
      provider: "anthropic"
    });
    expect(parsed.status.cockpit).toMatchObject({
      protocol: "omega-chat-status-cockpit/v0",
      operatorLiveSummary: {
        state: "active-turn-snapshot",
        activeTurn: {
          visible: true,
          command: "/activity --json",
          statusline: "off"
        },
        queue: {
          status: "active",
          command: "/queue --json",
          statusChip: "status=active-queued",
          queueChip: "queue=2/1next/1cmd",
          totals: {
            queued: 2,
            afterTurnCommands: 1,
            nextTurnInputs: 1,
            loopCommands: 0
          },
          nextItem: "#1 command-only-slash/after-active-turn /status --json"
        },
        recovery: {
          preview: "/retry --json",
          run: "/retry",
          stop: ["/stop", "/cancel"],
          inspect: ["/activity --json", "/now --json"]
        },
        nextCommand: "/now --json",
        noSideEffects: {
          receiptOnly: true,
          commandOnly: true,
          localChatLayerOnly: true,
          credentialStoreInspected: false,
          backendDelivery: false,
          runsShell: false,
          writes: false,
          liveNetwork: false,
          modelTurn: false
        }
      },
      liveTerminal: {
        state: "active-turn-snapshot",
        loadingStates: ["queued", "running", "streaming", "retrying", "blocked", "recovery"],
        statusline: "off",
        theme: "color",
        keymap: "vim",
        inspect: ["/activity --json", "/now --json", "/terminal-setup --json", "/statusline --json"]
      },
      setupAuth: {
        posture: "provider-selected",
        provider: "anthropic",
        model: "claude-test",
        credentialState: "not-inspected",
        commands: ["/setup status --json", "/setup next --json", "/login --json", "/setup smoke --json"]
      },
      queue: {
        status: "active",
        activeTurnLive: true,
        statusChip: "status=active-queued",
        queueChip: "queue=2/1next/1cmd",
        totals: {
          queued: 2,
          afterTurnCommands: 1,
          nextTurnInputs: 1,
          loopCommands: 0
        },
        activeTurn: "command-only-slash-drains-after-turn",
        promptText: "queues-next-model-turn",
        stopCancel: "abort-active-turn",
        commands: ["/queue --json", "/queue clear", "/queue remove <id>", "/activity --json", "/actions --json", "/stop", "/cancel"],
        nextItem: {
          id: 1,
          kind: "command-only-slash",
          drain: "after-active-turn",
          preview: "/status --json"
        },
        inspect: {
          command: "/queue --json",
          activity: "/activity --json",
          status: "/status --json"
        }
      },
      next: {
        now: ["/now --json", "/activity --json", "/actions --json"],
        setupAuth: ["/setup next --json", "/login --json", "/setup smoke --json"],
        recovery: ["/retry", "/retry --json", "/history --json", "/last", "/rewind 1 --json", "/status --json", "/activity --json", "/now --json"]
      },
      operatorHints: {
        loading: "queued -> running -> streaming -> retrying -> blocked -> recovery",
        queue: "status=active-queued queue=2/1next/1cmd; active turn visible; total=2 next=1 command-only=1 loop=0",
        recovery: "preview /retry --json | run /retry | stop /stop | /cancel | inspect /activity --json | /now --json",
        commands: ["/now --json", "/activity --json", "/queue --json", "/actions --json", "/setup smoke --json"],
        boundary: "/status is a local snapshot: no credential read, backend delivery check, shell, network, write, or model turn"
      },
      safety: {
        commandOnly: true,
        modelTurn: false,
        liveNetwork: false,
        readsSecrets: false,
        credentialStoreInspected: false
      }
    });
    expect(parsed.status.cockpit.setupAuth.detail).toContain("does not read credential stores");
    expect(parsed.status.cockpit.liveTerminal.detail).toContain("active-turn queue snapshot");
  });

  it("threads the latest workflow receipt into the /status cockpit", () => {
    const out = capture();
    const command = createStatusSlashCommand<void>({
      io: { stdout: out.stdout },
      json: false,
      buildStatus: () => statusFixture(),
      getQueueSnapshot: queueSnapshotFixture,
      getLastWorkflowReceipt: () => workflowReceipt(),
    });

    command.run("/status --json", undefined);

    const parsed = parseJsonOutput(out) as {
      status: {
        cockpit: {
          workflow: {
            summary: string;
            inspect: string;
            control: string;
            last: { available: boolean; summary: readonly string[] };
          };
        };
      };
    };
    expect(parsed.status.cockpit.workflow).toMatchObject({
      summary: "organism: lanes full; control plane no; society evidence no",
      inspect: "/route last --json",
      control: "/route elastic|auto|direct|organism|society",
      last: { available: true },
    });
    expect(parsed.status.cockpit.workflow.last.summary).toEqual(expect.arrayContaining([
      "lanes: background 2; society 1; direct 1; nodes 4; full mix yes",
    ]));
  });

  it("adds a compact human cockpit with live terminal, setup/auth, queue, and recovery commands", () => {
    const human = formatStatusSurface(statusFixture(), false, "/status", queueSnapshotFixture());

    expect(human).toContain("session: status-cockpit-1");
    expect(human).toContain("cockpit:");
    expect(human).toContain("live       : state=active-turn-snapshot active=yes next=/now --json | status=active-queued queue=2/1next/1cmd | queue=active total=2 | recovery=/retry --json then /retry | no side effects");
    expect(human).toContain("terminal   : active-turn-snapshot | loading queued -> running -> streaming -> retrying -> blocked -> recovery | statusline off | theme color | keymap vim");
    expect(human).toContain("queue      : status=active-queued queue=2/1next/1cmd active active=yes | queued=2 command-only=1 next-turn=1 loop=0 | next=#1 command-only-slash/after-active-turn /status --json");
    expect(human).toContain("recovery   : preview /retry --json | run /retry | stop /stop | /cancel | inspect /activity --json | /now --json");
    expect(human).toContain("setup/auth : provider anthropic selected | credentials not-inspected | no live auth check | /setup status --json | /setup next --json | /login --json | /setup smoke --json");
    expect(human).toContain("hints      : /now --json | /activity --json | /queue --json | /actions --json | /setup smoke --json");
    expect(human).toContain("inspect    : /activity --json | /now --json | /terminal-setup --json | /statusline --json | /queue --json | /queue clear | /queue remove <id> | /actions --json | /stop | /cancel");
    expect(human).toContain("boundary   : /status is a local snapshot: no credential read, backend delivery check, shell, network, write, or model turn");
  });

  it("promotes workflow preflight blockers in the compact human status cockpit", () => {
    const receipt = workflowReceipt({
      execution: {
        ...workflowReceipt().execution,
        taskTree: {
          ...workflowReceipt().execution.taskTree,
          preflightAudit: {
            clean: false,
            fullCapabilityVisible: "no",
            taskTreeCoreReady: "yes",
            statusOrgansReady: "no",
            threeLaneToolsReady: "unknown",
            missingStatusOrgans: ["framework_status"],
            missingCoreTools: [],
            nextActions: [
              "Do not claim full Omega organism integration until these status organs are visible: framework_status.",
            ],
            details: ["full capability visible: no"],
          },
        },
      },
    });
    const human = formatStatusSurface(statusFixture(), false, "/status", queueSnapshotFixture(), receipt);

    expect(human).toContain(
      "workflow   : needs setup: next action Do not claim full Omega organism integration until these status organs are visible: framework_status. | inspect=/route last --json",
    );
    expect(human).not.toContain("workflow   : organism:");
  });

  it("reports needs-provider when the status input has no selected provider", () => {
    const parsed = JSON.parse(formatStatusSurface(statusFixture({ provider: "  " }), true)) as {
      status: { cockpit: { setupAuth: { posture: string; detail: string } } };
    };

    expect(parsed.status.cockpit.setupAuth).toMatchObject({
      posture: "needs-provider",
      detail: "no provider is selected in the current status snapshot"
    });
  });

  it("keeps invalid /status arguments as command errors without building a status", () => {
    const out = capture();
    let buildCount = 0;
    const command = createStatusSlashCommand<void>({
      io: { stdout: out.stdout },
      json: false,
      buildStatus: () => {
        buildCount += 1;
        return statusFixture();
      }
    });

    command.run("/status now --json", undefined);

    expect(buildCount).toBe(0);
    expect(parseJsonOutput(out)).toEqual({
      commandError: expect.objectContaining({
        protocol: "omega-chat-command-error/v0",
        input: "/status now --json",
        token: "/status",
        reason: "unexpected-arguments",
        args: "now --json",
        valid: ["--json"],
        examples: ["/status --json"]
      })
    });
  });
});
