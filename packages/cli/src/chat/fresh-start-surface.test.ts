import { describe, expect, it } from "vitest";
import { InMemoryDurableRunStore, type AgentSpec, type Message } from "@omega/core";
import { createFreshStartSlashCommand } from "./fresh-start-surface.js";
import { loadSessionTranscript } from "./session-controls.js";
import { unansweredMessageNote } from "./session-saves.js";

const AGENT: AgentSpec = {
  id: "omega-chat",
  name: "Omega Chat",
  instructions: "test",
  model: "fixture",
};

describe("checkpoint-fresh slash command", () => {
  it("creates and switches to a fresh session seeded by a bounded task brief", async () => {
    const store = new InMemoryDurableRunStore();
    const history: Message[] = [
      { role: "user", content: "Fix the parser and keep the existing API." },
      { role: "assistant", content: "I inspected the parser and found a failing edge case." },
    ];
    const current = await store.create({
      agent: AGENT,
      input: { input: "", sessionId: "current-session", workspaceId: "project" },
      metadata: { chatSessionId: "current-session", projectId: "project" },
    });
    const output: string[] = [];
    let resetTurns = 0;
    const command = createFreshStartSlashCommand({
      io: {
        stdout: {
          write: (value: string) => {
            output.push(value);
            return true;
          },
        },
      },
      json: false,
      sessionStore: store,
      agent: AGENT,
      sessionId: "current-session",
      sessionRecordId: current.id,
      projectId: "project",
      history,
      afterFreshStart: (turns) => {
        resetTurns = turns;
      },
    });

    await command.run("/checkpoint-fresh", undefined as never);

    expect(resetTurns).toBe(1);
    expect(history).toHaveLength(1);
    expect(history[0]?.content).toContain("Fix the parser and keep the existing API.");
    expect(output.join(""), output.join("")).toContain(
      "Checkpointed task and switched to fresh session",
    );

    const records = await store.list();
    expect(records).toHaveLength(2);
    const fresh = records.find((record) => record.metadata?.chatSessionId !== "current-session");
    expect(fresh).toBeDefined();
    const loaded = await loadSessionTranscript(store, fresh!.metadata?.chatSessionId as string);
    expect(loaded.ok).toBe(true);
    expect(loaded.ok && loaded.history[0]?.content).toContain(
      "Fix the parser and keep the existing API.",
    );
    // The brief is the chat's own text: a resumed chat must not ask for it to be sent again.
    expect(unansweredMessageNote(history)).toBeUndefined();
    expect(loaded.ok && unansweredMessageNote(loaded.history)).toBeUndefined();
  });
});
