import React from "react";
import { render } from "ink-testing-library";
import { describe, expect, it, vi } from "vitest";
import { writeApprovalPreview } from "./approval-edit-preview.js";
import { ApprovalOverlay } from "./tui/components/ApprovalOverlay.js";
import { defaultTuiTheme } from "./tui/theme.js";
import type { TuiApprovalRequest } from "./tui/types.js";

const pause = (ms = 20) => new Promise((r) => setTimeout(r, ms));
/** Long enough for a busy machine; each wait ends as soon as the screen shows what it waits for. */
const WAIT = { timeout: 20_000, interval: 5 } as const;
const REFUSED = "review hidden lines first";
type View = ReturnType<typeof render>;

const shows = (view: View, text: string): Promise<void> =>
  vi.waitFor(() => expect(view.lastFrame()).toContain(text), WAIT);
/** The first line of the full view's page, or 0 while the choice is shown. */
const firstLine = (view: View): number =>
  Number(/ · lines (\d+)–/u.exec(view.lastFrame() ?? "")?.[1] ?? 0);

/** Opens the full view, pages with Space until the last line is on screen, and goes back to the choice. */
async function pageToEnd(view: View, lastMarker: string): Promise<void> {
  view.stdin.write("v");
  await vi.waitFor(() => expect(firstLine(view)).toBe(1), WAIT);
  for (let step = 0; step < 40 && !(view.lastFrame() ?? "").includes(lastMarker); step += 1) {
    const from = firstLine(view);
    view.stdin.write(" ");
    await vi.waitFor(() => expect(firstLine(view)).toBeGreaterThan(from), WAIT);
  }
  expect(view.lastFrame()).toContain(lastMarker);
  view.stdin.write("q");
  await vi.waitFor(() => expect(firstLine(view)).toBe(0), WAIT);
}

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
            await shows(view, REFUSED);
            expect(onDecide).not.toHaveBeenCalled();
            await pageToEnd(view, lastMarker);
          }
          view.stdin.write(key);
          await vi.waitFor(() => expect(onDecide).toHaveBeenCalled(), WAIT);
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
      await shows(view, REFUSED);
      expect(onDecide).not.toHaveBeenCalled();

      await pageToEnd(view, "VALUE_100");
      view.stdin.write("1");
      await vi.waitFor(() => expect(onDecide).toHaveBeenCalled(), WAIT);
      expect(onDecide).toHaveBeenCalledWith("once");
    } finally {
      view.unmount();
      nowSpy.mockRestore();
    }
  }, 30_000);

  it("skips no page of the full view when keys come faster than it is drawn", async () => {
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
    const onDecide = vi.fn();
    const view = render(
      <ApprovalOverlay
        theme={defaultTuiTheme}
        request={makeWriteCard(200)}
        columns={120}
        rows={40}
        onDecide={onDecide}
      />,
    );
    /** Every line of the change that was on screen. */
    const seen = new Set<string>();
    const look = () => {
      for (const [line] of (view.lastFrame() ?? "").matchAll(/VALUE_\d{3}/gu)) seen.add(line);
    };
    try {
      await pause();
      nowSpy.mockReturnValue(1_700_000_002_000);
      view.stdin.write("v");
      view.stdin.write(" "); // before the first page is drawn
      await vi.waitFor(() => expect(firstLine(view)).toBe(1), WAIT);
      look();
      const pages = [firstLine(view)];
      while (!seen.has("VALUE_200") && pages.length < 40) {
        view.stdin.write(" ");
        view.stdin.write(" ");
        await vi.waitFor(() => expect(firstLine(view)).toBeGreaterThan(pages.at(-1)!), WAIT);
        look();
        pages.push(firstLine(view));
      }
      expect(seen.size).toBe(200);
      // Three arrow keys in one go, as one turn of a mouse wheel sends them, still move three lines.
      view.stdin.write("\u001b[A");
      view.stdin.write("\u001b[A");
      view.stdin.write("\u001b[A");
      await vi.waitFor(() => expect(firstLine(view)).toBe(pages.at(-1)! - 3), WAIT);
      view.stdin.write("q");
      await vi.waitFor(() => expect(firstLine(view)).toBe(0), WAIT);
      view.stdin.write("1");
      await vi.waitFor(() => expect(onDecide).toHaveBeenCalledWith("once"), WAIT);
    } finally {
      view.unmount();
      nowSpy.mockRestore();
    }
  }, 60_000);
});
