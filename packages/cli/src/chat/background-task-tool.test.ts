import { describe, expect, it } from "vitest";
import { createBackgroundTaskTool, type BackgroundTaskToolStartSpec } from "./background-task-tool.js";

describe("createBackgroundTaskTool", () => {
  it("is governed: agent-callable background lanes require approval before they start", () => {
    const tool = createBackgroundTaskTool(() => ({ ok: true, id: "bg-1" }));
    expect(tool.name).toBe("start_background_task");
    expect(tool.annotations).toMatchObject({
      readOnly: false,
      risk: "high",
      approval: { mode: "on-risk" },
    });
  });

  it("validates task input and delegates to the injected starter", async () => {
    const calls: BackgroundTaskToolStartSpec[] = [];
    const tool = createBackgroundTaskTool((spec) => {
      calls.push(spec);
      return {
        ok: true,
        id: "bg-7",
        agent: spec.agentId,
        task: spec.task,
        status: "running",
        scope: spec.agentId === "coder" ? "all" : "read-only",
        inspectCommand: "/task bg-7",
        mergeCommand: "/merge-task bg-7",
      };
    });

    const out = await tool.execute({ agent: "coder", task: "implement the parser fix" }, {} as never);
    expect(calls).toEqual([{ agentId: "coder", task: "implement the parser fix" }]);
    expect(out).toMatchObject({
      ok: true,
      id: "bg-7",
      agent: "coder",
      scope: "all",
      mergeCommand: "/merge-task bg-7",
    });
  });

  it("defaults to researcher and rejects an empty task", async () => {
    const calls: BackgroundTaskToolStartSpec[] = [];
    const tool = createBackgroundTaskTool((spec) => {
      calls.push(spec);
      return { ok: true, id: "bg-1", agent: spec.agentId, task: spec.task };
    });

    expect(await tool.execute({ task: "inspect docs" }, {} as never)).toMatchObject({ ok: true, agent: "researcher" });
    expect(calls).toEqual([{ agentId: "researcher", task: "inspect docs" }]);
    expect(await tool.execute({ task: "   " }, {} as never)).toMatchObject({ ok: false });
  });

  it("builds the agent enum from the live roster", () => {
    const tool = createBackgroundTaskTool(
      () => ({ ok: true, id: "bg-1" }),
      () => [
        { id: "researcher", name: "Researcher", instructions: "", scope: "read-only" },
        { id: "coder", name: "Coder", instructions: "", scope: "all" },
        { id: "reviewer", name: "Reviewer", instructions: "", scope: "read-only", source: "workspace" },
      ],
    );

    expect((tool.inputSchema as { properties: { agent: { enum: string[] } } }).properties.agent.enum)
      .toEqual(["researcher", "coder", "reviewer"]);
  });
});
