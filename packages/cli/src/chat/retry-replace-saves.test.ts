/**
 * `/retry --replace` on a session that saves each message before the model answers it: the prompt is asked again from
 * its own row, so neither the request nor the saved session may hold it twice, also when an answer was stopped before
 * it had any text.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanSessionSaveFixtures,
  openWindow,
  runLineChat,
  savedTexts,
  ScriptedModel,
  sessionWorkspace,
} from "./session-save-fixture.test-helper.js";
import { lastBusyFrame } from "./tui/settle-fixture.test-helper.js";

afterEach(cleanSessionSaveFixtures);

const PROMPT = "first question";
const never = (): Promise<string> => new Promise(() => {});

/** Answers by call number (no answer: the call never ends) and keeps what was on disk when each call was made. */
function recorded(
  workspace: string,
  answers: readonly (string | undefined)[],
): { readonly model: ScriptedModel; readonly onDisk: string[][] } {
  const onDisk: string[][] = [];
  const model = new ScriptedModel((_request, call) => {
    onDisk.push(savedTexts(workspace));
    return answers[call - 1] ?? never();
  });
  return { model, onDisk };
}

/** The questions and answers of the last request, without the line that says the turn before was interrupted. */
const asked = (model: ScriptedModel): string[] =>
  model
    .lastConversation()
    .filter((message) => message.role !== "system")
    .map((message) => `${message.role}: ${message.text.replace(/^\[steering\][^\n]*\n+/u, "")}`);

/** Line mode on `lines`; the turns in `stopped` are stopped by Ctrl-C before the answer has text. */
async function lineChat(
  workspace: string,
  model: ScriptedModel,
  lines: readonly string[],
  stopped: readonly number[] = [],
): Promise<string> {
  let turns = 0;
  const chat = await runLineChat(workspace, model, lines, ["--session", "s1"], undefined, {
    onTurnStart: (_turn, abort) => {
      turns += 1;
      if (stopped.includes(turns)) setTimeout(abort, 300);
    },
  });
  return chat.out;
}

describe("/retry --replace in line mode", () => {
  it("saves the prompt once before the model is called, and once with the new answer", async () => {
    const workspace = sessionWorkspace();
    const { model, onDisk } = recorded(workspace, ["old answer", "new answer", "last answer"]);
    await lineChat(workspace, model, [PROMPT, "/retry --replace", "and now?", "/exit"]);
    expect(onDisk).toEqual([[PROMPT], [PROMPT], [PROMPT, "new answer", "and now?"]]);
    expect(asked(model)).toEqual([`user: ${PROMPT}`, "assistant: new answer", "user: and now?"]);
    expect(savedTexts(workspace)).toEqual([PROMPT, "new answer", "and now?", "last answer"]);
  });

  it("asks a prompt again whose answer was stopped before any text", async () => {
    const workspace = sessionWorkspace();
    const { model, onDisk } = recorded(workspace, [undefined, "new answer"]);
    const out = await lineChat(workspace, model, [PROMPT, "/retry --replace", "/exit"], [1]);
    expect(out).toContain("new answer");
    expect(asked(model)).toEqual([`user: ${PROMPT}`]);
    expect(onDisk).toEqual([[PROMPT], [PROMPT]]);
    expect(savedTexts(workspace)).toEqual([PROMPT, "new answer"]);
  });

  it("keeps one prompt and no answer when the replacement itself is stopped before any text", async () => {
    const workspace = sessionWorkspace();
    const { model, onDisk } = recorded(workspace, ["old answer", undefined, "new answer"]);
    await lineChat(
      workspace,
      model,
      [PROMPT, "/retry --replace", "/retry --replace", "/exit"],
      [2],
    );
    expect(asked(model)).toEqual([`user: ${PROMPT}`]);
    expect(onDisk).toEqual([[PROMPT], [PROMPT], [PROMPT]]);
    expect(savedTexts(workspace)).toEqual([PROMPT, "new answer"]);
  });
});

describe("/retry --replace in the full-screen chat", () => {
  it.each([
    ["with an old answer", true],
    ["with an answer stopped before any text", false],
  ])(
    "%s: the prompt is asked and saved once",
    async (_name, answered) => {
      const workspace = sessionWorkspace();
      const { model, onDisk } = recorded(workspace, [
        answered ? "old answer" : undefined,
        undefined,
        "new answer",
      ]);
      const window = await openWindow(workspace, model, ["--session", "s1"]);
      window.controller.setWorkflowMode?.("direct");
      const called = (count: number): Promise<void> =>
        vi.waitFor(() => expect(model.requests).toHaveLength(count), { timeout: 20_000 });
      const idle = (): Promise<void> =>
        vi.waitFor(() => expect(lastBusyFrame(window.seen.status)).toMatchObject({ busy: false }), {
          timeout: 20_000,
        });

      window.controller.submit(PROMPT);
      await called(1);
      if (!answered) window.controller.interrupt();
      await idle();

      // The replacement is stopped before any text, then asked once more.
      window.controller.dispatchSlash!("/retry --replace");
      await called(2);
      window.controller.interrupt();
      await idle();
      await vi.waitFor(() => expect(savedTexts(workspace)).toEqual([PROMPT]));

      window.controller.dispatchSlash!("/retry --replace");
      await called(3);
      await idle();
      await window.controller.shutdown?.();

      expect(asked(model)).toEqual([`user: ${PROMPT}`]);
      expect(onDisk).toEqual([[PROMPT], [PROMPT], [PROMPT]]);
      expect(savedTexts(workspace)).toEqual([PROMPT, "new answer"]);
    },
    60_000,
  );
});
