// What the operator is told when a command asks to run in the background.
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import {
  LocalSandbox,
  RUN_SHELL_JOBS,
  createBaselineBashTools,
  createRunShellJobs,
  type JsonObject,
  type JsonValue,
  type ToolApprovalRequest,
  type ToolExecutionContext,
} from "@omega/core";
import { makeChatApproveTool, renderConfirmGate } from "./approval-gate.js";
import { backgroundShellLimitMs, backgroundShellLine } from "./background-shell-approval.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";
import type { PermissionProfile } from "./permission-profiles.js";
import type { ChatConfirmRequest } from "./types.js";

const shell = (args: JsonObject, toolName = "shell"): ToolApprovalRequest =>
  asBuiltInCall({
    id: "approval-1",
    toolName: toolName as ToolApprovalRequest["toolName"],
    callId: "call-1",
    arguments: { command: "chmod 777 out.txt", ...args },
    reason: "test approval",
  });

async function asked(request: ToolApprovalRequest, profile?: PermissionProfile) {
  const cards: ChatConfirmRequest[] = [];
  const approve = makeChatApproveTool(
    {
      confirm: async (card) => {
        cards.push(card);
        return false;
      },
      ...(profile !== undefined ? { getPermissionProfile: () => profile } : {}),
    },
    true,
    { readFile: async () => "" } as unknown as LocalSandbox,
    false,
    () => [],
  );
  await approve(request);
  expect(cards).toHaveLength(1);
  return cards[0]!;
}

describe("the approval of a background command", () => {
  it("carries its time limit, and an ordinary command carries none", async () => {
    expect(
      (await asked(shell({ background: true, wallClockMs: 14_400_000 }))).backgroundLimitMs,
    ).toBe(14_400_000);
    expect((await asked(shell({ background: true }))).backgroundLimitMs).toBe(1_800_000);
    for (const args of [{}, { background: false }, { background: "true" }, { wallClockMs: 5_000 }])
      expect(
        Object.hasOwn(await asked(shell(args)), "backgroundLimitMs"),
        JSON.stringify(args),
      ).toBe(false);
    expect(backgroundShellLimitMs(shell({ background: true }, "terminal_exec"))).toBeUndefined();
  });

  it("carries it too when a permission profile is what asks", async () => {
    const profile = { name: "careful", tools: { ask: ["shell"] } } as unknown as PermissionProfile;
    expect((await asked(shell({ background: true }), profile)).backgroundLimitMs).toBe(1_800_000);
  });

  it("states the limit the shell tool then applies", async () => {
    const jobs = createRunShellJobs(),
      tool = createBaselineBashTools({ backgroundJobs: true }).find(
        (made) => made.name === "shell",
      )!;
    try {
      for (const wallClockMs of [
        undefined,
        1,
        1_000,
        90_500.7,
        5_400_000,
        99_999_999,
        "7200000",
        null,
      ] as JsonValue[]) {
        const args = {
          command: "true",
          background: true,
          ...(wallClockMs !== undefined ? { wallClockMs } : {}),
        };
        const started = (await tool.execute(args, {
          sandbox: new LocalSandbox({ mode: "local", root: tmpdir() }),
          [RUN_SHELL_JOBS]: jobs,
        } as unknown as ToolExecutionContext)) as JsonObject;
        expect(backgroundShellLimitMs(shell(args)), String(wallClockMs)).toBe(
          started["wallClockMs"],
        );
      }
    } finally {
      await jobs.reap();
    }
  });

  it("is told in plain words, and the text-mode card has a row for it", async () => {
    expect(backgroundShellLine(14_400_000, true)).toBe(
      "runs in the background · can go on after this turn, for up to 4 hours or until the chat closes",
    );
    expect(backgroundShellLine(60_000, false)).toBe(
      "runs in the background · for up to 1 minute, and ends with its turn",
    );
    expect(backgroundShellLine(5_400_000, false)).toContain("90 minutes");
    expect(backgroundShellLine(1_500, false)).toContain("2 seconds");
    expect(renderConfirmGate(await asked(shell({ background: true })))).toContain(
      "| runs   : runs in the background · for up to 30 minutes, and ends with its turn",
    );
    expect(renderConfirmGate(await asked(shell({})))).not.toContain("background");
  });
});
