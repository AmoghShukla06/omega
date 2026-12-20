import type { Message } from "@omega/core";
import { describe, expect, it } from "vitest";
import { taskTreeBackgroundContinuationPrompt } from "./task-tree-continuation-hint.js";
import { appendTurnPromptContext } from "./turn-prompt-context.js";
import { buildChatWorkflowRunInput } from "./workflow-run-input.js";
import { parseChatWorkflowTurnRouteControl } from "./workflow-turn-route.js";
import { parseChatWorkflowStatusInspectionControl } from "./workflow-status-inspection-control.js";
import { parseChatWorkflowTaskTreeContinuationControl } from "./workflow-task-tree-continuation-control.js";

describe("workflow run input builder", () => {
  it("consumes a host-owned merge directly even with a persistent organism preference", () => {
    const built = buildChatWorkflowRunInput({
      input: "Review this background-lane artifact",
      routeText: "/merge-task bg-1",
      history: [],
      override: "organism",
      backgroundMerge: true,
      societyRoutesViaTaskTree: true,
      preferredOrganismTaskTreeRoute: "elastic",
    });
    expect(built.route).toEqual({ routeMode: "direct", source: "continuation" });
    expect(built.routeControl).toBeUndefined();
    expect(built.runInput).toEqual({ input: "Review this background-lane artifact" });
  });

  it("preserves direct turns without adding route control", () => {
    const prior: Message[] = [{ role: "user", content: "hello" }];
    const built = buildChatWorkflowRunInput({
      input: "hello",
      routeText: "hello",
      history: prior,
      sessionId: "s1",
      workspaceId: "w1",
    });

    expect(built.choice.route).toBe("direct");
    expect(built.route.routeMode).toBe("auto");
    expect(built.routeControl).toBeUndefined();
    expect(built.runInput).toEqual({
      input: "hello",
      sessionId: "s1",
      workspaceId: "w1",
      history: prior,
    });
  });

  it("keeps signal-heavy coding prompts free of run_task_tree control by default", () => {
    const built = buildChatWorkflowRunInput({
      input: "refactor utils.py and add tests",
      routeText: "refactor utils.py and add tests",
      history: [],
    });

    expect(built.choice.route).toBe("direct");
    expect(built.choice.signalRoute).toBe("organism");
    expect(built.route.routeMode).toBe("auto");
    expect(built.routeControl).toBeUndefined();
    expect(built.runInput.history).toBeUndefined();
  });

  it("adds transient developer control for organism turns without changing input text when signal auto-routing is opted in", () => {
    const prior: Message[] = [{ role: "assistant", content: "ready" }];
    const built = buildChatWorkflowRunInput({
      organismAutoRoute: true,
      input: "operator-framed model input",
      routeText: "wire memory and tools in parallel across reusable components",
      history: prior,
      sessionId: "s2",
      workspaceId: "w2",
    });

    expect(built.choice.route).toBe("organism");
    expect(built.route.routeMode).toBe("organism");
    expect(built.runInput.input).toBe("operator-framed model input");
    expect(built.runInput.history).toHaveLength(2);
    expect(built.runInput.history?.[0]).toBe(prior[0]);
    const control = built.runInput.history?.[1];
    expect(control?.role).toBe("developer");
    expect(parseChatWorkflowTurnRouteControl(String(control?.content))).toMatchObject({
      route: "organism",
      source: "classifier",
      suggestedTool: "run_task_tree",
      taskTreeRoute: "elastic",
      complexitySignals: expect.arrayContaining([
        "multi-file or cross-component implementation",
        "parallel/backgroundable lanes",
        "memory, tool, MCP, platform, or society integration",
      ]),
    });
  });

  it("routes frontier chat-OS prompts into run_task_tree control when signal auto-routing is opted in", () => {
    const built = buildChatWorkflowRunInput({
      organismAutoRoute: true,
      input: "Perfect the Omega chat OS so it can do any task using full capability.",
      routeText: "Perfect the Omega chat OS so it can do any task using full capability.",
      history: [],
    });

    expect(built.choice.route).toBe("organism");
    expect(built.route.routeMode).toBe("organism");
    const parsed = parseChatWorkflowTurnRouteControl(String(built.runInput.history?.[0]?.content));
    expect(parsed).toMatchObject({
      route: "organism",
      source: "classifier",
      suggestedTool: "run_task_tree",
      taskTreeRoute: "elastic",
      complexitySignals: expect.arrayContaining([
        "frontier autonomous chat-system work",
      ]),
    });
  });

  it("routes typo-heavy owner chat-OS goals into full organism run_task_tree control", () => {
    const prompt =
      "problem with chat is, it has not intergted all the compoenets, all three based breadkdown and " +
      "socity in a good way. prefect the chat os so it can do any task using the full capability of omega, " +
      "with elastic socity and all the tasks distirbution in place. it becomes tter than any hermes / claw-bot / codex";
    const built = buildChatWorkflowRunInput({
      input: prompt,
      routeText: prompt,
      history: [],
    });

    expect(built.choice.route).toBe("organism");
    expect(built.choice.explicitOrganismRequest).toBe(true);
    expect(built.route.routeMode).toBe("organism");
    expect(built.statusControl).toBeUndefined();
    const parsed = parseChatWorkflowTurnRouteControl(String(built.runInput.history?.[0]?.content));
    expect(parsed).toMatchObject({
      route: "organism",
      source: "classifier",
      suggestedTool: "run_task_tree",
      taskTreeRoute: "elastic",
      complexitySignals: expect.arrayContaining([
        "multi-file or cross-component implementation",
        "parallel/backgroundable lanes",
        "memory, tool, MCP, platform, or society integration",
        "frontier autonomous chat-system work",
      ]),
    });
  });

  it("keeps the exact repository-review regression prompt direct without run_task_tree control", () => {
    const prompt = "can you first check all the code in this dir and then tell me how can i improve the code";
    const built = buildChatWorkflowRunInput({
      input: prompt,
      routeText: prompt,
      history: [],
    });

    expect(built.choice.route).toBe("direct");
    expect(built.choice.suggestedTool).toBeUndefined();
    expect(built.choice.signals.map((signal) => signal.id)).toContain("feature_inventory");
    expect(built.route).toEqual({ routeMode: "auto", source: "auto" });
    expect(built.routeControl).toBeUndefined();
    expect(built.statusControl).toBeUndefined();
    expect(built.runInput).toEqual({ input: prompt });
  });

  it("routes chat-command structural refactor prompts into run_task_tree control when signal auto-routing is opted in", () => {
    const prompt = "the chat-command is becoming really big. can we have a folder and split the code into multiple files?";
    const built = buildChatWorkflowRunInput({
      organismAutoRoute: true,
      input: prompt,
      routeText: prompt,
      history: [],
    });

    expect(built.choice.route).toBe("organism");
    expect(built.route.routeMode).toBe("organism");
    const parsed = parseChatWorkflowTurnRouteControl(String(built.runInput.history?.[0]?.content));
    expect(parsed).toMatchObject({
      route: "organism",
      source: "classifier",
      suggestedTool: "run_task_tree",
      taskTreeRoute: "elastic",
      complexitySignals: expect.arrayContaining([
        "multi-file or cross-component implementation",
        "parallel/backgroundable lanes",
      ]),
    });
  });

  it("routes autonomous all-component wiring prompts into run_task_tree control when signal auto-routing is opted in", () => {
    const prompt = "wire all components so chat works autonomously with memory, society, tools, task distribution, and safety features";
    const built = buildChatWorkflowRunInput({
      organismAutoRoute: true,
      input: prompt,
      routeText: prompt,
      history: [],
    });

    expect(built.choice.route).toBe("organism");
    expect(built.route.routeMode).toBe("organism");
    const parsed = parseChatWorkflowTurnRouteControl(String(built.runInput.history?.[0]?.content));
    expect(parsed).toMatchObject({
      route: "organism",
      source: "classifier",
      suggestedTool: "run_task_tree",
      taskTreeRoute: "elastic",
      complexitySignals: expect.arrayContaining([
        "multi-file or cross-component implementation",
        "parallel/backgroundable lanes",
        "memory, tool, MCP, platform, or society integration",
        "frontier autonomous chat-system work",
        "long-running or safety-gated work",
      ]),
    });
  });

  it("routes distributed subagent worktree prompts into run_task_tree control when signal auto-routing is opted in", () => {
    const prompt = "create subagents as teams, give each a small goal on its own git tree, then merge incremental pieces";
    const built = buildChatWorkflowRunInput({
      organismAutoRoute: true,
      input: prompt,
      routeText: prompt,
      history: [],
    });

    expect(built.choice.route).toBe("organism");
    expect(built.route.routeMode).toBe("organism");
    const parsed = parseChatWorkflowTurnRouteControl(String(built.runInput.history?.[0]?.content));
    expect(parsed).toMatchObject({
      route: "organism",
      source: "classifier",
      suggestedTool: "run_task_tree",
      taskTreeRoute: "elastic",
      complexitySignals: expect.arrayContaining([
        "parallel/backgroundable lanes",
        "distributed subagent team/worktree workflow",
        "dependent steps or phased rollout",
        "long-running or safety-gated work",
      ]),
    });
  });

  it("routes parallel roadmap plus benchmark workstream prompts into run_task_tree control when signal auto-routing is opted in", () => {
    const prompt = "can we have 2 things in parallel, working on roadmpa and the terminal bench work";
    const built = buildChatWorkflowRunInput({
      organismAutoRoute: true,
      input: prompt,
      routeText: prompt,
      history: [],
    });

    expect(built.choice.route).toBe("organism");
    expect(built.route.routeMode).toBe("organism");
    const parsed = parseChatWorkflowTurnRouteControl(String(built.runInput.history?.[0]?.content));
    expect(parsed).toMatchObject({
      route: "organism",
      source: "classifier",
      suggestedTool: "run_task_tree",
      taskTreeRoute: "elastic",
      complexitySignals: expect.arrayContaining([
        "parallel/backgroundable lanes",
        "parallel roadmap and benchmark workstreams",
        "roadmap, handoff, or acceptance-proof work",
      ]),
    });
  });

  it("routes RSI docs and transcript inventory prompts into run_task_tree control when signal auto-routing is opted in", () => {
    const prompt = "study the RSI implementation, docs, and full transcript, then tell me how much of the distributed RSI loop is done without changing code";
    const built = buildChatWorkflowRunInput({
      organismAutoRoute: true,
      input: prompt,
      routeText: prompt,
      history: [],
    });

    expect(built.choice.route).toBe("organism");
    expect(built.route.routeMode).toBe("organism");
    const parsed = parseChatWorkflowTurnRouteControl(String(built.runInput.history?.[0]?.content));
    expect(parsed).toMatchObject({
      route: "organism",
      source: "classifier",
      suggestedTool: "run_task_tree",
      taskTreeRoute: "elastic",
      complexitySignals: expect.arrayContaining([
        "memory, tool, MCP, platform, or society integration",
        "RSI or recursive self-improvement loop work",
      ]),
    });
  });

  it("routes terminal chat/TUI layer inventory prompts into run_task_tree control when signal auto-routing is opted in", () => {
    const prompt = "we also have a chat layer using TUI; can you see that as well?";
    const built = buildChatWorkflowRunInput({
      organismAutoRoute: true,
      input: prompt,
      routeText: prompt,
      history: [],
    });

    expect(built.choice.route).toBe("organism");
    expect(built.route.routeMode).toBe("organism");
    const parsed = parseChatWorkflowTurnRouteControl(String(built.runInput.history?.[0]?.content));
    expect(parsed).toMatchObject({
      route: "organism",
      source: "classifier",
      suggestedTool: "run_task_tree",
      taskTreeRoute: "elastic",
      complexitySignals: expect.arrayContaining([
        "memory, tool, MCP, platform, or society integration",
        "terminal chat/TUI layer inventory",
      ]),
    });
  });

  it("routes onboarding setup-flow prompts into run_task_tree control when signal auto-routing is opted in", () => {
    const prompt = "inspect local docs and implement the Omega chat onboarding flow: easy setup that does all settings and asks the required choices during setup; add it to the roadmap";
    const built = buildChatWorkflowRunInput({
      organismAutoRoute: true,
      input: prompt,
      routeText: prompt,
      history: [],
    });

    expect(built.choice.route).toBe("organism");
    expect(built.route.routeMode).toBe("organism");
    const parsed = parseChatWorkflowTurnRouteControl(String(built.runInput.history?.[0]?.content));
    expect(parsed).toMatchObject({
      route: "organism",
      source: "classifier",
      suggestedTool: "run_task_tree",
      taskTreeRoute: "elastic",
      complexitySignals: expect.arrayContaining([
        "research plus coding",
        "roadmap, handoff, or acceptance-proof work",
        "memory, tool, MCP, platform, or society integration",
        "onboarding/setup flow integration",
        "frontier autonomous chat-system work",
      ]),
    });
  });

  it("routes Claude Code bridge repair prompts into run_task_tree control when signal auto-routing is opted in", () => {
    const prompt = "maybe use Claude Code and research online to fix the bridge fast";
    const built = buildChatWorkflowRunInput({
      organismAutoRoute: true,
      input: prompt,
      routeText: prompt,
      history: [],
    });

    expect(built.choice.route).toBe("organism");
    expect(built.route.routeMode).toBe("organism");
    const parsed = parseChatWorkflowTurnRouteControl(String(built.runInput.history?.[0]?.content));
    expect(parsed).toMatchObject({
      route: "organism",
      source: "classifier",
      suggestedTool: "run_task_tree",
      taskTreeRoute: "elastic",
      complexitySignals: expect.arrayContaining([
        "research plus coding",
        "external coding bridge repair",
      ]),
    });
  });

  it("routes handover documentation package prompts into run_task_tree control when signal auto-routing is opted in", () => {
    const prompt = "give me a complete handover doc with links of docs you kept editing so my engineers can continue";
    const built = buildChatWorkflowRunInput({
      organismAutoRoute: true,
      input: prompt,
      routeText: prompt,
      history: [],
    });

    expect(built.choice.route).toBe("organism");
    expect(built.route.routeMode).toBe("organism");
    const parsed = parseChatWorkflowTurnRouteControl(String(built.runInput.history?.[0]?.content));
    expect(parsed).toMatchObject({
      route: "organism",
      source: "classifier",
      suggestedTool: "run_task_tree",
      taskTreeRoute: "elastic",
      complexitySignals: expect.arrayContaining([
        "roadmap, handoff, or acceptance-proof work",
        "handoff/documentation package",
      ]),
    });
  });

  it("keeps progress/pause questions direct while injecting read-only status inspection control", () => {
    const prompt = "what's the progress? should we wait for the run to complete or are we continuing a new thing?";
    const built = buildChatWorkflowRunInput({
      input: prompt,
      routeText: prompt,
      history: [],
    });

    expect(built.choice.route).toBe("direct");
    expect(built.route.routeMode).toBe("auto");
    expect(built.routeControl).toBeUndefined();
    expect(built.statusControl).toBeDefined();
    expect(built.runInput.history).toHaveLength(1);
    const controlText = String(built.runInput.history?.[0]?.content);
    expect(parseChatWorkflowTurnRouteControl(controlText)).toBeUndefined();
    expect(parseChatWorkflowTaskTreeContinuationControl(controlText)).toBeUndefined();
    expect(parseChatWorkflowStatusInspectionControl(controlText)).toMatchObject({
      intent: "status_inspection",
      focus: "progress",
      startNewWork: false,
      suggestedTools: expect.arrayContaining([
        "workflow_status",
        "inspect_background_tasks",
        "inspect_task_tree",
        "task_tree_receipts",
      ]),
    });
    expect(controlText).toContain("Do not call run_task_tree");
  });

  it("keeps failure diagnosis questions direct while requiring receipt-backed diagnosis", () => {
    const prompt = "how to solve for the failure? or should we wait for the run to complete?";
    const built = buildChatWorkflowRunInput({
      input: prompt,
      routeText: prompt,
      history: [],
    });

    expect(built.choice.route).toBe("direct");
    expect(built.routeControl).toBeUndefined();
    const controlText = String(built.runInput.history?.[0]?.content);
    expect(parseChatWorkflowStatusInspectionControl(controlText)).toMatchObject({
      intent: "status_inspection",
      focus: "failure_diagnosis",
      startNewWork: false,
    });
    expect(controlText).toContain("Failure diagnosis focus");
    expect(controlText).toContain("whether the run is still active, failed, blocked, or waiting");
    expect(controlText).toContain("before proposing next work");
  });

  it("routes scheduled task-tree continuation prompts into drive_task_tree control", () => {
    const prompt = taskTreeBackgroundContinuationPrompt({
      route: "elastic",
      waitMs: 1500,
      maxSteps: 3,
    });
    const built = buildChatWorkflowRunInput({
      input: prompt,
      routeText: prompt,
      history: [],
    });

    const controlText = String(built.runInput.history?.[0]?.content);
    expect(parseChatWorkflowTurnRouteControl(controlText)).toBeUndefined();
    expect(parseChatWorkflowTaskTreeContinuationControl(controlText)).toMatchObject({
      suggestedTool: "drive_task_tree",
      latest: true,
      waitMs: 1500,
      maxSteps: 3,
      taskTreeRoute: "elastic",
    });
  });

  it("defaults explicit organism workflow overrides to the elastic task-tree route", () => {
    const built = buildChatWorkflowRunInput({
      input: "wire memory and tools in parallel across reusable components",
      routeText: "wire memory and tools in parallel across reusable components",
      history: [],
      override: "organism",
      societyRoutesViaTaskTree: true,
    });

    expect(built.route).toEqual({ routeMode: "organism", source: "operator" });
    const parsed = parseChatWorkflowTurnRouteControl(String(built.runInput.history?.[0]?.content));
    expect(parsed).toMatchObject({
      route: "organism",
      source: "operator",
      suggestedTool: "run_task_tree",
      taskTreeRoute: "elastic",
    });
  });

  it("preserves explicit auto as the organism task-tree compatibility escape", () => {
    const built = buildChatWorkflowRunInput({
      input: "wire memory and tools in parallel across reusable components",
      routeText: "wire memory and tools in parallel across reusable components",
      history: [],
      override: "organism",
      societyRoutesViaTaskTree: true,
      preferredOrganismTaskTreeRoute: "auto",
    });

    expect(built.route).toEqual({ routeMode: "organism", source: "operator" });
    const parsed = parseChatWorkflowTurnRouteControl(String(built.runInput.history?.[0]?.content));
    expect(parsed).toMatchObject({
      route: "organism",
      source: "operator",
      suggestedTool: "run_task_tree",
      taskTreeRoute: "auto",
    });
  });

  it("maps classic elastic and society overrides into task-tree route control", () => {
    const built = buildChatWorkflowRunInput({
      input: "compare implementation options",
      routeText: "compare implementation options",
      history: [],
      override: "elastic",
      societyRoutesViaTaskTree: true,
    });

    expect(built.route.routeMode).toBe("elastic");
    expect(built.runInput.history).toHaveLength(1);
    const parsed = parseChatWorkflowTurnRouteControl(String(built.runInput.history?.[0]?.content));
    expect(parsed).toMatchObject({
      route: "organism",
      source: "operator",
      suggestedTool: "run_task_tree",
      taskTreeRoute: "elastic",
    });
  });

  it("keeps per-turn recalled context out of the stable instructions prefix", () => {
    expect(appendTurnPromptContext("user request", "trajectory hint")).toBe(
      "user request\n\nPrior Omega work (reference only):\ntrajectory hint",
    );
    expect(appendTurnPromptContext("user request", "  ")).toBe("user request");
  });

  it("adds recalled context after multimodal parts without mutating the original input", () => {
    const imageInput = [{ type: "image" as const, url: "https://example.test/image.png" }];
    const withContext = appendTurnPromptContext(imageInput, "trajectory hint");

    expect(withContext).toEqual([
      imageInput[0],
      { type: "text", text: "Prior Omega work (reference only):\ntrajectory hint" },
    ]);
    expect(imageInput).toHaveLength(1);
  });
});
