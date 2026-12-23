import { afterEach, describe, expect, it, vi } from "vitest";
import { ProviderKeyOverlay } from "./ProviderKeyOverlay.js";
import { defaultTuiTheme } from "../theme.js";
import { createTrackedInkRenderer } from "../ink-test-renderer.test-helper.js";

const { render, cleanup } = createTrackedInkRenderer();
afterEach(cleanup);

describe("ProviderKeyOverlay", () => {
  it("keeps the key masked and strips bracketed-paste markers", async () => {
    const onSubmit = vi.fn();
    const { stdin, lastFrame } = render(
      <ProviderKeyOverlay theme={defaultTuiTheme} provider="my-provider" onSubmit={onSubmit} />,
    );
    stdin.write("\x1b[200~");
    stdin.write("sk-custom-secret\n");
    stdin.write("\x1b[201~");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("•"));
    expect(lastFrame() ?? "").not.toContain("sk-custom-secret");
    stdin.write("\r");
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledWith("sk-custom-secret"));
  });

  it("cancels with Ctrl-C", async () => {
    const onCancel = vi.fn();
    const { stdin } = render(
      <ProviderKeyOverlay
        theme={defaultTuiTheme}
        provider="my-provider"
        onSubmit={vi.fn()}
        onCancel={onCancel}
      />,
    );
    stdin.write("\x03");
    await vi.waitFor(() => expect(onCancel).toHaveBeenCalledTimes(1));
  });
});
