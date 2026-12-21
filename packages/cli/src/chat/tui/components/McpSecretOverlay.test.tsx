import { afterEach, describe, expect, it, vi } from "vitest";
import { McpSecretOverlay } from "./McpSecretOverlay.js";
import { defaultTuiTheme } from "../theme.js";
import { createTrackedInkRenderer } from "../ink-test-renderer.test-helper.js";

const { render, cleanup } = createTrackedInkRenderer();
afterEach(cleanup);

describe("McpSecretOverlay", () => {
  it("keeps every rendered row within narrow terminals", () => {
    for (const columns of [40, 20, 16]) {
      const frame = render(<McpSecretOverlay theme={defaultTuiTheme} columns={columns} envVarName="VERY_LONG_MCP_TOKEN_NAME" onSubmit={() => {}} />).lastFrame() ?? "";
      for (const line of frame.split("\n")) expect(line.length, line).toBeLessThanOrEqual(columns);
    }
  });

  it("a pasted secret is stored without the bracketed-paste markers", async () => {
    const onSubmit = vi.fn();
    const { stdin, lastFrame } = render(<McpSecretOverlay theme={defaultTuiTheme} envVarName="NOTION_TOKEN" onSubmit={onSubmit} />);
    stdin.write("\x1b[200~");
    stdin.write("secret_abc123\n");
    stdin.write("\x1b[201~");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("•"));
    expect(lastFrame() ?? "").not.toContain("secret_abc123");
    stdin.write("\r");
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledWith("secret_abc123"));
  });

  it("Esc and Ctrl-C both cancel", async () => {
    const onCancel = vi.fn();
    const first = render(<McpSecretOverlay theme={defaultTuiTheme} envVarName="X" onSubmit={vi.fn()} onCancel={onCancel} />);
    first.stdin.write("\x03");
    await vi.waitFor(() => expect(onCancel).toHaveBeenCalledTimes(1));
    first.unmount();
    const second = render(<McpSecretOverlay theme={defaultTuiTheme} envVarName="X" onSubmit={vi.fn()} onCancel={onCancel} />);
    second.stdin.write("\x1b");
    await vi.waitFor(() => expect(onCancel).toHaveBeenCalledTimes(2));
  });
});
