import { describe, expect, it, vi } from "vitest";
import {
  bidiLayout,
  bidiVisualText,
  moveBidiCursor,
  resolveTuiBidiMode,
} from "./bidi.js";

describe("terminal bidi layout", () => {
  it("orders RTL runs inside an LTR paragraph and keeps numbers LTR", () => {
    vi.stubEnv("OMEGA_TUI_BIDI", "on");
    expect(bidiVisualText("Review שלום 123 now")).toBe("Review םולש 123 now");
  });

  it("orders an RTL paragraph by its first strong character", () => {
    vi.stubEnv("OMEGA_TUI_BIDI", "on");
    expect(bidiVisualText("שלום abc")).toBe("abc םולש");
  });

  it("keeps explicit LTR content unchanged", () => {
    vi.stubEnv("OMEGA_TUI_BIDI", "on");
    expect(bidiVisualText("שלום abc", { direction: "ltr" })).toBe("שלום abc");
  });

  it("maps and moves composer cursors in visual order while retaining logical offsets", () => {
    vi.stubEnv("OMEGA_TUI_BIDI", "on");
    const layout = bidiLayout("ab שלום cd");
    expect(layout.text).toBe("ab םולש cd");
    // The logical cursor between א and ב is visually after the reversed Hebrew run.
    expect(layout.visualOffsets[layout.logicalBoundaryToVisual[3] ?? 0]).toBe(7);
    expect(moveBidiCursor("ab שלום cd", 3, 1)).toBe(8);
    expect(moveBidiCursor("ab שלום cd", 8, -1)).toBe(7);
  });

  it("honors the off switch", () => {
    vi.stubEnv("OMEGA_TUI_BIDI", "off");
    expect(resolveTuiBidiMode()).toBe("off");
    expect(bidiVisualText("Review שלום now")).toBe("Review שלום now");
    vi.unstubAllEnvs();
  });

  // Terminals that lay out RTL themselves would show a pre-reordered row scrambled, so only `on` reorders.
  it("leaves text in logical order unless reordering is switched on", () => {
    for (const value of [undefined, "", "auto"]) {
      vi.stubEnv("OMEGA_TUI_BIDI", value);
      expect(resolveTuiBidiMode()).toBe("auto");
      expect(bidiVisualText("Review שלום now")).toBe("Review שלום now");
    }
    vi.unstubAllEnvs();
  });

  it("crosses a newline at a line's edge in both directions", () => {
    for (const value of [undefined, "on"]) {
      vi.stubEnv("OMEGA_TUI_BIDI", value);
      expect(moveBidiCursor("ab\ncd", 2, 1)).toBe(3);
      expect(moveBidiCursor("ab\ncd", 3, -1)).toBe(2);
      expect(moveBidiCursor("ab\ncd", 0, -1)).toBe(0);
      expect(moveBidiCursor("ab\ncd", 5, 1)).toBe(5);
    }
    vi.unstubAllEnvs();
  });
});
