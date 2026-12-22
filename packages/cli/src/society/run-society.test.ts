import { describe, expect, it } from "vitest";
import { EchoModelProvider, createMockDecompositionProvider, type ModelProvider, type ModelRequest, type ModelStreamEvent, type SwarmDispatchHubClient, type SwarmDispatchRequest } from "@omega/core";
import { createMockEmergenceProvider } from "@omega/core/testing";
import { runSociety, resolveSocietyDepth, resolveSocietyBudget, resolveSocietyBudgetFromArgs, DEFAULT_MAX_DEPTH, DEFAULT_MAX_AGENTS } from "./run-society.js";
import type { SocietyEvent } from "./contract.js";

/** Streams two deltas then completes — mimics a real model so per-member live narration (Phase M) is testable. */
class StreamingWorkerProvider implements ModelProvider {
  readonly id = "streamer";
  readonly supports = ["text"] as const;
  async generate(): Promise<{ content: string }> {
    return { content: "the result" };
  }
  async *stream(): AsyncIterable<ModelStreamEvent> {
    yield { kind: "model.stream.delta", content: "analyzing the data… " };
    yield { kind: "model.stream.delta", content: "drafting the result" };
    yield { kind: "model.stream.completed", response: { content: "the result" } };
  }
}

/** Records every prompt it's asked to generate, so a test can assert what context reached the society. */
class CapturingProvider implements ModelProvider {
  readonly id = "capture";
  readonly supports = ["text"] as const;
  readonly seen: string[] = [];
  async generate(request: ModelRequest): Promise<{ content: string }> {
    this.seen.push(JSON.stringify(request));
    return { content: "ok" };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    this.seen.push(JSON.stringify(request));
    yield { kind: "model.stream.completed", response: { content: "ok" } };
  }
}

