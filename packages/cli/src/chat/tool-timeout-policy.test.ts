import { ToolRegistry } from "@omega/core";
import { describe, expect, it, vi } from "vitest";
import { resolveChatToolTimeoutPolicy } from "./tool-timeout-policy.js";

const config = {
  toolTimeoutMs: 12_000,
  toolMaxTimeoutMs: 20_000,
  toolTimeoutMsByTool: { web_fetch: 8_000 },
  toolMaxTimeoutMsByTool: { web_fetch: 9_000 },
  mcpTimeoutMs: 7_000,
  mcpTimeoutMsByServer: { docs: 4_000 },
  mcpMaxTimeoutMs: 6_000,
  mcpMaxTimeoutMsByServer: { docs: 5_000 },
};

describe("chat tool timeout policy", () => {
  it("lets flags override saved defaults while preserving per-tool and per-server settings", () => {
    expect(
      resolveChatToolTimeoutPolicy(
        ["--tool-timeout-ms", "5000", "--tool-max-timeout-ms", "9000", "--mcp-timeout-ms", "3000"],
        config,
        60_000,
      ),
    ).toEqual({
      toolTimeoutMs: 5_000,
      toolTimeoutMsByTool: { web_fetch: 8_000 },
      toolMaxTimeoutMs: 9_000,
      toolMaxTimeoutMsByTool: { web_fetch: 9_000 },
      mcpTimeoutMs: 3_000,
      mcpTimeoutMsByServer: { docs: 4_000 },
      mcpMaxTimeoutMs: 6_000,
      mcpMaxTimeoutMsByServer: { docs: 5_000 },
    });
  });

  it("sets no limit or ceiling when the operator configured none", () => {
    expect(resolveChatToolTimeoutPolicy([], {}, 60_000)).toEqual({});
  });

  it("lets a tool asking for two minutes run past one minute when nothing is configured", async () => {
    vi.useFakeTimers();
    try {
      const registry = new ToolRegistry(resolveChatToolTimeoutPolicy([], {}, 60_000));
      let finish: (() => void) | undefined;
      registry.register({
        name: "terminal_exec",
        description: "a long build",
        inputSchema: { type: "object", properties: {} },
        execute: () =>
          new Promise((resolve) => {
            finish = () => resolve({ exitCode: 0 });
          }),
      });
      const context = { signal: new AbortController().signal } as Parameters<
        ToolRegistry["execute"]
      >[2];
      const pending = registry.execute("terminal_exec", {}, context, { timeoutMs: 120_000 });
      await vi.advanceTimersByTimeAsync(61_000);
      finish?.();
      await expect(pending).resolves.toMatchObject({ ok: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a configured default from becoming a ceiling on longer tool requests", () => {
    expect(resolveChatToolTimeoutPolicy(["--tool-timeout-ms", "5000"], {}, 60_000)).toEqual({
      toolTimeoutMs: 5_000,
    });
  });

  it("turns off the normal policy for the exact unbounded release mode", () => {
    expect(resolveChatToolTimeoutPolicy(["--tool-timeout-ms", "1"], config, 0)).toEqual({});
  });
});
