import { describe, expect, it } from "vitest";
import { historyForChatMemoryMode, resolveChatMemoryMode } from "./memory-mode.js";
import { parseBackgroundCommand } from "./background-tasks.js";

const agents = [
  { id: "researcher", name: "Researcher", instructions: "", scope: "read-only" as const },
  { id: "coder", name: "Coder", instructions: "", scope: "all" as const },
];
const history = [
  { role: "user" as const, content: "first request" },
  { role: "assistant" as const, content: "first answer" },
  { role: "user" as const, content: "latest request" },
];

describe("chat memory modes", () => {
  it("selects isolated, inherited, and bounded summary context", () => {
    expect(historyForChatMemoryMode(history, "isolate")).toEqual({ messages: [], sourceTurns: 0 });
    expect(historyForChatMemoryMode(history, "inherit")).toEqual({
      messages: history,
      sourceTurns: 2,
    });
    const summary = historyForChatMemoryMode(history, "summary");
    expect(summary.sourceTurns).toBe(2);
    expect(summary.messages).toHaveLength(1);
    expect(summary.messages[0]?.content).toContain("latest request");
    expect(summary.messages[0]?.content).toContain("reference only");
  });

  it("keeps carryHistory compatibility and exposes the slash-command option", () => {
    expect(resolveChatMemoryMode({ carryHistory: false })).toBe("isolate");
    expect(resolveChatMemoryMode({ carryHistory: true })).toBe("inherit");
    expect(parseBackgroundCommand("coder --memory summary inspect the fixture", agents)).toEqual({
      ok: true,
      agent: agents[1],
      task: "inspect the fixture",
      memory: "summary",
    });
    expect(parseBackgroundCommand("--memory=isolate inspect docs", agents)).toMatchObject({
      ok: true,
      task: "inspect docs",
      memory: "isolate",
    });
    expect(parseBackgroundCommand("--memory nope inspect docs", agents)).toEqual({
      ok: false,
      reason: "invalid_memory_mode",
    });
  });
});