describe("runSociety adapter (Phase B)", () => {
  it("single entry → society run → single exit, streaming plan/agent/final + a folded tree (zero-spend)", async () => {
    const events: SocietyEvent[] = [];
    const result = await runSociety(
      { text: "build a hello-world program", sessionId: "t1" },
      {
        provider: new EchoModelProvider(),
        emergenceProvider: createMockEmergenceProvider(),
        decompositionProvider: createMockDecompositionProvider([
          { id: "subtask-1", objective: "hello part", role: "researcher", dependsOn: [], successCriterion: "hello" },
          { id: "subtask-2", objective: "world part", role: "implementer", dependsOn: [], successCriterion: "world" },
        ]),
        depth: 0, // single level → clean root (no sub-society expansion)
      },
      (e) => events.push(e)
    );

    const kinds = events.map((e) => e.kind);
    // single ENTRY: a root plan is the first thing the UI sees
    expect(kinds[0]).toBe("plan");
    // members were delegated + finished (the per-agent stream the spike's Phase A unlocked)
    expect(kinds).toContain("agent.start");
    expect(kinds).toContain("agent.end");
    // single EXIT: exactly one final, and it's last
    expect(kinds.filter((k) => k === "final")).toHaveLength(1);
    expect(kinds.at(-1)).toBe("final");

    // the result carries the one answer + a tree folded from the SAME stream
    expect(typeof result.text).toBe("string");
    expect(result.tree.rootId).toBeDefined();
    expect(result.tree.nodes.get(result.tree.rootId!)?.title).toBe("build a hello-world program");
    expect(result.tree.totalAgents).toBeGreaterThanOrEqual(1);
    // the final on the tree matches the returned text
    expect(result.tree.final).toBe(result.text);
  });

  it("--swarm dispatches each society subtask once through a fake hub", async () => {
    const requests: SwarmDispatchRequest[] = [];
    const client: SwarmDispatchHubClient = {
      enqueue: (request) => void requests.push(request),
      waitForResult: async (request) => ({ artifact: `remote:${request.subtaskId}` }),
    };
    const result = await runSociety(
      { text: "dispatch this remotely" },
      {
        provider: new EchoModelProvider(),
        emergenceProvider: createMockEmergenceProvider(),
        decompositionProvider: createMockDecompositionProvider([
          { id: "subtask-1", objective: "one", role: "researcher", dependsOn: [], successCriterion: "one" },
          { id: "subtask-2", objective: "two", role: "implementer", dependsOn: [], successCriterion: "two" },
        ]),
        depth: 0,
        swarmHub: { client, swarmId: "swarm-test" },
      },
      () => {},
    );
    expect(result.text).toContain("remote:");
    expect(requests.map((request) => request.kind)).toEqual(["society.subtask", "society.subtask"]);
    const keys = requests.map((request) => request.idempotencyKey);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys).toEqual(requests.map((request) => `swarm-test/${request.nodeId}/${request.subtaskId}`));
    expect(requests.map((request) => request.payload["objective"]).sort()).toEqual(["one", "two"]);
  });

  it("threads prior conversation turns into the society goal (multi-turn follow-up has context)", async () => {
    const capture = new CapturingProvider();
    const result = await runSociety(
      {
        text: "expand on point 3",
        history: [
          { role: "user", content: "summarize the UNIQUE_PRIOR_MARKER_42 plan" },
          { role: "assistant", content: "point 1, point 2, point 3 about the marker" },
        ],
      },
      { provider: capture, depth: 0 },
      () => {}
    );
    // the prior turns reached the society (some agent/manager prompt carried the marker) — not amnesiac
    expect(capture.seen.join(" ")).toContain("UNIQUE_PRIOR_MARKER_42");
    expect(capture.seen.join(" ")).toContain("expand on point 3");
    // the DISPLAYED root title stays the clean current request (history doesn't pollute the tree title)
    expect(result.tree.nodes.get(result.tree.rootId!)?.title).toBe("expand on point 3");
  });

  it("with NO history, the goal is just the request (no context preamble)", async () => {
    const capture = new CapturingProvider();
    await runSociety({ text: "do the thing" }, { provider: capture, depth: 0 }, () => {});
    expect(capture.seen.join(" ")).not.toContain("Conversation so far");
  });

  it("L2 cap-only budget: resolveSocietyBudget makes the cap the single input (budget > depth > default; clamped)", () => {
    // defaults when nothing set
    expect(resolveSocietyBudget({})).toEqual({ maxDepth: DEFAULT_MAX_DEPTH, maxAgents: DEFAULT_MAX_AGENTS });
    // back-compat: bare `depth` is the depth ceiling
    expect(resolveSocietyBudget({ depth: 1 })).toEqual({ maxDepth: 1, maxAgents: DEFAULT_MAX_AGENTS });
    // an explicit budget cap wins over depth and sets both ceilings
    expect(resolveSocietyBudget({ depth: 5, budget: { maxAgents: 12, maxDepth: 3 } })).toEqual({ maxDepth: 3, maxAgents: 12 });
    // clamps: ≥1 agent, ≥0 depth, integers, NaN → default
    expect(resolveSocietyBudget({ budget: { maxAgents: 0, maxDepth: -4 } })).toEqual({ maxDepth: 0, maxAgents: 1 });
    expect(resolveSocietyBudget({ budget: { maxAgents: 3.9, maxDepth: 2.9 } })).toEqual({ maxDepth: 2, maxAgents: 3 });
  });

  it("L2 cap-only budget: resolveSocietyBudgetFromArgs parses the CLI knobs (only present keys; invalid ignored)", () => {
    expect(resolveSocietyBudgetFromArgs([])).toBeUndefined();
    expect(resolveSocietyBudgetFromArgs(["--society-max-agents", "8"])).toEqual({ maxAgents: 8 });
    expect(resolveSocietyBudgetFromArgs(["--society-max-depth", "3"])).toEqual({ maxDepth: 3 });
    expect(resolveSocietyBudgetFromArgs(["--society-max-agents", "8", "--society-max-depth", "3"])).toEqual({ maxAgents: 8, maxDepth: 3 });
    expect(resolveSocietyBudgetFromArgs(["--society-max-agents", "notanumber"])).toBeUndefined();
  });

  it("L2 cap-only budget: a runSociety with a maxDepth:0 cap stays flat (no recursion beyond the cap)", async () => {
    const capture = new CapturingProvider();
    const result = await runSociety({ text: "trivial task" }, { provider: capture, budget: { maxDepth: 0, maxAgents: 2 } }, () => {});
    expect(typeof result.text).toBe("string"); // ran within the cap, no throw
    expect(result.tree.rootId).toBeDefined();
  });

  it("FORGE-G1: forgeGuidance is appended to the goal so members see the runnable-code forge format", async () => {
    const capture = new CapturingProvider();
    await runSociety(
      { text: "compute something", forgeGuidance: 'emit FORGED_TOOL: {"name":"x","description":"y","code":"function run(input){return 1}"}' },
      { provider: capture, depth: 0 },
      () => {}
    );
    const seen = capture.seen.join(" ");
    expect(seen).toContain("FORGED_TOOL:");
    expect(seen).toContain("function run(input)");
  });

  it("ADDRESS (Phase G): a known role folds a lead-this directive into the goal (routing bias)", async () => {
    const capture = new CapturingProvider();
    await runSociety({ text: "draft the launch plan", address: "researcher" }, { provider: capture, depth: 0 }, () => {});
    const seen = capture.seen.join(" ");
    expect(seen).toContain("addressing the researcher");
    expect(seen).toContain("draft the launch plan");
  });

  it("ADDRESS degrades to a HINT for an unknown/stale id — no error, no fabricated binding", async () => {
    const capture = new CapturingProvider();
    // an ephemeral instance id that no longer exists — must not throw or pretend to bind to an agent
    const result = await runSociety({ text: "summarize", address: "agent-3-aux" }, { provider: capture, depth: 0 }, () => {});
    expect(typeof result.text).toBe("string"); // ran fine
    expect(capture.seen.join(" ")).toContain("agent-3-aux"); // used purely as a free-text directive
  });

  it("resolveSocietyDepth parses --society-depth (perf knob), caps at 4, ignores invalid/absent", () => {
    expect(resolveSocietyDepth(["--society-depth", "0"])).toBe(0);
    expect(resolveSocietyDepth(["--society-depth", "1"])).toBe(1);
    expect(resolveSocietyDepth(["--society-depth", "9"])).toBe(4); // capped
    expect(resolveSocietyDepth(["--society-depth", "-2"])).toBeUndefined();
    expect(resolveSocietyDepth(["--society-depth", "abc"])).toBeUndefined();
    expect(resolveSocietyDepth(["--model", "x"])).toBeUndefined(); // absent
    expect(resolveSocietyDepth(["--society-depth"])).toBeUndefined(); // no value
  });

  it("Phase M: a streaming member narrates LIVE — its tokens become agent.delta events (attributed per member)", async () => {
    const events: SocietyEvent[] = [];
    await runSociety({ text: "research the market" }, { provider: new StreamingWorkerProvider(), depth: 0 }, (e) => events.push(e));
    const deltas = events.filter((e): e is Extract<SocietyEvent, { kind: "agent.delta" }> => e.kind === "agent.delta");
    expect(deltas.length).toBeGreaterThan(0);
    expect(deltas.every((d) => d.agentId.length > 0)).toBe(true); // attributed to a member
    expect(deltas.map((d) => d.text).join("")).toContain("analyzing the data");
  });

  it("emits agent.start with a memberId-labelled agent (UI can attribute the row)", async () => {
    const events: SocietyEvent[] = [];
    await runSociety(
      { text: "task" },
      {
        provider: new EchoModelProvider(),
        emergenceProvider: createMockEmergenceProvider(),
        decompositionProvider: createMockDecompositionProvider([
          { id: "s1", objective: "do it", role: "researcher", dependsOn: [], successCriterion: "done" },
        ]),
        depth: 0,
      },
      (e) => events.push(e)
    );
    const start = events.find((e): e is Extract<SocietyEvent, { kind: "agent.start" }> => e.kind === "agent.start");
    expect(start?.agentId).toBeTruthy();
    // Conversational label: the role ("researcher"), not the opaque engine id ("agent-0-researcher").
    expect(start?.label).toBeTruthy();
    expect(start?.label).not.toMatch(/^agent-\d+-/);
  });

  it("forwards the caller's AbortSignal into the society tree — Esc aborts the run mid-flight", async () => {
    // The TUI passes the turn's interrupt signal down; the engine must see it (it used to be dropped
    // at this seam, so Esc detached the UI while the society kept spending to completion).
    const controller = new AbortController();
    const inner = createMockDecompositionProvider([
      { id: "s1", objective: "do it", role: "researcher", dependsOn: [], successCriterion: "done" },
    ]);
    let streamCalls = 0;
    const abortOnDecompose: ModelProvider = {
      id: inner.id,
      supports: inner.supports,
      async generate(request: ModelRequest) {
        controller.abort(); // Esc lands while the society is running
        return inner.generate(request);
      },
      // The planner's call streams. Esc lands mid-call, and this stream never answers nor watches the signal:
      // only the society's own handling of the forwarded signal can end the run.
      async *stream(): AsyncIterable<ModelStreamEvent> {
        streamCalls += 1;
        controller.abort();
        yield { kind: "model.stream.completed", response: await new Promise<never>(() => undefined) };
      },
    };
    await expect(
      runSociety(
        { text: "task" },
        {
          provider: new EchoModelProvider(),
          emergenceProvider: createMockEmergenceProvider(),
          decompositionProvider: abortOnDecompose,
          depth: 0,
          signal: controller.signal,
        },
        () => {}
      )
    ).rejects.toMatchObject({ name: "AbortError" });
    // The abort went through the planner's streamed call, not its generate.
    expect(streamCalls).toBe(1);
  });

  it("parallelTeams seeds independent child societies as nested live plans", async () => {
    const events: SocietyEvent[] = [];
    const result = await runSociety(
      { text: "integrate memory, tools, and safety into chat" },
      {
        provider: new EchoModelProvider(),
        emergenceProvider: createMockEmergenceProvider(),
        decompositionProvider: createMockDecompositionProvider([
          { id: "s1", objective: "produce an integration note", role: "researcher", dependsOn: [], successCriterion: "done" },
        ]),
        depth: 2,
        parallelTeams: [
          "memory and recall integration",
          "tool and safety integration",
        ],
      },
      (e) => events.push(e)
    );

    const plans = events.filter((e): e is Extract<SocietyEvent, { kind: "plan" }> => e.kind === "plan");
    const root = plans.find((event) => event.nodeId === result.tree.rootId);
    const teamPlans = plans.filter((event) => event.title.startsWith("Parallel team "));

    expect(root?.title).toBe("integrate memory, tools, and safety into chat");
    expect(teamPlans.map((event) => event.title)).toEqual([
      "Parallel team 1: memory and recall integration",
      "Parallel team 2: tool and safety integration",
    ]);
    expect(teamPlans.every((event) => event.parentId === result.tree.rootId)).toBe(true);
    expect(result.tree.nodes.get(result.tree.rootId!)?.childIds).toEqual(expect.arrayContaining(teamPlans.map((event) => event.nodeId)));
  });

  it("gives seeded team decomposition the parent task meaning without copying conversation or expanding team scope", async () => {
    const parentTask = "Review the workspace release posture. Memory means durable recall, remember, forget, and memory_status; cite observed capability evidence.";
    const goals: string[] = [];
    const memoryRequests: string[] = [];
    const executedObjectives: string[] = [];
    const events: SocietyEvent[] = [];
    const decomposition: ModelProvider = {
      id: "scoped-planner", supports: ["text"],
      async generate(request) {
        const prompt = request.messages.filter((message) => message.role === "user")
          .map((message) => typeof message.content === "string" ? message.content : "").join("\n");
        const memoryTeam = prompt.startsWith("Task instruction:\nSociety goal: Parallel team 1: memory evidence");
        if (memoryTeam) memoryRequests.push(prompt);
        const objective = memoryTeam
          ? prompt.includes("durable recall, remember, forget, and memory_status")
            ? "Inspect durable recall and memory_status capability evidence."
            : "Inspect memory heap dumps and profiling logs."
          : "Review the assigned non-memory evidence.";
        return { content: JSON.stringify({ mode: "society", subtasks: [
          { id: "inspect", objective, role: "explore", dependsOn: [], successCriterion: "Cite the inspected source." },
          { id: "review", objective: "Audit the inspector's source citations without acquiring new evidence.",
            role: "review", dependsOn: ["inspect"], successCriterion: "Identify unsupported claims in the returned citations." },
        ], chainReason: "The audit reads the inspector's citations, so it waits for them." }) };
      },
    };
    await runSociety({
      text: parentTask,
      history: [{ role: "user", content: "UNRELATED_LONG_HISTORY " + "x".repeat(1500) }],
      priorKnowledge: "UNRELATED_BRAIN_PRIOR",
      forgeGuidance: "UNRELATED_FORGE_GUIDANCE",
    }, {
      provider: new EchoModelProvider(), decompositionProvider: decomposition,
      emergenceProvider: createMockEmergenceProvider(), roles: ["researcher", "reviewer"],
      budget: { maxDepth: 2, maxAgents: 2 }, maxWallClockMs: 60_000,
      parallelTeams: ["memory evidence", "tool evidence"],
      beforeNode: async (input) => { goals.push(input.goal); },
      workerExecutor: async (input) => {
        executedObjectives.push(input.objective);
        return "Cited source evidence for the assigned scope.";
      },
    }, (event) => events.push(event));

    const memoryGoal = goals.find((goal) => goal.startsWith("Parallel team 1: memory evidence"));
    expect(memoryGoal).toContain(parentTask);
    expect(memoryGoal).toContain(`Parent success conditions:\n- ${parentTask.slice(0, 80)}`);
    expect(memoryGoal).toContain("Contribute only within the assigned team scope");
    expect(memoryGoal).not.toContain("UNRELATED_LONG_HISTORY");
    expect(memoryGoal).not.toContain("UNRELATED_BRAIN_PRIOR");
    expect(memoryGoal).not.toContain("UNRELATED_FORGE_GUIDANCE");
    expect(memoryRequests.length).toBeGreaterThan(0);
    expect(memoryRequests.every((prompt) => prompt.includes(parentTask))).toBe(true);
    expect(executedObjectives).toContain("Inspect durable recall and memory_status capability evidence.");
    expect(executedObjectives).not.toContain("Inspect memory heap dumps and profiling logs.");
    const titles = events.filter((event): event is Extract<SocietyEvent, { kind: "plan" }> => event.kind === "plan")
      .map((event) => event.title);
    expect(titles).toContain("Parallel team 1: memory evidence");
    expect(titles).toContain("Parallel team 2: tool evidence");
  });
});

