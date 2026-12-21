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

  it("stops a call that asked for no timeout once a ceiling alone is set", async () => {
    vi.useFakeTimers();
    const registry = new ToolRegistry({ toolMaxTimeoutMs: 25 });
    registry.register(slowTool);
    const fromRegistry = registry.execute("slow", {}, context);
    const fromCall = new ToolRegistry().register(slowTool).execute("slow", {}, context, {
      maxTimeoutMs: 25,
    });

    await vi.advanceTimersByTimeAsync(25);
    for (const pending of [fromRegistry, fromCall]) {
      expect(await Promise.race([pending, Promise.resolve("still running")])).toMatchObject({
        ok: false,
        metadata: { timedOut: true, timeoutMs: 25 },
      });
    }
  });
});
