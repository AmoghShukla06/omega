import { writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FAILED_TURN_NOTE, restoreTranscript } from "./session-controls.js";
import { createFailedTurnRecord, failedTurnMessage } from "./turn-checkpoint.js";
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

const BODY = 'Model provider fixture failed: 503 {"error":{"message":"upstream detail MARKER-1"}}';
const failsOnce = () =>
  new ScriptedModel((_request, call) => (call === 1 ? new Error(BODY) : "second answer"));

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
    const resumed = await openWindow(workspace, new ScriptedModel(() => "ok"), [
      "--session",
      sessionId,
    ]);
    await vi.waitFor(() =>
      expect(
        resumed.seen.messages.filter(
          (message) => message.text === card && message.role === "system",
        ),
      ).toHaveLength(1),
    );
    // The card itself may quote the provider's short reason; the raw response is never shown, and no answer row holds it.
    expect(printed(resumed.seen)).not.toContain('{"error"');
    const answers = resumed.seen.messages.filter((message) => message.role === "assistant");
    expect(answers.map((message) => message.text).join("\n")).not.toContain("MARKER-1");
  });

  it("editing a later message keeps the failure card, not the note a model reads", async () => {
    const window = await openWindow(sessionWorkspace(), failsOnce());
    await window.ask("first question");
    await window.ask("second question");
    const card = window.seen.messages.find((message) => message.text.includes("TUI-TURN-001"))!;

    const edited = await window.controller.editTranscriptTurn!(2);

    expect(edited).toEqual({ ok: true, text: "second question" });
    expect(window.repainted().map(({ role, text }) => ({ role, text }))).toEqual([
      { role: "user", text: "first question" },
      { role: "system", text: card.text },
    ]);
  });

  it("the next request says what had run and what the independent check objected to", async () => {
    const record = await createFailedTurnRecord({
      error: new Error("fetch failed"),
      toolResults: [
        {
          id: "c1",
          name: "shell",
          ok: true,
          content: { exitCode: 1, stdout: "# pass 1\n# fail 1", stderr: "" },
        },
        { id: "c2", name: "edit_file", ok: true, content: "edited" },
      ],
      traceEvents: [
        {
          kind: "model.adversarial_verify.refuted",
          data: { refutation: "the discount test still fails" },
        },
        { kind: "model.completed", data: {} },
      ] as never,
    });
    const { content } = failedTurnMessage(record);
    expect(content).toContain('- shell: exit code 1; output ends "# pass 1\\n# fail 1"');
    expect(content).toContain("- edit_file: ok");
    expect(content).toContain(
      "An independent check objected to the work, and nothing has settled that yet: the discount test still fails",
    );
    expect(content).not.toContain("fetch failed");
  });

  it("an objection a later check settled, or a check that could not run, is not carried over", async () => {
    const refuted = {
      kind: "model.adversarial_verify.refuted",
      data: { refutation: "still fails" },
    };
    const settled = await createFailedTurnRecord({
      error: "x",
      traceEvents: [refuted, { kind: "model.adversarial_verify.accepted", data: {} }] as never,
    });
    const unavailable = await createFailedTurnRecord({
      error: "x",
      traceEvents: [
        { ...refuted, data: { ...refuted.data, unavailableCapability: "verifier_judgement" } },
      ] as never,
    });
    expect(settled.objection).toBeUndefined();
    expect(unavailable.objection).toBeUndefined();
  });

  it("the full-screen chat sends the failed turn's tool results with the next message", async () => {
    const workspace = sessionWorkspace();
    writeFileSync(path.join(workspace, "notes.txt"), "hello notes");
    const model = new ScriptedModel((_request, call) =>
      call === 1
        ? { content: "", toolCalls: [{ id: "c1", name: "list_files", arguments: {} }] }
        : call === 2
          ? new Error("fetch failed")
          : "ok",
    );
    const window = await openWindow(workspace, model);
    await window.ask("look at the files");
    await window.ask("continue");
    expect(JSON.stringify(model.lastConversation())).toContain("- list_files: ");
  });

  it("a record from an older release is read the same way", () => {
    const failedTurn = {
      protocol: "omega-chat-failed-turn/v1",
      version: 1,
      partialText: "half",
      error: BODY,
      toolCalls: [],
      toolResults: [],
      outputs: [],
    };
    const read = (content: string) =>
      restoreTranscript({
        metadata: { transcript: [{ role: "assistant", content, failedTurn }] },
      } as never)[0]!.content;
    expect(read(`Turn failed: ${BODY}`)).toBe(FAILED_TURN_NOTE);
    expect(read(`Turn failed: ${BODY}\n\nPartial answer:\nhalf`)).toBe(
      `${FAILED_TURN_NOTE}\n\nPartial answer:\nhalf`,
    );
  });
});
