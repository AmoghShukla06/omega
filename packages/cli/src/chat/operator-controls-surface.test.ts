import { describe, expect, it } from "vitest";
import type { ChatSlashCommand } from "../chat-slash-registry.js";
import { applyOperatorControlFrame, createDefaultChatOperatorState, formatOperatorOneLine, operatorSnapshot } from "./operator-state.js";
import { createOperatorControlSlashCommands, OPERATOR_CONTROL_PROTOCOL } from "./operator-controls-surface.js";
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

function createHarness(globalJson = false, workflowReceipt?: ChatWorkflowTurnReceipt) {
  const out = capture();
  const state = createDefaultChatOperatorState();
  const commands = createOperatorControlSlashCommands({
    io: { stdout: out.stdout },
    json: globalJson,
    rich: true,
    state,
    ...(workflowReceipt !== undefined ? { getLastWorkflowReceipt: () => workflowReceipt } : {})
  });
  return {
    out,
    state,
	    run(line: string): void {
	      const token = line.trim().split(/\s+/, 1)[0] ?? "";
	      const command = commands.find((candidate): candidate is ChatSlashCommand<unknown> => candidate.name === token || (candidate.aliases ?? []).includes(token));
	      if (command === undefined) {
	        throw new Error(`No command for ${line}`);
	      }
      void command.run(line, {});
    }
  };
}

function jsonLines(output: string): unknown[] {
  return output
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line) as unknown);
}

