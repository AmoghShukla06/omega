import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { createMockTuiController } from "./mock-controller.js";
import type {
  ChatTuiController,
  TuiApprovalDecision,
  TuiApprovalRequest,
  TuiEventHandlers,
  TuiStatus,
} from "./types.js";

/**
 * A message the person was writing is kept under an approval card. Editing keys there are aimed at that
 * message, so the Enter that follows them must not run the command the card asks about.
 */

const { render, cleanup } = createTrackedInkRenderer();
afterEach(cleanup);

const STATUS: TuiStatus = {
  model: "workspace",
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

/** A low-risk shell read: the card opens on "once", so an armed Enter alone approves it. */
const LOW_RISK: TuiApprovalRequest = {
  id: "ap-kept",
  command: "cat package.json",
  risk: "low",
  fromLocalGate: true,
  kind: "command",
  requestedAt: new Date().toISOString(),
  allowedDecisions: ["once", "deny"],
};

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function openCardOver(draft: string) {
  const base = createMockTuiController({ schedule: (fn) => fn() });
  let handlers: TuiEventHandlers | undefined;
  const decisions: TuiApprovalDecision[] = [];
  const controller: ChatTuiController = {
    ...base,
    start(next) {
      handlers = next;
      return base.start(next);
    },
    resolveApproval: async (_id, decision) => {
      decisions.push(decision);
    },
  };
  const view = render(
    <ChatApp controller={controller} initialStatus={STATUS} columns={110} rows={30} />,
  );
  const frame = (): string => (view.lastFrame() ?? "").replace(/\s+/gu, " ");
  await vi.waitFor(() => expect(frame()).toContain("type a task"));
  if (draft.length > 0) {
    view.stdin.write(draft);
    await vi.waitFor(() => expect(frame()).toContain(draft));
  }
  handlers?.onApproval(LOW_RISK);
  await vi.waitFor(() => expect(frame()).toContain("⏎ once"));
  await pause(700); // past the card's arming window
  return { frame, decisions, stdin: view.stdin };
}

describe("editing keys at an approval card that keeps a draft", () => {
  it.each([
    ["Backspace", ["\u007f", "\u007f", "\u007f", "\r"]],
    ["Backspace and Enter in one read", ["\u007f\r"]],
    ["Ctrl-W", ["\u0017", "\r"]],
    ["Ctrl-U", ["\u0015", "\r"]],
    ["Ctrl-Z", ["\u001a", "\r"]],
    ["Ctrl-Shift-Z (undo)", ["\u001b[122;6u", "\r"]],
    ["Ctrl-_ (redo)", ["\u001f", "\r"]],
    ["Ctrl-_ from a terminal that reports modifiers", ["\u001b[95;5u", "\r"]],
    ["Ctrl-V (paste)", ["\u0016", "\r"]],
    ["Ctrl-R (history search)", ["\u0012", "\r"]],
    ["Ctrl-L (expand a paste)", ["\u000c", "\r"]],
    ["Home", ["\u001b[H", "\r"]],
    ["End", ["\u001b[F", "\r"]],
    ["Ctrl-Left", ["\u001b[1;5D", "\r"]],
    ["Alt-Right", ["\u001b[1;3C", "\r"]],
    ["Alt-Enter (a new line)", ["\u001b\r"]],
    ["Shift-Enter (a new line)", ["\u001b[13;2u"]],
  ])("%s then Enter approves nothing and says so", async (_name, keys) => {
    const { frame, decisions, stdin } = await openCardOver("also check apps/web");
    for (const key of keys) {
      stdin.write(key);
      await pause(30);
    }
    await pause(80);
    expect(decisions).toEqual([]);
    expect(frame()).toContain("cat package.json");
    expect(frame()).toMatch(/hands the keys back|you were typing/u);
    expect(frame()).toContain("also check apps/web");
  });

  it("the digits stop answering too, and an arrow then Enter still decides", async () => {
    const { decisions, stdin } = await openCardOver("also check apps/web");
    for (const key of ["\u007f", "1"]) {
      stdin.write(key);
      await pause(30);
    }
    expect(decisions).toEqual([]);
    for (const key of ["\u001b[B", "\u001b[B", "\r"]) {
      stdin.write(key);
      await pause(60);
    }
    await vi.waitFor(() => expect(decisions).toEqual(["once"]));
  });

  it("Esc still denies and Ctrl-C still stops over a kept draft", async () => {
    for (const key of ["\u001b", "\u0003"]) {
      const { decisions, stdin } = await openCardOver("also check apps/web");
      stdin.write(key);
      await vi.waitFor(() => expect(decisions).toEqual(["deny"]));
    }
  });

  it.each([
    ["Backspace", "\u007f"],
    ["Ctrl-Z", "\u001a"],
    ["Home", "\u001b[H"],
  ])("with no draft kept, %s stays inert and Enter answers the card", async (_name, key) => {
    const { decisions, stdin } = await openCardOver("");
    stdin.write(key);
    await pause(30);
    stdin.write("\r");
    await vi.waitFor(() => expect(decisions).toEqual(["once"]));
  });
});
