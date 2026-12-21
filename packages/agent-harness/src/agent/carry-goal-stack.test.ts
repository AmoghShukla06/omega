// Deterministic scripted-provider evidence for opt-in cross-turn GoalStack carry.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  GoalStack,
  OMEGA_GOAL_STACK_SNAPSHOT_PROTOCOL,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type TraceEvent,
  type TraceSink
} from "@omega/core";
import { createHarnessAgent } from "./create-harness-agent.js";
import { fullProfile, leanProfile, type HarnessProfile } from "./profiles.js";
import { createHarnessRuntimeComposition } from "./runtime-composition.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function makeWorkdir(): string {
  const parent = resolve(process.cwd(), ".omega/carry-goal-stack");
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(join(parent, "fixture-"));
  roots.push(root);
  return root;
}

function scriptedProvider(replies: readonly ModelResponse[]): {
  readonly provider: ModelProvider;
  readonly requests: ModelRequest[];
} {
  const requests: ModelRequest[] = [];
  let idx = 0;
  const provider: ModelProvider = {
    id: "goal-stack-script",
    supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      requests.push(request);
      const reply = replies[idx] ?? { content: "Done." };
      idx += 1;
      return reply;
    }
  };
  return { provider, requests };
}

function stableJson(result: Record<string, unknown>): string {
  const {
    startedAtMs: _s,
    endedAtMs: _e,
    surfaceParityAttestation: _p,
    executionCompositionAttestation: _c,
    transcriptRef,
    ...rest
  } = result as Record<string, unknown> & { transcriptRef?: { messages?: unknown; metadata?: Record<string, unknown> } };
  return JSON.stringify({
    ...rest,
    messages: transcriptRef?.messages,
    metadataKeys: transcriptRef?.metadata ? Object.keys(transcriptRef.metadata).sort() : []
  });
}

function requestText(request: ModelRequest): string {
  return request.messages.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n");
}

function recordingSink(): { readonly sink: TraceSink; readonly events: TraceEvent[] } {
  const events: TraceEvent[] = [];
  return {
    events,
    sink: { record(event: TraceEvent): void { events.push(event); } }
  };
}

