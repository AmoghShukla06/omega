import { render } from "ink-testing-library";
import { expect, it, vi } from "vitest";
import { createSlashQuestionChannel } from "../slash-question-channel.js";
import { ChatApp } from "./App.js";
import type { TuiStatus } from "./types.js";

it("does not submit a preexisting Ink composer draft as a newly opened slash answer", async () => {
  let prompt = "Foreground fixture question";
  const questions = createSlashQuestionChannel({ readPrompt: () => prompt });
  const submit = vi.fn();
  const controller = {
    start() {},
    stop() {},
    interrupt() {},
    resolveApproval() {},
    submit,
    slashQuestions: questions,
  };
  const initialStatus: TuiStatus = {
    model: "fixture",
    sandbox: true,
    turn: 0,
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
    costPriced: false,
    bgTasks: 0,
    busy: false,
    statusLabel: "ready",
  };
  const { stdin, lastFrame, unmount } = render(
    <ChatApp
      controller={controller}
      initialStatus={initialStatus}
      columns={110}
      rows={30}
      fullscreen
    />,
  );
  const ask = () => questions.ask().catch(() => undefined);
  try {
    stdin.write("preexisting fixture draft");
    await vi.waitFor(() => expect(lastFrame()).toContain("preexisting fixture draft"));
    const answer = ask();
    await vi.waitFor(() => expect(lastFrame()).toContain("Foreground fixture question"));
    stdin.write("\r");
    // Empty answers intentionally select the advertised default in Ink.
    await expect(answer).resolves.toBe("");
    expect(submit).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(lastFrame()).toContain("preexisting fixture draft"));

    prompt = "Follow-up fixture question";
    const followUp = ask();
    await vi.waitFor(() => expect(lastFrame()).toContain("Follow-up fixture question"));
    stdin.write("fresh fixture answer");
    await vi.waitFor(() => expect(lastFrame()).toContain("fresh fixture answer"));
    stdin.write("\r");
    await expect(followUp).resolves.toBe("fresh fixture answer");
    expect(submit).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(lastFrame()).toContain("preexisting fixture draft"));

    prompt = "Cancellable fixture question";
    const cancelled = ask();
    await vi.waitFor(() => expect(lastFrame()).toContain("Cancellable fixture question"));
    stdin.write("partial fixture answer");
    await vi.waitFor(() => expect(lastFrame()).toContain("partial fixture answer"));
    stdin.write("\x1b");
    await expect(cancelled).resolves.toBeUndefined();
    await vi.waitFor(() => expect(lastFrame()).toContain("preexisting fixture draft"));
    expect(lastFrame()).not.toContain("partial fixture answer");
    expect(submit).not.toHaveBeenCalled();
    stdin.write("\r");
    await vi.waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    expect(submit.mock.calls[0]?.[0]).toBe("preexisting fixture draft");
  } finally {
    questions.cancel();
    unmount();
  }
});
