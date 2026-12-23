import { afterEach, describe, expect, it, vi } from "vitest";
import {
  noteTranscriptNotSaved,
  noteTranscriptOnDisk,
  sessionExitLine,
  unansweredMessageNote,
} from "./session-saves.js";
import {
  cleanSessionSaveFixtures,
  openWindow,
  printed,
  runLineChat,
  savedTexts,
  savedTranscripts,
  ScriptedModel,
  sessionWorkspace,
} from "./session-save-fixture.test-helper.js";

afterEach(cleanSessionSaveFixtures);

const never = (): Promise<string> => new Promise(() => {});

describe("a message is saved when it is sent", () => {
  it("the full-screen chat has it on disk while the model is still answering", async () => {
    const workspace = sessionWorkspace();
    const model = new ScriptedModel(never);
    const window = await openWindow(workspace, model);
    window.controller.submit("first question");
    await vi.waitFor(() => expect(model.requests).toHaveLength(1), { timeout: 20_000 });
    await vi.waitFor(() => expect(savedTexts(workspace)).toEqual(["first question"]));
  });

  it("line mode has it on disk before the model is called", async () => {
    const workspace = sessionWorkspace();
    const onDisk: string[][] = [];
    await runLineChat(
      workspace,
      new ScriptedModel((_request, call) => {
        onDisk.push(savedTexts(workspace));
        return `answer ${call}`;
      }),
      ["first question", "second question", "/exit"],
    );
    expect(onDisk).toEqual([["first question"], ["first question", "answer 1", "second question"]]);
    expect(savedTexts(workspace)).toEqual([
      "first question",
      "answer 1",
      "second question",
      "answer 2",
    ]);
  });

  it("closing mid-answer keeps the question and the reply so far", async () => {
    const workspace = sessionWorkspace();
    const model = new ScriptedModel(never);
    model.stream = async function* () {
      yield { kind: "model.stream.delta" as const, content: "The capital of France is Pa" };
      await never();
    };
    const window = await openWindow(workspace, model);
    window.controller.submit("first question");
    await vi.waitFor(() => expect(JSON.stringify(window.seen)).toContain("France"), {
      timeout: 20_000,
    });
    await window.controller.shutdown?.();
    expect(savedTexts(workspace)[0]).toBe("first question");
    expect(savedTexts(workspace)[1]).toContain("The capital of France");
  });

  it("the next chat says which message was never answered", async () => {
    const workspace = sessionWorkspace();
    const model = new ScriptedModel(never);
    const window = await openWindow(workspace, model);
    window.controller.submit("first question");
    await vi.waitFor(() => expect(savedTexts(workspace)).toEqual(["first question"]), {
      timeout: 20_000,
    });
    const sessionId = savedTranscripts(workspace)[0]!.sessionId;
    const line = await runLineChat(
      workspace,
      new ScriptedModel(() => "hello"),
      ["/exit"],
      ["--session", sessionId],
    );
    expect(line.out).toContain("Your last message has no saved answer");
    const again = await openWindow(workspace, new ScriptedModel(() => "hello"), [
      "--session",
      sessionId,
    ]);
    expect(printed(again.seen)).toContain("Your last message has no saved answer");
    expect(again.seen.messages.map((message) => message.text)).toContain("first question");
  });
});

describe("the exit line", () => {
  const resume = "resume: omega chat --continue";

  it("says saved only after a save", () => {
    noteTranscriptOnDisk("r1", []);
    expect(sessionExitLine({ recordId: "r1", resume })).toMatch(
      /^session not saved — .*nothing to resume/u,
    );
    noteTranscriptOnDisk("r1", [{ role: "user" }]);
    expect(sessionExitLine({ recordId: "r1", resume })).toBe(`session saved — ${resume}\n`);
    noteTranscriptNotSaved("r1", "disk full (ENOSPC)");
    expect(sessionExitLine({ recordId: "r1", resume })).toBe(
      `session saved only up to an earlier message (disk full (ENOSPC)) — ${resume}\n`,
    );
    noteTranscriptNotSaved("r2", "disk full (ENOSPC)");
    expect(sessionExitLine({ recordId: "r2", resume })).toBe(
      "session not saved — disk full (ENOSPC), so there is nothing to resume\n",
    );
  });

  it("the brief a carried session starts with is not an unanswered message", async () => {
    const workspace = sessionWorkspace();
    const model = new ScriptedModel(() => "answer");
    await runLineChat(workspace, model, [
      "first question",
      "/new --carry --brief Goal: ship the fix",
      "/exit",
    ]);
    const carried = savedTranscripts(workspace).find((record) =>
      record.rows.every((row) => row.synthetic !== undefined),
    );
    expect(carried?.rows).toHaveLength(1);
    const args = ["--session", carried!.sessionId];
    const line = await runLineChat(workspace, model, ["/exit"], args);
    const window = await openWindow(workspace, model, args);
    for (const said of [line.out, printed(window.seen)])
      expect(said).not.toContain("has no saved answer");
  });

  it("a finished conversation has no unanswered message", () => {
    expect(unansweredMessageNote([])).toBeUndefined();
    expect(
      unansweredMessageNote([
        { role: "user", content: "q" },
        { role: "assistant", content: "a" },
      ]),
    ).toBeUndefined();
  });
});
