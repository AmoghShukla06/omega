// The society projection: frames validate field by field, the fold gives the society as the first N frames left it
// (members, their roles once a roster names them, bids, held tasks, messages), a new execution starts over, a frame
// folded twice counts once, and defineStudioEntry brands a society entry. Frames are hand-written (deterministic).
import { describe, expect, it } from "vitest";
import {
  defineStudioEntry, foldStudioSociety, isStudioEntryDefinition, StudioSocietyFoldModel, parseStudioSocietyFrame, STUDIO_SOCIETY_PROTOCOL, studioSocietyFrameOfFrame,
  type StudioSocietyFrame
} from "./index.js";

const P = STUDIO_SOCIETY_PROTOCOL;
const S = "run-1:society:1";
let frameNo = 0;
let seq = -1;
const reset = () => { frameNo = 0; seq = -1; };
const start = (): StudioSocietyFrame => ({ protocol: P, society: S, frame: ++frameNo, after: seq, type: "start", goal: "Pick a vendor",
  rootNodeId: "root", candidates: [{ id: "analyst", name: "Analyst" }, { id: "reviewer", name: "Reviewer" }] });
const event = (kind: string, nodeId: string, metadata: Record<string, unknown>): StudioSocietyFrame => {
  seq += 1;
  return { protocol: P, society: S, frame: ++frameNo, after: seq - 1, type: "event", runId: "tree-run", sequence: seq,
    timestamp: "2026-10-14T00:00:00.000Z", kind, nodeId, metadata: metadata as never };
};
const bid = (memberId: string, role: string, fitScore: number): StudioSocietyFrame => ({ protocol: P, society: S, frame: ++frameNo, after: seq,
  type: "bid", nodeId: "team-a", goal: "Research A", role, memberId, outcome: "bid", fitScore, rationale: `score=${fitScore}` });
const formed = (nodeId: string, members: Array<[string, string]>): StudioSocietyFrame => ({ protocol: P, society: S, frame: ++frameNo, after: seq,
  type: "formed", nodeId, members: members.map(([memberId, role]) => ({ memberId, role })) });

function frames(): StudioSocietyFrame[] {
  reset();
  return [
    start(),
    event("agent.society.expanded", "team-a", { parentId: "root", goal: "Research A", depthRemaining: 1 }),
    event("agent.task.delegated", "team-a", { fromId: "analyst", taskId: "task-1", depthRemaining: 1 }),
    bid("analyst", "researcher", 90), bid("reviewer", "researcher", 10), bid("reviewer", "critic", 85),
    event("agent.task.delegated", "team-a", { memberId: "analyst", subtaskId: "subtask-1", objective: "Collect the quote" }),
    event("agent.task.progress", "team-a", { memberId: "analyst", subtaskId: "subtask-1", text: "QUOTE A $12" }),
    event("agent.task.completed", "team-a", { memberId: "analyst", subtaskId: "subtask-1", ok: true, summary: "QUOTE A $12" }),
    formed("team-a", [["analyst", "researcher"], ["reviewer", "critic"]]),
    event("agent.negotiation.updated", "team-a", { kind: "verify", verifiedOk: true }),
    event("agent.society.contracted", "team-a", { collapsedSubSocietyId: "team-a" }),
    { protocol: P, society: S, frame: ++frameNo, after: seq, type: "end", succeeded: true, reason: "succeeded", events: seq + 1 }
  ];
}

