import { describe, expect, it } from "vitest";
import { InMemoryDurableRunStore, type AgentSpec, type DurableRunStore, type JsonObject, type Message } from "@omega/core";
import { countTurns, restoreTranscript } from "./session-controls.js";
import { freshChatSessionId, resolveNewChatResetTarget } from "./new-chat-reset-target.js";

const agent: AgentSpec = {
  id: "omega-chat",
  name: "Omega Chat",
  instructions: "test",
  model: "fixture",
  sandbox: { mode: "none" }
};

const PROJECT = "project-fixture";

async function seedSession(
  store: DurableRunStore,
  sessionId: string,
  transcript: readonly Message[]
): Promise<string> {
  const record = await store.create({
    agent,
    input: { input: "", sessionId, workspaceId: PROJECT },
    metadata: {
      chatSessionId: sessionId,
      transcript: transcript as unknown as JsonObject[],
      projectId: PROJECT
    }
  });
  return record.id;
}

const turns = (n: number): Message[] =>
  Array.from({ length: n }, (_, i) => [
    { role: "user" as const, content: `question ${i}` },
    { role: "assistant" as const, content: `answer ${i}` }
  ]).flat();

async function turnsIn(store: DurableRunStore, recordId: string): Promise<number> {
  const record = await store.get(recordId);
  return record === undefined ? -1 : countTurns(restoreTranscript(record));
}

describe("new-chat reset target (OMEGA-QA-044)", () => {
  it("starts a new session with a reviewed carry brief and keeps the source transcript", async () => {
    const store = new InMemoryDurableRunStore();
    const sourceId = await seedSession(store, "source-session", turns(2));

    const target = await resolveNewChatResetTarget({
      store,
      agent,
      projectId: PROJECT,
      startup: { sessionId: "source-session", recordId: sourceId },
      live: { sessionId: "source-session", recordId: sourceId },
      carryBrief: "Goal: finish the migration. Open item: verify rollback."
    });

    expect(target.kind).toBe("carried");
    if (target.kind !== "carried") throw new Error("expected a carried session");
    expect(target.brief).toContain("Goal: finish the migration");
    expect(await turnsIn(store, sourceId)).toBe(2);
    const carried = await store.get(target.recordId);
    expect(carried?.metadata?.startedBy).toBe("new-chat-carry");
    expect(restoreTranscript(carried!)).toEqual([
      {
        role: "user",
        content: "Goal: finish the migration. Open item: verify rollback.",
        metadata: { omegaSyntheticTurn: "new-carry" }
      }
    ]);
  });

  it("after /fork, never empties the parent — it starts a fresh session and keeps BOTH transcripts", async () => {
    const store = new InMemoryDurableRunStore();
    // The parent is this process's startup record AND holds the conversation the fork came from.
    const parentId = await seedSession(store, "qa-parent", turns(1));
    const childId = await seedSession(store, "fork-qa-parent", turns(1));

    const target = await resolveNewChatResetTarget({
      store,
      agent,
      projectId: PROJECT,
      startup: { sessionId: "qa-parent", recordId: parentId },
      live: { sessionId: "fork-qa-parent", recordId: childId }
    });

    expect(target.kind).toBe("fresh");
    // The P0: the parent's turn count must be untouched, and its record must still hold the turns.
    expect(await turnsIn(store, parentId)).toBe(1);
    expect(await turnsIn(store, childId)).toBe(1);
    if (target.kind !== "fresh") { throw new Error("expected a fresh session"); }
    expect(target.recordId).not.toBe(parentId);
    expect(target.recordId).not.toBe(childId);
    expect(await turnsIn(store, target.recordId)).toBe(0);
    // The receipt names the conversation the operator was in, so it stays reachable.
    expect(target.preserved).toEqual({ sessionId: "fork-qa-parent", turns: 1 });
  });

  it("after /resume, reuses this process's untouched startup record — the resumed session survives", async () => {
    const store = new InMemoryDurableRunStore();
    const startupId = await seedSession(store, "chat-a", []);
    const resumedId = await seedSession(store, "chat-b", turns(3));

    const target = await resolveNewChatResetTarget({
      store,
      agent,
      projectId: PROJECT,
      startup: { sessionId: "chat-a", recordId: startupId },
      live: { sessionId: "chat-b", recordId: resumedId }
    });

    expect(target).toEqual({ kind: "reused", sessionId: "chat-a", recordId: startupId });
    expect(await turnsIn(store, resumedId)).toBe(3);
    expect(await store.list()).toHaveLength(2); // no session was invented
  });

  it("reuses an already-empty live record, so repeated /new does not pile up empty sessions", async () => {
    const store = new InMemoryDurableRunStore();
    const startupId = await seedSession(store, "chat-a", turns(5));

    const first = await resolveNewChatResetTarget({
      store,
      agent,
      projectId: PROJECT,
      startup: { sessionId: "chat-a", recordId: startupId },
      live: { sessionId: "chat-a", recordId: startupId }
    });
    expect(first.kind).toBe("fresh");
    if (first.kind !== "fresh") { throw new Error("expected a fresh session"); }
    expect(await turnsIn(store, startupId)).toBe(5); // the prior conversation is kept

    // The live identity is now the fresh (empty) session; `/new` again must reuse it.
    const second = await resolveNewChatResetTarget({
      store,
      agent,
      projectId: PROJECT,
      startup: { sessionId: "chat-a", recordId: startupId },
      live: { sessionId: first.sessionId, recordId: first.recordId }
    });
    expect(second).toEqual({ kind: "reused", sessionId: first.sessionId, recordId: first.recordId });
    expect(await store.list()).toHaveLength(2);
  });

  it("reports in-memory-only rather than wiping anything when no record can be read or created", async () => {
    const store = new InMemoryDurableRunStore();
    const broken: DurableRunStore = {
      ...store,
      get: async () => undefined,
      create: async () => { throw new Error("ephemeral store"); }
    } as unknown as DurableRunStore;

    const target = await resolveNewChatResetTarget({
      store: broken,
      agent,
      projectId: PROJECT,
      startup: { sessionId: "chat-a", recordId: "chat-ephemeral-1" },
      live: { sessionId: "chat-a", recordId: "chat-ephemeral-1" }
    });

    expect(target).toEqual({ kind: "in-memory-only", reason: "session_record_unavailable" });
  });

  it("derives a bounded, filesystem-safe UUID id that still names the session it came from", () => {
    const at = new Date("2026-09-01T00:00:00.000Z");
    const first = freshChatSessionId("qa-parent", at);
    const second = freshChatSessionId("qa-parent", at);
    expect(first).toMatch(/^chat-qa-parent-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
    expect(second).toMatch(/^chat-qa-parent-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
    expect(second).not.toBe(first);
    expect(freshChatSessionId("a b/c*d", at)).toMatch(/^chat-a-b-c-d-[0-9a-f-]{36}$/u);
    expect(freshChatSessionId("   ", at)).toMatch(/^chat-[0-9a-f-]{36}$/u);
    expect(freshChatSessionId("chat-e8546e87-7183-42a9-b896-04e9eff9d", at)).not.toMatch(/^chat-chat-/u);
    expect(freshChatSessionId("chat-e8546e87-7183-42a9-b896-04e9eff9d", at)).toMatch(/^chat-e8546e87/u);
    expect(freshChatSessionId("x".repeat(200), at).length).toBeLessThanOrEqual(80);
  });
});
