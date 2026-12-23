/**
 * A stopped answer in line mode: the chat goes on afterwards, on a provider that refuses a message with no text, and
 * a session saved with such a message by an older version opens and answers again.
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ModelRequest } from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  cleanSessionSaveFixtures,
  openWindow,
  printed,
  runLineChat,
  type Reply,
  savedTexts,
  ScriptedModel,
  sessionWorkspace,
} from "./session-save-fixture.test-helper.js";
import type { ChatCommandIo } from "./types.js";

afterEach(cleanSessionSaveFixtures);

const NO_ANSWER = "Your last message has no saved answer";
const never = (): Promise<string> => new Promise(() => {});

/** Refuses what Anthropic's Messages API refuses: an earlier message with no text in it. */
const strict =
  (answer: (call: number) => Reply | Promise<Reply>) =>
  (request: ModelRequest, call: number): Reply | Promise<Reply> =>
    request.messages
      .slice(0, -1)
      .some((message) => typeof message.content === "string" && message.content.trim() === "")
      ? new Error("400 all messages must have non-empty content")
      : answer(call);

const roles = (model: ScriptedModel): string[] =>
  model.lastConversation().map((message) => message.role);

/** Runs `lines` and stops the first answer the way `stop` does. */
async function stoppedChat(
  workspace: string,
  model: ScriptedModel,
  lines: readonly string[],
  stop: string,
): Promise<string> {
  let typed: ((line: string) => void) | undefined;
  const io: Partial<ChatCommandIo> = {
    onActiveTurnLine: (handler) => {
      typed = handler;
      return () => {
        typed = undefined;
      };
    },
    onTurnStart: (turn, abort) => {
      if (turn !== 1) return;
      setTimeout(() => (stop === "Ctrl-C" ? abort() : typed?.(stop)), 50);
    },
  };
  return (await runLineChat(workspace, model, lines, ["--session", "s1"], undefined, io)).out;
}

describe("a line-mode answer stopped before it has text", () => {
  it.each(["Ctrl-C", "/stop", "/cancel"])("%s: the next message is answered", async (stop) => {
    const workspace = sessionWorkspace();
    const model = new ScriptedModel(strict((call) => (call === 1 ? never() : "second answer")));
    const out = await stoppedChat(workspace, model, ["first", "second", "/exit"], stop);
    expect(out).toContain("⊘ interrupted");
    expect(out).toContain("second answer");
    expect(out).not.toContain("Turn failed");
    expect(roles(model)).toEqual(["user", "user"]);
    expect(savedTexts(workspace)).toEqual(["first", "second", "second answer"]);
  });

  it("the session opens again with the message marked as unanswered", async () => {
    const workspace = sessionWorkspace();
    await stoppedChat(workspace, new ScriptedModel(never), ["first", "/exit"], "Ctrl-C");
    expect(savedTexts(workspace)).toEqual(["first"]);
    const again = new ScriptedModel(strict(() => "answer"));
    const { out } = await runLineChat(workspace, again, ["again", "/exit"], ["--session", "s1"]);
    expect(out).toContain(NO_ANSWER);
    expect(out).toContain("answer");
    expect(out).not.toContain("Turn failed");
  });
});

describe("a session saved with an empty answer", () => {
  /** What an older version left after `/stop`: a question, then an answer with no text. */
  async function damaged(): Promise<string> {
    const workspace = sessionWorkspace();
    await runLineChat(
      workspace,
      new ScriptedModel(() => "to be emptied"),
      ["first", "/exit"],
      ["--session", "s1"],
    );
    const dir = path.join(workspace, ".omega", "chat-sessions.v2", "records");
    for (const name of readdirSync(dir).filter((file) => file.endsWith(".json"))) {
      const file = path.join(dir, name);
      const record = JSON.parse(readFileSync(file, "utf8")) as {
        metadata: { transcript: { role: string; content: string }[] };
      };
      for (const row of record.metadata.transcript) if (row.role === "assistant") row.content = "";
      writeFileSync(file, JSON.stringify(record));
    }
    expect(savedTexts(workspace)).toEqual(["first", ""]);
    return workspace;
  }

  it("line mode answers in it, and its messages stay in order", async () => {
    const workspace = await damaged();
    const model = new ScriptedModel(strict((call) => `answer ${call}`));
    const { out } = await runLineChat(
      workspace,
      model,
      ["second", "third", "/exit"],
      ["--session", "s1"],
    );
    expect(out).toContain(NO_ANSWER);
    expect(out).toContain("answer 2");
    expect(out).not.toContain("Turn failed");
    expect(savedTexts(workspace).filter((text) => text !== "")).toEqual([
      "first",
      "second",
      "answer 1",
      "third",
      "answer 2",
    ]);
  });

  it("the full-screen chat answers in it", async () => {
    const workspace = await damaged();
    const model = new ScriptedModel(strict(() => "full-screen answer"));
    const window = await openWindow(workspace, model, ["--session", "s1"]);
    expect(printed(window.seen)).toContain(NO_ANSWER);
    await window.ask("second");
    await window.controller.shutdown?.();
    expect(savedTexts(workspace).filter((text) => text !== "")).toEqual([
      "first",
      "second",
      "full-screen answer",
    ]);
  });
});
