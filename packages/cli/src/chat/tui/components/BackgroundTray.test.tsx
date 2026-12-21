import { describe, expect, it, vi } from "vitest";
import { render } from "ink-testing-library";
import { BackgroundTray } from "./BackgroundTray.js";
import { defaultTuiTheme } from "../theme.js";
import { EMPTY_TRAY, type TrayState } from "../background-tray.js";

describe("BackgroundTray", () => {
  it("is zero height when nothing runs in the background", () => {
    const { lastFrame } = render(
      <BackgroundTray theme={defaultTuiTheme} tray={EMPTY_TRAY} columns={80} />,
    );
    expect(lastFrame() ?? "").toBe("");
  });

  it("lists what runs with a live clock, and how to stop it", async () => {
    vi.useFakeTimers();
    try {
      const now = Date.now();
      const tray: TrayState = {
        entries: [
          {
            id: "task:1",
            kind: "task",
            label: "research the auth flow",
            since: now - 64_000,
            status: "running",
          },
          {
            id: "shell:1",
            kind: "shell",
            label: "npm run build",
            since: now - 12_000,
            status: "running",
          },
          {
            id: "mcp:1",
            kind: "mcp",
            label: "connecting github",
            since: now - 5_000,
            status: "done",
            endedAt: now - 2_000,
          },
        ],
      };
      const ticks: number[] = [];
      const { lastFrame } = render(
        <BackgroundTray
          theme={defaultTuiTheme}
          tray={tray}
          columns={80}
          onTick={(at) => ticks.push(at)}
        />,
      );
      const frame = lastFrame() ?? "";
      expect(frame).toContain("◦ task  research the auth flow · 1m 04s");
      expect(frame).toContain("◦ shell npm run build · 12s");
      expect(frame).toContain("✓ mcp   connecting github · done after 3s");
      expect(frame).toContain("2 running in background · /ps to see or stop (k)");
      await vi.advanceTimersByTimeAsync(2_000);
      expect(lastFrame() ?? "").toContain("1m 06s");
      expect(ticks.length).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps every row on one line at 40 columns", () => {
    const now = Date.now();
    const tray: TrayState = {
      entries: [
        {
          id: "task:1",
          kind: "task",
          label: "a very long background lane description that goes on",
          since: now,
          status: "running",
        },
      ],
    };
    const { lastFrame } = render(
      <BackgroundTray theme={defaultTuiTheme} tray={tray} columns={40} />,
    );
    for (const row of (lastFrame() ?? "").split("\n")) {
      expect([...row.replace(/\u001b\[[0-9;]*m/g, "")].length).toBeLessThanOrEqual(40);
    }
  });
});
