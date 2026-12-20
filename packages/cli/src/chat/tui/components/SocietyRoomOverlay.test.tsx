import { describe, expect, it, vi } from "vitest";
import { render } from "ink-testing-library";
import { defaultTuiTheme } from "../theme.js";
import { SocietyRoomOverlay, spendLabel } from "./SocietyRoomOverlay.js";
import type { SocietyWatchLedger } from "../society-watch-ledger.js";

function ledger(): SocietyWatchLedger {
  return {
    order: ["researcher", "coder"],
    members: new Map([
      [
        "researcher",
        {
          id: "researcher",
          label: "researcher",
          nodeId: "root",
          subtask: "find the failing request",
          status: "running",
          startedAt: 1_000,
          toolCount: 2,
          lines: [
            { kind: "delegated", text: "find the failing request" },
            { kind: "activity", text: "reading logs" },
          ],
        },
      ],
      [
        "coder",
        {
          id: "coder",
          label: "coder",
          nodeId: "root",
          subtask: "prepare the fix",
          status: "ok",
          startedAt: 1_000,
          endedAt: 2_000,
          toolCount: 0,
          lines: [
            { kind: "delegated", text: "prepare the fix" },
            { kind: "joined", text: "patch ready", ok: true },
          ],
        },
      ],
    ]),
  };
}

describe("SocietyRoomOverlay", () => {
  it("shows one operator room with member state, spend, approvals, and routing", () => {
    const { lastFrame } = render(
      <SocietyRoomOverlay
        theme={defaultTuiTheme}
        ledger={ledger()}
        sessionCostUsd={0.125}
        inputTokens={12}
        outputTokens={8}
        pendingApprovals={1}
        addressee="researcher"
        motion="off"
        onClose={vi.fn()}
        onAddress={vi.fn()}
      />,
    );
    const output = lastFrame() ?? "";
    expect(output).toContain("agent room");
    expect(output).toContain("researcher");
    expect(output).toContain("reading logs");
    expect(output).toContain("session spend $0.1250");
    expect(output).toContain("tokens 20");
    expect(output).toContain("approvals 1");
    expect(output).toContain("talking to researcher");
  });

  it("addresses the selected member and can return to the whole room", () => {
    const onAddress = vi.fn();
    const onClose = vi.fn();
    const { stdin } = render(
      <SocietyRoomOverlay
        theme={defaultTuiTheme}
        ledger={ledger()}
        pendingApprovals={0}
        motion="off"
        onClose={onClose}
        onAddress={onAddress}
      />,
    );
    stdin.write("\r");
    expect(onAddress).toHaveBeenCalledWith("researcher");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("keeps missing spend honest", () => {
    expect(spendLabel(undefined)).toBe("n/a");
    expect(spendLabel(1.2)).toBe("$1.2000");
  });
});
