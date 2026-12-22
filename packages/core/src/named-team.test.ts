import { describe, expect, it, vi } from "vitest";
import { createMockDecompositionProvider } from "./society-runtime.js";
import type { TraceEvent } from "./types.js";
import type { NamedTeamMemberInput, NamedTeamRunOptions, NamedTeamSnapshot } from "./named-team.js";

const TASK = "Research the question, then write the answer";
const PLAN = [
  { id: "subtask-1", objective: "Research the question", role: "explore", dependsOn: [] as string[], successCriterion: "research supplied" },
  { id: "subtask-2", objective: "Write the answer using the research", role: "implement", dependsOn: ["subtask-1"], successCriterion: "answer supplied" },
];
const ROLES = [
  { name: "researcher", description: "research explore evidence", required: true },
  { name: "implementer", description: "implement write build", required: true },
  { name: "critic", description: "review critique integrate", required: true },
];

function fixture(plan = PLAN) {
  const team: NamedTeamSnapshot = {
    id: "team-17", name: "Answer team", revision: "revision-4",
    members: [
      { id: "researcher-1", name: "Researcher", capabilities: "research explore evidence" },
      { id: "implementer-1", name: "Implementer", capabilities: "implement write build" },
      { id: "critic-1", name: "Critic", capabilities: "review critique integrate" },
    ],
  };
  const loadTeam = vi.fn(async (_teamId: string, _input: { signal?: AbortSignal }): Promise<NamedTeamSnapshot | undefined> => team);
  const provider = createMockDecompositionProvider(plan);
  const generate = vi.fn(provider.generate.bind(provider));
  const executeMember = vi.fn(async (_memberId: string, input: NamedTeamMemberInput): Promise<string> =>
    input.kind === "integration" ? "One integrated answer" : `artifact-${input.subtaskId}`);
  const options: NamedTeamRunOptions = {
    loadTeam, executeMember, integrator: "critic-1",
    planner: { decompositionProvider: { ...provider, generate }, roles: ROLES },
    limits: { maxWallClockMs: 10_000, perSubtaskMs: 5_000 },
  };
  return { team, loadTeam, generate, executeMember, options };
}

// Import inside each case: the tests-only commit fails all ten cases by name,
// rather than stopping at collection because the new module does not exist yet.
const modulePath = "./named-team.js";
const api = (): Promise<typeof import("./named-team.js")> => import(/* @vite-ignore */ modulePath);

