import { describe, expect, it, vi } from "vitest";
import { createNotifyRouter, memoryNotifySettingsStore } from "./notify-sinks.js";
import {
  createTerminalFocusTracker,
  notifyTerminal,
  TERMINAL_FOCUS_IN,
  TERMINAL_FOCUS_OUT,
} from "./tui/notify.js";
import { requestChatConfirmationOutcome } from "./approval-gate.js";
import type { ChatCommandIo } from "./types.js";

const BEL = String.fromCharCode(7);
const ESC = String.fromCharCode(27);

describe("line/headless completion alerts (routing, BEL fallback, focus suppression)", () => {
  it("routes approval, lane-settled, merge-pending, and schedule-fired events with BEL fallback on non-OSC-9 terminals", () => {
    const writes: string[] = [];
    const store = memoryNotifySettingsStore({ events: {} });
    const env: NodeJS.ProcessEnv = { TERM_PROGRAM: "Apple_Terminal", TERM: "xterm-256color" };
    const router = createNotifyRouter({
      loadSettings: () => store.load(),
      env,
      writeTerminal: (decision) => notifyTerminal({ ...decision, env }, (seq) => writes.push(seq)),
    });

    router({ kind: "approval", command: "rm -rf ./tmp" });
    router({ kind: "lane-settled", laneId: "bg-1", status: "done", task: "index repo" });
    router({ kind: "merge-pending", taskId: "bg-1" });
    router({ kind: "schedule-fired", taskId: "sch-1", prompt: "check build status" });

    expect(writes).toHaveLength(4);
    for (const seq of writes) {
      expect(seq).not.toContain(`${ESC}]9;`);
      expect(seq.endsWith(BEL)).toBe(true);
    }
  });

  it("suppresses terminal alerts while the terminal focus tracker reports focused", () => {
    const tracker = createTerminalFocusTracker();
    const terminalWrites: string[] = [];
    const hookCalls: string[] = [];
    const store = memoryNotifySettingsStore({ events: {}, notifyCommand: ["fixture-hook"] });
    const router = createNotifyRouter({
      loadSettings: () => store.load(),
      isFocused: () => tracker.isFocused(),
      writeTerminal: (decision) => terminalWrites.push(decision.message),
      runHook: (_argv, payload) => hookCalls.push(payload),
    });

    tracker.observe(TERMINAL_FOCUS_IN);
    router({ kind: "lane-settled", laneId: "bg-2", status: "done", task: "run tests" });
    expect(terminalWrites).toEqual([]);
    // External hooks still receive the routed event even when the local terminal window is focused.
    expect(hookCalls).toHaveLength(1);

    tracker.observe(TERMINAL_FOCUS_OUT);
    router({ kind: "schedule-fired", taskId: "sch-2", prompt: "summarize logs" });
    expect(terminalWrites).toEqual(["Omega — schedule fired: summarize logs"]);
  });

  it("fires onApprovalPrompt when requestChatConfirmationOutcome presents an approval prompt", async () => {
    const prompted: string[] = [];
    const io: ChatCommandIo = {
      confirm: vi.fn(async () => true),
      onApprovalPrompt: (req) => prompted.push(req.command),
    };
    const outcome = await requestChatConfirmationOutcome(io, false, {
      command: "git push --force",
      risk: "high",
    });
    expect(outcome.approved).toBe(true);
    expect(prompted).toEqual(["git push --force"]);
  });
});
