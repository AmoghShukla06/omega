import { describe, expect, it } from "vitest";
import { formatBackgroundUsage, parseBackgroundCommand } from "./background-tasks.js";
import type { ChatSubAgentDescriptor } from "./subagents.js";

const agents: readonly ChatSubAgentDescriptor[] = [
  { id: "researcher", name: "Researcher", instructions: "", scope: "read-only" },
  { id: "coder", name: "Coder", instructions: "", scope: "all" },
  { id: "reviewer", name: "Reviewer", instructions: "", scope: "read-only", source: "workspace" },
];

describe("background command parsing", () => {
  it("refuses an unknown @agent instead of silently assigning researcher", () => {
    expect(parseBackgroundCommand("@myagent inspect the docs", agents)).toEqual({
      ok: false,
      reason: "unknown_agent:myagent",
    });
    expect(parseBackgroundCommand("@reviewer inspect the docs", agents)).toMatchObject({
      ok: true,
      agent: { id: "reviewer" },
      task: "inspect the docs",
    });

    const message = formatBackgroundUsage(agents, false, "unknown_agent:myagent");
    expect(message).toContain('Unknown agent "myagent". Available: researcher, coder, reviewer.');
    expect(message).toContain("/background [researcher|coder|reviewer] <task>");
  });

  it("keeps the researcher default for a free-text task", () => {
    expect(parseBackgroundCommand("summarize README.md", agents)).toMatchObject({
      ok: true,
      agent: { id: "researcher" },
      task: "summarize README.md",
    });
  });
});
