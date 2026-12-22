import { InMemoryMemoryStore, type ModelRequest } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  conversationMemoryText,
  MAX_CONVERSATION_MEMORY_CHARS,
} from "./conversation-memory-bound.js";
import { withChatMemoryWritePolicy } from "./chat-memory-policy.js";
import {
  cleanSessionSaveFixtures,
  openWindow,
  runLineChat,
  ScriptedModel,
  sessionWorkspace,
} from "./session-save-fixture.test-helper.js";

afterEach(cleanSessionSaveFixtures);

const LOG = Array.from(
  { length: 1_200 },
  (_, line) => `line-${line} INFO checkout worker handled the request`,
).join("\n");
/** Requests hold a line from the middle of the log only where they carry the log itself. */
const copies = (request: ModelRequest): number =>
  JSON.stringify(request.messages).split("line-600 INFO").length - 1;
const size = (request: ModelRequest): number => JSON.stringify(request.messages).length;

describe("a long paste as the first message", () => {
  it("is sent once per request, not again in the goal or in recalled memory", async () => {
    const model = new ScriptedModel(() => "read it");
    const window = await openWindow(sessionWorkspace(), model);
    await window.ask(LOG);
    await window.ask("what does the checkout worker log say?");
    expect(model.requests.map(copies)).toEqual([1, 1]);
    const [, second] = model.requests;
    expect(size(second!) - size(model.requests[0]!)).toBeLessThan(10_000);
    const goal = second!.messages
      .map((message) => String(message.content))
      .find((text) => text.startsWith("[ANCHOR:GOAL]"));
    expect(goal?.length ?? 0).toBeLessThan(2_000);
  });

  it("does not travel into the project's later sessions", async () => {
    const workspace = sessionWorkspace();
    const memory = new InMemoryMemoryStore();
    await runLineChat(
      workspace,
      new ScriptedModel(() => "read it"),
      [LOG.replaceAll("\n", " "), "/exit"],
      [],
      memory,
    );
    const kept = (await memory.list()).map((record) => record.content);
    expect(kept.some((text) => text.startsWith("[long message, "))).toBe(true);
    expect(Math.max(...kept.map((text) => text.length))).toBeLessThanOrEqual(
      MAX_CONVERSATION_MEMORY_CHARS,
    );
    const later = new ScriptedModel(() => "ok");
    await runLineChat(
      workspace,
      later,
      ["what did the checkout worker handle?", "/exit"],
      [],
      memory,
    );
    expect(copies(later.requests[0]!)).toBe(0);
    expect(JSON.stringify(later.requests[0]!.messages)).toContain("[long message, ");
  });

  it("is gone from the request, goal included, once /compact has folded it", async () => {
    const model = new ScriptedModel(() => "read it");
    const questions = ["second", "third", "fourth", "fifth"].map((word) => `${word} question`);
    await runLineChat(sessionWorkspace(), model, [
      LOG.replaceAll("\n", " "),
      ...questions,
      "/compact",
      "last question",
      "/exit",
    ]);
    const last = model.requests.at(-1)!;
    expect(JSON.stringify(last.messages)).toContain("last question");
    expect(copies(last)).toBe(0);
    expect(size(last)).toBeLessThan(size(model.requests[0]!) / 2);
  });

  it("is shortened on recall when an earlier version stored it whole", async () => {
    const inner = new InMemoryMemoryStore();
    const row = { scope: "workspace" as const, workspaceId: "p", agentId: "a", importance: 0.4 };
    await inner.put({ ...row, content: LOG, tags: ["conversation", "project"] });
    const store = withChatMemoryWritePolicy(inner);
    const [hit] = await store.search({
      text: "checkout worker",
      scopes: ["workspace"],
      workspaceId: "p",
      limit: 3,
    });
    expect(hit!.record.content.length).toBeLessThanOrEqual(MAX_CONVERSATION_MEMORY_CHARS);
    expect((await store.list())[0]!.content).toBe(LOG);
  });

  it("hands the store every search argument", async () => {
    const inner = new InMemoryMemoryStore();
    const search = vi.spyOn(inner, "search");
    const query = { text: "checkout", scopes: ["workspace" as const], workspaceId: "p", limit: 3 };
    const selector = { select: async () => ({ ids: [] }) };
    await (withChatMemoryWritePolicy(inner).search as (...args: unknown[]) => Promise<unknown>)(
      query,
      { selector },
    );
    expect(search.mock.calls[0]).toEqual([query, { selector }]);
  });

  it("a fact the user asked to keep stays whole", async () => {
    const store = withChatMemoryWritePolicy(new InMemoryMemoryStore());
    const saved = await store.put({
      scope: "workspace",
      workspaceId: "p",
      agentId: "a",
      content: LOG,
      tags: ["user-fact", "conversation"],
      importance: 0.9,
    });
    expect(saved.content).toBe(LOG);
  });
});

describe("conversationMemoryText", () => {
  it("keeps a message of ordinary length as it is", () => {
    const text = "x".repeat(MAX_CONVERSATION_MEMORY_CHARS);
    expect(conversationMemoryText(text)).toBe(text);
  });

  it("cuts between words", () => {
    const note = conversationMemoryText("abcdefghi ".repeat(400));
    expect(new Set(note.split("\n").slice(1).join(" ").split(/\s+/u))).toEqual(
      new Set(["abcdefghi", "[...]", ""]),
    );
  });

  it("says how long the message was and keeps its start and end", () => {
    const note = conversationMemoryText(`Why does this fail?\n${LOG}\nlast line`);
    expect(note).toMatch(
      /^\[long message, \d+ characters, 1202 lines; only its start and end are kept here\]\nWhy does this fail\?/u,
    );
    expect(note.endsWith("last line")).toBe(true);
    expect(note.length).toBeLessThanOrEqual(MAX_CONVERSATION_MEMORY_CHARS);
  });
});
