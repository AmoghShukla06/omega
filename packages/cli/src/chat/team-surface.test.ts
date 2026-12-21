import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentSpec, Message, RunOutput, ToolDefinition } from "@omega/core";
import { afterEach, describe, expect, it, onTestFinished } from "vitest";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { CHAT_SUBAGENTS } from "./subagents.js";
import { createTeamSlashCommands, DELEGATE_PROTOCOL } from "./team-surface.js";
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

function jsonLines(output: string): Array<Record<string, unknown>> {
  return output
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function commandErrors(output: string): Array<Record<string, unknown>> {
  return jsonLines(output)
    .map((line) => line.commandError)
    .filter((value): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value));
}

function createHarness(globalJson = false, workspaceRoot = "/fixture/workspace", lastWorkflowReceipt?: ChatWorkflowTurnReceipt, extra: Partial<Parameters<typeof createTeamSlashCommands>[0]> = {}): {
  readonly out: ReturnType<typeof capture>;
  readonly calls: { readonly delegated: string[]; persisted: number };
  readonly run: (line: string) => Promise<void>;
} {
  const out = capture();
  const calls = { delegated: [] as string[], persisted: 0 };
  const baseAgent = { id: "omega-chat", name: "Omega Chat", model: "fixture-capture", instructions: "", tools: [] } as AgentSpec;
  const commands = createTeamSlashCommands({
    io: { stdout: out.stdout },
    json: globalJson,
    workspaceRoot,
    mainAgentId: "omega-chat",
    tools: [{ name: "delegate_to_society" } as unknown as ToolDefinition],
    mcpToolNames: new Set(["mcp_tool"]),
    getModel: () => "fixture-capture",
    getBackgroundTasks: () => [],
    getAgentSpec: () => baseAgent,
    getHistory: () => [],
    runSubAgent: async (_spec, task): Promise<RunOutput> => {
      calls.delegated.push(task);
      return { content: `delegated ${task}` } as unknown as RunOutput;
    },
    persistTranscript: async (_history: Message[]) => {
      calls.persisted += 1;
    },
    ...(lastWorkflowReceipt !== undefined ? { getLastWorkflowReceipt: () => lastWorkflowReceipt } : {}),
    ...extra
  });
  const allCommands = [...commands.roster, commands.delegate];
  return {
    out,
    calls,
    run: async (line: string) => {
      const token = line.trim().split(/\s+/, 1)[0] ?? "";
      const command = allCommands.find((candidate) => candidate.name === token);
      if (command === undefined) {
        throw new Error(`No command for ${line}`);
      }
      await command.run(line, undefined);
    }
  };
}

function tempWorkspace(): string {
  const root = mkdtempSync(path.join(tmpdir(), "omega-chat-team-"));
  tempRoots.push(root);
  return root;
}

/** A throwaway Omega home for this test, holding the trust log; `trusted` records that the operator trusted the workspace. */
function hermeticTrust(workspaceRoot: string, trusted: boolean): void {
  const priorHome = process.env.OMEGA_HOME;
  const home = mkdtempSync(path.join(tmpdir(), "omega-chat-team-home-"));
  process.env.OMEGA_HOME = home;
  onTestFinished(() => {
    if (priorHome === undefined) delete process.env.OMEGA_HOME;
    else process.env.OMEGA_HOME = priorHome;
    rmSync(home, { recursive: true, force: true });
  });
  if (trusted) recordDirectoryTrustDecision({ workspaceRoot, decision: "trusted", sessionId: "fixture-trusted", env: process.env });
}