describe("runNamedTeam", () => {
  it("loads the requested team exactly once and maps its members into society candidates", async () => {
    const { runNamedTeam } = await api();
    const f = fixture();
    const controller = new AbortController();
    const result = await runNamedTeam(f.team.id, TASK, { ...f.options, signal: controller.signal });
    expect(f.loadTeam).toHaveBeenCalledTimes(1);
    expect(f.loadTeam).toHaveBeenCalledWith(f.team.id, { signal: controller.signal });
    expect(result).toMatchObject({ teamId: f.team.id, teamRevision: f.team.revision });
    const society = result.trace.events.find((event) => event.kind === "agent.society.formed")?.society;
    expect(society).toBeDefined();
    for (const member of f.team.members) {
      // The canonical society trace stores endpoint ids, not candidate display names.
      expect(society!.members.map((entry) => entry.endpoint)).toContainEqual(expect.objectContaining({ id: member.id }));
      expect(JSON.stringify(f.generate.mock.calls)).toContain(member.capabilities);
    }
  });

  it("derives roster roles without a serial role-proposal call", async () => {
    const { runNamedTeam } = await api();
    const f = fixture();
    const planner = { ...f.options.planner.decompositionProvider, id: "planner-model" };
    const result = await runNamedTeam(f.team.id, TASK, {
      ...f.options,
      planner: { decompositionProvider: planner },
    });

    expect(f.generate).toHaveBeenCalledTimes(1);
    const society = result.trace.events.find((event) => event.kind === "agent.society.formed")?.society;
    expect(society?.members.map((member) => member.role)).toEqual(["Researcher", "Implementer", "Critic"]);
  });

  it("plans dependent subtasks, invokes the selected members and returns one integrated answer with a trace", async () => {
    const { runNamedTeam } = await api();
    const f = fixture();
    const result = await runNamedTeam(f.team.id, TASK, f.options);
    expect(f.generate).toHaveBeenCalledTimes(1);
    expect(result.planSubstituted).toBe(false);
    expect(result.status).toBe("completed");
    expect(result.output).toBe("One integrated answer");
    expect(f.executeMember.mock.calls.map(([memberId, input]) => [memberId, input.kind, input.subtaskId])).toEqual([
      ["researcher-1", "subtask", "subtask-1"],
      ["implementer-1", "subtask", "subtask-2"],
      ["critic-1", "integration", "$integration"],
    ]);
    const input = f.executeMember.mock.calls[2]![1];
    expect(input.kind).toBe("integration");
    if (input.kind !== "integration") throw new Error("missing integrating member call");
    expect(input.objective).toContain(TASK);
    expect(input.integration.parts.map((part) => part.artifact)).toEqual(["artifact-subtask-1", "artifact-subtask-2"]);
    expect(input.integration.joinedArtifact).toContain("artifact-subtask-1");
    expect(result.trace.events.length).toBeGreaterThan(0);
  });

  it("runs its integration member as a rewrite whatever the society default is", async () => {
    const { runNamedTeam } = await api();
    const { SOCIETY_INTEGRATOR_MODE_DEFAULT } = await import("./society-runtime.js");
    expect(SOCIETY_INTEGRATOR_MODE_DEFAULT).toBe("verifier-only");
    const f = fixture();
    const result = await runNamedTeam(f.team.id, TASK, f.options);
    expect(f.executeMember.mock.calls.filter(([, input]) => input.kind === "integration").map(([memberId]) => memberId)).toEqual(["critic-1"]);
    expect(result.output).toBe("One integrated answer");
    const integration = result.trace.events.find((event) => (event.metadata as Record<string, unknown> | undefined)?.["type"] === "society-integration");
    expect(integration?.metadata).toMatchObject({ outcome: "integrated" });
    expect(integration?.metadata).not.toHaveProperty("mode");
    expect(JSON.stringify(result)).not.toContain("integratorMode");
  });

  it("forwards maxConcurrentSubtasks so independent named-team members run together", async () => {
    const { runNamedTeam } = await api();
    const f = fixture(PLAN.map((part) => ({ ...part, dependsOn: [] })));
    let active = 0;
    let peak = 0;
    f.executeMember.mockImplementation(async (_memberId, input) => {
      if (input.kind === "integration") return "One integrated answer";
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 20));
      active -= 1;
      return `artifact-${input.subtaskId}`;
    });
    const result = await runNamedTeam(f.team.id, TASK, { ...f.options, maxConcurrentSubtasks: 2 });
    expect(result.status).toBe("completed");
    expect(peak).toBe(2);
    expect(f.executeMember.mock.calls.filter(([, input]) => input.kind === "subtask")).toHaveLength(2);
  });

  it("forwards each assignee's objective, dependency context and AbortSignal to its executor", async () => {
    const { runNamedTeam } = await api();
    const f = fixture();
    const controller = new AbortController();
    await runNamedTeam(f.team.id, TASK, { ...f.options, signal: controller.signal });
    const first = f.executeMember.mock.calls[0]![1];
    const second = f.executeMember.mock.calls[1]![1];
    if (first.kind !== "subtask" || second.kind !== "subtask") throw new Error("missing subtask calls");
    expect(first.objective).toBe(PLAN[0]!.objective);
    expect(second.objective).toBe(PLAN[1]!.objective);
    expect(first.assignee).toBe("researcher-1");
    expect(second.assignee).toBe("implementer-1");
    expect(first.context.dependencyHandoffs).toEqual([]);
    expect(second.context.dependencyContext).toContain("artifact-subtask-1");
    expect(second.context.dependencyHandoffs).toContainEqual(expect.objectContaining({ depId: "subtask-1", artifact: "artifact-subtask-1" }));
    expect(second.context.subtask.dependsOn).toEqual(["subtask-1"]);
    expect(first.signal).toBeInstanceOf(AbortSignal);
    expect(second.signal).toBeInstanceOf(AbortSignal);
    expect(first.societyId).toBe(second.societyId);
    expect(first.societyId).not.toBe(f.team.id);
    expect(first).not.toHaveProperty("workspace");
  });

  it("returns member outputs by member, subtask and attempt", async () => {
    const { runNamedTeam } = await api();
    const f = fixture(PLAN.map((part) => ({ ...part, role: "explore" })));
    const result = await runNamedTeam(f.team.id, TASK, { ...f.options, integrator: "implementer-1" });
    expect(Object.keys(result.memberResults)).toHaveLength(3);
    for (const [memberId, input] of f.executeMember.mock.calls) {
      const key = JSON.stringify([memberId, input.subtaskId, input.attempt]);
      expect(result.memberResults[key]).toMatchObject({ memberId, subtaskId: input.subtaskId, attempt: 1, kind: input.kind,
        output: input.kind === "integration" ? "One integrated answer" : `artifact-${input.subtaskId}` });
    }
    expect(result.memberResults[JSON.stringify(["researcher-1", "subtask-1", 1])]).toBeDefined();
    expect(result.memberResults[JSON.stringify(["researcher-1", "subtask-2", 1])]).toBeDefined();
    const failing = fixture();
    failing.executeMember.mockImplementation(async (_memberId, input) => {
      if (input.kind === "integration") throw new Error("integration unavailable");
      return `artifact-${input.subtaskId}`;
    });
    const partial = await runNamedTeam(failing.team.id, TASK, failing.options);
    expect(partial.memberResults[JSON.stringify(["critic-1", "$integration", 1])]).toMatchObject({ error: "integration unavailable", attempt: 1 });
    expect(partial.status).toBe("partial");
  });

  it("rejects a missing team, empty roster, duplicate member ids or blank task before any model or member call", async () => {
    const { runNamedTeam } = await api();
    for (const invalid of ["missing", "empty", "duplicate", "blank", "wrong-team"] as const) {
      const f = fixture();
      if (invalid === "missing") f.loadTeam.mockResolvedValue(undefined);
      if (invalid === "empty") f.loadTeam.mockResolvedValue({ ...f.team, members: [] });
      if (invalid === "duplicate") f.loadTeam.mockResolvedValue({ ...f.team, members: [f.team.members[0]!, f.team.members[0]!] });
      if (invalid === "wrong-team") f.loadTeam.mockResolvedValue({ ...f.team, id: "another-team" });
      await expect(runNamedTeam(f.team.id, invalid === "blank" ? " \n\t " : TASK, f.options)).rejects.toThrow();
      expect(f.generate).not.toHaveBeenCalled();
      expect(f.executeMember).not.toHaveBeenCalled();
      if (invalid === "blank") expect(f.loadTeam).not.toHaveBeenCalled();
    }
  });

  it("refuses an executor assignee outside the roster", async () => {
    const { runNamedTeam } = await api();
    const f = fixture();
    // The real planner boundary must not turn an unseated named owner into a runner call.
    f.generate.mockResolvedValue({ content: JSON.stringify({ mode: "society", rationale: "deterministic plan",
      subtasks: PLAN.map((part) => ({ ...part, owner: "outside-roster" })) }) });
    const result = await runNamedTeam(f.team.id, TASK, f.options);
    expect(result.planSubstituted).toBe(false);
    expect(f.executeMember.mock.calls.length).toBeGreaterThan(0);
    expect(f.executeMember.mock.calls.every(([id]) => f.team.members.some((member) => member.id === id))).toBe(true);
    expect(Object.values(result.memberResults).every((row) => row.memberId !== "outside-roster")).toBe(true);
  });

  it("keeps partial or failed status even when output is non-empty", async () => {
    const { runNamedTeam } = await api();
    const partial = fixture();
    const partialResult = await runNamedTeam(partial.team.id, TASK, { ...partial.options, limits: { ...partial.options.limits, maxSubtaskRuns: 1 } });
    expect(partialResult.status).toBe("partial");
    expect(partialResult.output.length).toBeGreaterThan(0);
    expect(partial.executeMember.mock.calls.filter(([, input]) => input.kind === "subtask")).toHaveLength(1);
    const failed = fixture();
    failed.executeMember.mockImplementation(async (_id, input) => {
      if (input.kind === "subtask") throw new Error("member unavailable");
      return "An answer cannot turn failed members into success";
    });
    const failedResult = await runNamedTeam(failed.team.id, TASK, failed.options);
    expect(failedResult.status).toBe("failed");
    expect(failedResult.output.length).toBeGreaterThan(0);
    expect(Object.values(failedResult.memberResults)).toContainEqual(expect.objectContaining({ kind: "subtask", error: "member unavailable" }));
  });

  it("propagates cancellation and keeps the partial trace", async () => {
    const { runNamedTeam } = await api();
    const f = fixture();
    const controller = new AbortController();
    const recorded: TraceEvent[] = [];
    let secondSignal: AbortSignal | undefined;
    f.executeMember.mockImplementation(async (_id, input) => {
      if (input.kind === "integration") throw new Error("integration must not run after cancellation");
      if (input.subtaskId === "subtask-1") return "retained research";
      secondSignal = input.signal;
      return new Promise<string>((_resolve, reject) => {
        const onAbort = () => reject(input.signal?.reason ?? new Error("aborted"));
        input.signal!.addEventListener("abort", onAbort, { once: true });
        controller.abort(new Error("cancel named team"));
      });
    });
    const result = await runNamedTeam(f.team.id, TASK, { ...f.options, signal: controller.signal, runId: "canceled-host-run",
      recordTo: { sink: { record(event) { recorded.push(event); } } } });
    expect(secondSignal?.aborted).toBe(true);
    expect(result.status).toBe("partial");
    expect(result.output).toBe("retained research");
    expect(result.trace.events.length).toBeGreaterThan(0);
    expect(f.executeMember.mock.calls.some(([, input]) => input.kind === "integration")).toBe(false);
    expect(recorded.map((event) => event.id)).toEqual(result.trace.events.map((event) => event.id));
    expect(recorded.every((event) => event.runId === "canceled-host-run")).toBe(true);
    expect(Object.values(result.memberResults)).toContainEqual(expect.objectContaining({ subtaskId: "subtask-2", error: expect.any(String) }));
  }, 15_000);

  it("gives repeated runs distinct execution identities and records the host runId in the trace sink", async () => {
    const { runNamedTeam } = await api();
    const f = fixture();
    const recorded: TraceEvent[] = [];
    const options: NamedTeamRunOptions = { ...f.options, runId: "host-run-1",
      recordTo: { runId: "stale-host-run", traceId: "host-trace", sink: { record(event) { recorded.push(event); } } } };
    const first = await runNamedTeam(f.team.id, TASK, options);
    const firstEvents = recorded.splice(0);
    const second = await runNamedTeam(f.team.id, TASK, options);
    const societyId = (result: typeof first) => result.trace.events.find((event) => event.kind === "agent.society.formed")?.society?.id;
    expect(societyId(first)).toBeTruthy();
    expect(societyId(first)).not.toBe(f.team.id);
    expect(societyId(second)).not.toBe(societyId(first));
    expect(first.runId).toBe("host-run-1");
    expect(second.runId).toBe("host-run-1");
    expect(firstEvents.map((event) => event.id)).toEqual(first.trace.events.map((event) => event.id));
    expect(recorded.map((event) => event.id)).toEqual(second.trace.events.map((event) => event.id));
    expect([...firstEvents, ...recorded].every((event) => event.runId === "host-run-1" && event.traceId === "host-trace")).toBe(true);
    const automatic = await Promise.all([runNamedTeam(f.team.id, TASK, f.options), runNamedTeam(f.team.id, TASK, f.options)]);
    expect(automatic[0].runId).not.toBe(automatic[1].runId);
  });

  it("rejects a run whose integrator is not a roster member, before any model or member call", async () => {
    const { runNamedTeam } = await api();
    const f = fixture();
    await expect(runNamedTeam(f.team.id, TASK, { ...f.options, integrator: "outside-roster" })).rejects.toThrow(/integrator/i);
    expect(f.loadTeam).toHaveBeenCalledTimes(1);
    expect(f.generate).not.toHaveBeenCalled();
    expect(f.executeMember).not.toHaveBeenCalled();
  });
});


