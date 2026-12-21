import { describe, expect, it } from "vitest";
import type { ModelStreamEvent, ToolResult } from "@omega/core";
import {
  appendBackgroundLiveEvent,
  createBackgroundLiveState,
  formatBackgroundLiveEvent,
  formatBackgroundLiveHeader,
  formatBackgroundLiveSummary,
  recordBackgroundModelEvent,
  recordBackgroundToolResult,
} from "./background-live-follow.js";
import type { ChatBackgroundTask } from "./background-tasks.js";
import {
  createBackgroundLaneSlashCommands,
  type BackgroundLaneSlashContext,
} from "./background-lane-surface.js";

function task(): ChatBackgroundTask {
  return {
    id: "bg-1",
    target: "coder",
    task: "inspect the parser",
    status: "running",
    startedAt: "2026-12-21T00:00:00.000Z",
    carriedTurns: 0,
    promise: Promise.resolve(),
    worktree: {
      path: "/tmp/bg-1",
      branch: "omega/bg-1",
      baseRef: "main",
      createdAt: "2026-12-21T00:00:00.000Z",
    },
    live: createBackgroundLiveState("2026-12-21T00:00:00.000Z"),
  };
}

describe("background lane live follow", () => {
  it("captures streamed narration, tool calls, tool results, and bounded event cursors", () => {
    const lane = task();
    appendBackgroundLiveEvent(lane, "status", "lane started", "2026-12-21T00:00:01.000Z");
    recordBackgroundModelEvent(lane, {
      kind: "model.stream.delta",
      content: "Reading the parser",
    } satisfies ModelStreamEvent);
    recordBackgroundModelEvent(lane, {
      kind: "model.stream.tool_call",
      toolCall: { id: "call-1", name: "read_file", arguments: { path: "parser.ts" } },
    } satisfies ModelStreamEvent);
    recordBackgroundToolResult(lane, {
      id: "call-1",
      name: "read_file",
      ok: true,
      content: "source",
    } satisfies ToolResult);

    expect(lane.live?.events.map((event) => [event.kind, event.text])).toEqual([
      ["status", "lane started"],
      ["assistant", "Reading the parser"],
      ["tool_call", 'read_file({"path":"parser.ts"})'],
      ["tool_result", "read_file ok"],
    ]);
    expect(lane.live?.nextSequence).toBe(4);
    expect(formatBackgroundLiveEvent(lane.id, lane.live!.events[1]!, false)).toContain("assistant");
  });

  it("joins streamed token deltas into one event per line instead of one per chunk", () => {
    const lane = task();
    const pieces = [
      "Read",
      "ing ",
      "the ",
      "par",
      "ser.",
      "\nNext",
      " I will ",
      "check",
      " the tests",
    ];
    for (const content of pieces)
      recordBackgroundModelEvent(lane, {
        kind: "model.stream.delta",
        content,
      } satisfies ModelStreamEvent);
    recordBackgroundModelEvent(lane, {
      kind: "model.stream.reasoning",
      content: "thinking",
    } satisfies ModelStreamEvent);
    recordBackgroundModelEvent(lane, {
      kind: "model.stream.tool_call",
      toolCall: { id: "call-1", name: "read_file", arguments: { path: "parser.test.ts" } },
    } satisfies ModelStreamEvent);

    const events = lane.live!.events.map((event) => [event.kind, event.text]);
    expect(events.length).toBeLessThan(pieces.length);
    expect(events).toEqual([
      ["assistant", "Reading the parser."],
      ["assistant", "Next I will check the tests"],
      ["reasoning", "thinking"],
      ["tool_call", 'read_file({"path":"parser.test.ts"})'],
    ]);
  });

  it("prints branch, elapsed, token and cost context around a live transcript", () => {
    const lane = task();
    lane.live!.inputTokens = 12;
    lane.live!.outputTokens = 8;
    lane.live!.costPriced = true;
    lane.live!.costUsd = 0.0042;
    lane.status = "done";
    lane.completedAt = "2026-12-21T00:00:03.000Z";

    const header = formatBackgroundLiveHeader(lane, false);
    const summary = formatBackgroundLiveSummary(lane, false, Date.parse(lane.completedAt));
    expect(header).toContain("omega/bg-1");
    expect(header).toContain("live transcript");
    expect(summary).toContain("tokens 12 in / 8 out");
    expect(summary).toContain("cost $0.0042");
  });

  it("emits machine-readable start, event and end records", () => {
    const lane = task();
    const start = JSON.parse(formatBackgroundLiveHeader(lane, true)) as {
      follow: { type: string };
    };
    const event = JSON.parse(
      formatBackgroundLiveEvent(
        lane.id,
        { sequence: 0, at: lane.startedAt, kind: "status", text: "started" },
        true,
      ),
    ) as { follow: { event: { text: string } } };
    const end = JSON.parse(formatBackgroundLiveSummary(lane, true, Date.parse(lane.startedAt))) as {
      follow: { type: string };
    };
    expect(start.follow.type).toBe("start");
    expect(event.follow.event.text).toBe("started");
    expect(end.follow.type).toBe("end");
  });

  it("routes /task --follow to the live stream callback", async () => {
    const lane = task();
    const output: string[] = [];
    let followed: { id: string; json: boolean } | undefined;
    const commands = createBackgroundLaneSlashCommands<BackgroundLaneSlashContext>({
      io: {
        stdout: {
          write: (value: string) => {
            output.push(value);
            return true;
          },
        },
      },
      json: false,
      getBackgroundTasks: () => [lane],
      waitForRunningBackgroundTasks: async () => undefined,
      startBackgroundTask: async () => undefined,
      resumeBackgroundTask: async () => "",
      cancelBackgroundTask: async () => "",
      routeMergeTask: () => ({ id: "bg-1" }),
      followBackgroundTask: async (id, json) => {
        followed = { id, json };
      },
    });
    const command = commands.find((candidate) => candidate.name === "/task");
    expect(command).toBeDefined();
    await command!.run("/task bg-1 --follow --json", { pendingTurnInput: undefined });
    expect(followed).toEqual({ id: "bg-1", json: true });
    expect(output).toEqual([]);
  });
});
