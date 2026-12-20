import { describe, expect, it, vi } from "vitest";
import { render } from "ink-testing-library";
import { McpToolsChecklistOverlay } from "./McpToolsChecklistOverlay.js";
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

  it("sends keyboard actions to the matching callbacks, ignoring Enter until a key arms it", async () => {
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
    view.stdin.write("\r");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(onSave).not.toHaveBeenCalled();
    view.stdin.write(" ");
    await vi.waitFor(() => expect(onToggle).toHaveBeenCalledWith(0));
    view.stdin.write(" ");
    await vi.waitFor(() => expect(onToggle).toHaveBeenCalledTimes(2));
    view.stdin.write("\r");
    await vi.waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    view.stdin.write("\u001b");
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });
});
