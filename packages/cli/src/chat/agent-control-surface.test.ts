import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createDefaultChatOperatorState } from "./operator-state.js";
import { createAgentControlSlashCommand } from "./agent-control-surface.js";
import { AGENT_CONTROL_PROTOCOL } from "./status-formatters.js";
import type { ChatSubAgentDescriptor } from "./subagents.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

const SUBAGENTS: readonly ChatSubAgentDescriptor[] = [
  {
    id: "researcher",
    name: "Researcher",
    scope: "read-only",
    instructions: "Read-only test agent."
  },
  {
    id: "coder",
    name: "Coder",
    scope: "all",
    instructions: "Writable test agent."
  }
];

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

function createHarness(
  globalJson = false,
  workflowReceipt?: ChatWorkflowTurnReceipt,
  options: { readonly workspaceRoot?: string; readonly confirm?: NonNullable<import("./types.js").ChatCommandIo["confirm"]> } = {}
) {
  const out = capture();
  const state = createDefaultChatOperatorState();
  const command = createAgentControlSlashCommand<unknown>({
    io: { stdout: out.stdout, ...(options.confirm !== undefined ? { confirm: options.confirm } : {}) },
    json: globalJson,
    mainAgentId: "omega-chat",
    currentAgentId: "interactive-agent",
    model: "fixture-model",
    state,
    subagents: [...SUBAGENTS],
    ...(options.workspaceRoot !== undefined ? { workspaceRoot: options.workspaceRoot } : {}),
    ...(workflowReceipt !== undefined ? { getLastWorkflowReceipt: () => workflowReceipt } : {})
  });
  return {
    out,
    state,
    run(line: string): Promise<void> {
      return Promise.resolve(command.run(line, {}));
    }
  };
}

function jsonLines(output: string): unknown[] {
  return output
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line) as unknown);
}

