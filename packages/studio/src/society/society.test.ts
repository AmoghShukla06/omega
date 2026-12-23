// The `society` entry kind in one process: the fixture's `society` entry (scripted bidding model, planner and workers,
// deterministic) through the real entry kind, runner, dev store and routes. Its frames reach the run's `custom`
// stream with core's sequences contiguous from 0, equal core's own journaled events, give the roster the bidding
// table predicts, and replay the same from the store after a restart.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Charter, RunSocietyTreeOptions, SocietyCandidate, SocietyTreeStreamEvent } from "@omega/core";
import {
  foldStudioSociety, StudioClient, studioSocietyFrameOfFrame,
  type StudioModeFrame, type StudioSocietyEntryDefinition, type StudioSocietyFrame, type StudioSocietyResult
} from "@omega/studio-protocol";
import { BIDS, CANDIDATES, MEMBER_CONTENT_SHAPES, society, STEP_MS } from "../../fixtures/studio-fixture/entries/society.js";
import type { StudioProject } from "../project/types.js";
import { startStudioServer, type StudioServerHandle } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { STUDIO_SOCIETY_STEP, societyEntryKind } from "./kind.js";
import { StudioSocietyWatch, type StudioSocietyPolicy } from "./watch.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const definition = society as StudioSocietyEntryDefinition;
/** How long a scripted worker takes in the tests that check what is sent, not when. The cancel tests keep STEP_MS. */
const QUICK_STEP_MS = 5;

/** The roster the bidding table predicts, worked out here: each role goes to its highest bid. */
function predictedRoster(): Array<{ memberId: string; role: string }> {
  return ["researcher", "implementer", "critic"].map((role) => {
    const bids = CANDIDATES.filter((candidate) => !BIDS.abstain.includes(`${role}::${candidate.id}`))
      .map((candidate) => ({ id: candidate.id, score: (BIDS.scores as Record<string, number>)[`${role}::${candidate.id}`] ?? BIDS.defaultScore }));
    return { memberId: bids.sort((a, b) => b.score - a.score)[0]!.id, role };
  });
}

/** Runs the fixture's society through a watch, collecting frames and core's own journaled events. */
async function watched(signal?: AbortSignal, stepMs = QUICK_STEP_MS) {
  const frames: StudioSocietyFrame[] = [];
  const journaled: SocietyTreeStreamEvent[] = [];
  const watch = new StudioSocietyWatch({ prefix: "unit", signal, emit: (frame) => frames.push(frame) });
  const runSociety = (charter: Charter, candidates: readonly SocietyCandidate[], policy?: StudioSocietyPolicy, options?: RunSocietyTreeOptions) =>
    watch.run(charter, candidates, policy, { ...options, journal: { append: (event) => journaled.push(event) } });
  const running = definition.run({ deadlineDays: 14, stepMs }, { runSociety, signal });
  return { frames, journaled, running };
}

function project(dir: string): StudioProject {
  const body = societyEntryKind.load(society, { module: { society }, where: "./entries/society.ts#society" });
  return {
    name: "w14-test", root: dir, source: "manifest", secretValues: [],
    entries: [{ id: "society", kind: "society", label: "Vendor choice", source: { module: "./entries/society.ts", export: "society" }, body }]
  };
}

async function serve(dir: string): Promise<{ server: StudioServerHandle; client: StudioClient; close(): Promise<void> }> {
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const server = await startStudioServer({ project: project(dir), devStore });
  let closed = false;
  const close = async () => { if (closed) return; closed = true; await server.close(); devStore.close(); };
  cleanups.push(close);
  return { server, client: new StudioClient({ baseUrl: server.url, token: server.token }), close };
}

async function societyFrames(client: StudioClient, runId: string): Promise<StudioSocietyFrame[]> {
  const frames: StudioSocietyFrame[] = [];
  await client.streamRunModes(runId, ["custom"], {
    lastEventId: "0",
    onFrame: (frame) => {
      if (frame.event !== "custom") return;
      const parsed = studioSocietyFrameOfFrame(JSON.parse(frame.data) as StudioModeFrame);
      if (parsed !== undefined) frames.push(parsed);
    }
  }).done;
  return frames;
}

const eventsOf = (frames: readonly StudioSocietyFrame[]) => frames.filter((frame) => frame.type === "event");

