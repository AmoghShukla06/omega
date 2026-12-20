import { describe, expect, it } from "vitest";
import { TUI_RENDER_OPTIONS } from "./render-options.js";

describe("TUI_RENDER_OPTIONS", () => {
  it("keeps Ctrl+C under the chat lifecycle and enables incremental Ink output", () => {
    expect(TUI_RENDER_OPTIONS).toEqual({
      exitOnCtrlC: false,
      incrementalRendering: true,
    });
  });
});
