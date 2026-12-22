import { Profiler } from "react";
import { render } from "ink-testing-library";
import { Box } from "ink";
import { describe, expect, it, vi } from "vitest";
import { CHAT_COMMAND_PALETTE } from "../command-palette.js";
import { TipsBar } from "./components/TipsBar.js";
import { TUI_NATIVE_COMMANDS } from "./slash.js";
import { defaultTuiTheme } from "./theme.js";
import { CURATED_OMEGA_TIPS, selectFooterTip } from "./tips-catalog.js";

describe("rotating footer tips bar", () => {
  it("references only verified real Omega slash commands", () => {
    const valid = new Set<string>();
    for (const cmd of TUI_NATIVE_COMMANDS) {
      valid.add(cmd.name.toLowerCase());
      for (const alias of cmd.aliases ?? []) valid.add(alias.toLowerCase());
    }
    for (const [name] of CHAT_COMMAND_PALETTE) {
      valid.add(name.toLowerCase());
    }

    expect(CURATED_OMEGA_TIPS.length).toBeGreaterThanOrEqual(8);
    for (const tip of CURATED_OMEGA_TIPS) {
      for (const cmd of tip.commands) {
        expect(
          valid.has(cmd.toLowerCase()),
          `tip "${tip.id}" references missing command ${cmd}`,
        ).toBe(true);
      }
    }
  });

  it("rotates cleanly between turns and on idle timer without touching sibling components", async () => {
    let siblingRenders = 0;
    const Sibling = () => null;
    const view = render(
      <Box flexDirection="column">
        <Profiler
          id="sibling"
          onRender={() => {
            siblingRenders += 1;
          }}
        >
          <Sibling />
        </Profiler>
        <TipsBar
          theme={defaultTuiTheme}
          visible
          turnCount={0}
          columns={100}
          rotationIntervalMs={20}
        />
      </Box>,
    );

    expect(view.lastFrame() ?? "").toContain(selectFooterTip(0, 0).text);
    const baseline = siblingRenders;

    await new Promise((r) => setTimeout(r, 40));
    expect(view.lastFrame() ?? "").not.toContain(selectFooterTip(0, 0).text);
    expect(siblingRenders).toBe(baseline);

    view.rerender(
      <Box flexDirection="column">
        <Profiler
          id="sibling"
          onRender={() => {
            siblingRenders += 1;
          }}
        >
          <Sibling />
        </Profiler>
        <TipsBar
          theme={defaultTuiTheme}
          visible
          turnCount={2}
          columns={100}
          rotationIntervalMs={60_000}
        />
      </Box>,
    );
    await new Promise((r) => setTimeout(r, 15));
    expect(view.lastFrame() ?? "").toContain("tip ·");
    view.unmount();

    vi.useFakeTimers();
    try {
      const hidden = render(
        <TipsBar theme={defaultTuiTheme} visible={false} turnCount={0} columns={100} />,
      );
      expect(hidden.lastFrame() ?? "").toBe("");
      const stillCount = vi.getTimerCount();
      const motionOff = render(
        <TipsBar theme={defaultTuiTheme} visible motion="off" turnCount={0} columns={100} />,
      );
      expect(vi.getTimerCount()).toBe(stillCount);
      hidden.unmount();
      motionOff.unmount();
    } finally {
      vi.useRealTimers();
    }
  });
});
