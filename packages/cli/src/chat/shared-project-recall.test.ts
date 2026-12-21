import {
  assembleContextPack,
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  recordActionEpisode,
  type AgentSpec
} from "@omega/core";
import { describe, expect, it } from "vitest";
import { createLivingMemoryCoordinator } from "./living-memory-bridge.js";
import { checkpointCompletedTurn, isQuestionOnlyUserInput } from "./turn-checkpoint.js";
import {
  deriveClosedLoopOutcome,
  flushLivingReconciliations,
  isMemoryAbstentionSummary,
  LIVING_RECONCILIATION_BATCH_SIZE,
  recordClosedLoopActionEpisode
} from "../living-memory-hook.js";

// in a project many agents share, question copies, task episodes and action episodes filled every recall
// slot and the fact that answers the question was never shown to the model.

const AGENT: AgentSpec = {
  id: "omega-chat",
  name: "Omega Chat",
  instructions: "test",
  model: "echo",
  tools: [],
  memory: { enabled: true, scopes: ["session", "workspace"], topK: 8 }
};

const agentKey = (i: number) => `a${String(i).padStart(5, "0")}`;
const vaultCode = (i: number) => `VC${String((i * 7919) % 1_000_000).padStart(6, "0")}`;
const question = (i: number) => `What is the vault code for agent ${agentKey(i)}? Answer with the code only.`;