describe("runNamedTeam member outcomes and abort recording", () => {
  it("a member returning a failed outcome keeps its partial output and the subtask is not reported as completed", async () => {
    const { runNamedTeam } = await api();
    const f = fixture([PLAN[0]!]);
    const executeMember = vi.fn(async (_memberId: string, input: NamedTeamMemberInput) =>
      input.kind === "integration" ? "No completed members" : { output: "partial research", status: "failed" as const });
    const result = await runNamedTeam(f.team.id, TASK, { ...f.options, executeMember });
    expect(result.memberResults[JSON.stringify(["researcher-1", "subtask-1", 1])]).toMatchObject({
      status: "failed", output: "partial research", error: "Member returned failed status.",
    });
    expect(result.status).toBe("failed");
    expect(Object.values(result.memberResults).filter((row) => row.kind === "subtask" && row.status === "completed")).toEqual([]);
    const thrown = await runNamedTeam(f.team.id, TASK, { ...f.options,
      executeMember: async (_memberId, input) => {
        if (input.kind === "subtask") throw new Error("member unavailable");
        return "No completed members";
      },
    });
    expect(thrown.memberResults[JSON.stringify(["researcher-1", "subtask-1", 1])]).toMatchObject({
      status: "error", error: "member unavailable",
    });
  });

  it("a cancelled member outcome is recorded with its partial output and status cancelled", async () => {
    const { runNamedTeam } = await api();
    const f = fixture([PLAN[0]!]);
    const executeMember = vi.fn(async (_memberId: string, input: NamedTeamMemberInput) =>
      input.kind === "integration" ? "No completed members" : { output: "cancelled partial research", status: "cancelled" as const });
    const result = await runNamedTeam(f.team.id, TASK, { ...f.options, executeMember });
    expect(result.memberResults[JSON.stringify(["researcher-1", "subtask-1", 1])]).toMatchObject({
      status: "cancelled", output: "cancelled partial research", error: "Member returned cancelled status.",
    });
    expect(result.status).toBe("failed");
    expect(Object.values(result.memberResults).filter((row) => row.kind === "subtask" && row.status === "completed")).toEqual([]);
  });

  it("a string return still counts as a completed member outcome", async () => {
    const { runNamedTeam } = await api();
    const f = fixture();
    const result = await runNamedTeam(f.team.id, TASK, f.options);
    expect(result.status).toBe("completed");
    expect(result.output).toBe("One integrated answer");
    expect(Object.values(result.memberResults)).toHaveLength(3);
    for (const row of Object.values(result.memberResults)) {
      expect(row.status).toBe("completed");
      expect(row.output).toBe(row.kind === "integration" ? "One integrated answer" : `artifact-${row.subtaskId}`);
      expect(row).not.toHaveProperty("error");
    }
    const typed = fixture();
    const typedResult = await runNamedTeam(typed.team.id, TASK, { ...typed.options,
      executeMember: async (memberId, input) => ({ output: await typed.executeMember(memberId, input), status: "completed" }),
    });
    expect(typedResult.status).toBe(result.status);
    expect(typedResult.output).toBe(result.output);
    expect(typedResult.memberResults).toEqual(result.memberResults);
    expect(typedResult).not.toHaveProperty("traceRecordError");
  });

  it("a trace sink that throws on the abort path still returns the cancelled envelope with its partial trace and the record error", async () => {
    const { runNamedTeam } = await api();
    const f = fixture();
    const controller = new AbortController();
    const record = vi.fn((_event: TraceEvent) => { throw new Error("trace sink unavailable"); });
    let secondSignal: AbortSignal | undefined;
    f.executeMember.mockImplementation(async (_memberId, input) => {
      if (input.kind === "integration") throw new Error("integration must not run after cancellation");
      if (input.subtaskId === "subtask-1") return "retained research";
      secondSignal = input.signal;
      return new Promise<string>((_resolve, reject) => {
        input.signal!.addEventListener("abort", () => reject(input.signal?.reason ?? new Error("aborted")), { once: true });
        controller.abort(new Error("cancel named team"));
      });
    });
    const result = await runNamedTeam(f.team.id, TASK, { ...f.options, signal: controller.signal,
      runId: "cancelled-sink-run", recordTo: { sink: { record } },
    });
    expect(secondSignal?.aborted).toBe(true);
    expect(result).toMatchObject({ teamId: f.team.id, teamRevision: f.team.revision, runId: "cancelled-sink-run",
      status: "partial", output: "retained research", traceRecordError: "trace sink unavailable" });
    expect(result.trace.events.length).toBeGreaterThan(0);
    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0]![0].id).toBe(result.trace.events[0]!.id);
    expect(record.mock.calls[0]![0].runId).toBe("cancelled-sink-run");
    expect(result.memberResults[JSON.stringify(["researcher-1", "subtask-1", 1])]).toMatchObject({
      status: "completed", output: "retained research",
    });
    expect(Object.values(result.memberResults)).toContainEqual(expect.objectContaining({
      subtaskId: "subtask-2", status: "cancelled", error: "cancel named team",
    }));
    expect(f.executeMember.mock.calls.some(([, input]) => input.kind === "integration")).toBe(false);
  }, 15_000);
});


