import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type AgentSpec,
  type DurableRunRecord,
  type DurableRunStore,
  type MemoryQuery,
  type MemoryRecord,
  type MemoryScope,
  type MemorySearchResult,
  type MemoryStore,
  type Message
} from "@omega/core";
import { describe, expect, it } from "vitest";
import { chatFailedTurnOf, loadSessionTranscript } from "./session-controls.js";
import {
  checkpointCompletedTurn,
  checkpointFailedTurn,
  checkpointInterruptedTurn
} from "./turn-checkpoint.js";

const agent: AgentSpec = {
  id: "omega-chat",
  name: "Omega Chat",
  instructions: "fixture",
  model: "fixture-model",
  tools: []
};

describe("turn checkpoint", () => {
  it("persists interrupted turns with partial assistant content", async () => {
    const { store, record } = await createSession("session-interrupted");
    const history: Message[] = [];

    await checkpointInterruptedTurn({
      history,
      sessionStore: store,
      sessionRecordId: record.id,
      userContent: "stop that",
      assistantContent: "partial answer"
    });

    expect(history).toEqual([
      { role: "user", content: "stop that" },
      { role: "assistant", content: "partial answer" }
    ]);
    await expectLoadedTranscript(store, "session-interrupted", history);
  });

  it("persists a bounded failure card and its tool evidence for resume", async () => {
    const { store, record } = await createSession("session-failed");
    const history: Message[] = [];

    await checkpointFailedTurn({
      history,
      sessionStore: store,
      sessionRecordId: record.id,
      userContent: "retry this failed prompt",
      assistantContent: "partial answer before the tool failed",
      error: new Error("provider disconnected"),
      cause: "tool execution failed",
      toolCalls: [{ id: "call-1", name: "terminal_exec", argumentKeys: ["command"] }],
      toolResults: [{
        id: "result-1",
        name: "terminal_exec",
        ok: true,
        content: { exitCode: 7, stdout: "partial stdout", stderr: "partial stderr", evidence: { stdoutFile: "/tmp/stdout.log" } }
      }]
    });

    expect(history).toHaveLength(2);
    expect(history[1]?.content).toContain("this turn failed before it was answered");
    expect(history[1]?.content).not.toContain("provider disconnected");
    expect(history[1]?.content).toContain("partial answer before the tool failed");
    const failure = chatFailedTurnOf(history[1]!);
    expect(failure).toMatchObject({
      protocol: "omega-chat-failed-turn/v1",
      version: 1,
      error: "provider disconnected",
      cause: "tool execution failed",
      partialText: "partial answer before the tool failed",
      toolCalls: [{ id: "call-1", name: "terminal_exec" }],
      toolResults: [{ id: "result-1", name: "terminal_exec", ok: true }],
      outputs: [{ id: "result-1", stdout: "partial stdout", stderr: "partial stderr", exitCode: 7, stdoutFile: "/tmp/stdout.log" }]
    });
    const loaded = await loadSessionTranscript(store, "session-failed");
    expect(loaded.ok).toBe(true);
    if (loaded.ok) expect(chatFailedTurnOf(loaded.history[1]!)).toEqual(failure);
  });

  it("redacts terminal controls and caps provider-controlled failure evidence", async () => {
    const { store, record } = await createSession("session-failed-bounds");
    const history: Message[] = [];
    const calls = Array.from({ length: 32 }, (_, index) => ({
      id: `call-${index}`,
      name: "terminal_exec" as const,
      argumentKeys: ["command", "payload"],
      arguments: { command: "printf secret", payload: "x".repeat(20_000) }
    }));

    await checkpointFailedTurn({
      history,
      sessionStore: store,
      sessionRecordId: record.id,
      userContent: "bounded failure",
      assistantContent: "partial\u001b]0;injected\u0007 answer",
      error: new Error("provider\u001b[2J disconnected"),
      toolCalls: calls,
      toolResults: calls.map((call) => ({
        id: call.id,
        name: call.name,
        ok: true,
        content: { stdout: "x".repeat(20_000), password: "not-for-transcript" }
      }))
    });

    const failure = chatFailedTurnOf(history[1]!);
    expect(failure).toBeDefined();
    expect(JSON.stringify(failure).length).toBeLessThanOrEqual(120_000);
    expect(JSON.stringify(failure)).not.toContain("not-for-transcript");
    expect(failure?.partialText).toBe("partial answer");
    expect(failure?.error).toBe("provider disconnected");
    expect(failure?.toolCalls.every((call) => call.arguments === undefined)).toBe(true);
    expect(failure?.outputs.every((output) => (output.stdout?.length ?? 0) <= 4_000)).toBe(true);
  });

  it("persists completed turns and writes workspace project memory", async () => {
    const { store, record } = await createSession("session-completed");
    const memory = new InMemoryMemoryStore();
    const history: Message[] = [];

    const result = await checkpointCompletedTurn({
      history,
      sessionStore: store,
      sessionRecordId: record.id,
      memory,
      agentId: "omega-chat",
      projectId: "project-a",
      sessionId: "session-completed",
      runId: "run-1",
      transcriptUserContent: "prompt seen by transcript",
      userInputForMemory: "original user line",
      assistantContent: "assistant answer"
    });

    // The stored note comes back too, so the chat's masked-write line can read what the store's write gate masked.
    expect(result).toEqual({ memoryRecorded: true, memorySkipped: false, record: (await memory.list("workspace"))[0] });
    expect(history).toEqual([
      { role: "user", content: "prompt seen by transcript" },
      { role: "assistant", content: "assistant answer" }
    ]);
    await expectLoadedTranscript(store, "session-completed", history);
    expect(await memory.list("workspace")).toEqual([
      expect.objectContaining({
        scope: "workspace",
        agentId: "omega-chat",
        workspaceId: "project-a",
        content: "original user line",
        tags: ["conversation", "project"],
        importance: 0.4,
        metadata: {
          runId: "run-1",
          sessionId: "session-completed",
          projectId: "project-a",
          checkpointSource: "omega-chat/turn-checkpoint"
        }
      })
    ]);
  });

  it("skips plain project memory for correction turns while still checkpointing transcript", async () => {
    const { store, record } = await createSession("session-correction");
    const memory = new InMemoryMemoryStore();
    const history: Message[] = [];

    const result = await checkpointCompletedTurn({
      history,
      sessionStore: store,
      sessionRecordId: record.id,
      memory,
      agentId: "omega-chat",
      projectId: "project-a",
      sessionId: "session-correction",
      runId: "run-2",
      transcriptUserContent: "always use terse summaries",
      userInputForMemory: "/correct always use terse summaries",
      assistantContent: "noted",
      correction: { convention: "always use terse summaries" }
    });

    expect(result).toEqual({ memoryRecorded: false, memorySkipped: true });
    expect(await memory.list("workspace")).toEqual([]);
    await expectLoadedTranscript(store, "session-correction", history);
  });

  it("swallows project memory failures after a completed turn is checkpointed", async () => {
    const { store, record } = await createSession("session-memory-failure");
    const history: Message[] = [];

    const result = await checkpointCompletedTurn({
      history,
      sessionStore: store,
      sessionRecordId: record.id,
      memory: new FailingMemoryStore(),
      agentId: "omega-chat",
      projectId: "project-a",
      sessionId: "session-memory-failure",
      runId: "run-3",
      transcriptUserContent: "remember this",
      userInputForMemory: "remember this",
      assistantContent: "done"
    });

    expect(result).toEqual({ memoryRecorded: false, memorySkipped: false, memoryWarning: "not saved to project memory: write failed" });
    await expectLoadedTranscript(store, "session-memory-failure", history);
  });
});

async function createSession(sessionId: string): Promise<{ readonly store: InMemoryDurableRunStore; readonly record: DurableRunRecord }> {
  const store = new InMemoryDurableRunStore();
  const record = await store.create({
    agent,
    input: { input: "fixture", sessionId, workspaceId: "project-a" },
    metadata: { chatSessionId: sessionId }
  });
  return { store, record };
}

async function expectLoadedTranscript(store: DurableRunStore, sessionId: string, expected: unknown): Promise<void> {
  const loaded = await loadSessionTranscript(store, sessionId);
  // W1-12: the load result also names the backing durable record (the `/resume` rebind target).
  expect(loaded).toEqual({ ok: true, history: expected, recordId: expect.any(String), taskTreeReceipts: [] });
}

class FailingMemoryStore implements MemoryStore {
  async put(): Promise<MemoryRecord> {
    throw new Error("memory down");
  }

  async search(_query: MemoryQuery): Promise<MemorySearchResult[]> {
    return [];
  }

  async list(_scope?: MemoryScope): Promise<MemoryRecord[]> {
    return [];
  }

  async delete(_id: string): Promise<boolean> {
    return false;
  }
}
