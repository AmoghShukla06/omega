import { describe, expect, it } from "vitest";
import { render } from "ink-testing-library";
import { StatusBar } from "./StatusBar.js";
import { defaultTuiTheme } from "../theme.js";
import type { TuiStatus } from "../types.js";

// The model-aware effort and fast-tier tags on the one-line HUD: beside the model, in words, and inside
// 80 columns with the context figure still on the line.

function plain(frame: string): string {
  // eslint-disable-next-line no-control-regex
  return frame.replace(/\[[0-9;]*m/g, "");
}

function status(overrides: Partial<TuiStatus> = {}): TuiStatus {
  return {
    model: "claude-opus-5-5",
    sandbox: false,
    turn: 1,
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
    costPriced: true,
    bgTasks: 0,
    busy: false,
    statusLabel: "ready",
    contextUsed: 12000,
    contextMax: 1_000_000,
    effort: "max",
    effortLevels: ["low", "medium", "high", "xhigh", "max"],
    fast: {
      label: "fast mode",
      on: true,
      tradeoff: "up to 2.5x faster output at 2x the token price, on its own rate limit",
    },
    ...overrides,
  };
}

describe("StatusBar effort and fast tags", () => {
  it("at 80 columns: model · effort · » fast · ctx on one line", () => {
    const frame = plain(
      render(<StatusBar theme={defaultTuiTheme} status={status()} columns={80} />).lastFrame() ??
        "",
    );
    expect(frame.split("\n")).toHaveLength(1);
    expect(frame).toContain("opus-5-5 · max · » fast · ctx 1%");
    expect(frame.length).toBeLessThanOrEqual(80);
  });

  it("stays quiet at the calm default and with the fast tier off", () => {
    const frame = plain(
      render(
        <StatusBar
          theme={defaultTuiTheme}
          status={status({
            effort: "medium",
            fast: { label: "fast mode", on: false, tradeoff: "" },
          })}
          columns={80}
        />,
      ).lastFrame() ?? "",
    );
    expect(frame).toContain("opus-5-5 · ctx 1%");
    expect(frame).not.toContain("fast");
    expect(frame).not.toContain("medium");
  });

  it("in a narrow terminal: one line, the tags truncate before the full-access danger tag does", () => {
    for (const columns of [40, 32]) {
      const frame = plain(
        render(
          <StatusBar
            theme={defaultTuiTheme}
            status={status({ mode: "full-access" })}
            columns={columns}
          />,
        ).lastFrame() ?? "",
      );
      expect(frame.split("\n")).toHaveLength(1);
      expect(frame.length).toBeLessThanOrEqual(columns);
      expect(frame).toContain("opus-5-5 · ⚠ full access");
    }
  });

  it("never tags the keyless fallback", () => {
    const frame = plain(
      render(
        <StatusBar
          theme={defaultTuiTheme}
          status={status({ keylessFallback: true })}
          columns={80}
        />,
      ).lastFrame() ?? "",
    );
    expect(frame).not.toContain("» fast");
    expect(frame).not.toContain("max");
  });
});
