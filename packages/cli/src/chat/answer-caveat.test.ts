import { afterEach, describe, expect, it } from "vitest";
import { answerCaveatOf, withAnswerCaveat, withCaveatsForModel } from "./answer-caveat.js";
import {
  cleanSessionSaveFixtures,
  openWindow,
  printed,
  runLineChat,
  savedTranscripts,
  ScriptedModel,
  sessionWorkspace,
} from "./session-save-fixture.test-helper.js";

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
