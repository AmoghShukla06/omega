/**
 * A turn that fails after its first model call pushed the context ledger past 90% does not start the automatic fold.
 * The crossing is not consumed: the next turn that completes folds as usual.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { HIGH_PRESSURE_PROMPT_TOKENS, buildFoldableHistory, runSettleCleanups, startPressureController } from "./settle-fixture.test-helper.js";

afterEach(runSettleCleanups);

describe("TUI automatic fold after a failed turn", () => {
  it("a failed turn at 90% starts no fold; the next completed turn folds", async () => {
    const { controller, provider, c } = await startPressureController(true);
    await buildFoldableHistory(controller, c);
    // The controller holds the provider's own methods, so the fixture's private reply step is replaced.
    const fixture = provider as unknown as { reply: () => Promise<unknown> };
    const reply = fixture.reply.bind(provider);
    let failing = true;
    let turnCalls = 0;
    fixture.reply = async () => {
      if (!failing) return reply();
      turnCalls += 1;
      if (turnCalls === 1) return { content: "", toolCalls: [{ id: "t1", name: "fixture_missing_tool", arguments: {} }],
        usage: { inputTokens: HIGH_PRESSURE_PROMPT_TOKENS, outputTokens: 5 } };
      throw new Error("500 Internal Server Error: fixture turn failure");
    };
    const before = c.status.length;
    const beforeMessages = c.messages.length;
    controller.submit("hi four");
    await vi.waitFor(() => expect(c.messages.slice(beforeMessages).some((m) => m.role === "system" && String(m.text).startsWith("Message failed."))).toBe(true), { timeout: 30_000 });
    await vi.waitFor(() => expect(c.status.slice(before).at(-1)?.busy).toBe(false), { timeout: 30_000 });
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(turnCalls).toBeGreaterThanOrEqual(2);
    expect(provider.compactRequests).toBe(0);

    failing = false;
    provider.promptTokens = HIGH_PRESSURE_PROMPT_TOKENS;
    controller.submit("hi five");
    await vi.waitFor(() => expect(provider.compactRequests).toBe(1), { timeout: 30_000 });
  }, 120_000);
});
