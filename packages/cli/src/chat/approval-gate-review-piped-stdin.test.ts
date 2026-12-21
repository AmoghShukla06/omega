import type { LocalSandbox } from "@omega/core";
import { describe, expect, it, vi } from "vitest";
import { makeChatApproveTool, requestChatConfirmationOutcome } from "./approval-gate.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";
import { createChatInputCoordinator } from "./terminal-io.js";
import type { ChatConfirmRequest } from "./types.js";

const request: ChatConfirmRequest = { command: "fixture", risk: "high", grants: [] };

function pipedTerminal() {
  async function* lines() {
    yield "once";
    yield "/quit";
  }
  const write = vi.fn(() => true);
  const stdin = lines();
  const coordinator = createChatInputCoordinator({
    stdout: { isTTY: true, write },
    stdin,
    stdinIsTty: false,
  });
  coordinator.setActiveIterator(stdin);
  // The next line the chat's own input reads: the piped answer is still there when nothing consumed it.
  const controlLine = async () =>
    (await coordinator.activeLineIterable()[Symbol.asyncIterator]().next()).value;
  return { io: coordinator.promptIo, write, controlLine };
}

const missingChannel = { approved: false, cause: "no_interactive_channel" };

describe("review: approval input channel", () => {
  it("refuses when stdout is a TTY but stdin is piped without consuming it", async () => {
    const { io, write, controlLine } = pipedTerminal();
    expect(await requestChatConfirmationOutcome(io, true, request)).toEqual(missingChannel);
    expect(write).not.toHaveBeenCalled();
    expect(await controlLine()).toBe("once");
  });

  it("uses an injected confirmation handler even without a terminal", async () => {
    const { io, write, controlLine } = pipedTerminal();
    const confirm = vi.fn(async (question: ChatConfirmRequest) => {
      question.reportDecline?.("denied");
      return false;
    });
    expect(await requestChatConfirmationOutcome({ ...io, confirm }, false, request)).toEqual({
      approved: false,
      cause: "denied",
    });
    expect(confirm).toHaveBeenCalledOnce();
    expect(write).not.toHaveBeenCalled();
    expect(await controlLine()).toBe("once");
  });

  it.each(["file_write", "file_delete"] as const)(
    "does not read a piped answer for %s",
    async (toolName) => {
      const { io, write, controlLine } = pipedTerminal();
      const sandbox = { readFile: vi.fn(async () => "old") } as unknown as LocalSandbox;
      const approve = makeChatApproveTool(io, true, sandbox, false, () => []);
      const result = await approve(
        asBuiltInCall({
          id: "approval",
          callId: "call",
          toolName,
          arguments: { path: "note.txt", content: "new" },
          reason: "fixture",
        }),
      );
      expect(result).toMatchObject({
        approved: false,
        metadata: { declineCause: "no_interactive_channel" },
      });
      expect(write).not.toHaveBeenCalled();
      expect(await controlLine()).toBe("once");
    },
  );
});