describe("society entries (scripted bidding model, planner and workers: deterministic)", () => {
  it("the watch sends core's journaled events as they are, with each bid and the roster the bidding table predicts", async () => {
    const { frames, journaled, running } = await watched();
    const result = await running;
    expect(result.rootResult.succeeded).toBe(true);
    const events = eventsOf(frames);
    expect(events.map((frame) => frame.sequence)).toEqual(journaled.map((_, index) => index));
    expect(events.map(({ runId, sequence, timestamp, kind, nodeId, metadata }) => ({ runId, sequence, timestamp, kind, nodeId,
      ...(metadata === null ? {} : { metadata }) }))).toEqual(journaled.map((event) => JSON.parse(JSON.stringify(event)) as Record<string, unknown>)
      .map(({ protocol: _protocol, ...rest }: Record<string, unknown>) => rest));
    expect(result.events.length).toBe(journaled.length);
    expect(frames.map((frame) => frame.frame)).toEqual(frames.map((_, index) => index + 1));
    expect(frames[0]).toMatchObject({ type: "start", rootNodeId: "vendor-choice", candidates: CANDIDATES.map(({ id, name }) => ({ id, name })) });
    expect(frames.at(-1)).toMatchObject({ type: "end", succeeded: true, events: journaled.length });
    const rosters = frames.filter((frame) => frame.type === "formed");
    expect(rosters.length).toBeGreaterThanOrEqual(4);
    for (const roster of rosters) expect(roster.members).toEqual(predictedRoster());
    // The root's first pick missed the deadline: a helper society grew, formed by bidding too.
    const grown = events.find((frame) => frame.kind === "agent.society.expanded" && frame.metadata?.trigger === "grow-on-struggle");
    expect(grown).toBeDefined();
    expect(rosters.map((roster) => roster.nodeId)).toContain(grown!.nodeId);
    const bids = frames.filter((frame) => frame.type === "bid");
    expect(bids.filter((frame) => frame.outcome === "abstained").map((frame) => [frame.role, frame.memberId])).toContainEqual(["critic", "dee"]);
    expect(bids.every((frame) => frame.nodeId !== null)).toBe(true);
    const fold = foldStudioSociety(frames);
    expect(fold).toMatchObject({ contiguous: true, ended: true, succeeded: true, roles: ["researcher", "implementer", "critic"] });
    expect(fold.members.find((member) => member.memberId === "dee")).toMatchObject({ role: null, tasks: { given: 0 } });
    expect(fold.members.find((member) => member.memberId === "cy")!.tasks.given).toBeGreaterThan(0);
    // Membership evolves during the run: nodes and rosters appear at several frames, not all at once.
    const sizes = frames.map((_, index) => foldStudioSociety(frames.slice(0, index + 1)).nodes.length);
    expect(new Set(sizes).size).toBeGreaterThanOrEqual(3);
  });

  it("fake-detector: the run's custom frames are contiguous from sequence 0, fold to the society, and replay the same after a restart", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-w14-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const first = await serve(dir);
    const run = await first.client.run({ entry: "society", input: { deadlineDays: 14, stepMs: QUICK_STEP_MS } });
    expect(run.status).toBe("succeeded");
    const output = (run.steps.find((step) => step.nodeId === STUDIO_SOCIETY_STEP)?.output as unknown as { content: StudioSocietyResult }).content;
    expect(output).toMatchObject({ protocol: "studio-society/1", succeeded: true, rootNodeId: "vendor-choice" });
    expect(output.mergedArtifact).toMatch(/RECOMMEND Acme/);
    const live = await societyFrames(first.client, run.id);
    expect(new Set(live.map((frame) => frame.society))).toEqual(new Set([output.society]));
    expect(eventsOf(live).map((frame) => frame.sequence)).toEqual(Array.from({ length: output.events }, (_, index) => index));
    expect(foldStudioSociety(live)).toMatchObject({ events: output.events, contiguous: true, ended: true, succeeded: true });
    await first.close();
    const second = await serve(dir);
    const replayed = await societyFrames(second.client, run.id);
    expect(replayed).toEqual(live);
  });

  it("members are handed core's member input, and the real watch still sends the journaled events and folds a succeeded society", async () => {
    MEMBER_CONTENT_SHAPES.clear();
    const { frames, journaled, running } = await watched();
    const result = await running;
    // The exact shape this base's core hands each member: a string. Core's content-part member input (W-C3b) is not in
    // this base (c2.5/c2.6 core); when it lands, this becomes ["parts"] and the test title names content parts again.
    expect([...MEMBER_CONTENT_SHAPES]).toEqual(["string"]);
    expect(result.rootResult.succeeded).toBe(true);
    const events = eventsOf(frames);
    expect(events.map((frame) => frame.sequence)).toEqual(journaled.map((_, index) => index));
    expect(frames.map((frame) => frame.frame)).toEqual(frames.map((_, index) => index + 1));
    expect(frames.at(-1)).toMatchObject({ type: "end", succeeded: true, events: journaled.length });
    expect(foldStudioSociety(frames)).toMatchObject({ contiguous: true, ended: true, succeeded: true });
  });

  it("a cancelled signal stops the society: no member task starts after it, and the last frame says it stopped", async () => {
    const controller = new AbortController();
    const { frames, running } = await watched(controller.signal, STEP_MS);
    setTimeout(() => controller.abort(new Error("cancelled by the test")), STEP_MS / 2);
    await expect(running).rejects.toThrow();
    const end = frames.at(-1)!;
    expect(end).toMatchObject({ type: "end", succeeded: false });
    expect(end.type === "end" && end.reason).toMatch(/^the society stopped: /);
    expect(eventsOf(frames).filter((frame) => frame.kind === "agent.task.completed")).toEqual([]);
  });

  it("a cancel ends a society run at once; nothing is logged for it afterwards", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-w14-cancel-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const { client } = await serve(dir);
    const started = await client.run({ entry: "society", input: { deadlineDays: 14 } }, { background: true });
    // During the teams' first member tasks (each takes STEP_MS), before any task completes.
    await new Promise((resolve) => setTimeout(resolve, STEP_MS / 2));
    expect((await client.cancel(started.id)).status).toBe("cancelled");
    const logged = await societyFrames(client, started.id);
    expect(eventsOf(logged).filter((frame) => frame.kind === "agent.task.completed")).toEqual([]);
    // The member task in flight returns after STEP_MS; the society then stops, and the run's log stays as it was.
    await new Promise((resolve) => setTimeout(resolve, STEP_MS * 3));
    expect(await societyFrames(client, started.id)).toEqual(logged);
    expect((await client.getRun(started.id)).status).toBe("cancelled");
  });

  it("the entry runs as input -> society -> result, and its graph and tool are declared", () => {
    const body = societyEntryKind.load(society, { module: { society }, where: "./entries/society.ts#society" });
    expect(body.workflow?.nodes.map((node) => [node.id, node.kind])).toEqual([["input", "input"], ["society", "tool"], ["result", "output"]]);
    expect(body.tools.map((item) => item.name)).toEqual(["omega_society"]);
    expect(societyEntryKind.matches({ kind: "society", run: async () => undefined })).toBe(false);
  });
});
