import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type Message,
  type ModelRequest,
} from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import { answerCaveatOf, withAnswerCaveat, withCaveatsForModel } from "./answer-caveat.js";
import { COMPACT_TRANSCRIPT_HEADER } from "./compact-surface.js";
import {
  addSavedCaveat,
  cleanSessionSaveFixtures,
  openWindow,
  printed,
  runLineChat,
  savedTranscripts,
  ScriptedModel,
  sessionWorkspace,
} from "./session-save-fixture.test-helper.js";
import { persistTranscript, restoreTranscript } from "./session-controls.js";
import { checkpointCompletedTurn, checkpointFailedTurn } from "./turn-checkpoint.js";

afterEach(cleanSessionSaveFixtures);

const CLAIM = "Added the line to notes.txt; all tests pass.";
const CAVEAT = "An independent check could not confirm this:";

describe("an answer an independent check did not confirm", () => {
  it("keeps its caveat for the next request, on disk and on resume", async () => {
    const workspace = sessionWorkspace();
    const model = new ScriptedModel((_request, call) =>
      call === 1
        ? {
            content: "",
            toolCalls: [
              {
                id: "c1",
                name: "file_write",
                arguments: { path: "notes.txt", content: "hello\n" },
              },
            ],
          }
        : CLAIM,
    );
    model.verdict = "VERDICT: WRONG\nThe tests were never run.";
    const window = await openWindow(workspace, model);
    await window.ask("add a hello line to notes.txt");
    expect(printed(window.seen)).toContain(CAVEAT);
    await window.ask("so do the tests pass now?");
    const answer = model
      .lastConversation()
      .find((row) => row.role === "assistant" && row.text.startsWith(CLAIM))!;
    expect(answer.text).toContain(CAVEAT);
    expect(answer.text).toContain("Check again before relying on it.");
    await window.controller.shutdown?.();

    const [record] = savedTranscripts(workspace);
    expect(record!.rows).toHaveLength(4);
    expect(record!.rows[1]).toMatchObject({
      role: "assistant",
      content: CLAIM,
      caveat: expect.stringContaining(CAVEAT),
    });

    const next = new ScriptedModel(() => "ok");
    const resumed = await openWindow(workspace, next, ["--session", record!.sessionId]);
    expect(resumed.seen.messages.map((message) => message.text)).toContain(CLAIM);
    expect(printed(resumed.seen)).toContain(CAVEAT);
    await resumed.ask("and now?");
    expect(JSON.stringify(next.lastConversation())).toContain(CAVEAT);

    const line = await runLineChat(
      workspace,
      new ScriptedModel(() => "ok"),
      ["/history", "/exit"],
      ["--session", record!.sessionId],
    );
    expect(line.out).toContain(CAVEAT);
  }, 60_000);

  it("keeps its caveat in the summary requests of a chat too long to summarize in one", async () => {
    const workspace = sessionWorkspace();
    const store = await runLineChat(
      workspace,
      new ScriptedModel(() => CLAIM),
      ["do the tests pass?", "/exit"],
      ["--session", "s1"],
    );
    expect(store.code).toBe(0);
    addSavedCaveat(workspace, CLAIM, CAVEAT);

    const isSummary = (request: ModelRequest): boolean =>
      JSON.stringify(request.messages).includes(COMPACT_TRANSCRIPT_HEADER);
    const long = "word ".repeat(50_000);
    const model = new ScriptedModel((request) => (isSummary(request) ? "A short summary." : long));
    const lines = ["one", "two", "three", "four", "five", "/compact", "/exit"];
    const chat = await runLineChat(workspace, model, lines, ["--session", "s1"]);
    const summaries = model.requests
      .filter(isSummary)
      .map((request) => JSON.stringify(request.messages));
    expect(summaries.length, chat.out.slice(-600)).toBeGreaterThan(1);
    const withClaim = summaries.filter((text) => text.includes(CLAIM));
    expect(withClaim).toHaveLength(1);
    expect(withClaim[0]).toContain(CAVEAT);
  }, 60_000);

  it("a saved row keeps its caveat, synthetic mark and failure card through a second save", async () => {
    const store = new InMemoryDurableRunStore();
    const agent = { id: "omega-chat", name: "Omega Chat", instructions: "t", model: "fixture" };
    const record = await store.create({
      agent,
      input: { input: "", sessionId: "s1" },
      metadata: { chatSessionId: "s1", transcript: [] },
    });
    const history: Message[] = [];
    await checkpointCompletedTurn({
      history,
      sessionStore: store,
      sessionRecordId: record.id,
      memory: new InMemoryMemoryStore(),
      agentId: agent.id,
      projectId: "p",
      sessionId: "s1",
      runId: "r",
      userInputForMemory: "first",
      transcriptUserContent: "first",
      assistantContent: "checked answer",
      caveat: CAVEAT,
    });
    history.push({
      role: "user",
      content: "keep going",
      metadata: { omegaSyntheticTurn: "steering" },
    });
    await checkpointFailedTurn({
      history,
      sessionStore: store,
      sessionRecordId: record.id,
      userContent: "second",
      assistantContent: "half",
      error: new Error("connection lost"),
      toolCalls: [],
      toolResults: [],
    });
    const rows = async (): Promise<unknown> => (await store.get(record.id))!.metadata!.transcript;
    const saved = await rows();
    expect(saved).toMatchObject([
      { role: "user", content: "first" },
      { role: "assistant", content: "checked answer", caveat: CAVEAT },
      { role: "user", content: "keep going", synthetic: "steering" },
      { role: "user", content: "second" },
      { role: "assistant", failedTurn: { error: "connection lost", partialText: "half" } },
    ]);
    const restored = restoreTranscript((await store.get(record.id))!);
    expect(restored).toEqual(history);
    await persistTranscript(store, record.id, restored);
    expect(await rows()).toEqual(saved);
  });

  it("the message itself is unchanged, and an answer without a caveat is sent as it is", () => {
    const plain = { role: "assistant" as const, content: "a" };
    expect(withAnswerCaveat(plain, undefined)).toBe(plain);
    const marked = withAnswerCaveat(plain, "not confirmed");
    expect(marked.content).toBe("a");
    expect(answerCaveatOf(marked)).toBe("not confirmed");
    const sent = withCaveatsForModel([plain, marked]);
    expect(sent[0]).toBe(plain);
    expect(sent[1]!.content).toContain("not confirmed");
    expect(withCaveatsForModel(sent)).toEqual(sent);
  });
});