describe("society frames (hand-written, deterministic)", () => {
  it("validate field by field, and only the omega.society custom frame carries one", () => {
    for (const frame of frames()) expect(parseStudioSocietyFrame(JSON.parse(JSON.stringify(frame)))).toEqual(frame);
    const [first] = frames();
    expect(studioSocietyFrameOfFrame({ mode: "custom", data: { name: "omega.society", data: first } })).toEqual(first);
    expect(studioSocietyFrameOfFrame({ mode: "custom", data: { name: "omega.tree", data: first } })).toBeUndefined();
    expect(studioSocietyFrameOfFrame({ mode: "updates", data: { name: "omega.society", data: first } })).toBeUndefined();
    const ev = frames()[1]!;
    expect(parseStudioSocietyFrame({ ...ev, sequence: -1 })).toBeUndefined();
    expect(parseStudioSocietyFrame({ ...ev, frame: 0 })).toBeUndefined();
    expect(parseStudioSocietyFrame({ ...ev, metadata: null, metadataLeftOut: 70_000 })).toMatchObject({ metadata: null, metadataLeftOut: 70_000 });
    expect(parseStudioSocietyFrame({ ...ev, metadataLeftOut: 5 })).toBeUndefined();
    expect(parseStudioSocietyFrame({ ...frames()[3]!, outcome: "abstained" })).toBeUndefined();
    expect(parseStudioSocietyFrame({ ...frames()[3]!, outcome: "abstained", fitScore: null })).toMatchObject({ outcome: "abstained" });
    expect(parseStudioSocietyFrame({ ...ev, type: "chart" })).toBeUndefined();
  });

  it("round-trips an agent.control event without changing the studio-society/1 frame", () => {
    const all = frames();
    const control: StudioSocietyFrame = {
      protocol: P, society: S, frame: all.length, after: 6, type: "event", runId: "tree-run", sequence: 7,
      timestamp: "2026-10-14T00:00:00.000Z", kind: "agent.control", nodeId: "team-a",
      metadata: { action: "steered", actor: "user:operator", taskId: "subtask-1", scope: "member", reason: "add evidence" },
    };
    expect(parseStudioSocietyFrame(JSON.parse(JSON.stringify(control)))).toEqual(control);
    expect(studioSocietyFrameOfFrame({ mode: "custom", data: { name: "omega.society", data: control } })).toEqual(control);
    const end = all.at(-1)!;
    const replayEnd = end.type === "end" ? { ...end, frame: all.length + 1, after: 7, events: 8 } : end;
    const replay = [...all.slice(0, -1), control, replayEnd];
    expect(foldStudioSociety(replay)).toMatchObject({ events: 8, lastSequence: 7, contiguous: true, ended: true });
  });

  it("fold the society as the first N frames left it: members, roles once formed, bids, held tasks and messages", () => {
    const all = frames();
    const early = foldStudioSociety(all.slice(0, 7));
    expect(early.nodes.map((node) => [node.nodeId, node.parentId, node.goal])).toEqual([["root", null, "Pick a vendor"], ["team-a", "root", "Research A"]]);
    const analystEarly = early.members.find((member) => member.memberId === "analyst")!;
    expect(analystEarly).toMatchObject({ name: "Analyst", role: null,
      holding: [{ nodeId: "team-a", subtaskId: "subtask-1", objective: "Collect the quote" }] });
    expect(analystEarly.bids.map((item) => [item.role, item.fitScore])).toEqual([["researcher", 90]]);
    expect(early.roles).toEqual([]);

    const done = foldStudioSociety(all);
    expect(done).toMatchObject({ society: S, rootNodeId: "root", frames: all.length, events: 7, lastSequence: 6, contiguous: true,
      ended: true, succeeded: true, roles: ["researcher", "critic"] });
    const analyst = done.members.find((member) => member.memberId === "analyst")!;
    expect(analyst).toMatchObject({ role: "researcher", holding: [], tasks: { given: 1, completed: 1, failed: 0 }, outputCharacters: 11 });
    expect(analyst.messages.map((message) => message.kind)).toEqual([
      "agent.task.delegated", "agent.task.delegated", "agent.task.progress", "agent.task.completed"
    ]);
    expect(done.nodes.find((node) => node.nodeId === "team-a")).toMatchObject({ status: "contracted", verified: true,
      members: [{ memberId: "analyst", role: "researcher" }, { memberId: "reviewer", role: "critic" }] });
  });

  it("count a frame folded twice once, notice a missing sequence, and start over on a new execution", () => {
    const all = frames();
    expect(foldStudioSociety([...all.slice(0, 5), ...all.slice(0, 5), ...all.slice(5)])).toEqual(foldStudioSociety(all));
    const gap = foldStudioSociety(all.filter((frame) => !(frame.type === "event" && frame.sequence === 2)));
    expect(gap.contiguous).toBe(false);
    const again = { ...all[0]!, society: "run-1:society:2", frame: 1 };
    const restarted = foldStudioSociety([...all, again]);
    expect(restarted).toMatchObject({ society: "run-1:society:2", frames: 1, events: 0, ended: false, roles: [] });
    expect(restarted.nodes.map((node) => node.nodeId)).toEqual(["root"]);
  });

  it("keep a bounded set of checkpoints that spans the whole log, and every position equal to the full fold", () => {
    reset();
    const log = [start()];
    for (let index = 0; index < 600; index += 1)
      log.push(event("agent.task.progress", "team-a", { memberId: `member-${index % 7}`, subtaskId: "subtask-1", text: `line ${index}` }));
    const model = new StudioSocietyFoldModel({ snapshotEvery: 10, maxSnapshots: 4 }).setItems(log);
    const snapshots = (model as unknown as { readonly snapshots: readonly { readonly position: number }[] }).snapshots;
    expect(snapshots.length).toBeLessThanOrEqual(4);
    // Thinned, not dropped from the front: the first checkpoint stays near the start of the log.
    expect(snapshots[0]!.position).toBeLessThanOrEqual(160);
    for (const position of [0, 1, 55, 160, 333, 599, 601]) expect(model.at(position)).toEqual(foldStudioSociety(log.slice(0, position)));
  });

  it("defineStudioEntry brands a society entry, and still refuses a kind it does not know", () => {
    const entry = defineStudioEntry({ kind: "society", run: async () => { throw new Error("not run here"); } });
    expect(isStudioEntryDefinition(entry, "society")).toBe(true);
    expect(isStudioEntryDefinition(entry, "tree")).toBe(false);
    expect(() => defineStudioEntry({ kind: "chart", run: async () => undefined } as never)).toThrow(/"tree" or "society"/);
  });
});
