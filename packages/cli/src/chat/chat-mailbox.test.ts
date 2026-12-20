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

  it("exposes a low-risk agent tool for durable sends", async () => {
    const { a } = pair();
    const tool = createChatMailboxTool(a);
    const result = await tool.execute({ session: "chat-b", text: "hello" }, {} as never);
    expect(result).toMatchObject({ ok: true, from: "chat-a", to: "chat-b" });
  });
});