describe("shared-project recall", () => {
  it("classifies question-only turns", () => {
    expect(isQuestionOnlyUserInput("What is the vault code for agent a00911?")).toBe(true);
    expect(isQuestionOnlyUserInput("What is the vault code for agent a00911? Answer with the code only.")).toBe(true);
    expect(isQuestionOnlyUserInput("ASK: a00042")).toBe(true);
    expect(isQuestionOnlyUserInput("Do you know my badge colour?")).toBe(true);
    expect(isQuestionOnlyUserInput("The vault code for agent a00911 is VX9911.")).toBe(false);
    expect(isQuestionOnlyUserInput("Please remember this: my locker number is 1446.")).toBe(false);
    expect(isQuestionOnlyUserInput("Correction: my locker number is now 9385.")).toBe(false);
    expect(isQuestionOnlyUserInput("Is the build green? Fix it if not.")).toBe(false);
    expect(isQuestionOnlyUserInput("Find the failing test and fix it.")).toBe(false);
    expect(isQuestionOnlyUserInput("Answer briefly.")).toBe(false);
    // Statements and instructions that start like a question are still stored.
    for (const statement of [
      "Do not use port 8080 for the staging server.",
      "Who cares, the deploy key is in vault path secret/deploy.",
      "How we deploy: run pnpm release then tag.",
      "When deploying, always run migrations first.",
      "Will owns the payments service.",
      "Should a build fail, page the on-call in #ops.",
      "Have the CI use node 22 from now on."
    ]) expect(isQuestionOnlyUserInput(statement), statement).toBe(false);
  });

  it("keeps a question-only turn in the transcript and out of project memory", async () => {
    const sessionStore = new InMemoryDurableRunStore();
    const session = await sessionStore.create({ input: { input: "init" }, agent: AGENT });
    const memory = new InMemoryMemoryStore();
    const history: { role: "user" | "assistant"; content: string }[] = [];
    const base = { history, sessionStore, sessionRecordId: session.id, memory, agentId: AGENT.id, projectId: "shared", sessionId: "s-q" };

    const asked = await checkpointCompletedTurn({
      ...base,
      runId: "run-q",
      transcriptUserContent: question(911),
      userInputForMemory: question(911),
      assistantContent: "not in memory",
      skipQuestionOnlyWorkspaceMemory: true
    });
    expect(asked).toMatchObject({ memoryRecorded: false, memorySkipped: true });
    expect(history).toHaveLength(2);
    expect(await memory.list("workspace")).toHaveLength(0);

    const stated = await checkpointCompletedTurn({
      ...base,
      runId: "run-s",
      transcriptUserContent: "The vault code for agent a00911 is VX9911.",
      userInputForMemory: "The vault code for agent a00911 is VX9911.",
      assistantContent: "Noted.",
      skipQuestionOnlyWorkspaceMemory: true
    });
    expect(stated.memoryRecorded).toBe(true);
    expect((await memory.list("workspace")).map((r) => r.content)).toEqual(["The vault code for agent a00911 is VX9911."]);
  });

  it("does not capture a task episode for a question-only turn", async () => {
    const memory = new InMemoryMemoryStore();
    const coordinator = createLivingMemoryCoordinator({ memory, projectId: "shared", agentId: AGENT.id });
    const lookup = await coordinator.captureTaskEpisode({ goal: question(1), status: "completed", verifyVerdict: "skipped", toolsUsed: ["recall"], sessionId: "s-1" });
    const grepped = await coordinator.captureTaskEpisode({ goal: question(2), status: "completed", verifyVerdict: "skipped", toolsUsed: ["grep", "file_read"], sessionId: "s-2" });
    const ranTests = await coordinator.captureTaskEpisode({ goal: "Can you run the test suite and tell me which tests fail?", status: "completed", verifyVerdict: "unverified", toolsUsed: ["shell"], sessionId: "s-3" });
    expect(lookup.captured).toBe(false);
    expect(grepped.captured).toBe(false);
    expect(ranTests.captured).toBe(true);
    expect(await memory.list("workspace")).toHaveLength(1);
  });

  it("recalls the matching fact first across 1,000 facts and 300 earlier questions with episodes", async () => {
    const memory = new InMemoryMemoryStore();
    for (let i = 0; i < 1000; i += 1) {
      await memory.put({
        scope: "workspace",
        agentId: AGENT.id,
        workspaceId: "shared",
        content: `The vault code for agent ${agentKey(i)} is ${vaultCode(i)}.`,
        tags: ["conversation", "project"],
        importance: 0.4
      });
    }
    // A store written before the fix: question copies, Task episodes and SUCCESS action episodes for 300 questions.
    for (let i = 0; i < 300; i += 1) {
      await memory.put({ scope: "workspace", agentId: AGENT.id, workspaceId: "shared", content: question(i), tags: ["conversation", "project"], importance: 0.4 });
      await memory.put({
        scope: "workspace",
        agentId: AGENT.id,
        workspaceId: "shared",
        content: `Task [completed|verify:skipped]: ${question(i)}`,
        tags: ["episode", "task-outcome", "verified-outcome"],
        importance: 0.5,
        metadata: { via: "living-memory" }
      });
      if (i < 60) {
        await recordActionEpisode(memory, { scope: "workspace", workspaceId: "shared", agentId: AGENT.id, strict: false }, {
          goal: question(i),
          outcome: "success",
          actions: [{ tool: "recall", status: "ok" }],
          resolution: "not in memory"
        });
      }
    }

    let correct = 0;
    for (let i = 900; i < 910; i += 1) {
      const pack = await assembleContextPack({
        agent: AGENT,
        memory,
        context: { sessionId: `ask-${i}`, agent: AGENT, runId: `run-${i}`, traceId: `trace-${i}` },
        input: { input: question(i), workspaceId: "shared" }
      });
      const contents = pack.entries.map((entry) => entry.record.content);
      if (contents[0]?.includes(vaultCode(i))) correct += 1;
      const derived = contents.filter((c) => c.startsWith("Action Episode [") || c.startsWith("Task ["));
      expect(derived.length).toBeLessThanOrEqual(2);
      expect(contents.length).toBeLessThanOrEqual(8);
    }
    expect(correct).toBe(10);
  }, 120_000);

  it("reconciles the first recovery at once, batches later ones, and flushes the rest", async () => {
    const memory = new InMemoryMemoryStore();
    let listCalls = 0;
    const instrumentedMemory = new Proxy(memory, {
      get(target, property, receiver) {
        if (property !== "list") return Reflect.get(target, property, receiver);
        return (...args: Parameters<typeof memory.list>) => {
          listCalls += 1;
          return Reflect.apply(target.list, target, args);
        };
      }
    });
    const recover = (task: string) => recordClosedLoopActionEpisode({
      memory: instrumentedMemory,
      tenant: { scope: "workspace", workspaceId: "batch-threshold", agentId: AGENT.id, strict: false },
      enabled: true,
      task,
      agentId: AGENT.id,
      outcome: "success",
      summary: "Recovered",
      toolResults: [{ name: "first", ok: true }, { name: "second", ok: true }]
    });
    const playbookCount = async (): Promise<number> => (await memory.list())
      .filter((record) => record.tags?.includes("omega:procedural-playbook") === true).length;

    const first = await recover("Recover a two-step tool workflow");
    expect(first.recorded).toBe(true);
    expect(first.distilledPlaybooks).toBe(0);
    await flushLivingReconciliations(instrumentedMemory);
    const afterFirst = await playbookCount();
    expect(afterFirst).toBeGreaterThan(0);

    expect(LIVING_RECONCILIATION_BATCH_SIZE).toBeGreaterThan(1);
    const listsBefore = listCalls;
    await recover("Recover a different three-step deployment workflow");
    // One list belongs to episode deduplication; a reconciliation would list the store again.
    expect(listCalls).toBe(listsBefore + 1);
    await flushLivingReconciliations(instrumentedMemory);
    expect(listCalls).toBeGreaterThan(listsBefore + 1);
  });

  it("never records a not-in-memory reply or a refused tool as success", async () => {
    expect(isMemoryAbstentionSummary("That vault code is not in memory.")).toBe(true);
    expect(isMemoryAbstentionSummary("I don't have that vault code stored in memory.")).toBe(true);
    expect(isMemoryAbstentionSummary("VC123456")).toBe(false);
    for (const ordinary of [
      "The cache is not in memory-mapped files anymore; tests pass.",
      "The database had no record of the deleted row, so I re-inserted it.",
      "There was no information about the timezone in the payload, so I added a default."
    ]) expect(isMemoryAbstentionSummary(ordinary), ordinary).toBe(false);
    expect(deriveClosedLoopOutcome([{ name: "edit_file", ok: true }, { name: "shell", ok: true }], undefined, "The cache is not in memory-mapped files anymore.")).toBe("success");
    expect(deriveClosedLoopOutcome([{ name: "recall", ok: true }], undefined, "That vault code is not in memory.")).toBe("partial");
    expect(deriveClosedLoopOutcome([{ name: "recall", ok: true }], undefined, "VC123456")).toBe("success");
    expect(deriveClosedLoopOutcome([
      { name: "shell", ok: false, error: "preActionDenied" },
      { name: "file_read", ok: true }
    ], undefined, "Done.")).toBe("partial");

    const memory = new InMemoryMemoryStore();
    const tenant = { scope: "workspace" as const, workspaceId: "shared", agentId: AGENT.id, strict: false };
    const abstained = await recordClosedLoopActionEpisode({
      memory, tenant, enabled: true, task: "Look up the vault code for agent a00911.", agentId: AGENT.id,
      outcome: "partial", summary: "That vault code is not in memory.", toolResults: [{ name: "shell", ok: true }]
    });
    const lookup = await recordClosedLoopActionEpisode({
      memory, tenant, enabled: true, task: question(911), agentId: AGENT.id,
      outcome: "success", summary: "VC123456", toolResults: [{ name: "recall", ok: true }]
    });
    // A real task that came back empty is kept, as partial; a question answered from memory alone is not kept.
    expect(abstained.recorded).toBe(true);
    expect(lookup.recorded).toBe(false);
    const kept = await memory.list("workspace");
    expect(kept).toHaveLength(1);
    expect(kept[0]!.content).not.toContain("SUCCESS");
  });
});
