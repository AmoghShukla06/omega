import { describe, expect, it } from "vitest";
import { CHAT_BACKGROUND_TASK_ORIGIN_PROTOCOL } from "./background-task-origin.js";
import { backgroundMergeEventNames, backgroundMergePathsOverlap, backgroundTaskSettlementEventNames } from "./background-task-events.js";
import type { ChatBackgroundTask } from "./background-tasks.js";

describe("background task settlement events", () => {
  it("emits a merge event with stable generic and task-specific names", () => {
    const task = { id: "bg-7" } as ChatBackgroundTask;
    expect(backgroundMergeEventNames(task)).toEqual([
      "background:merged",
      "background:bg-7:merged",
    ]);
  });

  it("matches changed paths at file and directory boundaries without prefix false positives", () => {
    expect(backgroundMergePathsOverlap("src/chat/live.ts", "src/chat/live.ts")).toBe(true);
    expect(backgroundMergePathsOverlap("src/chat/live.ts", "src/chat")).toBe(true);
    expect(backgroundMergePathsOverlap("src/chat", "src/chat/live.ts")).toBe(true);
    expect(backgroundMergePathsOverlap("src/chat/live.ts", "src/cha")).toBe(false);
  });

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
});
