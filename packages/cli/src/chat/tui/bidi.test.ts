import { describe, expect, it, vi } from "vitest";
import {
  bidiLayout,
  bidiVisualText,
  moveBidiCursor,
  resolveTuiBidiMode,
  terminalHandlesBidi,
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

  it("honors the off switch and native-terminal declaration", () => {
    vi.stubEnv("OMEGA_TUI_BIDI", "off");
    expect(resolveTuiBidiMode()).toBe("off");
    expect(bidiVisualText("Review שלום now")).toBe("Review שלום now");
    vi.stubEnv("OMEGA_TUI_BIDI", "auto");
    vi.stubEnv("OMEGA_TUI_BIDI_TERMINAL", "1");
    expect(terminalHandlesBidi()).toBe(true);
    expect(bidiVisualText("Review שלום now")).toBe("Review שלום now");
    vi.unstubAllEnvs();
  });
});
