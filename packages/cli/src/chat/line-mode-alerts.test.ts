import { describe, expect, it, vi } from "vitest";
import { createNotifyRouter, memoryNotifySettingsStore } from "./notify-sinks.js";
import { notifyTerminal } from "./tui/notify.js";
import { requestChatConfirmationOutcome } from "./approval-gate.js";
import type { ChatCommandIo } from "./types.js";

const BEL = String.fromCharCode(7);
const ESC = String.fromCharCode(27);

describe("line/headless completion alerts (routing and approvals-only bell)", () => {
  it("routes approval, lane-settled, merge-pending, and schedule-fired events while reserving BEL for approvals only", () => {
    const writes: string[] = [];
    const store = memoryNotifySettingsStore({ events: {} });
    const router = createNotifyRouter({
      loadSettings: () => store.load(),
      env: {},
      writeTerminal: (decision) => notifyTerminal(decision, (seq) => writes.push(seq)),
    });

    const approval = router({ kind: "approval", command: "rm -rf ./tmp" });
    const settled = router({
      kind: "lane-settled",
      laneId: "bg-1",
      status: "done",
      task: "index repo",
    });
    const mergePending = router({ kind: "merge-pending", taskId: "bg-1" });
    const scheduled = router({
      kind: "schedule-fired",
      taskId: "sch-1",
      prompt: "check build status",
    });
    const finished = router({
      kind: "turn-complete",
      elapsedMs: 12_000,
      toolCalls: 1,
      replyPreview: "Done.",
    });

    expect(approval?.bell).toBe(true);
    expect(settled?.bell).toBe(false);
    expect(mergePending?.bell).toBe(false);
    expect(scheduled?.bell).toBe(false);
    expect(finished?.bell).toBe(false);

    expect(writes).toHaveLength(5);
    // Approvals include OSC-9 + OSC-0 title + trailing BEL.
    expect(writes[0]).toContain(`${ESC}]9;`);
    expect(writes[0]?.endsWith(`${BEL}${BEL}`)).toBe(true);
    // Non-approval alerts emit OSC-9 (+ title) without an audible trailing BEL.
    for (const seq of writes.slice(1)) {
      expect(seq).toContain(`${ESC}]9;`);
      expect(seq.endsWith(`${BEL}${BEL}`)).toBe(false);
    }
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