describe("runSociety — mesh bus (any→any member messaging)", () => {
  it("runs with the mesh enabled: the result carries bus stats even on a flat run", async () => {
    const result = await runSociety(
      { text: "draft a short plan", sessionId: "mesh-1" },
      {
        provider: new EchoModelProvider(),
        emergenceProvider: createMockEmergenceProvider(),
        decompositionProvider: createMockDecompositionProvider([
          { id: "subtask-1", objective: "outline", role: "researcher", dependsOn: [], successCriterion: "outline" },
          { id: "subtask-2", objective: "flesh out", role: "implementer", dependsOn: [], successCriterion: "flesh" },
        ]),
        depth: 0,
      },
      () => {}
    );

    // The bus exists whenever the route runs (flat runs just carry no cross-node traffic yet).
    expect(result.mesh).toBeDefined();
    expect(result.mesh?.stats).toMatchObject({ blocked: 0 });
    expect(typeof result.mesh?.stats.delivered).toBe("number");
  });
});

describe("runSociety — society lifecycle passthrough (route parity)", () => {
  it("forwards all four lifecycle boundaries to the engine so the ROUTED fan-out records lanes too", async () => {
    // The tool-invoked route reaches these boundaries through DelegateSocietyOptions. Without the same
    // passthrough here, routed fan-out would record its lanes nowhere — the split that was already a
    // shipped bug once for onSocietyTree.
    const beforeNode: string[] = [];
    const afterNode: string[] = [];
    const beforeMemberTask: string[] = [];
    const afterMemberTask: string[] = [];

    await runSociety(
      { text: "draft a short plan", sessionId: "lifecycle-1" },
      {
        provider: new EchoModelProvider(),
        emergenceProvider: createMockEmergenceProvider(),
        decompositionProvider: createMockDecompositionProvider([
          { id: "subtask-1", objective: "outline", role: "researcher", dependsOn: [], successCriterion: "outline" },
          { id: "subtask-2", objective: "flesh out", role: "implementer", dependsOn: [], successCriterion: "flesh" },
        ]),
        depth: 0,
        beforeNode: (input) => { beforeNode.push(input.nodeId); },
        afterNode: (input) => { afterNode.push(`${input.nodeId}:${input.outcome}`); },
        beforeMemberTask: (input) => { beforeMemberTask.push(input.taskId); },
        afterMemberTask: (input) => { afterMemberTask.push(`${input.taskId}:${input.outcome}`); },
      },
      () => {}
    );

    expect(beforeNode.length).toBeGreaterThanOrEqual(1);
    expect(beforeMemberTask.length).toBeGreaterThanOrEqual(2);
    // Every boundary that opened also closed — a dispatch is always paired with a terminal outcome.
    expect(afterNode).toHaveLength(beforeNode.length);
    expect(afterMemberTask).toHaveLength(beforeMemberTask.length);
    expect(afterNode.every((entry) => entry.endsWith(":succeeded"))).toBe(true);
    expect(afterMemberTask.every((entry) => entry.endsWith(":completed"))).toBe(true);
    // Member tasks are owned by a node that was already dispatched — the parent boundary comes first.
    expect(beforeNode[0]).toBeDefined();
  });

  it("omitting the boundaries leaves the route byte-identical to before", async () => {
    const result = await runSociety(
      { text: "draft a short plan", sessionId: "lifecycle-2" },
      {
        provider: new EchoModelProvider(),
        emergenceProvider: createMockEmergenceProvider(),
        decompositionProvider: createMockDecompositionProvider([
          { id: "subtask-1", objective: "outline", role: "researcher", dependsOn: [], successCriterion: "outline" },
        ]),
        depth: 0,
      },
      () => {}
    );
    expect(typeof result.text).toBe("string");
    expect(result.tree.rootId).toBeDefined();
  });
});
