import { describe, expect, it } from "vitest";
import { CHAT_BACKGROUND_TASK_ORIGIN_PROTOCOL } from "./background-task-origin.js";
import { backgroundTaskSettlementEventNames, backgroundTaskSettlementPrompt } from "./background-task-events.js";
import type { ChatBackgroundTask } from "./background-tasks.js";

describe("background task settlement events", () => {
  it("emits generic and task-tree-specific event names", () => {
    const task: ChatBackgroundTask = {
      id: "bg-7",
      target: "researcher",
      task: "inspect organism seams",
      status: "done",
      startedAt: "2026-06-30T00:00:00.000Z",
      carriedTurns: 1,
      promise: Promise.resolve(),
      origin: {
        protocol: CHAT_BACKGROUND_TASK_ORIGIN_PROTOCOL,
        source: "dispatch_task_tree",
        rootTask: "wire organism chat",
        planProtocol: "omega-chat-task-plan/v0",
        dispatchProtocol: "omega-chat-task-dispatch/v0",
        node: {
          id: "inspect",
          title: "Inspect",
          role: "researcher",
          lane: "researcher",
          dependsOn: [],
          successCriteria: ["seams found"],
          expectedEvidence: ["file references"],
        },
      },
    };

    expect(backgroundTaskSettlementEventNames(task, "done")).toEqual([
      "background:done",
      "background:bg-7:done",
      "task-tree:background:done",
      "task-tree:node:inspect:done",
    ]);
  });

  it("builds a compact parent-turn prompt from the settlement result", () => {
    const task: ChatBackgroundTask = {
      id: "bg-8",
      target: "researcher",
      task: "inspect",
      status: "done",
      startedAt: "2026-06-30T00:00:00.000Z",
      carriedTurns: 1,
      promise: Promise.resolve(),
      result: "Found the relevant seam.\nNext: update the caller.",
    };

    expect(backgroundTaskSettlementPrompt(task, "done")).toBe([
      "A background lane just settled. Review its result and continue the user's work if useful.",
      "Lane: bg-8",
      "Status: done",
      "Result summary: Found the relevant seam. Next: update the caller.",
    ].join("\n"));
  });
});