describe("operator control slash commands", () => {
  it("emits typed JSON command errors for malformed one-value controls before mutating state", () => {
    for (const { line, token } of [
	      { line: "/raw maybe --json", token: "/raw" },
	      { line: "/verbose maybe --json", token: "/verbose" },
	      { line: "/fast on later --json", token: "/fast" },
      { line: "/fast turbo --json", token: "/fast" },
      { line: "/effort huge --json", token: "/effort" },
      { line: "/effort fast deep --json", token: "/effort" }
    ]) {
      const h = createHarness();
	      const before = { rawMode: h.state.rawMode, verboseMode: h.state.verboseMode, fastMode: h.state.fastMode, effort: h.state.effort };

      h.run(line);

	      expect({ rawMode: h.state.rawMode, verboseMode: h.state.verboseMode, fastMode: h.state.fastMode, effort: h.state.effort }).toEqual(before);
      expect(jsonLines(h.out.text())[0]).toEqual({
        commandError: expect.objectContaining({
          protocol: "omega-chat-command-error/v0",
          input: line,
          token,
          reason: "invalid-arguments",
          args: line.split(/\s+/).slice(1).join(" "),
          valid: expect.arrayContaining(["--json"]),
          next: {
            help: `/help ${token.slice(1)}`,
            commandsJson: `/commands ${token.slice(1)} --json`
          }
        })
      });
    }
  });

  it("uses global JSON mode for malformed operator controls", () => {
    const h = createHarness(true);

    h.run("/raw maybe");

    expect(h.state.rawMode).toBe(false);
    expect(jsonLines(h.out.text())[0]).toEqual({
      commandError: expect.objectContaining({
        protocol: "omega-chat-command-error/v0",
        input: "/raw maybe",
        token: "/raw",
        reason: "invalid-arguments",
        args: "maybe"
      })
    });
  });

  it("prints clear human errors for malformed operator controls", () => {
    const h = createHarness();

    h.run("/effort huge");

    expect(h.state.effort).toBe("medium");
    expect(h.out.text()).toContain("Command not run: /effort expected off|low|medium|high|xhigh|max.");
    expect(h.out.text()).toContain("Arguments: huge");
    expect(h.out.text()).toContain("Search: /help effort");
  });

  it("reports /fast status without mutating operator state", () => {
    const h = createHarness();
    h.state.effort = "high";

    h.run("/fast status --json");
    h.run("/fast on --json");
    h.run("/fast status --json");
    h.run("/fast off --json");
    h.run("/fast --json");

    const records = jsonLines(h.out.text());
    expect(records[0]).toEqual({
      fast: expect.objectContaining({
        protocol: OPERATOR_CONTROL_PROTOCOL,
        command: "/fast status",
        status: "off",
        fastMode: false,
        effort: "high",
        effectiveEffort: "high"
      })
    });
    expect(records[2]).toEqual({
      fast: expect.objectContaining({
        protocol: OPERATOR_CONTROL_PROTOCOL,
        command: "/fast status",
        status: "on",
        fastMode: true,
        effort: "low",
        effectiveEffort: "low"
      })
    });
    // GATE-RW-204: this assertion used to read "medium" — it had frozen the reset-to-default bug as
    // the contract. Fast mode is temporary, so leaving it owes back the `high` it displaced above.
    expect(records[4]).toEqual({
      fast: expect.objectContaining({
        protocol: OPERATOR_CONTROL_PROTOCOL,
        command: "/fast status",
        status: "off",
        fastMode: false,
        effort: "high",
        effectiveEffort: "high"
      })
    });
  });

  it("threads latest workflow cockpit evidence through operator steering receipts", () => {
    const workflowReceipt = operatorWorkflowReceipt();
    const h = createHarness(false, workflowReceipt);

    h.run("/fast status --json");
    h.run("/goal ship autonomous chat --json");
    h.run("/side preserve society evidence --json");

    const expectedWorkflow = {
      summary: "needs setup: next action Inspect /fast status --json and /goal before claiming operator steering readiness.",
      blocker: "needs setup: next action Inspect /fast status --json and /goal before claiming operator steering readiness.",
      inspect: "/route last --json",
      control: "/route elastic|auto|direct|organism|society",
      last: { available: true }
    };
    expect(jsonLines(h.out.text())).toMatchObject([
      { fast: { command: "/fast status", workflow: expectedWorkflow } },
      { goal: { goal: "ship autonomous chat", workflow: expectedWorkflow } },
      { side: { ok: true, notes: ["preserve society evidence"], workflow: expectedWorkflow } }
    ]);

    const human = createHarness(false, workflowReceipt);
    human.run("/goal");
    human.run("/side");
    expect(human.out.text()).toContain("workflow: needs setup: next action Inspect /fast status --json and /goal before claiming operator steering readiness.");
  });

  it("/goal status and /goal show READ the goal — they never set it to the literal word", () => {
    const h = createHarness();

    h.run("/goal status");
    expect(h.state.goal).toBeUndefined();
    h.run("/goal ship chat polish");
    h.run("/goal status --json");
    h.run("/goal SHOW");
    expect(h.state.goal).toBe("ship chat polish");
    expect(jsonLines(h.out.text())).toEqual(expect.arrayContaining([
      expect.objectContaining({ goal: expect.objectContaining({ goal: "ship chat polish" }) })
    ]));
    // A multi-word goal that merely starts with the word is still a goal.
    h.run("/goal status page redesign");
    expect(h.state.goal).toBe("status page redesign");
  });

	  it("preserves valid operator control receipts and free-form controls", () => {
	    const h = createHarness();

	    h.run("/raw on --json");
	    h.run("/verbose on --json");
	    h.run("/details off --json");
	    h.run("/fast on --json");
    h.run("/effort high --json");
    h.run("/goal ship chat polish --json");

	    expect(h.state.rawMode).toBe(true);
	    expect(h.state.verboseMode).toBe(false);
	    expect(h.state.fastMode).toBe(false);
    expect(h.state.effort).toBe("high");
    expect(h.state.goal).toBe("ship chat polish");
    expect(jsonLines(h.out.text())).toEqual(expect.arrayContaining([
	      expect.objectContaining({ raw: expect.objectContaining({ protocol: OPERATOR_CONTROL_PROTOCOL, rawMode: true }) }),
	      expect.objectContaining({ verbose: expect.objectContaining({ protocol: OPERATOR_CONTROL_PROTOCOL, verboseMode: true }) }),
	      expect.objectContaining({ verbose: expect.objectContaining({ protocol: OPERATOR_CONTROL_PROTOCOL, verboseMode: false }) }),
	      expect.objectContaining({ fast: expect.objectContaining({ protocol: OPERATOR_CONTROL_PROTOCOL, fastMode: true }) }),
      expect.objectContaining({ effort: expect.objectContaining({ protocol: OPERATOR_CONTROL_PROTOCOL, effort: "high", fastMode: false, effectiveEffort: "high" }) }),
      expect.objectContaining({ goal: expect.objectContaining({ protocol: OPERATOR_CONTROL_PROTOCOL, goal: "ship chat polish" }) })
    ]));
  });

  it("preserves literal JSON flag text inside free-form operator controls", () => {
    const personality = createHarness();

    personality.run("/personality --json precise --json but literal --json");

    expect(personality.state.personality).toBe("precise --json but literal");
    expect(jsonLines(personality.out.text())).toEqual([
      { personality: { protocol: OPERATOR_CONTROL_PROTOCOL, personality: "precise --json but literal" } }
    ]);

    const outputStyle = createHarness();

    outputStyle.run("/output-style --json terse --json sections --json");

    expect(outputStyle.state.outputStyle).toBe("terse --json sections");
    expect(outputStyle.state.personality).toBe("default");
    expect(jsonLines(outputStyle.out.text())).toEqual([
      { "output-style": { protocol: OPERATOR_CONTROL_PROTOCOL, outputStyle: "terse --json sections" } }
    ]);

    const goal = createHarness();

    goal.run("/goal --json ship --json operator controls --json");

    expect(goal.state.goal).toBe("ship --json operator controls");
    expect(jsonLines(goal.out.text())).toEqual([
      { goal: { protocol: OPERATOR_CONTROL_PROTOCOL, goal: "ship --json operator controls" } }
    ]);

    const side = createHarness();

    side.run("/side --json preserve --json local state --json");

    expect(side.state.sideNotes).toEqual(["preserve --json local state"]);
    expect(jsonLines(side.out.text())).toEqual([
      { side: { protocol: OPERATOR_CONTROL_PROTOCOL, ok: true, notes: ["preserve --json local state"] } }
    ]);
  });

  it("keeps response-style reset values valid with JSON controls", () => {
    const personality = createHarness();
    personality.state.personality = "precise";

    personality.run("/personality --json reset --json");

    expect(personality.state.personality).toBe("default");
    expect(jsonLines(personality.out.text())).toEqual([
      { personality: { protocol: OPERATOR_CONTROL_PROTOCOL, personality: "default" } }
    ]);

    const outputStyle = createHarness();
    outputStyle.state.outputStyle = "terse";

    outputStyle.run("/output-style default --json");

    expect(outputStyle.state.outputStyle).toBe("default");
    expect(jsonLines(outputStyle.out.text())).toEqual([
      { "output-style": { protocol: OPERATOR_CONTROL_PROTOCOL, outputStyle: "default" } }
    ]);
  });

  it("keeps /personality and /output-style as two settings (f0009 flow-mz-operator-steering)", () => {
    // Both commands used to write state.personality, so `/output-style bullet points` silently
    // replaced `/personality terse` and the model frame carried only the style.
    const h = createHarness();
    h.run("/personality terse");
    h.run("/output-style bullet points");
    expect(h.state.personality).toBe("terse");
    expect(h.state.outputStyle).toBe("bullet points");
    h.run("/personality");
    h.run("/style");
    const text = h.out.text();
    expect(text).toMatch(/personality:\s+personality=terse\n[\s\S]*output-style:\s+outputStyle=bullet points\n[\s\S]*personality:\s+personality=terse\n[\s\S]*output-style:\s+outputStyle=bullet points/);
    expect(text).not.toContain("personality=bullet points");
    const frame = applyOperatorControlFrame("how do I run the tests?", h.state);
    expect(frame).toContain("Personality: terse.");
    expect(frame).toContain("Output style: bullet points.");
    expect(formatOperatorOneLine(operatorSnapshot(h.state))).toContain("personality=terse");
    expect(formatOperatorOneLine(operatorSnapshot(h.state))).toContain("style=bullet points");
    h.run("/output-style default");
    expect(h.state.outputStyle).toBe("default");
    expect(h.state.personality).toBe("terse");
    expect(applyOperatorControlFrame("x", h.state)).not.toContain("Output style:");
  });
});

function operatorWorkflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "operator steering integration work",
      signalCount: 3,
      signals: ["operator", "goal", "workflow"],
      suggestedTool: "run_task_tree"
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status-operator-control",
        ok: false,
        fullCapabilityVisible: false,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        nextActions: ["Inspect /fast status --json and /goal before claiming operator steering readiness."]
      },
      taskTree: {
        expected: true,
        toolCalled: true,
        toolName: "run_task_tree",
        phase: "drive",
        stopReason: "preflight-blocked",
        laneMix: {
          nodeCount: 3,
          lanes: ["coder", "direct", "society"],
          researcherLaneCount: 0,
          coderLaneCount: 1,
          societyLaneCount: 1,
          directLaneCount: 1,
          backgroundLaneCount: 1,
          fullOrganismLaneMix: false
        }
      }
    }
  };
}