describe("runNamedTeam runtime integration identity and spend ledger", () => {
  it("the integration runs the runtime's chosen integrator and memberResults agrees with the trace", async () => {
    const { runNamedTeam } = await api();
    const f = fixture(PLAN.map((part) => ({ ...part, role: "explore" })));
    const { integrator: _integrator, ...options } = f.options;
    const result = await runNamedTeam(f.team.id, TASK, options);
    expect(result.status).toBe("completed");
    expect(result.output).toBe("One integrated answer");
    const decision = result.trace.events.find((event) =>
      event.kind === "agent.society.decision" && event.metadata?.["type"] === "society-integrator");
    expect(decision?.metadata).toMatchObject({ memberId: "implementer-1", independent: true });
    const calls = f.executeMember.mock.calls.filter(([, input]) => input.kind === "integration");
    expect(calls).toHaveLength(1);
    const [memberId, input] = calls[0]!;
    if (input.kind !== "integration") throw new Error("missing integrating member call");
    expect(memberId).toBe(decision?.metadata?.["memberId"]);
    expect(input.integration.memberId).toBe(memberId);
    expect(Object.values(result.memberResults).filter((row) => row.kind === "integration")).toEqual([
      { memberId, subtaskId: "$integration", attempt: 1, kind: "integration", status: "completed", output: "One integrated answer" },
    ]);
    expect(result.memberResults[JSON.stringify([memberId, "$integration", 1])]).toBeDefined();
  });

  it("an explicit integrator that differs from the runtime's choice fails the run naming both members", async () => {
    const { runNamedTeam } = await api();
    const f = fixture();
    const result = await runNamedTeam(f.team.id, TASK, { ...f.options, integrator: "researcher-1" });
    expect(result.status).toBe("partial");
    const decision = result.trace.events.find((event) =>
      event.kind === "agent.society.decision" && event.metadata?.["type"] === "society-integrator");
    expect(decision?.metadata).toMatchObject({ memberId: "critic-1", independent: true });
    const integration = result.trace.events.find((event) =>
      event.kind === "agent.society.decision" && event.metadata?.["type"] === "society-integration");
    expect(integration?.metadata?.["outcome"]).toBe("failed");
    expect(integration?.metadata?.["reason"]).toContain("researcher-1");
    expect(integration?.metadata?.["reason"]).toContain("critic-1");
    expect(result.output).toContain("researcher-1");
    expect(result.output).toContain("critic-1");
    expect(f.executeMember.mock.calls.filter(([, input]) => input.kind === "subtask")).toHaveLength(2);
    expect(f.executeMember.mock.calls.some(([, input]) => input.kind === "integration")).toBe(false);
    expect(Object.values(result.memberResults).some((row) => row.kind === "integration")).toBe(false);
  });

  it("forwards workerExecutorSpendLedgerId so a spend-budgeted planner runs", async () => {
    const { runNamedTeam } = await api();
    const { createSpendBudgetLedger, createSpendBudgetedModelProvider } = await import("./spend-budget.js");
    const f = fixture();
    const ledger = createSpendBudgetLedger({
      id: "named-team-planner-ledger",
      policy: {
        maxRunTokens: 100_000, reserveOutputTokens: 1_024,
        priceTable: { [f.options.planner.decompositionProvider.id]: { inputPerMillionUsd: 1, outputPerMillionUsd: 1 } },
      },
    });
    const decompositionProvider = createSpendBudgetedModelProvider({
      ...f.options.planner.decompositionProvider,
      billing: "paid", honorsMaxOutputTokens: true,
      hardBudget: { estimateInputTokens: () => 100 },
    }, ledger);
    const options = { ...f.options, planner: { ...f.options.planner, decompositionProvider }, workerExecutorSpendLedgerId: ledger.id };
    await expect(runNamedTeam(f.team.id, TASK, { ...options, workerExecutorSpendLedgerId: "another-ledger" }))
      .rejects.toThrow("workerExecutor did not prove participation in the shared hard-budget ledger");
    expect(f.generate).not.toHaveBeenCalled();
    expect(f.executeMember).not.toHaveBeenCalled();
    const result = await runNamedTeam(f.team.id, TASK, options);
    expect(result.status).toBe("completed");
    expect(result.planSubstituted).toBe(false);
    expect(result.output).toBe("One integrated answer");
    expect(f.generate).toHaveBeenCalledTimes(1);
    expect(f.executeMember).toHaveBeenCalledTimes(3);
    expect(ledger.snapshot().totalTokens).toBeGreaterThan(0);
  });
});
