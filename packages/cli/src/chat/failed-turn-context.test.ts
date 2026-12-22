import { afterEach, describe, expect, it, vi } from "vitest";
import { FAILED_TURN_NOTE, restoreTranscript } from "./session-controls.js";
import { cleanSessionSaveFixtures, openWindow, runLineChat, savedTranscripts, ScriptedModel, sessionWorkspace } from "./session-save-fixture.test-helper.js";

afterEach(cleanSessionSaveFixtures);

const BODY = "Model provider fixture failed: 503 {\"error\":{\"message\":\"upstream detail MARKER-1\"}}";
const failsOnce = () => new ScriptedModel((_request, call) => (call === 1 ? new Error(BODY) : "second answer"));

describe("a failed turn in the conversation", () => {
  it("the next request says the turn failed, without the provider's error text", async () => {
    const workspace = sessionWorkspace();
    const model = failsOnce();
    const window = await openWindow(workspace, model);
    await window.ask("first question");
    await window.ask("second question");
    const sent = JSON.stringify(model.lastConversation());
    expect(sent).toContain("this turn failed before it was answered");
    expect(sent).not.toContain("MARKER-1");
    expect(sent).not.toContain("Model provider");
  });

  it("line mode sends the same", async () => {
    const model = failsOnce();
    await runLineChat(sessionWorkspace(), model, ["first question", "second question", "/exit"]);
    const sent = JSON.stringify(model.lastConversation());
    expect(sent).toContain("this turn failed before it was answered");
    expect(sent).not.toContain("MARKER-1");
  });

  it("a resumed chat shows the card the live chat showed, not an answer with the error text", async () => {
    const workspace = sessionWorkspace();
    const live = await openWindow(workspace, failsOnce());
    await live.ask("first question");
    const card = live.seen.messages.find((message) => message.text.includes("TUI-TURN-001"))!.text;
    await live.controller.shutdown?.();
    const { sessionId } = savedTranscripts(workspace)[0]!;
    const resumed = await openWindow(workspace, new ScriptedModel(() => "ok"), ["--session", sessionId]);
    await vi.waitFor(() => expect(resumed.seen.messages.filter((message) => message.text === card && message.role === "system")).toHaveLength(1));
    expect(resumed.seen.messages.map((message) => message.text).join("\n")).not.toContain("MARKER-1");
  });

  it("a record from an older release is read the same way", () => {
    const failedTurn = { protocol: "omega-chat-failed-turn/v1", version: 1, partialText: "half", error: BODY, toolCalls: [], toolResults: [], outputs: [] };
    const read = (content: string) => restoreTranscript({ metadata: { transcript: [{ role: "assistant", content, failedTurn }] } } as never)[0]!.content;
    expect(read(`Turn failed: ${BODY}`)).toBe(FAILED_TURN_NOTE);
    expect(read(`Turn failed: ${BODY}\n\nPartial answer:\nhalf`)).toBe(`${FAILED_TURN_NOTE}\n\nPartial answer:\nhalf`);
  });
});
