import { expect, it, vi } from "vitest";
import { makeChatApproveTool } from "./approval-gate.js";
import { fixtureSandbox, producerInput, WARNING } from "./approval-sanitize-test-support.js";
import { laneApprovalChannel } from "./background-runtime.js";
import { askingAsLane } from "./lane-approval-origin.js";
import type { ChatCommandIo } from "./types.js";

const laneLabel = "background lane bg-7 · Reader";

function asReader<T>(run: () => T, name = "Reader"): T {
  return askingAsLane(
    (confirm) =>
      laneApprovalChannel({ confirm }, `background lane bg-7 · ${name}`, {
        executionId: "bg-7",
        name,
      }).io.confirm!,
    run,
  );
}

function lineGate(producer: Parameters<typeof producerInput>[0], answer: string, trusted = false) {
  const input = producerInput(producer, "fixture");
  let output = "";
  const readControlLine = vi.fn(async () => answer);
  const register = vi.fn();
  const io: ChatCommandIo = {
    color: false,
    stdout: {
      write(value) {
        output += String(value);
        return true;
      },
    },
    readControlLine,
  };
  const approve = makeChatApproveTool(io, true, fixtureSandbox(input), false, () => [], undefined, register,
    undefined, undefined, () => trusted);
  return { run: () => approve(input.request), readControlLine, register, output: () => output };
}

it("labels a lane's shared command card without changing its command text", async () => {
  const card = lineGate("TERMEXEC", "once");
  expect((await asReader(card.run)).approved).toBe(true);
  expect(card.readControlLine).toHaveBeenCalledTimes(1);
  expect(card.output()).toContain(laneLabel);
  expect(card.output()).toContain("| command: chmod 777 fixture");
});

it.each(["a", "always"])(
  "rejects the unoffered saved-rule token %s on a lane card",
  async (answer) => {
    const card = lineGate("TERMEXEC", answer);
    const decision = await asReader(card.run);
    expect(card.output()).not.toMatch(/\[a\]|\balways\b/);
    expect(decision.approved, "a lane cannot use the saved-rule token").toBe(false);
    expect(card.register).not.toHaveBeenCalled();
  },
);

it.each(["", "not a choice"])("denies lane confirmation input %j by default", async (answer) => {
  const card = lineGate("TERMEXEC", answer);
  expect((await asReader(card.run)).approved).toBe(false);
  expect(card.output()).toContain("(default: deny)");
  expect(card.register).not.toHaveBeenCalled();
});

it.each(["EDITOLD", "WRITEADDED", "DELETEPATH"] as const)(
  "labels a lane's %s card",
  async (producer) => {
    const card = lineGate(producer, "");
    expect((await asReader(card.run)).approved).toBe(false);
    expect(card.readControlLine).toHaveBeenCalledTimes(1);
    expect(card.output()).toContain(laneLabel);
  },
);

it.each(["TERMEXEC", "WRITEADDED"] as const)(
  "sanitizes the origin on a lane's %s card",
  async (producer) => {
    const card = lineGate(producer, "");
    const bidiOverride = String.fromCodePoint(0x202e);
    await asReader(card.run, `Read${bidiOverride}er`);
    expect(card.output()).toContain(laneLabel);
    expect(card.output()).toContain(WARNING);
    expect(card.output()).not.toContain(bidiOverride);
  },
);

it("keeps foreground command choices and scope handling after a lane prompt", async () => {
  const lane = lineGate("TERMEXEC", "");
  await asReader(lane.run);
  // A trusted folder: a reduced one offers no session grant (it would not apply there).
  const foreground = lineGate("TERMEXEC", "s", true);
  expect((await foreground.run()).approved).toBe(true);
  expect(foreground.register).toHaveBeenCalledTimes(1);
  expect(foreground.output()).not.toContain(laneLabel);
  expect(foreground.output()).toContain("| from   : foreground");
  expect(foreground.output()).toContain("[o] once / [s] session / [d] deny (default: deny)");
});
