import { afterEach, describe, expect, it, vi } from "vitest";
import { ToolRegistry } from "./tools.js";
import type { ToolDefinition, ToolExecutionContext } from "./types.js";

const context: ToolExecutionContext = { signal: new AbortController().signal };
const slowTool: ToolDefinition = {
  name: "slow",
  description: "slow",
  inputSchema: { type: "object", properties: {} },
  execute: () => new Promise(() => undefined),
};

describe("tool timeout ceiling", () => {
  afterEach(() => vi.useRealTimers());

  it("clamps a model-selected timeout and explains the configured limit", async () => {
    vi.useFakeTimers();
    const registry = new ToolRegistry({ validateInput: true });
    registry.register(slowTool);
    const pending = registry.execute("slow", {}, context, {
      timeoutMs: 1_000,
      maxTimeoutMs: 25,
      timeoutSource: "chat.toolMaxTimeoutMs",
    });

    await vi.advanceTimersByTimeAsync(25);
    await expect(pending).resolves.toMatchObject({
      ok: false,
      error: "Tool slow timed out after 25 ms. Limit: chat.toolMaxTimeoutMs.",
      metadata: { timedOut: true, timeoutMs: 25, timeoutLimitSource: "chat.toolMaxTimeoutMs" },
    });
  });
});
