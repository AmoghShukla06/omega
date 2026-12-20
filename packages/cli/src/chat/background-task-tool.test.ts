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

    const out = await tool.execute({ agent: "coder", task: "implement the parser fix", memory: "isolate" }, {} as never);
    expect(calls).toEqual([{ agentId: "coder", task: "implement the parser fix", memory: "isolate" }]);
    expect(out).toMatchObject({
      ok: true,
      id: "bg-7",
      agent: "coder",
      scope: "all",
      mergeCommand: "/merge-task bg-7",
    });
    expect((tool.inputSchema as { properties?: Record<string, { enum?: string[] }> }).properties?.memory?.enum)
      .toEqual(["isolate", "inherit", "summary"]);
  });

  it("defaults to researcher and rejects an empty task", async () => {
    const calls: BackgroundTaskToolStartSpec[] = [];
    const tool = createBackgroundTaskTool((spec) => {
      calls.push(spec);
      return { ok: true, id: "bg-1", agent: spec.agentId, task: spec.task };
    });

    expect(await tool.execute({ task: "inspect docs" }, {} as never)).toMatchObject({ ok: true, agent: "researcher" });
    expect(calls).toEqual([{ agentId: "researcher", task: "inspect docs" }]);
    expect(await tool.execute({ task: "inspect docs", memory: "bogus" }, {} as never)).toMatchObject({ ok: false });
    expect(await tool.execute({ task: "   " }, {} as never)).toMatchObject({ ok: false });
  });
});
