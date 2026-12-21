import { describe, expect, it } from "vitest";
import { InMemoryAgentMailboxStore } from "@omega/core";
import {
  createChatMailbox,
  createChatMailboxTool,
  formatChatMailboxMessage,
} from "./chat-mailbox.js";

function pair() {
  const store = new InMemoryAgentMailboxStore();
  let a = "chat-a";
  let b = "chat-b";
  return {
    a: createChatMailbox({ store, getCurrentAddress: () => a }),
    b: createChatMailbox({ store, getCurrentAddress: () => b }),
  };
}

describe("chat mailbox", () => {
  it("delivers a note between chat addresses and acknowledges it after display", async () => {
    const { a, b } = pair();
    await a.ensure();
    await b.ensure();
    const sent = await a.send("chat-b", "Please review the frontend change.");
    const received: string[] = [];

    await b.poll((message) => {
      received.push(formatChatMailboxMessage(message));
    });

    expect(sent.to).toBe("chat-b");
    expect(received).toEqual([
      "Incoming message from chat-a (reply with /send chat-a <text>):\nPlease review the frontend change.",
    ]);
    await expect(b.poll(() => undefined)).resolves.toBeUndefined();
  });

  it("keeps a delivery for a session that is currently offline", async () => {
    const { a, b } = pair();
    await a.send("chat-b", "This should survive the sender.");
    const received: string[] = [];
    await b.poll((message) => {
      received.push(message.text);
    });
    expect(received).toEqual(["This should survive the sender."]);
  });

  it("strips terminal control sequences from the sender and the text", () => {
    const formatted = formatChatMailboxMessage({
      id: "m1",
      from: "chat-a\u001b]0;owned\u0007",
      to: "chat-b",
      text: "hi\u001b]52;c;cHduZWQ=\u0007\u001b[2J there\u202e",
      sentAt: "2026-12-21T00:00:00.000Z",
    });
    expect(formatted).not.toMatch(
      /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/,
    );
    expect(formatted).toBe("Incoming message from an unrecognized sender:\nhi there");
  });

  it("exposes a low-risk agent tool for durable sends", async () => {
    const { a } = pair();
    const tool = createChatMailboxTool(a);
    const result = await tool.execute({ session: "chat-b", text: "hello" }, {} as never);
    expect(result).toMatchObject({ ok: true, from: "chat-a", to: "chat-b" });
  });
});
