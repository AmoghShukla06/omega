import { describe, expect, it, vi } from "vitest";
import { render } from "ink-testing-library";
import {
  MCP_TOOLS_CHECKLIST_TYPE_AHEAD_MS,
  McpToolsChecklistOverlay,
} from "./McpToolsChecklistOverlay.js";
import type { McpToolChecklistItem } from "../../mcp-tool-selection.js";

const theme = {
  accent: "cyan",
  accentBright: "cyan",
  panel: "black",
  highlight: "white",
  muted: "gray",
  dim: "gray",
  text: "white",
  success: "green",
} as never;
const items: readonly McpToolChecklistItem[] = [
  { tool: "get_page", grade: "read-only", checked: true },
  { tool: "create_page", grade: "mutating", checked: false },
];

describe("McpToolsChecklistOverlay", () => {
  it("renders the server, selection count, grades, and keyboard guidance", () => {
    const view = render(
      <McpToolsChecklistOverlay
        theme={theme}
        server="notion"
        items={items}
        onToggle={vi.fn()}
        onSave={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(view.lastFrame()).toContain("MCP tools · notion");
    expect(view.lastFrame()).toContain("(1/2 on)");
    expect(view.lastFrame()).toContain("get_page");
    expect(view.lastFrame()).toContain("mutating");
    expect(view.lastFrame()).toContain("Space toggle");
  });

  it("sends keyboard actions to the matching callbacks, ignoring Enter until an arrow key or Tab arms it", async () => {
    const onToggle = vi.fn();
    const onSave = vi.fn();
    const onClose = vi.fn();
    const view = render(
      <McpToolsChecklistOverlay
        theme={theme}
        server="notion"
        items={items}
        onToggle={onToggle}
        onSave={onSave}
        onClose={onClose}
      />,
    );
    await settleTypeAhead();
    view.stdin.write("\r");
    await vi.waitFor(() => expect(view.lastFrame()).toContain("Press ↑/↓ or Tab first"));
    expect(onSave).not.toHaveBeenCalled();
    view.stdin.write(" ");
    await vi.waitFor(() => expect(onToggle).toHaveBeenCalledWith(0));
    view.stdin.write(" ");
    await vi.waitFor(() => expect(onToggle).toHaveBeenCalledTimes(2));
    // Space toggles but never arms Enter.
    view.stdin.write("\r");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(onSave).not.toHaveBeenCalled();
    view.stdin.write("\t");
    view.stdin.write("\r");
    await vi.waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    view.stdin.write("\u001b");
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it("an arrow key arms Enter", async () => {
    const onSave = vi.fn();
    const view = render(
      <McpToolsChecklistOverlay
        theme={theme}
        server="notion"
        items={items}
        onToggle={vi.fn()}
        onSave={onSave}
        onClose={vi.fn()}
      />,
    );
    await settleTypeAhead();
    view.stdin.write("\u001b[B");
    await new Promise((resolve) => setTimeout(resolve, 50));
    view.stdin.write("\r");
    await vi.waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
  });

  it("a message typed ahead into the opening overlay neither toggles a tool nor saves", async () => {
    const onToggle = vi.fn();
    const onSave = vi.fn();
    const view = render(
      <McpToolsChecklistOverlay
        theme={theme}
        server="notion"
        items={items}
        onToggle={onToggle}
        onSave={onSave}
        onClose={vi.fn()}
      />,
    );
    // The tail of "fix it" + Enter, arriving as separate keypresses right after the overlay opens.
    for (const key of ["f", "i", "x", " ", "i", "t", "\r"]) view.stdin.write(key);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(onToggle).not.toHaveBeenCalled();
    expect(onSave).not.toHaveBeenCalled();
    // Even after the type-ahead window, Space then Enter does not save.
    await settleTypeAhead();
    view.stdin.write(" ");
    view.stdin.write("x");
    view.stdin.write("\r");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(onSave).not.toHaveBeenCalled();
    // Shift+Tab belongs to the app (permission mode), so it does not arm Enter either.
    view.stdin.write("\u001b[Z");
    view.stdin.write("\r");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(onSave).not.toHaveBeenCalled();
  });

  it("drops a typed-ahead burst of any length, arrow keys and Enter included", async () => {
    const onToggle = vi.fn();
    const onSave = vi.fn();
    const view = render(
      <McpToolsChecklistOverlay
        theme={theme}
        server="notion"
        items={items}
        onToggle={onToggle}
        onSave={onSave}
        onClose={vi.fn()}
      />,
    );
    // A steady stream of keys, one every 100 ms, runs well past the first 300 ms.
    for (const key of ["f", "i", "x", "\u001b[B", " ", "i", "t", "\r"]) {
      view.stdin.write(key);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(onToggle).not.toHaveBeenCalled();
    expect(onSave).not.toHaveBeenCalled();
    // Once the typing pauses, the checklist answers.
    await settleTypeAhead();
    view.stdin.write("\u001b[B");
    await new Promise((resolve) => setTimeout(resolve, 50));
    view.stdin.write("\r");
    await vi.waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
  });
});

function settleTypeAhead(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, MCP_TOOLS_CHECKLIST_TYPE_AHEAD_MS + 50));
}