describe("agent control slash command", () => {
  it("preserves bare and JSON status display without mutating state", () => {
    const h = createHarness();
    h.state.activeAgent = "researcher";

    h.run("/agent");

    expect(h.state.activeAgent).toBe("researcher");
    expect(h.out.text()).toContain("agent:");
    expect(h.out.text()).toContain("preferred  researcher");
    expect(h.out.text()).toContain("researcher read-only");

    const json = createHarness();
    json.state.activeAgent = "coder";

    json.run("/agent --json");

    expect(json.state.activeAgent).toBe("coder");
    expect(jsonLines(json.out.text())[0]).toEqual({
      agent: {
        protocol: AGENT_CONTROL_PROTOCOL,
        main: "omega-chat",
        model: "fixture-model",
        preferred: "coder",
        lanes: [
          { id: "researcher", name: "Researcher", scope: "read-only" },
          { id: "coder", name: "Coder", scope: "all" }
        ]
      }
    });
  });

  it("threads latest workflow cockpit evidence through status and lane-switch receipts", () => {
    const receipt = agentWorkflowReceipt();
    const h = createHarness(false, receipt);

    h.run("/agent --json");
    h.run("/agent researcher --json");

    const lines = jsonLines(h.out.text()) as Array<{ agent: { workflow?: { summary: string; blocker?: string; last: { available: boolean } } } }>;
    const expectedWorkflow = {
      summary: "needs setup: next action Inspect /agent --json before claiming preferred lane readiness.",
      blocker: "needs setup: next action Inspect /agent --json before claiming preferred lane readiness.",
      last: { available: true }
    };
    expect(lines[0]!.agent.workflow).toMatchObject(expectedWorkflow);
    expect(lines[1]!.agent.workflow).toMatchObject(expectedWorkflow);

    const human = createHarness(false, receipt);
    human.run("/agent");
    human.run("/agent coder");
    expect(human.out.text()).toContain("workflow   needs setup: next action Inspect /agent --json before claiming preferred lane readiness.");
    expect(human.out.text()).toContain("workflow: needs setup: next action Inspect /agent --json before claiming preferred lane readiness.");
  });

  it("emits typed JSON command errors for invalid args before mutating state", () => {
    for (const { line, detail, globalJson } of [
      { line: "/agent researcher coder --json", detail: "expected one lane or id", globalJson: false },
      { line: "/agent nobody --json", detail: "unknown lane/id 'nobody'", globalJson: false },
      { line: "/agent nowhere", detail: "unknown lane/id 'nowhere'", globalJson: true }
    ]) {
      const h = createHarness(globalJson);
      h.state.activeAgent = "coder";

      h.run(line);

      expect(h.state.activeAgent).toBe("coder");
      expect(jsonLines(h.out.text())[0]).toEqual({
        commandError: expect.objectContaining({
          protocol: "omega-chat-command-error/v0",
          input: line,
          token: "/agent",
          reason: "invalid-arguments",
          args: line.split(/\s+/).slice(1).join(" "),
          detail,
          valid: expect.arrayContaining(["main", "omega-chat", "interactive-agent", "researcher", "coder", "--json"]),
          examples: expect.arrayContaining(["/agent", "/agent --json", "/agent main"]),
          next: {
            help: "/help agent",
            commandsJson: "/commands agent --json"
          }
        })
      });
    }
  });

  it("prints clear human errors for invalid args before mutating state", () => {
    const h = createHarness();
    h.state.activeAgent = "researcher";

    h.run("/agent nobody");
    h.run("/agent researcher coder");

    expect(h.state.activeAgent).toBe("researcher");
    expect(h.out.text()).toContain("Command not run: /agent unknown lane/id 'nobody'.");
    expect(h.out.text()).toContain("Command not run: /agent expected one lane or id.");
    expect(h.out.text()).toContain("Arguments: nobody");
    expect(h.out.text()).toContain("Arguments: researcher coder");
    expect(h.out.text()).toContain("Valid: main | omega-chat | interactive-agent | researcher | coder | new <description> | --json");
    expect(h.out.text()).toContain("Try: /agent | /agent --json | /agent main | /agent new tutor for algebra | /agent researcher --json");
    expect(h.out.text()).toContain("Search: /help agent");
  });

  it("creates a role from a one-line description only after confirmation", async () => {
    const workspaceRoot = mkdtempSync(path.join(tmpdir(), "omega-agent-role-"));
    try {
      const requests: unknown[] = [];
      const h = createHarness(false, undefined, {
        workspaceRoot,
        confirm: async (request) => {
          requests.push(request);
          return true;
        }
      });

      await h.run("/agent new algebra tutor");

      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({ detail: expect.stringContaining('"instructions": "algebra tutor"') });
      expect(h.state.activeAgent).toBe("algebra-tutor");
      expect(h.out.text()).toContain("agent: created algebra-tutor");
      expect(h.out.text()).toContain(".omega/agents/algebra-tutor.json");
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  it("does not create a role without confirmation", async () => {
    const workspaceRoot = mkdtempSync(path.join(tmpdir(), "omega-agent-role-"));
    try {
      const h = createHarness(true, undefined, { workspaceRoot });

      await h.run("/agent new UI reviewer");

      expect(h.state.activeAgent).toBeUndefined();
      expect(JSON.parse(h.out.text())).toMatchObject({ agent: { created: false, reason: "confirmation-required" } });
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  it("preserves valid lane switches and main/current agent id resets", async () => {
    const h = createHarness();

    h.run("/agent researcher --json");
    expect(h.state.activeAgent).toBe("researcher");

    h.run("/agent coder");
    expect(h.state.activeAgent).toBe("coder");

    h.run("/agent omega-chat --json");
    expect(h.state.activeAgent).toBeUndefined();

    h.state.activeAgent = "researcher";
    h.run("/agent interactive-agent --json");
    expect(h.state.activeAgent).toBeUndefined();

    h.state.activeAgent = "coder";
    h.run("/agent main");
    expect(h.state.activeAgent).toBeUndefined();

    expect(jsonLines(h.out.text())).toEqual(expect.arrayContaining([
      { agent: { protocol: AGENT_CONTROL_PROTOCOL, activeAgent: "researcher", scope: "read-only" } },
      { agent: { protocol: AGENT_CONTROL_PROTOCOL, activeAgent: "main" } }
    ]));
    expect(h.out.text()).toContain("agent: activeAgent=coder");
    expect(h.out.text()).toContain("agent: activeAgent=main");
  });
});

function agentWorkflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "agent lane control integration work",
      signalCount: 3,
      signals: ["agent", "lane", "workflow"],
      suggestedTool: "run_task_tree"
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status-agent-control",
        ok: false,
        fullCapabilityVisible: false,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        nextActions: ["Inspect /agent --json before claiming preferred lane readiness."]
      },
      taskTree: {
        expected: true,
        toolCalled: true,
        toolName: "run_task_tree",
        phase: "drive",
        stopReason: "preflight-blocked",
        laneMix: {
          nodeCount: 3,
          lanes: ["researcher", "coder", "society"],
          researcherLaneCount: 1,
          coderLaneCount: 1,
          societyLaneCount: 1,
          directLaneCount: 0,
          backgroundLaneCount: 2,
          fullOrganismLaneMix: false
        }
      }
    }
  };
}