function workflowReceipt(nextAction = "Inspect /society --json before claiming society integration."): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "society integration work",
      signalCount: 3,
      signals: ["society", "elastic", "task distribution"],
      suggestedTool: "run_task_tree"
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status-society",
        ok: false,
        fullCapabilityVisible: false,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        nextActions: [nextAction]
      },
      taskTree: {
        expected: true,
        toolCalled: true,
        toolName: "run_task_tree",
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

describe("team slash surface", () => {
  it("does not run /delegate for an agent whose model is not admitted", async () => {
    const admitAgentModel = () => ({ ok: false as const, reason: "model_blocked_by_policy: denied" });
    const harness = createHarness(false, "/fixture/workspace", undefined, { admitAgentModel });
    await harness.run("/delegate researcher inspect retry flow");
    expect(harness.calls.delegated).toEqual([]);
    expect(harness.out.text()).toContain("Not delegated to researcher: model_blocked_by_policy: denied");

    const json = createHarness(true, "/fixture/workspace", undefined, { admitAgentModel });
    await json.run("/delegate researcher inspect retry flow");
    expect(json.calls.delegated).toEqual([]);
    expect(jsonLines(json.out.text())[0]?.delegate).toMatchObject({ protocol: DELEGATE_PROTOCOL, ok: false, status: "model-not-admitted" });
  });

  it("renders /society with elastic-first routing guidance", async () => {
    const h = createHarness();

    await h.run("/society");

    expect(h.out.text()).toContain("run multi-agent: /society-mode elastic - recommended adaptive team; then type your task");
    expect(h.out.text()).toContain("compatibility : /society-mode auto (gate decides direct/fixed/elastic per turn)");
    expect(h.out.text()).not.toContain("run multi-agent: /society-mode auto");
  });

  it("includes command reference metadata in /agents and /society JSON receipts", async () => {
    const h = createHarness();

    await h.run("/agents --json");
    await h.run("/society --json");

    const agents = jsonLines(h.out.text()).find((line) => line.agents !== undefined) as {
      agents: { commandReference: { protocol: string; validAgentIds: string[]; safeNextCommands: string[] } };
    };
    const society = jsonLines(h.out.text()).find((line) => line.society !== undefined) as {
      society: { commandReference: { protocol: string; validAgentIds: string[]; safeNextCommands: string[] } };
    };
    expect(agents.agents.commandReference).toMatchObject({
      protocol: "omega-chat-team-command-reference/v0",
      validAgentIds: ["researcher", "coder"],
      safeNextCommands: ["/agents --json", "/society --json", "/tasks --json"]
    });
    expect(society.society.commandReference).toMatchObject({
      protocol: "omega-chat-team-command-reference/v0",
      validAgentIds: ["researcher", "coder"],
      safeNextCommands: ["/agents --json", "/society --json", "/tasks --json"]
    });
  });

  it("threads latest workflow receipt into /society status", async () => {
    const json = createHarness(false, "/fixture/workspace", workflowReceipt());
    await json.run("/society --json");

    const society = jsonLines(json.out.text()).find((line) => line.society !== undefined) as {
      society: {
        workflow: {
          summary: string;
          blocker?: string;
          inspect: string;
          control: string;
          last: { available: boolean; summary: readonly string[] };
        };
      };
    };
    expect(society.society.workflow).toMatchObject({
      summary: "needs setup: next action Inspect /society --json before claiming society integration.",
      blocker: "needs setup: next action Inspect /society --json before claiming society integration.",
      inspect: "/route last --json",
      control: "/route elastic|auto|direct|organism|society",
      last: { available: true }
    });
    expect(society.society.workflow.last.summary).toEqual(expect.arrayContaining([
      "organism-status: called yes; ok no; full capability no; status organs yes; three lanes yes; next action Inspect /society --json before claiming society integration.",
      "lanes: background 2; society 1; direct 1; nodes 4; full mix yes"
    ]));

    const human = createHarness(false, "/fixture/workspace", workflowReceipt());
    await human.run("/society");
    expect(human.out.text()).toContain("workflow        : needs setup: next action Inspect /society --json before claiming society integration.");
    expect(human.out.text()).toContain("inspect=/route last --json");
  });

  it("threads latest workflow receipt into /agents status", async () => {
    const receipt = workflowReceipt("Inspect /agents --json before claiming agent roster integration.");
    const json = createHarness(false, "/fixture/workspace", receipt);
    await json.run("/agents --json");

    const agents = jsonLines(json.out.text()).find((line) => line.agents !== undefined) as {
      agents: {
        workflow: {
          summary: string;
          blocker?: string;
          inspect: string;
          control: string;
          last: { available: boolean; summary: readonly string[] };
        };
      };
    };
    expect(agents.agents.workflow).toMatchObject({
      summary: "needs setup: next action Inspect /agents --json before claiming agent roster integration.",
      blocker: "needs setup: next action Inspect /agents --json before claiming agent roster integration.",
      inspect: "/route last --json",
      control: "/route elastic|auto|direct|organism|society",
      last: { available: true }
    });
    expect(agents.agents.workflow.last.summary).toEqual(expect.arrayContaining([
      "organism-status: called yes; ok no; full capability no; status organs yes; three lanes yes; next action Inspect /agents --json before claiming agent roster integration.",
      "lanes: background 2; society 1; direct 1; nodes 4; full mix yes"
    ]));

    const human = createHarness(false, "/fixture/workspace", receipt);
    await human.run("/agents");
    expect(human.out.text()).toContain("workflow        needs setup: next action Inspect /agents --json before claiming agent roster integration.");
    expect(human.out.text()).toContain("inspect=/route last --json");
  });

  it("lists file-backed agent definitions; a valid .omega/agents spec is launchable, Markdown is not", async () => {
    const workspaceRoot = tempWorkspace();
    mkdirSync(path.join(workspaceRoot, ".omega", "agents"), { recursive: true });
    mkdirSync(path.join(workspaceRoot, ".claude", "agents"), { recursive: true });
    writeFileSync(path.join(workspaceRoot, ".omega", "agents", "reviewer.json"), JSON.stringify({
      id: "file-reviewer",
      name: "File Reviewer",
      instructions: "Inspect only",
      model: "fixture-model",
      version: "0.1.0",
      tools: ["file_read"],
      skills: ["signed-reviewer"],
      handoffs: ["coder"]
    }));
    writeFileSync(path.join(workspaceRoot, ".omega", "agents", "broken.json"), JSON.stringify({
      id: "broken"
    }));
    writeFileSync(path.join(workspaceRoot, ".claude", "agents", "legacy.md"), "SECRET_AGENT_BODY_SHOULD_NOT_RENDER\n# legacy");
    // The operator trusted this workspace: an undecided directory admits no .omega/agents spec.
    hermeticTrust(workspaceRoot, true);
    const h = createHarness(false, workspaceRoot);

    await h.run("/agents --json");

    const agents = jsonLines(h.out.text()).find((line) => line.agents !== undefined) as {
      agents: {
        roster: Array<{ id: string }>;
        fileInventory: {
          protocol: string;
          counts: { files: number; accepted: number; invalid: number; markdownOnly: number };
          rows: Array<{ id: string; source: string; path: string; valid: boolean; launchable: boolean; contentIncluded: boolean; blockedReason?: string }>;
          notes: Array<{ path?: string; message: string }>;
          safety: { readFiles: boolean; readMarkdownBodies: boolean; writesFiles: boolean; launchesAgents: boolean; schedulesDurableTasks: boolean; modelTurn: boolean };
        };
      };
    };
    expect(agents.agents.roster.map((agent) => agent.id)).toEqual(["researcher", "coder"]);
    expect(agents.agents.fileInventory).toEqual(expect.objectContaining({
      protocol: "omega-chat-agent-inventory/v0",
      counts: { files: 3, accepted: 1, invalid: 1, markdownOnly: 1 },
      safety: {
        readFiles: true,
        readMarkdownBodies: false,
        writesFiles: false,
        launchesAgents: false,
        schedulesDurableTasks: false,
        modelTurn: false
      },
      rows: expect.arrayContaining([
        expect.objectContaining({
          id: "file-reviewer",
          source: "agent-spec",
          path: ".omega/agents/reviewer.json",
          valid: true,
          launchable: true,
          contentIncluded: false
        }),
        expect.objectContaining({
          id: "legacy",
          source: "claude-agent-md",
          path: ".claude/agents/legacy.md",
          valid: false,
          launchable: false,
          contentIncluded: false,
          blockedReason: "Markdown agent definition discovered but not admitted as an Omega AgentSpec"
        })
      ]),
      notes: [expect.objectContaining({ path: ".omega/agents/broken.json" })]
    }));
    expect(h.out.text()).not.toContain("SECRET_AGENT_BODY_SHOULD_NOT_RENDER");
    expect(h.calls.delegated).toEqual([]);
    expect(h.calls.persisted).toBe(0);
  });

  it("in an undecided directory a valid .omega/agents spec is listed but not launchable", async () => {
    const workspaceRoot = tempWorkspace();
    mkdirSync(path.join(workspaceRoot, ".omega", "agents"), { recursive: true });
    writeFileSync(path.join(workspaceRoot, ".omega", "agents", "reviewer.json"), JSON.stringify({
      id: "file-reviewer", name: "File Reviewer", instructions: "Inspect only", model: "fixture-model", version: "0.1.0", tools: ["file_read"]
    }));
    hermeticTrust(workspaceRoot, false);
    const h = createHarness(false, workspaceRoot);

    await h.run("/agents --json");

    const agents = jsonLines(h.out.text()).find((line) => line.agents !== undefined) as {
      agents: { fileInventory: { counts: { files: number; accepted: number }; rows: Array<Record<string, unknown>> } };
    };
    expect(agents.agents.fileInventory.counts).toMatchObject({ files: 1, accepted: 1 });
    expect(agents.agents.fileInventory.rows).toEqual([expect.objectContaining({
      id: "file-reviewer",
      path: ".omega/agents/reviewer.json",
      valid: true,
      launchable: false,
      contentIncluded: false,
      blockedReason: expect.stringContaining("discovered AgentSpec is inventory-only")
    })]);
    expect(h.calls.delegated).toEqual([]);
  });

  it("adds safe next commands to malformed /agents and /society errors", async () => {
    const h = createHarness();

    await h.run("/agents now --json");
    await h.run("/society now --json");

    expect(commandErrors(h.out.text())).toEqual([
      expect.objectContaining({
        token: "/agents",
        safeNextCommands: ["/agents --json", "/society --json", "/tasks --json"],
        next: expect.objectContaining({ safeCommands: ["/agents --json", "/society --json", "/tasks --json"] })
      }),
      expect.objectContaining({
        token: "/society",
        safeNextCommands: ["/agents --json", "/society --json", "/tasks --json"],
        next: expect.objectContaining({ safeCommands: ["/agents --json", "/society --json", "/tasks --json"] })
      })
    ]);

    const human = createHarness();
    await human.run("/agents now");
    expect(human.out.text()).toContain("Safe next: /agents --json | /society --json | /tasks --json");
  });

  it("adds valid agent ids and safe next commands to /delegate failures", async () => {
    const h = createHarness();

    await h.run("/delegate --json");
    await h.run("/delegate researcher --json");
    await h.run("/delegate ghost inspect --json");

    expect(commandErrors(h.out.text())).toEqual([
      expect.objectContaining({
        token: "/delegate",
        detail: "missing agent",
        validAgentIds: ["researcher", "coder"],
        safeNextCommands: ["/agents --json", "/society --json", "/tasks --json"],
        next: expect.objectContaining({ safeCommands: ["/agents --json", "/society --json", "/tasks --json"] })
      }),
      expect.objectContaining({
        token: "/delegate",
        detail: "missing task",
        validAgentIds: ["researcher", "coder"],
        safeNextCommands: ["/agents --json", "/society --json", "/tasks --json"],
        next: expect.objectContaining({ safeCommands: ["/agents --json", "/society --json", "/tasks --json"] })
      })
    ]);
    const unknown = jsonLines(h.out.text()).find((line) => line.delegate !== undefined) as {
      delegate: {
        commandReference: { protocol: string; validAgentIds: string[] };
        safeNextCommands: string[];
        status: string;
      };
    };
    expect(unknown.delegate).toMatchObject({
      status: "unknown-agent",
      safeNextCommands: ["/agents --json", "/society --json", "/tasks --json"],
      commandReference: {
        protocol: "omega-chat-team-command-reference/v0",
        validAgentIds: ["researcher", "coder"]
      }
    });
    expect(h.calls.delegated).toEqual([]);
    expect(h.calls.persisted).toBe(0);
  });

  it("emits a versioned delegated-lane success receipt after the subagent turn", async () => {
    const h = createHarness();

    await h.run("/delegate researcher inspect parser bridge --json");

    expect(h.calls.delegated).toEqual(["inspect parser bridge"]);
    expect(h.calls.persisted).toBe(1);
    const receipt = jsonLines(h.out.text())[0]?.delegate as {
      protocol: string;
      ok: boolean;
      status: string;
      target: { id: string; name: string; scope: string; agentId: string };
      task: string;
      carriedTurns: number;
      model: string;
      result: string;
      transcriptPersisted: boolean;
      mainModelTurn: boolean;
      delegatedModelTurn: boolean;
    };
    expect(receipt).toEqual({
      protocol: DELEGATE_PROTOCOL,
      ok: true,
      status: "success",
      target: {
        id: "researcher",
        name: "Researcher",
        scope: "read-only",
        agentId: "chat-sub-researcher"
      },
      task: "inspect parser bridge",
      carriedTurns: 0,
      model: "fixture-capture",
      result: "delegated inspect parser bridge",
      transcriptPersisted: true,
      mainModelTurn: false,
      delegatedModelTurn: true
    });
  });

  it("returns read-only society form and optimize guidance without delegating", async () => {
    const h = createHarness();

    await h.run("/society form --json");
    await h.run("/society optimize --json");

    const form = jsonLines(h.out.text()).find((line) => line.societyForm !== undefined) as {
      societyForm: {
        protocol: string;
        status: string;
        readOnly: boolean;
        executed: boolean;
        cliCommand: string;
        requiredInputs: string[];
        inspectionCommands: string[];
        sideEffects: { launchesAgents: boolean; writesFiles: boolean; modelTurns: boolean };
      };
    };
    const optimize = jsonLines(h.out.text()).find((line) => line.societyOptimize !== undefined) as {
      societyOptimize: {
        protocol: string;
        status: string;
        readOnly: boolean;
        executed: boolean;
        cliCommand: string;
        requiredInputs: string[];
        outputContract: string[];
        sideEffects: { launchesAgents: boolean; writesFiles: boolean; modelTurns: boolean };
      };
    };

    expect(form.societyForm).toMatchObject({
      protocol: "omega-chat-society-inspection/v0",
      status: "guidance",
      readOnly: true,
      executed: false,
      cliCommand: "omega society form --goal <text> --roster <roster.json> [--roles <roles.json>] --json",
      requiredInputs: ["--goal <text>", "--roster <roster.json>"],
      inspectionCommands: expect.arrayContaining(["/society form --goal <goal> --json"]),
      sideEffects: { launchesAgents: false, writesFiles: false, modelTurns: false },
      bridge: {
        protocol: "omega-chat-society-preview-bridge/v0",
        command: "/society form --json",
        sourceCommand: "/society form --json",
        kind: "society-preview",
        action: "form",
        status: "guidance",
        mode: "guidance-only-society-formation",
        topLevelCommandNotRun: true,
        agentLaunch: false,
        commandExecution: false
      }
    });
    expect(optimize.societyOptimize).toMatchObject({
      protocol: "omega-chat-society-inspection/v0",
      status: "guidance",
      readOnly: true,
      executed: false,
      cliCommand: "omega society optimize --fitness <fitness.json> [--current <allocation.json>] --json",
      requiredInputs: ["--fitness <fitness.json>"],
      outputContract: expect.arrayContaining(["optimization proposal", "rollbackRef", "applied=false"]),
      sideEffects: { launchesAgents: false, writesFiles: false, modelTurns: false },
      bridge: {
        protocol: "omega-chat-society-preview-bridge/v0",
        command: "/society optimize --json",
        sourceCommand: "/society optimize --json",
        kind: "society-preview",
        action: "optimize",
        status: "guidance",
        mode: "guidance-only-society-optimization",
        topLevelCommandNotRun: true,
        agentLaunch: false,
        commandExecution: false
      }
    });
    expect(h.calls.delegated).toEqual([]);
    expect(h.calls.persisted).toBe(0);
  });

  it("builds a deterministic society formation preview from the built-in roster without launching agents", async () => {
    const h = createHarness();

    await h.run("/society form --goal stabilize release today --json");

    const form = jsonLines(h.out.text()).find((line) => line.societyForm !== undefined) as {
      societyForm: {
        protocol: string;
        status: string;
        readOnly: boolean;
        executed: boolean;
        planBuilt: boolean;
        deterministic: boolean;
        goal: string;
        roster: {
          source: string;
          fileRead: boolean;
          agents: Array<{ id: string; scope: string; runtimeAgentId: string }>;
        };
        formation: {
          strategy: string;
          roles: Array<{
            roleId: string;
            agentId: string;
            runtimeAgentId: string;
            defaultAction: string;
            launchCommand: string;
            backgroundCommand: string;
          }>;
        };
        executionPlan: {
          defaultAction: string;
          launchesAgents: boolean;
          launchRequiresExplicitCommand: boolean;
          allowedLaunchCommands: string[];
        };
        sideEffects: { launchesAgents: boolean; writesFiles: boolean; schedulesDurableTasks: boolean; modelTurns: boolean; network: boolean };
        inspectionCommands: string[];
        safeNextCommands: string[];
      };
    };

    expect(form.societyForm).toMatchObject({
      protocol: "omega-chat-society-inspection/v0",
      status: "planned",
      readOnly: true,
      executed: false,
      planBuilt: true,
      deterministic: true,
      goal: "stabilize release today",
      roster: {
        source: "chat-built-in-subagents",
        fileRead: false,
        agents: [
          expect.objectContaining({ id: "researcher", scope: "read-only", runtimeAgentId: "chat-sub-researcher" }),
          expect.objectContaining({ id: "coder", scope: "all", runtimeAgentId: "chat-sub-coder" })
        ]
      },
      formation: {
        strategy: "research-first-then-implementation",
        roles: [
          expect.objectContaining({
            roleId: "research",
            agentId: "researcher",
            runtimeAgentId: "chat-sub-researcher",
            defaultAction: "not-run",
            launchCommand: "/delegate researcher <task> --json",
            backgroundCommand: "/background researcher <task> --json"
          }),
          expect.objectContaining({
            roleId: "implementation",
            agentId: "coder",
            runtimeAgentId: "chat-sub-coder",
            defaultAction: "not-run"
          })
        ]
      },
      executionPlan: {
        defaultAction: "preview-only",
        launchesAgents: false,
        launchRequiresExplicitCommand: true,
        allowedLaunchCommands: expect.arrayContaining([
          "/delegate researcher <task> --json",
          "/background coder <task> --json"
        ])
      },
      bridge: {
        protocol: "omega-chat-society-preview-bridge/v0",
        command: "/society form --goal <text> --json",
        sourceCommand: "/society form --goal stabilize release today --json",
        action: "form",
        mode: "built-in-society-formation-preview",
        fileInputsRead: false,
        agentLaunch: false,
        backgroundTasksStarted: false,
        commandExecution: false
      },
      sideEffects: {
        launchesAgents: false,
        writesFiles: false,
        schedulesDurableTasks: false,
        modelTurns: false,
        network: false
      },
      inspectionCommands: expect.arrayContaining(["/society form --goal <goal> --json"]),
      safeNextCommands: ["/agents --json", "/society --json", "/society plan --json", "/tasks --json"]
    });
    expect(h.calls.delegated).toEqual([]);
    expect(h.calls.persisted).toBe(0);
  });

  it("refuses a file-backed /society form that is missing its goal or roster, or whose files are unusable, and says how to fix it", async () => {
    const workspaceRoot = tempWorkspace();
    mkdirSync(path.join(workspaceRoot, ".omega", "society"), { recursive: true });
    const write = (name: string, value: unknown) => writeFileSync(path.join(workspaceRoot, ".omega", "society", name), typeof value === "string" ? value : JSON.stringify(value));
    write("good.json", [{ id: "a", name: "A", capabilities: "write docs" }]);
    write("empty.json", []);
    write("not-candidates.json", { nope: true });
    write("broken.json", "{ not json");
    write("bad-roles.json", [{ nameless: true }]);
    const h = createHarness(false, workspaceRoot);
    const errorFor = async (command: string): Promise<string> => {
      const before = h.out.text().length;
      await h.run(command);
      return h.out.text().slice(before);
    };

    const noGoal = await errorFor("/society form --roster .omega/society/good.json --json");
    expect(noGoal).toContain("society form needs --goal <text> when reading a roster file");
    expect(noGoal).toContain("/society form --goal <text> --roster <roster.json> [--roles <roles.json>] --json");
    expect(await errorFor("/society form --goal g --roster .omega/society/empty.json --json")).toContain("roster is empty; at least one candidate is required");
    expect(await errorFor("/society form --goal g --roster .omega/society/not-candidates.json --json")).toContain("must be a JSON array of SocietyCandidate objects");
    expect(await errorFor("/society form --goal g --roster .omega/society/good.json --roles .omega/society/bad-roles.json --json")).toContain("must be a JSON array of SocietyRole objects with name and description");
    const missing = await errorFor("/society form --goal g --roster .omega/society/missing.json --json");
    expect(missing).toMatch(/missing\.json/);
    expect(await errorFor("/society form --goal g --roster .omega/society/broken.json --json")).toMatch(/broken\.json/);
    expect(await errorFor("/society form --goal g --roster ../outside.json --json")).toMatch(/outside|workspace/i);
    expect(h.calls.delegated).toEqual([]);
    expect(h.calls.persisted).toBe(0);
  });

  it("builds a read-only file-backed society formation proposal from workspace JSON", async () => {
    const workspaceRoot = tempWorkspace();
    mkdirSync(path.join(workspaceRoot, ".omega", "society"), { recursive: true });
    writeFileSync(path.join(workspaceRoot, ".omega", "society", "roster.json"), JSON.stringify([
      { id: "doc-agent", name: "Docs Agent", capabilities: "write release docs and explain rollout risks" },
      { id: "code-agent", name: "Code Agent", capabilities: "implement parser fixes and verify tests" }
    ]));
    writeFileSync(path.join(workspaceRoot, ".omega", "society", "roles.json"), JSON.stringify([
      { name: "documentation", description: "write release docs", required: true },
      { name: "implementation", description: "implement parser fixes", required: true }
    ]));
    const h = createHarness(false, workspaceRoot);

    await h.run("/society form --goal verify release --roster .omega/society/roster.json --roles .omega/society/roles.json --json");

    const form = jsonLines(h.out.text()).find((line) => line.societyForm !== undefined) as {
      societyForm: {
        protocol: string;
        status: string;
        readOnly: boolean;
        executed: boolean;
        planBuilt: boolean;
        deterministic: boolean;
        coreProtocol: string;
        fileReads: {
          roster: { workspaceRelativePath: string; parsedJson: boolean };
          roles: { workspaceRelativePath: string; parsedJson: boolean };
        };
        roster: { source: string; fileRead: boolean; candidates: Array<{ id: string; capabilitiesChars: number }> };
        roles: Array<{ name: string; required: boolean; descriptionChars: number }>;
        plan: {
          protocol: string;
          status: string;
          providerId: string;
          assignments: Array<{ roleName: string; candidateId: string }>;
          bids: unknown[];
        };
        executionPlan: { defaultAction: string; launchesAgents: boolean; launchSupportedNow: boolean; allowedLaunchCommands: string[] };
        sideEffects: { readsFiles: boolean; writesFiles: boolean; launchesAgents: boolean; modelTurns: boolean; network: boolean };
        safety: { readsWorkspaceFiles: boolean; workspaceConfined: boolean; writesFiles: boolean; modelTurn: boolean; liveNetwork: boolean };
      };
    };
    expect(form.societyForm).toMatchObject({
      protocol: "omega-chat-society-inspection/v0",
      status: "formed",
      readOnly: true,
      executed: false,
      planBuilt: true,
      deterministic: true,
      coreProtocol: "omega-society-emergence/v1",
      fileReads: {
        roster: { workspaceRelativePath: ".omega/society/roster.json", parsedJson: true },
        roles: { workspaceRelativePath: ".omega/society/roles.json", parsedJson: true }
      },
      roster: {
        source: "workspace-json",
        fileRead: true,
        candidates: [
          expect.objectContaining({ id: "doc-agent", capabilitiesChars: expect.any(Number) }),
          expect.objectContaining({ id: "code-agent", capabilitiesChars: expect.any(Number) })
        ]
      },
      roles: [
        expect.objectContaining({ name: "documentation", required: true, descriptionChars: expect.any(Number) }),
        expect.objectContaining({ name: "implementation", required: true, descriptionChars: expect.any(Number) })
      ],
      plan: {
        protocol: "omega-society-emergence/v1",
        status: "formed",
        providerId: "capability-scorer",
        assignments: expect.arrayContaining([
          expect.objectContaining({ roleName: "documentation", candidateId: "doc-agent" }),
          expect.objectContaining({ roleName: "implementation", candidateId: "code-agent" })
        ]),
        bids: expect.any(Array)
      },
      executionPlan: {
        defaultAction: "proposal-only",
        launchesAgents: false,
        launchSupportedNow: false,
        allowedLaunchCommands: []
      },
      bridge: {
        protocol: "omega-chat-society-preview-bridge/v0",
        command: "/society form --goal <text> --roster <roster.json> [--roles <roles.json>] --json",
        sourceCommand: "/society form --goal verify release --roster .omega/society/roster.json --roles .omega/society/roles.json --json",
        action: "form",
        status: "formed",
        mode: "workspace-json-society-formation-proposal",
        fileInputsRead: true,
        workspaceConfinedFileReads: true,
        coreProtocol: "omega-society-emergence/v1",
        agentLaunch: false,
        commandExecution: false
      },
      sideEffects: {
        readsFiles: true,
        writesFiles: false,
        launchesAgents: false,
        modelTurns: false,
        network: false
      },
      safety: {
        readsWorkspaceFiles: true,
        workspaceConfined: true,
        writesFiles: false,
        modelTurn: false,
        liveNetwork: false
      }
    });
    expect(h.calls.delegated).toEqual([]);
    expect(h.calls.persisted).toBe(0);
  });

  it("builds a read-only file-backed society optimization proposal from workspace JSON", async () => {
    const workspaceRoot = tempWorkspace();
    mkdirSync(path.join(workspaceRoot, ".omega", "society"), { recursive: true });
    writeFileSync(path.join(workspaceRoot, ".omega", "society", "fitness.json"), JSON.stringify([
      { agentId: "agent-a", taskType: "classify", successRate: 0.9, sampleSize: 10 },
      { agentId: "agent-b", taskType: "classify", successRate: 0.5, sampleSize: 10 },
      { agentId: "agent-a", taskType: "summarize", successRate: 0.4, sampleSize: 10 },
      { agentId: "agent-b", taskType: "summarize", successRate: 0.95, sampleSize: 10 }
    ]));
    writeFileSync(path.join(workspaceRoot, ".omega", "society", "current.json"), JSON.stringify({
      assignments: [
        { taskType: "classify", agentId: "agent-b" },
        { taskType: "summarize", agentId: "agent-a" }
      ]
    }));
    const h = createHarness(false, workspaceRoot);

    await h.run("/society optimize --fitness .omega/society/fitness.json --current .omega/society/current.json --json");

    const optimize = jsonLines(h.out.text()).find((line) => line.societyOptimize !== undefined) as {
      societyOptimize: {
        status: string;
        proposalBuilt: boolean;
        coreProtocol: string;
        fileReads: {
          fitness: { workspaceRelativePath: string; parsedJson: boolean };
          current: { workspaceRelativePath: string; parsedJson: boolean };
        };
        fitness: { signals: number; taskTypes: string[]; agentIds: string[] };
        currentAllocation: { assignments: number };
        proposal: {
          protocol: string;
          applied: boolean;
          rollbackRef: string;
          reassignments: Array<{ taskType: string; toAgentId: string }>;
        };
        sideEffects: { readsFiles: boolean; writesFiles: boolean; schedulesDurableTasks: boolean; modelTurns: boolean };
      };
    };
    expect(optimize.societyOptimize).toMatchObject({
      status: "proposed",
      proposalBuilt: true,
      coreProtocol: "omega-society-optimization/v0",
      fileReads: {
        fitness: { workspaceRelativePath: ".omega/society/fitness.json", parsedJson: true },
        current: { workspaceRelativePath: ".omega/society/current.json", parsedJson: true }
      },
      fitness: {
        signals: 4,
        taskTypes: ["classify", "summarize"],
        agentIds: ["agent-a", "agent-b"]
      },
      currentAllocation: { assignments: 2 },
      proposal: {
        protocol: "omega-society-optimization/v0",
        applied: false,
        rollbackRef: expect.stringMatching(/^restore-allocation:\/\//),
        reassignments: expect.arrayContaining([
          expect.objectContaining({ taskType: "classify", toAgentId: "agent-a" }),
          expect.objectContaining({ taskType: "summarize", toAgentId: "agent-b" })
        ])
      },
      bridge: {
        protocol: "omega-chat-society-preview-bridge/v0",
        command: "/society optimize --fitness <fitness.json> [--current <allocation.json>] --json",
        sourceCommand: "/society optimize --fitness .omega/society/fitness.json --current .omega/society/current.json --json",
        action: "optimize",
        status: "proposed",
        mode: "workspace-json-society-optimization-proposal",
        fileInputsRead: true,
        workspaceConfinedFileReads: true,
        coreProtocol: "omega-society-optimization/v0",
        agentLaunch: false,
        commandExecution: false
      },
      sideEffects: {
        readsFiles: true,
        writesFiles: false,
        schedulesDurableTasks: false,
        modelTurns: false
      }
    });
    expect(h.calls.delegated).toEqual([]);
    expect(h.calls.persisted).toBe(0);
  });

  it("rejects file-backed society reads outside the workspace", async () => {
    const workspaceRoot = tempWorkspace();
    const outsideRoot = tempWorkspace();
    writeFileSync(path.join(outsideRoot, "roster.json"), JSON.stringify([
      { id: "outside", name: "Outside", capabilities: "should not be read" }
    ]));
    const h = createHarness(false, workspaceRoot);

    await h.run(`/society form --goal escape --roster ${path.join(outsideRoot, "roster.json")} --json`);

    expect(commandErrors(h.out.text())).toEqual([
      expect.objectContaining({
        protocol: "omega-chat-command-error/v0",
        token: "/society",
        reason: "invalid-arguments",
        detail: expect.stringContaining("must stay inside the chat workspace")
      })
    ]);
    expect(h.out.text()).not.toContain("should not be read");
    expect(h.calls.delegated).toEqual([]);
    expect(h.calls.persisted).toBe(0);
  });

  it("emits a deterministic read-only society plan for built-in subagents without launching them", async () => {
    const h = createHarness();

    await h.run("/society plan --json");

    const plan = jsonLines(h.out.text()).find((line) => line.societyPlan !== undefined) as {
      societyPlan: {
        protocol: string;
        status: string;
        readOnly: boolean;
        executed: boolean;
        planBuilt: boolean;
        deterministic: boolean;
        validAgentIds: string[];
        safeNextCommands: string[];
        toolScopes: Array<{ agentId: string; runtimeAgentId: string; scope: string; description: string }>;
        parallelWorkPlan: {
          defaultAction: string;
          lanes: Array<{
            agentId: string;
            runtimeAgentId: string;
            toolScope: string;
            defaultAction: string;
            commandTemplates: string[];
          }>;
        };
        safetyPosture: {
          defaultMode: string;
          readOnly: boolean;
          launchesAgents: boolean;
          schedulesDurableTasks: boolean;
          modelTurns: boolean;
          writesFiles: boolean;
          requiresExplicitLaunchCommand: boolean;
        };
        sideEffects: { launchesAgents: boolean; schedulesDurableTasks: boolean; modelTurns: boolean; writesFiles: boolean };
      };
    };

    expect(plan.societyPlan).toMatchObject({
      protocol: "omega-chat-society-parallel-work-plan/v0",
      status: "planned",
      readOnly: true,
      executed: false,
      planBuilt: true,
      deterministic: true,
      validAgentIds: ["researcher", "coder"],
      safeNextCommands: ["/agents --json", "/society --json", "/society plan --json", "/tasks --json"],
      safetyPosture: {
        defaultMode: "read-only-plan",
        readOnly: true,
        launchesAgents: false,
        schedulesDurableTasks: false,
        modelTurns: false,
        writesFiles: false,
        requiresExplicitLaunchCommand: true
      },
      sideEffects: {
        launchesAgents: false,
        schedulesDurableTasks: false,
        modelTurns: false,
        writesFiles: false
      }
    });
    expect(plan.societyPlan.toolScopes).toEqual([
      expect.objectContaining({
        agentId: "researcher",
        runtimeAgentId: "chat-sub-researcher",
        scope: "read-only"
      }),
      expect.objectContaining({
        agentId: "coder",
        runtimeAgentId: "chat-sub-coder",
        scope: "all"
      })
    ]);
    expect(plan.societyPlan.parallelWorkPlan).toMatchObject({
      defaultAction: "receipt-only",
      lanes: [
        expect.objectContaining({
          agentId: "researcher",
          runtimeAgentId: "chat-sub-researcher",
          toolScope: "read-only",
          defaultAction: "not-run",
          commandTemplates: ["/delegate researcher <task> --json", "/background researcher <task> --json"]
        }),
        expect.objectContaining({
          agentId: "coder",
          runtimeAgentId: "chat-sub-coder",
          toolScope: "all",
          defaultAction: "not-run",
          commandTemplates: ["/delegate coder <task> --json", "/background coder <task> --json"]
        })
      ]
    });
    expect(h.calls.delegated).toEqual([]);
    expect(h.calls.persisted).toBe(0);
  });

  it("returns durable-task schedule guidance without scheduling work", async () => {
    const h = createHarness();

    await h.run("/society schedule-plan --json");

    const schedule = jsonLines(h.out.text()).find((line) => line.societySchedulePlan !== undefined) as {
      societySchedulePlan: {
        protocol: string;
        status: string;
        planBuilt: boolean;
        executed: boolean;
        cliCommand: string;
        dueRun: { executed: boolean; chatV1: string };
        sideEffects: { schedulesDurableTasks: boolean; writesFiles: boolean; launchesAgents: boolean };
      };
    };

    expect(schedule.societySchedulePlan).toMatchObject({
      protocol: "omega-chat-society-schedule-plan/v0",
      status: "guidance",
      planBuilt: false,
      executed: false,
      cliCommand: "omega durable-task schedule-plan --schedule-id <id> --task-id <id> [--cadence manual|interval|hourly|daily|weekly|release] --json",
      dueRun: { executed: false, chatV1: "not-run" },
      sideEffects: { schedulesDurableTasks: false, writesFiles: false, launchesAgents: false },
      bridge: {
        protocol: "omega-chat-society-preview-bridge/v0",
        command: "/society schedule-plan --json",
        sourceCommand: "/society schedule-plan --json",
        action: "schedule-plan",
        mode: "guidance-only-society-schedule-plan",
        planBuilt: false,
        durableScheduleWritten: false,
        commandExecution: false
      }
    });
    expect(h.calls.delegated).toEqual([]);
    expect(h.calls.persisted).toBe(0);
  });

  it("builds a deterministic durable-task schedule preview without queueing due-run", async () => {
    const h = createHarness();

    await h.run(
      "/society schedule-plan --schedule-id nightly --task-id release --cadence manual --now 2026-06-20T00:00:00.000Z --json"
    );

    const schedule = jsonLines(h.out.text()).find((line) => line.societySchedulePlan !== undefined) as {
      societySchedulePlan: {
        status: string;
        planBuilt: boolean;
        executed: boolean;
        plan: { scheduleId: string; taskId: string; cadence: string; generatedAt: string };
        dueRun: { executed: boolean; chatV1: string };
        sideEffects: { schedulesDurableTasks: boolean };
      };
    };

    expect(schedule.societySchedulePlan).toMatchObject({
      status: "planned",
      planBuilt: true,
      executed: false,
      plan: {
        scheduleId: "nightly",
        taskId: "release",
        cadence: "manual",
        generatedAt: "2026-06-20T00:00:00.000Z"
      },
      dueRun: { executed: false, chatV1: "not-run" },
      sideEffects: { schedulesDurableTasks: false },
      bridge: {
        protocol: "omega-chat-society-preview-bridge/v0",
        command: "/society schedule-plan --schedule-id <id> --task-id <id> --json",
        sourceCommand: "/society schedule-plan --schedule-id nightly --task-id release --cadence manual --now 2026-06-20T00:00:00.000Z --json",
        action: "schedule-plan",
        mode: "durable-task-schedule-plan-preview",
        planBuilt: true,
        durableScheduleWritten: false,
        commandExecution: false
      }
    });
    expect(h.calls.delegated).toEqual([]);
    expect(h.calls.persisted).toBe(0);
  });

  it("rejects schedule-plan file output from chat", async () => {
    const h = createHarness();

    await h.run("/society schedule-plan --schedule-id nightly --task-id release --out plan.json --json");

    expect(commandErrors(h.out.text())[0]).toEqual(expect.objectContaining({
      token: "/society",
      reason: "unexpected-arguments",
      detail: "--out is not accepted from chat because it writes a file"
    }));
    expect(h.calls.delegated).toEqual([]);
    expect(h.calls.persisted).toBe(0);
  });
});

describe("/delegate model admission", () => {
  it("runs an agent's own model only once admitted, and the chat model when nothing checked it", async () => {
    const researcher = CHAT_SUBAGENTS.find((agent) => agent.id === "researcher")!;
    const models: string[] = [];
    const harness = createHarness(false, "/fixture/workspace", undefined, {
      subagents: [{ ...researcher, model: "unvetted:model" }],
      runSubAgent: async (spec) => { models.push(spec.model); return { content: "done" } as unknown as RunOutput; }
    });
    await harness.run("/delegate researcher inspect retry flow");
    expect(models).toEqual(["fixture-capture"]);
  });
});
