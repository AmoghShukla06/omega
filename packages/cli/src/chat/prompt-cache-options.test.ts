import { readFile } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import { deriveStickyPromptCacheKey } from "@omega/core";

vi.mock("./omega-runtime.js", () => ({
  CHAT_ALPHA_PARITY_COST_OPTIONS: {
    contextOverflowRefillFraction: 0.5,
    cacheSafeOverflowTrim: true,
  },
}));

import { chatPromptCacheOptions } from "./prompt-cache-options.js";

describe("chat prompt-cache options", () => {
  it("wires the TUI through the shared cache policy at its controller.run boundary", async () => {
    const source = await readFile(new URL("./tui/live-controller.ts", import.meta.url), "utf8");
    expect(source).toContain("...chatPromptCacheOptions(currentSessionId()),");
  });

  it("wires line chat through the same policy at its runtime boundary", async () => {
    const source = await readFile(new URL("./../chat-command.ts", import.meta.url), "utf8");
    expect(source).toContain("...chatPromptCacheOptions(liveSessionId),");
  });

  it("uses one sticky, cache-safe policy for every surface sharing a session", () => {
    const sessionId = "resume-session-42";
    const options = chatPromptCacheOptions(sessionId);

    expect(options.promptCacheKey).toBe(deriveStickyPromptCacheKey(sessionId));
    expect(options.contextOverflowRefillFraction).toBe(0.5);
    expect(options.cacheSafeOverflowTrim).toBe(true);
  });

  it("derives a stable key for the same session after a resume", () => {
    expect(chatPromptCacheOptions("resume-session-42").promptCacheKey).toBe(
      chatPromptCacheOptions("resume-session-42").promptCacheKey,
    );
  });
});