describe("harness carryGoalStack cross-turn plan carry", () => {
  it("carries open subgoals from turn 1 to turn 2 in the same session with fullProfile", async () => {
    const workdir = makeWorkdir();
    const turn1 = scriptedProvider([
      {
        content: "",
        toolCalls: [
          { id: "c1", name: "omega_subgoal", arguments: { action: "push", goal: "Step one: verify account" } },
          { id: "c2", name: "omega_subgoal", arguments: { action: "push", goal: "Step two: cancel old itinerary" } },
          { id: "c3", name: "omega_subgoal", arguments: { action: "push", goal: "Step three: book replacement flight" } }
        ]
      },
      {
        content: "",
        toolCalls: [
          { id: "c4", name: "omega_subgoal", arguments: { action: "pop", id: "g1", status: "done", note: "account verified" } }
        ]
      },
      { content: "Account verified. Please confirm to proceed with cancellation and rebooking." }
    ]);

    const profile: HarnessProfile = {
      ...fullProfile({ carryGoalStack: true, verifyGate: "off", webSearch: false }),
      organs: { ...fullProfile().organs, adversarialVerify: false, toolForgeEngine: false, foraging: false }
    };

    const agent1 = createHarnessAgent({ profile, provider: turn1.provider, sandboxKind: "local" });
    const res1 = await agent1.runTask({
      taskId: "t1",
      sessionId: "sess-1",
      goal: "Verify my account, cancel the old flight, and rebook.",
      workdir,
      maxTurns: 6,
      allowedTools: ["file_read"]
    });

    expect(res1.status).toBe("completed");
    expect(turn1.requests[0]!.tools.map((t) => t.name)).toContain("omega_subgoal");
    expect(res1.goalStack).toBeDefined();
    expect(res1.goalStack!.protocol).toBe(OMEGA_GOAL_STACK_SNAPSHOT_PROTOCOL);
    expect(res1.goalStack!.sessionId).toBe("sess-1");
    expect(res1.goalStack!.counter).toBe(3);
    expect(res1.goalStack!.open.map((f) => [f.id, f.goal])).toEqual([
      ["g2", "Step two: cancel old itinerary"],
      ["g3", "Step three: book replacement flight"]
    ]);
    expect(res1.goalStack!.closed.map((f) => [f.id, f.status])).toEqual([["g1", "done"]]);

    // Simulate caller persisting and passing JSON-serialized snapshot into turn 2.
    const carried = JSON.parse(JSON.stringify(res1.goalStack)) as typeof res1.goalStack;
    const turn2 = scriptedProvider([
      {
        content: "",
        toolCalls: [
          { id: "c5", name: "omega_subgoal", arguments: { action: "pop", id: "g2", status: "done" } },
          { id: "c6", name: "omega_subgoal", arguments: { action: "push", goal: "Step four: send receipt" } }
        ]
      },
      { content: "Completed step two and queued receipt." }
    ]);
    const agent2 = createHarnessAgent({ profile, provider: turn2.provider, sandboxKind: "local" });
    const res2 = await agent2.runTask({
      taskId: "t2",
      sessionId: "sess-1",
      goal: "Yes, go ahead.",
      workdir,
      maxTurns: 6,
      allowedTools: ["file_read"],
      goalStack: carried
    });

    expect(res2.status).toBe("completed");
    const firstTurn2Prompt = requestText(turn2.requests[0]!);
    expect(firstTurn2Prompt).toContain("[GOAL STACK");
    expect(firstTurn2Prompt).toContain("Step two: cancel old itinerary");
    expect(firstTurn2Prompt).toContain("Step three: book replacement flight");
    expect(firstTurn2Prompt).not.toContain("Step one: verify account");
    expect(res2.goalStack).toBeDefined();
    expect(res2.goalStack!.counter).toBe(4);
    expect(res2.goalStack!.open.map((f) => [f.id, f.goal])).toEqual([
      ["g3", "Step three: book replacement flight"],
      ["g4", "Step four: send receipt"]
    ]);
    expect(res2.goalStack!.closed.map((f) => f.id)).toEqual(["g1", "g2"]);
  });

  it("carries open subgoals across turns under leanProfile when carryGoalStack is true", async () => {
    const workdir = makeWorkdir();
    const profile = leanProfile({ carryGoalStack: true, verifyGate: "off", webSearch: false });

    const turn1 = scriptedProvider([
      { content: "", toolCalls: [{ id: "l1", name: "omega_subgoal", arguments: { action: "push", goal: "Open lean subgoal" } }] },
      { content: "Turn 1 done." }
    ]);
    const res1 = await createHarnessAgent({ profile, provider: turn1.provider, sandboxKind: "local" }).runTask({
      taskId: "lean-t1",
      sessionId: "lean-sess",
      goal: "Track a subgoal.",
      workdir,
      maxTurns: 4,
      allowedTools: ["file_read"]
    });
    expect(res1.goalStack?.open.map((f) => f.goal)).toEqual(["Open lean subgoal"]);

    const turn2 = scriptedProvider([{ content: "Turn 2 done." }]);
    const res2 = await createHarnessAgent({ profile, provider: turn2.provider, sandboxKind: "local" }).runTask({
      taskId: "lean-t2",
      sessionId: "lean-sess",
      goal: "Continue.",
      workdir,
      maxTurns: 4,
      allowedTools: ["file_read"],
      goalStack: res1.goalStack
    });
    expect(requestText(turn2.requests[0]!)).toContain("Open lean subgoal");
    expect(res2.goalStack?.open.map((f) => f.goal)).toEqual(["Open lean subgoal"]);
  });

  it("ignores and traces a snapshot belonging to another sessionId", async () => {
    const workdir = makeWorkdir();
    const profile = leanProfile({ carryGoalStack: true, verifyGate: "off", webSearch: false });

    const foreignStack = new GoalStack();
    foreignStack.push({ goal: "Foreign confidential plan", turn: 1 });
    const foreignSnapshot = foreignStack.snapshotState({ sessionId: "sess-foreign" });

    const { sink, events } = recordingSink();
    const turn = scriptedProvider([{ content: "Fresh start reply." }]);
    const res = await createHarnessAgent({ profile, provider: turn.provider, traceSinks: [sink], sandboxKind: "local" }).runTask({
      taskId: "t-local",
      sessionId: "sess-local",
      goal: "Start clean.",
      workdir,
      maxTurns: 4,
      allowedTools: ["file_read"],
      goalStack: foreignSnapshot
    });

    expect(res.status).toBe("completed");
    expect(requestText(turn.requests[0]!)).not.toContain("Foreign confidential plan");
    expect(requestText(turn.requests[0]!)).not.toContain("[GOAL STACK");
    expect(res.goalStack).toEqual({
      protocol: OMEGA_GOAL_STACK_SNAPSHOT_PROTOCOL,
      counter: 0,
      open: [],
      closed: [],
      sessionId: "sess-local"
    });
    const ignored = events.filter((e) => e.kind === "goal_stack.snapshot_ignored");
    expect(ignored).toHaveLength(1);
    expect(ignored[0]!.data).toEqual({ reason: "session_mismatch", sessionId: "sess-local" });
    expect(JSON.stringify(ignored[0]!.data)).not.toContain("sess-foreign");
    expect(JSON.stringify(ignored[0]!.data)).not.toContain("Foreign confidential plan");
  });

  it("treats distinct taskIds with omitted sessionId as distinct sessions", async () => {
    const workdir = makeWorkdir();
    const profile = leanProfile({ carryGoalStack: true, verifyGate: "off", webSearch: false });

    const turn1 = scriptedProvider([
      { content: "", toolCalls: [{ id: "d1", name: "omega_subgoal", arguments: { action: "push", goal: "Task one goal" } }] },
      { content: "Done." }
    ]);
    const res1 = await createHarnessAgent({ profile, provider: turn1.provider, sandboxKind: "local" }).runTask({
      taskId: "task-alpha",
      goal: "Do task alpha.",
      workdir,
      maxTurns: 4,
      allowedTools: ["file_read"]
    });
    expect(res1.goalStack?.sessionId).toBe("task-alpha");

    const { sink, events } = recordingSink();
    const turn2 = scriptedProvider([{ content: "Done." }]);
    const res2 = await createHarnessAgent({ profile, provider: turn2.provider, traceSinks: [sink], sandboxKind: "local" }).runTask({
      taskId: "task-beta",
      goal: "Do task beta.",
      workdir,
      maxTurns: 4,
      allowedTools: ["file_read"],
      goalStack: res1.goalStack
    });
    expect(requestText(turn2.requests[0]!)).not.toContain("Task one goal");
    expect(events.some((e) => e.kind === "goal_stack.snapshot_ignored")).toBe(true);
    expect(res2.goalStack?.sessionId).toBe("task-beta");
    expect(res2.goalStack?.open).toEqual([]);
  });

  it("fails composition on a malformed goalStack snapshot when carryGoalStack is true", async () => {
    const workdir = makeWorkdir();
    const profile = leanProfile({ carryGoalStack: true, verifyGate: "off", webSearch: false });
    const turn = scriptedProvider([{ content: "Should not run." }]);

    const res = await createHarnessAgent({ profile, provider: turn.provider, sandboxKind: "local" }).runTask({
      taskId: "bad-snap",
      sessionId: "sess-bad",
      goal: "Run.",
      workdir,
      maxTurns: 4,
      allowedTools: ["file_read"],
      goalStack: { protocol: "omega-goal-stack-snapshot/v9", counter: 0, open: [], closed: [] } as unknown as ReturnType<GoalStack["snapshotState"]>
    });

    expect(res.status).toBe("failed");
    expect(res.error).toContain("Invalid goal stack snapshot");
    expect(turn.requests).toHaveLength(0);
  });

  it("fails composition when carryGoalStack is not a boolean", async () => {
    const workdir = makeWorkdir();
    const profile = leanProfile({ carryGoalStack: "yes" as unknown as boolean, verifyGate: "off", webSearch: false });
    const turn = scriptedProvider([{ content: "Should not run." }]);

    const res = await createHarnessAgent({ profile, provider: turn.provider, sandboxKind: "local" }).runTask({
      taskId: "bad-flag",
      sessionId: "sess-bad-flag",
      goal: "Run.",
      workdir,
      maxTurns: 4,
      allowedTools: ["file_read"]
    });

    expect(res.status).toBe("failed");
    expect(res.error).toContain("carryGoalStack");
    expect(turn.requests).toHaveLength(0);
  });

  it("distinguishes profileFingerprint only when carryGoalStack is true", () => {
    const base = createHarnessRuntimeComposition({ profile: fullProfile() }).provenance.profileFingerprint;
    const off = createHarnessRuntimeComposition({ profile: fullProfile({ carryGoalStack: false }) }).provenance.profileFingerprint;
    const on = createHarnessRuntimeComposition({ profile: fullProfile({ carryGoalStack: true }) }).provenance.profileFingerprint;
    expect(off).toBe(base);
    expect(on).not.toBe(base);
  });

  it("keeps requests and results byte-identical when carryGoalStack is off (guard)", async () => {
    const workdirA = makeWorkdir();
    const workdirB = makeWorkdir();
    const offProfile = leanProfile({ verifyGate: "off", webSearch: false });
    const explicitFalse = leanProfile({ carryGoalStack: false, verifyGate: "off", webSearch: false });

    const runA = scriptedProvider([{ content: "Plain answer." }]);
    const runB = scriptedProvider([{ content: "Plain answer." }]);

    const snap = new GoalStack();
    snap.push({ goal: "Ignored when off", turn: 1 });

    const resA = await createHarnessAgent({ profile: offProfile, provider: runA.provider, sandboxKind: "local" }).runTask({
      taskId: "off-check",
      sessionId: "s-off",
      goal: "Answer plainly.",
      workdir: workdirA,
      maxTurns: 4,
      allowedTools: ["file_read"]
    });
    const resB = await createHarnessAgent({ profile: explicitFalse, provider: runB.provider, sandboxKind: "local" }).runTask({
      taskId: "off-check",
      sessionId: "s-off",
      goal: "Answer plainly.",
      workdir: workdirB,
      maxTurns: 4,
      allowedTools: ["file_read"],
      goalStack: snap.snapshotState({ sessionId: "s-off" })
    });

    expect(resA.goalStack).toBeUndefined();
    expect(resB.goalStack).toBeUndefined();
    expect(runA.requests[0]!.tools.map((t) => t.name)).not.toContain("omega_subgoal");
    expect(runB.requests[0]!.tools.map((t) => t.name)).not.toContain("omega_subgoal");
    expect(JSON.stringify(runB.requests)).toBe(JSON.stringify(runA.requests));
    expect(stableJson(resB as unknown as Record<string, unknown>)).toBe(stableJson(resA as unknown as Record<string, unknown>));
  });

  it("does not wire a GoalStack through composition.buildOrgans without an explicit stack (session-todos isolation guard)", () => {
    const provider: ModelProvider = {
      id: "stub",
      supports: ["text"],
      async generate(): Promise<ModelResponse> { return { content: "ok" }; }
    };
    const composition = createHarnessRuntimeComposition({ profile: fullProfile({ carryGoalStack: true }) });
    const organs = composition.buildOrgans({ provider, env: {} });
    expect(organs.contextManager?.goalStack).toBeUndefined();
  });
});
