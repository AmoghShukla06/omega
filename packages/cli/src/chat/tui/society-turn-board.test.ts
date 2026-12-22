import { describe, expect, it } from "vitest";
import type { SocietyBoardEvent } from "@omega/studio-protocol";
import { elasticStreamEvents } from "../../society/elastic-stream-events.js";
import { SocietyTurnBoard } from "./society-turn-board.js";

function event(
  runId: string,
  sequence: number,
  kind: string,
  metadata: Record<string, string | boolean>,
): SocietyBoardEvent {
  return {
    protocol: "omega-society-tree-event/v0",
    runId,
    sequence,
    timestamp: new Date(1_000 + sequence).toISOString(),
    kind,
    nodeId: "root",
    metadata,
  };
}

describe("a turn's society board", () => {
  it("keeps every member of two runs whose events interleave and whose member ids are the same", () => {
    const board = new SocietyTurnBoard();
    for (const [sequence, kind, metadata] of [
      [0, "agent.task.delegated", { memberId: "researcher", objective: "Read" }],
      [
        1,
        "agent.task.delegated",
        { memberId: "critic", objective: "Check", taskId: "root:member-task:2" },
      ],
      [2, "agent.task.completed", { memberId: "researcher", ok: true, summary: "read" }],
    ] as const)
      for (const run of ["lane-a", "lane-b"])
        board.apply(event(run, sequence, kind, { ...metadata }));
    expect(
      [...board.model.members].map(([id, member]) => [
        id,
        member.nodeId,
        member.status,
        member.taskId,
      ]),
    ).toEqual([
      ["researcher", "root", "ok", null],
      ["researcher (run 2)", "root (run 2)", "ok", null],
      ["critic", "root", "running", "root:member-task:2"],
      ["critic (run 2)", "root (run 2)", "running", "root:member-task:2"],
    ]);
  });

  it("folds an elastic turn's events: each member's task, tools, failure and summary", () => {
    const board = new SocietyTurnBoard();
    const emit = elasticStreamEvents((streamed) => board.apply(streamed as SocietyBoardEvent));
    emit({ kind: "plan", nodeId: "root", title: "compare", at: 1_000 });
    emit({
      kind: "agent.start",
      nodeId: "root",
      agentId: "elastic-1-0",
      label: "member 1/2",
      task: "Read the first part",
      at: 1_000,
    });
    emit({
      kind: "agent.start",
      nodeId: "root",
      agentId: "elastic-1-1",
      label: "member 2/2",
      task: "Read the second part",
      at: 1_000,
    });
    emit({
      kind: "agent.tool",
      nodeId: "root",
      agentId: "elastic-1-0",
      toolName: "file_search",
      ok: false,
      at: 1_100,
    });
    emit({
      kind: "agent.end",
      nodeId: "root",
      agentId: "elastic-1-0",
      ok: true,
      summary: "the first part says so",
      at: 1_200,
    });
    emit({
      kind: "agent.end",
      nodeId: "root",
      agentId: "elastic-1-1",
      ok: false,
      summary: "member failed: offline",
      at: 1_300,
    });
    emit({ kind: "final", text: "done" });
    const members = [...board.model.members.values()];
    expect(members.map((member) => [member.role, member.task, member.status])).toEqual([
      ["member 1/2", "Read the first part", "ok"],
      ["member 2/2", "Read the second part", "failed"],
    ]);
    expect(members[0]!.lines.map((line) => line.text)).toEqual([
      "Read the first part",
      "file_search (failed)",
      "the first part says so",
    ]);
    expect(members[0]!.startedAt).toBe(new Date(1_000).toISOString());
  });
});
