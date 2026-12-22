import React from "react";
import { render } from "ink-testing-library";
import { describe, expect, it, vi } from "vitest";
import { writeApprovalPreview } from "./approval-edit-preview.js";
import { ApprovalOverlay } from "./tui/components/ApprovalOverlay.js";
import { defaultTuiTheme } from "./tui/theme.js";
import type { TuiApprovalRequest } from "./tui/types.js";

const pause = (ms = 20) => new Promise((r) => setTimeout(r, ms));

function makeWriteCard(
  lines: number,
  file = `values${lines}.py`,
  current?: string,
): TuiApprovalRequest {
  const body = `${Array.from({ length: lines }, (_, i) => `VALUE_${String(i + 1).padStart(3, "0")} = ${i + 1}`).join("\n")}\n`;
  return {
    id: `req-${file}-${lines}-${current ? "rewrite" : "new"}`,
    command: `write ${file}`,
    risk: "high",
    factor: "file_edit",
    kind: "file_edit",
    detail: writeApprovalPreview(file, current, body, Number.POSITIVE_INFINITY),
    allowedDecisions: ["once", "session", "deny"],
  };
}

describe("Large file write/edit approval (>80 diff lines)", () => {
  it("retains full diff for 79, 80, 90, 200-line new files and 100-line rewrites when unlimited", () => {
    for (const count of [79, 80, 90, 200]) {
      const content = `${Array.from({ length: count }, (_, i) => `VALUE_${String(i + 1).padStart(3, "0")} = ${i + 1}`).join("\n")}\n`;
      const full = writeApprovalPreview(
        `values${count}.py`,
        undefined,
        content,
        Number.POSITIVE_INFINITY,
      );
      expect(full).not.toContain("more diff lines");
      expect(full).toContain(`+VALUE_${String(count).padStart(3, "0")} = ${count}`);
    }

    const oldBody = `${Array.from({ length: 100 }, (_, i) => `OLD_${String(i + 1).padStart(3, "0")} = ${i + 1}`).join("\n")}\n`;
    const newBody = `${Array.from({ length: 100 }, (_, i) => `NEW_${String(i + 1).padStart(3, "0")} = ${i + 1}`).join("\n")}\n`;
    const rewrite = writeApprovalPreview(
      "rewrite100.py",
      oldBody,
      newBody,
      Number.POSITIVE_INFINITY,
    );
    expect(rewrite).not.toContain("more diff lines");
    expect(rewrite).not.toContain("too large to diff");
    expect(rewrite).toContain("-OLD_001 = 1");
    expect(rewrite).toContain("+NEW_100 = 100");
  });

  for (const [cols, rows] of [
    [120, 40],
    [220, 120],
  ] as const) {
    for (const [lines, key, expectedDecision] of [
      [90, "1", "once"],
      [90, "2", "session"],
      [200, "1", "once"],
      [200, "2", "session"],
    ] as const) {
      it(`refuses early approval and unlocks ${expectedDecision} after full paging for ${lines}-line file at ${cols}x${rows}`, async () => {
        const nowSpy = vi.spyOn(Date, "now");
        const t0 = 1_700_000_000_000;
        nowSpy.mockReturnValue(t0);
        const onDecide = vi.fn();
        const card = makeWriteCard(lines);
        const view = render(
          <ApprovalOverlay
            theme={defaultTuiTheme}
            request={card}
            columns={cols}
            rows={rows}
            onDecide={onDecide}
          />,
        );
        try {
          await pause();
          nowSpy.mockReturnValue(t0 + 2_000);
          const lastMarker = `VALUE_${String(lines).padStart(3, "0")}`;
          const initiallyVisible = (view.lastFrame() ?? "").includes(lastMarker);
          if (!initiallyVisible) {
            // Early approval must be refused while hidden lines remain.
            view.stdin.write(key);
            await pause();
            expect(onDecide).not.toHaveBeenCalled();
            // Open full viewer (`v`), page to end with Space until last line is visible, close (`q`), then approve.
            view.stdin.write("v");
            await pause();
            let sawLast = (view.lastFrame() ?? "").includes(lastMarker);
            for (let step = 0; step < 40 && !sawLast; step += 1) {
              view.stdin.write(" ");
              await pause(10);
              sawLast = (view.lastFrame() ?? "").includes(lastMarker);
            }
            expect(sawLast).toBe(true);
            view.stdin.write("q");
            await pause();
          }
          view.stdin.write(key);
          await pause();
          expect(onDecide).toHaveBeenCalledWith(expectedDecision);
        } finally {
          view.unmount();
          nowSpy.mockRestore();
        }
      }, 30_000);
    }
  }

  it("pages a 100-line rewrite to its added lines and unlocks approval only after full review", async () => {
    const nowSpy = vi.spyOn(Date, "now");
    const t0 = 1_700_000_000_000;
    nowSpy.mockReturnValue(t0);
    const onDecide = vi.fn();
    const oldBody = `${Array.from({ length: 100 }, (_, i) => `OLD_${String(i + 1).padStart(3, "0")} = ${i + 1}`).join("\n")}\n`;
    const card = makeWriteCard(100, "rewrite100.py", oldBody);
    const view = render(
      <ApprovalOverlay
        theme={defaultTuiTheme}
        request={card}
        columns={120}
        rows={40}
        onDecide={onDecide}
      />,
    );
    try {
      await pause();
      nowSpy.mockReturnValue(t0 + 2_000);
      view.stdin.write("1");
      await pause();
      expect(onDecide).not.toHaveBeenCalled();

      view.stdin.write("v");
      await pause();
      let sawLast = (view.lastFrame() ?? "").includes("VALUE_100");
      for (let step = 0; step < 40 && !sawLast; step += 1) {
        view.stdin.write(" ");
        await pause(10);
        sawLast = (view.lastFrame() ?? "").includes("VALUE_100");
      }
      expect(sawLast).toBe(true);
      view.stdin.write("q");
      await pause();
      view.stdin.write("1");
      await pause();
      expect(onDecide).toHaveBeenCalledWith("once");
    } finally {
      view.unmount();
      nowSpy.mockRestore();
    }
  }, 30_000);
});
