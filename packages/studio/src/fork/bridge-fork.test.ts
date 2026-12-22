// Deterministic Studio routes + real bridge mapping/client, with injected SSE (no Python/model).
// Wire shapes match adapters/langgraph.py run()/replay(): updates are {event:"graph_update"}, never node outputs;
// root checkpoint frames contain only checkpointId/next. bootstrap.py Handler.emit serializes these as SSE.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defineWorkflow, inputStep, outputStep, workflowEdge, type JsonObject } from "@omega/core";
import { BridgeClient, BridgeThreadStore, bridgeEntryKind, type BridgeDescribedEntry } from "@omega/studio-adapter-bridge";
import { STUDIO_SUBGRAPH_EVENT_KIND, StudioClient, StudioClientError, type StudioRunView } from "@omega/studio-protocol";
import { getRunBreakpoints, listInterrupts, resolveInterrupt, setRunBreakpoints } from "@omega/studio-protocol/client";
import type { StudioProjectEntry } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { StudioLiveBreakpoints } from "../breakpoints/live-breakpoints.js";
import { startStudioExecution, type StudioExecutionContext } from "../run-execution.js";
import * as threadAdmission from "../threads/thread-admission.js";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
type WireFrame = [string, object];
const wire = (frames: WireFrame[]) => frames.map(([kind, data]) => `event: ${kind}\ndata: ${JSON.stringify(data)}\n\n`).join("");
const sse = (...frames: WireFrame[]) => new Response(wire(frames), { headers: { "content-type": "text/event-stream" } });
const update = (node: string): WireFrame => ["update", { node, data: { event: "graph_update" } }];
const checkpointFrame = (checkpointId: string, next: string[]): WireFrame => ["checkpoint", { checkpointId, next }];

async function setup(options: { capable?: boolean; refusal?: "thread_busy" | "checkpoint_replay_unsupported";
  waiting?: boolean; staticBreakpoint?: "before" | "after"; threeCheckpoints?: boolean;
  holdReplay?: boolean; holdReplayAdmission?: boolean; stateEdit?: boolean; stateEditContinue?: boolean; forkProofTimeout?: boolean; endEditedStream?: boolean; metadata?: JsonObject;
  schemaless?: boolean; taskStatus?: boolean; bridgeGraphNodes?: readonly string[] } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "studio-bridge-fork-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const sent: Array<{ route: string; body: JsonObject }> = [];
  let proofTimeouts = options.forkProofTimeout === true ? 1 : 0;
  let releaseReplay = () => {};
  let releaseReplayAdmission = () => {};
  const replayAdmission = new Promise<void>((resolve) => { releaseReplayAdmission = resolve; });
  const described: BridgeDescribedEntry = {
    id: "graph", label: "Graph", framework: "langgraph", state: "native", streams: ["update"], interrupts: true, requiredEnv: [],
    ...(options.schemaless === true ? {} : { contextSchema: { type: "object", properties: { label: { type: "string" } }, required: ["label"] } }),
    ...(options.capable === false || options.staticBreakpoint !== undefined ? {} : { checkpointReplay: "idle-root-sdk-v1" as const }),
    ...(options.stateEdit === true ? { stateEdit: "native-update-only-v1" as const } : {}),
    ...(options.stateEditContinue === true ? { stateEditContinue: "idle-root-sdk-v1" as const } : {}),
    ...(options.taskStatus === true ? { taskStatus: "task-status-v1" as const, graph: {
      nodes: [{ id: "review", label: "Review" }], edges: [],
      groups: [{ id: "review", nodes: [{ id: "review:plan", label: "Plan" }], edges: [] }]
    } } : options.bridgeGraphNodes !== undefined ? { graph: {
      schema: "langgraph-root/1" as const,
      nodes: ["__start__", ...options.bridgeGraphNodes, "__end__"].map((id) => ({ id, label: id })),
      edges: [
        { source: "__start__", target: options.bridgeGraphNodes[0]!, conditional: false, label: null },
        { source: options.bridgeGraphNodes[0]!, target: "__end__", conditional: false, label: null }
      ]
    } } : {})
  };
  const transport = new BridgeClient({ port: 1, token: "fixture-only" }, async (url, init) => {
    const route = new URL(url).pathname;
    const body = JSON.parse(String(init.body)) as JsonObject;
    sent.push({ route, body });
    if (options.taskStatus === true) {
      const attempt = sent.length;
      const paused = attempt === 1;
      const tasks = [0, 1, 2].map(index => ({ ns: [], id: `attempt-${attempt}-task-${index}`, name: "review", step: 0, index }));
      return sse(checkpointFrame(attempt === 1 ? "native-first" : `native-${attempt}`, ["review"]),
        ...tasks.map((task): WireFrame => ["task", { ...task, phase: "start" }]),
        ...[...tasks].reverse().map((task): WireFrame => ["task", { ...task, phase: "result",
          status: paused && task.index === 1 ? "waiting" : "succeeded", wrote: !paused || task.index !== 1 }]),
        paused ? ["interrupt", { value: { question: "Continue?" } }] : ["final", { output: { done: true } }]);
    }
    if (route.endsWith("/replay")) {
      if (options.holdReplayAdmission) await replayAdmission;
      if (options.refusal !== undefined) return new Response(JSON.stringify({ error: options.refusal }), { status: 409 });
      const fromFinish = String(body.checkpointId).startsWith("native-branch-");
      const execution: WireFrame[] = [checkpointFrame(String(body.checkpointId), [fromFinish ? "finish" : "last"]),
        ...(fromFinish ? [] : [update("last"), checkpointFrame(`native-branch-${sent.length}`, ["finish"])]), update("finish"),
        checkpointFrame(`native-end-${sent.length}`, []), ["final", { output: { done: true } }]];
      // As in the shipped adapter, replay identities exist only when requested, not on every endpoint.
      const frames = body.checkpointIdentity === true ? execution : execution.filter(([kind]) => kind !== "checkpoint");
      if (options.holdReplay) {
        return new Response(new ReadableStream<Uint8Array>({ start(controller) {
          // HTTP 200 is accepted, but a slow SDK node has not produced a single execution frame/byte yet.
          releaseReplay = () => { controller.enqueue(new TextEncoder().encode(wire(frames))); controller.close(); };
          init.signal?.addEventListener("abort", () => controller.error(new DOMException("aborted", "AbortError")), { once: true });
        } }), { headers: { "content-type": "text/event-stream" } });
      }
      return sse(...frames);
    }
    // The adapter's answer to a fork with an edit whose pause proof ran out of time before anything was written (langgraph.py _PAUSE_PROOF_TIMEOUT_MESSAGE).
    if (options.endEditedStream && isEditCommand(body.resume)) return sse(checkpointFrame("edited-sdk-id", ["last"]));
    if (proofTimeouts > 0 && isEditCommand(body.resume)) {
      proofTimeouts -= 1;
      return sse(["error", { message: "The LangGraph pause could not be checked in time; nothing was changed, so the same request can be sent again", code: "pause_proof_timeout" }]);
    }
    const frames: WireFrame[] = (options.waiting || options.staticBreakpoint !== undefined) && sent.length === 1
      ? [update("first"), checkpointFrame("native-first", ["last"]), ["interrupt", { value: options.staticBreakpoint === undefined
        ? { question: "Continue?" } : { breakpoint: options.staticBreakpoint, node: "first" } }]]
      : body.resume !== null ? [update("last"), checkpointFrame("native-resumed", []), ["final", { output: { done: true } }]]
        : [update("first"), checkpointFrame("native-first", [options.threeCheckpoints ? "middle" : "last"]),
          ...(options.threeCheckpoints ? [update("middle"), checkpointFrame("native-middle", ["last"])] : []),
          update("last"), checkpointFrame("native-last", []), ["final", { output: { done: true } }]];
    return sse(...(body.checkpointIdentity === true ? frames : frames.filter(([kind]) => kind !== "checkpoint")));
  });
  const body = bridgeEntryKind.load({ omegaBridgeEntry: true, entry: described, client: transport,
    threads: new BridgeThreadStore(path.join(root, "bridge"), "graph"), hidden: [], lastLine: () => "" });
  const workflow = defineWorkflow({ id: "omega", name: "Omega", steps: [inputStep("input"), outputStep("output")],
    edges: [workflowEdge("input", "output")] }).workflow;
  const entries: StudioProjectEntry[] = [
    { id: "graph", kind: "bridge", label: "Graph", framework: "langgraph", state: "native",
      ...(described.contextSchema === undefined ? {} : { presetDeclarations: { contextSchema: described.contextSchema } }),
      source: { module: "bridge", export: null }, body },
    { id: "omega", kind: "workflow", label: "Omega", source: { module: "omega", export: "workflow" },
      body: { workflow, agents: [], tools: [], fixture: { workflow } } }
  ];
  const devStore = await StudioDevStore.open({ location: path.join(root, "studio.sqlite") });
  cleanups.push(() => devStore.close());
  const server = await startStudioServer({ project: { name: "bridge-fork-fixture", root, source: "manifest", secretValues: [], entries }, devStore });
  cleanups.push(() => server.close());
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const thread = await client.createThread({ entryId: "graph" });
  const parent = await client.runOnThread(thread.id, { input: { note: "start" }, ...(options.metadata === undefined ? {} : { metadata: options.metadata }) });
  const checkpoint = parent.checkpoints.find((item) => item.phase === "after_superstep") ?? parent.checkpoints.at(-1)!;
  return { client, sent, thread, parent, checkpoint, devStore, server, body, releaseReplayAdmission,
    releaseReplay: () => releaseReplay() };
}

const isEditCommand = (resume: unknown) => typeof resume === "object" && resume !== null && "__omega_command__" in resume;

async function refusal(promise: Promise<unknown>) {
  try { await promise; } catch (error) { if (error instanceof StudioClientError) return error; throw error; }
  throw new Error("expected a refusal");
}

async function recordBeforeCapability(h: Awaited<ReturnType<typeof setup>>) {
  const record = (await h.devStore.runs.get(h.parent.id))!;
  const metadata = { ...record.workflow.metadata };
  delete metadata.bridgeCheckpointReplay;
  const legacy = { ...record, workflow: { ...record.workflow, metadata } };
  await h.devStore.runs.save(legacy);
  const indexed = h.devStore.index.get(record.id)!;
  h.devStore.index.start({ ...indexed, executionId: indexed.executionId ?? record.run.id, workflow: legacy.workflow }, indexed.owner);
  return legacy;
}

// Restore the index snapshot as if Studio were loading this run after a restart. The core record stays waiting.
function seedContinuationIndex(h: Awaited<ReturnType<typeof setup>>, status: "waiting" | "interrupted", breakpoints?: { after: string[] }) {
  const entry = h.devStore.index.get(h.parent.id)!;
  h.devStore.index.start({ ...entry, executionId: entry.executionId!, status, ...(breakpoints === undefined ? {} : { breakpoints }) }, undefined);
}

// An interrupted bridged run whose question was answered: the answering attempt mapped an after_superstep checkpoint
// past the waiting one, then its worker died before the attempt settled. Continue carries such a run on.
function seedAnsweredInterruption(h: Awaited<ReturnType<typeof setup>>, breakpoints: { after: string[] }) {
  const entry = h.devStore.index.get(h.parent.id)!;
  const waiting = entry.checkpoints.at(-1)!;
  expect(waiting.phase).toBe("waiting");
  const answered = { ...waiting, id: `${waiting.id}-answered`, phase: "after_superstep" as const, superstep: waiting.superstep + 1,
    completedNodeIds: ["agent"], nextNodeIds: [] };
  h.devStore.index.start({ ...entry, executionId: entry.executionId!, status: "interrupted", checkpoints: [...entry.checkpoints, answered],
    breakpoints }, undefined);
  expect(h.devStore.index.get(h.parent.id)!.lastCheckpointId).toBe(answered.id);
}

describe("bridge checkpoint forks over /studio/v1", () => {
  it("R23F-REPLAY-NATIVE-ID: rerun uses replay with the native id, a new run and the same thread", async () => {
    const { client, sent, thread, parent, checkpoint } = await setup();
    expect(checkpoint.id).not.toBe("native-first");
    const before = JSON.stringify(await client.getRun(parent.id));
    const preview = await client.previewFork(parent.id, { checkpointId: checkpoint.id });
    expect(preview.plan.kind).toBe("replay");
    expect(sent).toHaveLength(1); // preview must never talk to the child
    const fork = await client.fork(parent.id, { checkpointId: checkpoint.id });
    expect(fork.run.status).toBe("succeeded");
    expect(fork.run.id).not.toBe(parent.id);
    expect(fork.run.threadId).toBe(thread.id);
    expect(fork.run.lineage).toMatchObject({ relation: "replay", parentRunId: parent.id, parentCheckpointId: checkpoint.id });
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({ route: `/omega-bridge/v1/threads/${thread.id}/replay`,
      body: { entryId: "graph", checkpointId: "native-first", checkpointIdentity: true } });
    expect(sent[1]!.body.runId).not.toBe(sent[0]!.body.runId);
    expect(JSON.stringify(await client.getRun(parent.id))).toBe(before);
    expect((await client.getThread(thread.id)).runCount).toBe(2);
    expect(checkpoint.state).not.toHaveProperty("nodes"); // diagnostic markers are not native output snapshots
  });

  it("B118 resume and fork keep Send namespaces in nested events and saved rows with new ids", async () => {
    const { client, devStore, parent, checkpoint, sent, thread } = await setup({ taskStatus: true });
    expect(parent.status).toBe("waiting");
    const firstLog = devStore.events.list(parent.id);
    const { interrupts } = await listInterrupts(client, { runId: parent.id });
    expect(interrupts).toHaveLength(1);
    const { run: resumed } = await resolveInterrupt(client, interrupts[0]!.id, { decision: "answer", answer: "yes" });
    expect(resumed.status).toBe("succeeded");
    const resumeLog = devStore.events.list(parent.id, firstLog.at(-1)!.seq);
    const fork = await client.fork(parent.id, { checkpointId: checkpoint.id });
    expect(fork.run.status).toBe("succeeded");
    expect(fork.run.id).not.toBe(parent.id);
    expect(sent.map(({ route }) => route)).toEqual(["/omega-bridge/v1/runs", "/omega-bridge/v1/runs", `/omega-bridge/v1/threads/${thread.id}/replay`]);
    expect(sent[1]!.body.resume).toBe("yes");
    expect(sent[2]!.body.checkpointId).toBe("native-first");
    expect(sent.every(({ body }) => body.taskStatus === true)).toBe(true);

    const ns = [["review[0]"], ["review[1]"], ["review[2]"]];
    const startRows = (log: ReturnType<typeof devStore.events.list>) => log.filter(({ event }) => event.kind === STUDIO_SUBGRAPH_EVENT_KIND)
      .map(({ event }) => event.metadata as { ns: string[]; event: { kind: string; workflowRunId: string }; langgraph: { taskId: string } })
      .filter(row => row.event.kind === "workflow.started");
    const savedRows = (run: StudioRunView) => (run.checkpoints.at(-1)!.state.bridge as {
      subgraphStatus: { runs: Array<{ ns: string[]; runId: string }> }
    }).subgraphStatus.runs;
    const starts = [firstLog, resumeLog, devStore.events.list(fork.run.id)].map(startRows);
    for (const [index, run] of [parent, resumed, fork.run].entries()) {
      const rows = starts[index]!;
      expect(rows.map(row => row.ns)).toEqual(ns);
      expect(rows.map(row => row.langgraph.taskId)).toEqual([0, 1, 2].map(i => `attempt-${index + 1}-task-${i}`));
      expect(savedRows(run).map(row => row.ns)).toEqual(ns);
      expect(savedRows(run).map(row => row.runId)).toEqual(rows.map(row => row.event.workflowRunId));
    }
    expect(new Set(starts.flatMap(rows => rows.map(row => row.event.workflowRunId))).size).toBe(9);
  });

  it("R23F-EDIT-REFUSED: subfield edits are 409 in preview, sync and async without a child request or run", async () => {
    const { client, sent, thread, parent, checkpoint } = await setup();
    const request = { checkpointId: checkpoint.id, patch: [{ nodeId: "first", op: "replace" as const, path: "/note", value: "edited" }] };
    for (const attempt of [() => client.previewFork(parent.id, request), () => client.fork(parent.id, request),
      () => client.fork(parent.id, request, { background: true })]) {
      const error = await refusal(attempt());
      expect([error.status, error.code]).toEqual([409, "checkpoint_not_forkable"]);
      expect(error.message).toContain("A bridge graph's nodes are its own Python code; edit state instead");
    }
    expect(sent).toHaveLength(1);
    expect((await client.getThread(thread.id)).runCount).toBe(1);
  });

  it("R23F-EDIT-WHOLE-STATE-REFUSED: even whole-output edits are refused; empty patches still replay", async () => {
    const { client, sent, thread, parent, checkpoint } = await setup();
    const error = await refusal(client.fork(parent.id, { checkpointId: checkpoint.id,
      patch: [{ nodeId: "agent", op: "replace", path: "", value: { note: "state-edit" } }] }));
    expect([error.status, error.code]).toEqual([409, "checkpoint_not_forkable"]);
    expect(sent).toHaveLength(1);
    expect((await client.getThread(thread.id)).runCount).toBe(1);
    const replay = await client.fork(parent.id, { checkpointId: checkpoint.id, patch: [] });
    expect(replay.plan.kind).toBe("replay");
    expect(sent[1]!.route).toMatch(/\/replay$/);
    expect(sent[1]!.body).not.toHaveProperty("resume");
  });

  it("refuses fork envelopes with native bridge edits but replays an empty envelope", async () => {
    const { client, sent, parent, checkpoint } = await setup();
    const checkpointId = checkpoint.id;
    for (const [patch, reason] of [[{ state: [{ channel: "count", update: 1 }] }, "This bridge process is older and cannot apply state edits; upgrade the omega_bridge package"],
      [{ nodes: [{ nodeId: "first", op: "replace" as const, path: "", value: 1 }] }, "A bridge graph's nodes are its own Python code; edit state instead"]] as const) {
      const error = await refusal(client.previewFork(parent.id, { checkpointId, patch }));
      expect([error.status, error.code]).toEqual([409, "checkpoint_not_forkable"]);
      expect(error.message).toBe(reason);
    }
    expect((await client.previewFork(parent.id, { checkpointId, patch: { nodes: [], state: [] } })).plan.kind).toBe("replay");
    expect(sent).toHaveLength(1);
  });

  it("R8544-STATE-EDIT-FORK: a state-edited fork updates at the native checkpoint id and continues in one runs request", async () => {
    const { client, sent, thread, parent, checkpoint } = await setup({ stateEditContinue: true });
    const request = { checkpointId: checkpoint.id, patch: { state: [{ channel: "messages", update: [{ id: "m1", content: "edited" }] }] }, asNode: "first" };
    const preview = await client.previewFork(parent.id, request);
    expect(preview.plan.editedNodeIds).toEqual(["first"]);
    expect(sent).toHaveLength(1);
    const fork = await client.fork(parent.id, request);
    expect(fork.run.status).toBe("succeeded");
    expect(fork.run.threadId).toBe(thread.id);
    expect(fork.run.lineage).toMatchObject({ parentRunId: parent.id, parentCheckpointId: checkpoint.id });
    expect(sent).toHaveLength(2);
    expect(sent[1]!.route).toBe("/omega-bridge/v1/runs");
    expect(sent[1]!.body).toMatchObject({ entryId: "graph", threadId: thread.id, checkpointIdentity: true,
      resume: { __omega_command__: { update: { messages: [{ id: "m1", content: "edited" }] }, checkpoint_id: "native-first", as_node: "first", continue: true } } });
    expect(sent.map((call) => call.route.split("/").at(-1))).not.toContain("replay");
    expect((await client.getThread(thread.id)).runCount).toBe(2);
  });

  it("FORK-EDIT-PROOF-TIMEOUT: a fork with an edit whose pause proof ran out of time answers 409 in fork wording, starts no run, and the same fork sent again is admitted", async () => {
    const { client, sent, thread, parent, checkpoint } = await setup({ stateEditContinue: true, forkProofTimeout: true });
    const request = { checkpointId: checkpoint.id, patch: { state: [{ channel: "count", update: 2 }] } };
    const error = await refusal(client.fork(parent.id, request));
    expect(error.status).toBe(409);
    expect(error.code).toBe("thread_busy");
    expect(error.message).toContain("the fork was not started");
    expect(error.message).not.toContain("waiting run");
    expect(error.message).not.toContain("same resume");
    expect((await client.getThread(thread.id)).runCount, "the refused fork is not a run").toBe(1);
    const dispatched = sent.length;
    const fork = await client.fork(parent.id, request);
    expect(sent.length, "the same fork is sent to the bridge again").toBe(dispatched + 1);
    expect(fork.run.status).toBe("succeeded");
    expect((await client.getThread(thread.id)).runCount).toBe(2);
  });

  it("C123 reports an edited stream ending without a final frame and never resubmits the edit", async () => {
    const { client, sent, parent, checkpoint } = await setup({ stateEditContinue: true, endEditedStream: true });
    const before = sent.length;
    const fork = await client.fork(parent.id, { checkpointId: checkpoint.id, patch: { state: [{ channel: "count", update: 2 }] } });
    expect(fork.run.status).toBe("failed");
    expect(JSON.stringify(fork.run)).toContain("without a final frame");
    expect(sent.slice(before)).toEqual([expect.objectContaining({ route: "/omega-bridge/v1/runs", body: expect.objectContaining({
      resume: { __omega_command__: { update: { count: 2 }, checkpoint_id: "native-first", continue: true } }
    }) })]);
  });

  it("R8544-STATE-EDIT-FORK-INFER: without asNode the request carries no as_node; a channel edited twice is a 422", async () => {
    const { client, sent, parent, checkpoint } = await setup({ stateEditContinue: true });
    await client.fork(parent.id, { checkpointId: checkpoint.id, patch: { state: [{ channel: "count", update: 2 }] } });
    expect((sent[1]!.body.resume as { __omega_command__: object }).__omega_command__).not.toHaveProperty("as_node");
    const error = await refusal(client.fork(parent.id, { checkpointId: checkpoint.id,
      patch: { state: [{ channel: "count", update: 1 }, { channel: "count", update: 2 }] } }));
    expect(error.status).toBe(422);
    expect(sent).toHaveLength(2);
  });

  it("R23F-REPLAY-CONTEXT: validated parent runtime context reaches the replay wire", async () => {
    const metadata = { context: { label: "A" } };
    const { client, sent, parent, checkpoint } = await setup({ metadata });
    await client.fork(parent.id, { checkpointId: checkpoint.id });
    expect(sent[0]!.body).toMatchObject(metadata);
    expect(sent[1]!.body).toMatchObject(metadata);
    expect(sent[1]!.body).not.toHaveProperty("input");
    expect(sent[1]!.body).not.toHaveProperty("threadId");
  });

  it("context-passthrough RUN-RECORD-PARITY: a schema-free entry's context is kept in the run record and re-sent on fork and resume", async () => {
    const metadata = { context: { api_token: "ctx-planted-0c4e", nested: [1, null] }, configurable: { user_id: "u" } };
    const forked = await setup({ metadata, schemaless: true });
    expect((await forked.devStore.runs.get(forked.parent.id))!.input.metadata).toMatchObject(metadata);
    await forked.client.fork(forked.parent.id, { checkpointId: forked.checkpoint.id });
    expect(forked.sent.map(({ route }) => route)).toEqual(["/omega-bridge/v1/runs", "/omega-bridge/v1/threads/" + forked.sent[1]!.route.split("/")[4] + "/replay"]);
    for (const { body } of forked.sent) expect(body).toMatchObject(metadata);
    const waiting = await setup({ metadata, schemaless: true, waiting: true, capable: false });
    expect(waiting.parent.status).toBe("waiting");
    const resumed = await waiting.client.resume(waiting.parent.id, { checkpointId: waiting.parent.checkpoints.at(-1)!.id, input: { note: "start" } });
    expect(resumed).toMatchObject({ id: waiting.parent.id, status: "succeeded" });
    expect(waiting.sent).toHaveLength(2);
    for (const { body } of waiting.sent) expect(body).toMatchObject(metadata);
  });

  it("R23F-REPLAY-CHECKPOINTS: new native branch checkpoints are mapped, listed and selectable again", async () => {
    const { client, sent, thread, parent, checkpoint } = await setup();
    const fork = await client.fork(parent.id, { checkpointId: checkpoint.id });
    const branch = fork.run.checkpoints.find((item) =>
      (item.state.bridge as JsonObject | undefined)?.sdkCheckpoint !== undefined &&
      ((item.state.bridge as JsonObject).sdkCheckpoint as JsonObject).checkpointId === "native-branch-2");
    expect(branch).toBeDefined();
    expect(branch!.nextNodeIds).toEqual(["finish"]);
    expect(branch!.id).not.toBe("native-branch-2");
    expect((branch!.state.bridge as JsonObject).sdkCheckpoint).toEqual({ threadId: thread.id, checkpointNs: "", checkpointId: "native-branch-2" });
    expect((await client.getRun(fork.run.id)).checkpoints.map((item) => item.id)).toContain(branch!.id);
    const preview = await client.previewFork(fork.run.id, { checkpointId: branch!.id });
    expect(preview.plan.frontier).toEqual(["finish"]);
    await client.fork(fork.run.id, { checkpointId: branch!.id });
    expect(sent[2]!.body.checkpointId).toBe("native-branch-2");
  });

  it("R23F-REPLAY-DISPLAYED-STEP: the third native checkpoint is step 3 in preview, receipt and durable lineage", async () => {
    const h = await setup({ threeCheckpoints: true });
    // Same sequence as Studio's stepCheckpoints: omit only the final copy, not checkpoints sharing a superstep.
    const displayed = h.parent.checkpoints.filter((item) => item.phase !== "finished");
    expect(displayed).toHaveLength(3);
    expect(displayed.map((item) => item.superstep)).toEqual([0, 0, 0]);
    const at = displayed[2]!;
    const request = { checkpointId: at.id };
    expect((await h.client.previewFork(h.parent.id, request)).plan.step).toBe(3);
    const fork = await h.client.fork(h.parent.id, request);
    expect(fork.plan.step).toBe(3);
    expect(fork.run.lineage).toMatchObject({ parentCheckpointId: at.id, parentStep: 3 });
    expect((await h.client.getRun(fork.run.id)).lineage).toMatchObject({ parentCheckpointId: at.id, parentStep: 3 });
    expect(h.sent[1]!.body.checkpointId).toBe("native-last");
    // Display position must not be used as the execution envelope's resume origin.
    expect(fork.run.steps.map((item) => item.superstep)).toEqual([at.superstep + 1]);
    const receipts = await h.client.send<{ receipts: Array<{ runId: string; summary: string; detail: { step: number } }> }>(
      "GET", "/studio/v1/receipts");
    expect(receipts.receipts.find((item) => item.runId === fork.run.id)).toMatchObject({
      summary: "Replayed from step 3", detail: { step: 3 }
    });
  });

  it("R23F-ASYNC-HEADERS: HTTP 200 admission yields a 202 run id before the first execution byte", async () => {
    const h = await setup({ holdReplay: true });
    let response: Response | undefined;
    const pending = fetch(`${h.server.url}/studio/v1/runs/${h.parent.id}/fork`, { method: "POST",
      headers: { authorization: `Bearer ${h.server.token}`, "content-type": "application/json", prefer: "respond-async" },
      body: JSON.stringify({ checkpointId: h.checkpoint.id }) }).then((value) => { response = value; return value; });
    let runId: string | undefined;
    try {
      await vi.waitFor(() => expect(response, "accepted headers must not wait for a node frame").toBeDefined(), { timeout: 2000 });
      expect(response!.status).toBe(202);
      const accepted = await response!.json() as { run: StudioRunView };
      runId = accepted.run.id;
      expect(accepted.run.status).toBe("running");
      expect(runId).not.toBe(h.parent.id);
      expect((await h.client.getRun(runId)).status).toBe("running");
      expect(h.devStore.events.list(runId).some((item) => item.event.kind === "workflow.started")).toBe(true);
    } finally {
      h.releaseReplay();
      await pending;
      if (runId !== undefined) await h.client.join(runId);
    }
  });

  it("R23F-REPLAY-DELETE-ADMISSION: DELETE cannot remove the thread while native replay admission is pending", async () => {
    const h = await setup({ holdReplayAdmission: true, holdReplay: true });
    const admission = vi.spyOn(threadAdmission, "admitOnThread");
    const pending = h.client.fork(h.parent.id, { checkpointId: h.checkpoint.id }, { background: true });
    void pending.catch(() => undefined);
    let deletion: Promise<Response> | undefined;
    try {
      await vi.waitFor(() => expect(h.sent).toHaveLength(2));
      // Preview stays read-only, even while an execution holds this thread's admission.
      expect((await h.client.previewFork(h.parent.id, { checkpointId: h.checkpoint.id })).plan.kind).toBe("replay");
      deletion = fetch(`${h.server.url}/studio/v1/threads/${h.thread.id}`, { method: "DELETE",
        headers: { authorization: `Bearer ${h.server.token}` } });
      // Both fork and DELETE must have reached admission before the child is allowed to answer.
      await vi.waitFor(() => expect(admission).toHaveBeenCalledTimes(2));
      expect(threadAdmission.threadsBeingAdmitted(h.devStore)).toBe(1);
      expect(h.devStore.threads.get(h.thread.id)).toBeDefined();
      h.releaseReplayAdmission();
      const fork = await pending;
      expect(fork.run.status).toBe("running");
      const removed = await deletion;
      expect(removed.status).toBe(409);
      expect(await removed.json()).toMatchObject({ error: { code: "thread_busy" } });
      expect(threadAdmission.threadsBeingAdmitted(h.devStore)).toBe(0); // DELETE answered before replay completion: linkage released admission.
      expect((await h.client.getThread(h.thread.id)).runCount).toBe(2);
      // A second fork sees the now-linked busy run before dispatching to the child.
      const busy = await refusal(h.client.fork(h.parent.id, { checkpointId: h.checkpoint.id }));
      expect([busy.status, busy.code]).toEqual([409, "thread_busy"]);
      expect(h.sent).toHaveLength(2);
    } finally {
      admission.mockRestore();
      h.releaseReplayAdmission();
      await pending.then(async (fork) => { h.releaseReplay(); await h.client.join(fork.run.id); }, () => undefined);
      await deletion;
    }
  });

  it.each(["after", "before"] as const)("waiting bridge: refuse %s agent without replacing the cleared set or blocking resume", async (side) => {
    const { client, sent, parent } = await setup({ waiting: true, capable: false });
    expect(parent.status).toBe("waiting");
    const cleared = await setRunBreakpoints(client, parent.id, { after: [] });
    expect(cleared.breakpoints).toEqual({ before: [], after: [] });
    await expect(setRunBreakpoints(client, parent.id, { [side]: ["agent"] })).rejects.toMatchObject({
      status: 422, code: "breakpoint_unknown_node", details: { reason: "breakpoint_unknown_node", nodeId: "agent" }
    });
    expect((await getRunBreakpoints(client, parent.id)).breakpoints).toEqual(cleared.breakpoints);
    // Resume without a corrective PUT. Studio preserves the run input; check what the adapter actually received.
    const input = { note: "start" };
    const resumed = await client.resume(parent.id, { checkpointId: parent.checkpoints.at(-1)!.id, input });
    expect(resumed).toMatchObject({ id: parent.id, status: "succeeded" });
    expect(sent.map(({ route, body }) => [route, body.resume])).toEqual([
      ["/omega-bridge/v1/runs", null], ["/omega-bridge/v1/runs", input]
    ]);
  });

  it("interrupted bridge: Continue rejects an explicit after-agent breakpoint before claim or attachment", async () => {
    const h = await setup({ waiting: true, capable: false });
    const id = h.parent.id;
    seedContinuationIndex(h, "interrupted");
    const index = h.devStore.index.get(id);
    const record = await h.devStore.runs.get(id);
    const claim = vi.spyOn(h.devStore.index, "claim");
    const attach = vi.spyOn(h.devStore.index, "attach");
    const coreWrite = vi.spyOn(h.devStore.runs, "saveIf");
    try {
      const error = await refusal(h.client.continueRun(id, { breakpoints: { after: ["agent"] } }));
      expect([error.status, error.code, error.details]).toEqual([422, "breakpoint_unknown_node", { reason: "breakpoint_unknown_node", nodeId: "agent" }]);
      expect(claim).not.toHaveBeenCalled();
      expect(attach).not.toHaveBeenCalled();
      expect(coreWrite).not.toHaveBeenCalled();
      expect(h.devStore.index.get(id)).toEqual(index);
      expect(await h.devStore.runs.get(id)).toEqual(record);
      expect(new StudioLiveBreakpoints(h.devStore.sqlite).get(id)).toBeUndefined();
      expect(h.sent).toHaveLength(1);
    } finally {
      coreWrite.mockRestore(); attach.mockRestore(); claim.mockRestore();
    }
    // Its last checkpoint waits on the agent's question: Continue is refused (it would send the first input as the
    // answer), so nothing is dispatched.
    await expect(h.client.continueRun(id)).rejects.toMatchObject({ status: 409, details: { refusal: "interrupt_pending" } });
    expect(h.sent).toHaveLength(1);
  });

  // Seed both durable sources, bypassing today's PUT guard. A live override normally masks the index snapshot.
  function staleBreakpoints(h: Awaited<ReturnType<typeof setup>>) {
    const id = h.parent.id;
    const live = new StudioLiveBreakpoints(h.devStore.sqlite);
    live.set(id, { after: ["agent"] }, h.devStore.clock().toISOString());
    const storedIds = () => [live.get(id), h.devStore.index.get(id)?.breakpoints].flatMap(set => [...(set?.before ?? []), ...(set?.after ?? [])]);
    expect(storedIds()).toEqual(["agent", "legacy-node"]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const reports = () => warn.mock.calls.filter(([kind]) => kind === "studio_breakpoints_dropped");
    const atDispatch: Array<{ droppedReports: number; remainingIds: string[] }> = [];
    const push = vi.spyOn(h.sent, "push").mockImplementation((...items) => {
      atDispatch.push({ droppedReports: reports().length, remainingIds: storedIds() });
      return Array.prototype.push.apply(h.sent, items);
    });
    return { storedIds, reports, atDispatch, restore: () => { push.mockRestore(); warn.mockRestore(); } };
  }

  it.each(["Resume", "Continue"] as const)("upgraded bridge: %s clears stale live and indexed breakpoints and reports the dropped ids once before dispatch", async (operation) => {
    const h = await setup({ waiting: true, capable: false });
    const id = h.parent.id;
    // Resume answers the waiting checkpoint; Continue carries on a run interrupted after its question was answered.
    if (operation === "Resume") seedContinuationIndex(h, "waiting", { after: ["legacy-node"] });
    else seedAnsweredInterruption(h, { after: ["legacy-node"] });
    const { storedIds, reports, atDispatch, restore } = staleBreakpoints(h);
    try {
      const completed = operation === "Resume"
        ? await h.client.resume(id, { checkpointId: h.parent.checkpoints.at(-1)!.id, input: { note: "start" } })
        : await h.client.continueRun(id);
      expect(completed).toMatchObject({ id, status: "succeeded" });
      expect(atDispatch).toEqual([{ droppedReports: 1, remainingIds: [] }]);
      expect(reports()).toEqual([["studio_breakpoints_dropped", { runId: id, nodeIds: expect.arrayContaining(["agent", "legacy-node"]) }]]);
      expect(reports()[0]![1].nodeIds).toHaveLength(2);
      expect(storedIds()).toEqual([]);
      expect((await getRunBreakpoints(h.client, id)).breakpoints).toEqual({ before: [], after: [] });
    } finally {
      restore();
    }
  });

  it("upgraded bridge: Continue at a waiting checkpoint is refused before it clears the stale breakpoints", async () => {
    const h = await setup({ waiting: true, capable: false });
    seedContinuationIndex(h, "interrupted", { after: ["legacy-node"] });
    const { storedIds, reports, atDispatch, restore } = staleBreakpoints(h);
    try {
      // Waiting on the agent's question: Continue is refused before any write, so the stale ids stay for the answer.
      await expect(h.client.continueRun(h.parent.id)).rejects.toMatchObject({ status: 409, details: { refusal: "interrupt_pending" } });
      expect(atDispatch).toEqual([]);
      expect(reports()).toEqual([]);
      expect(storedIds()).toEqual(["agent", "legacy-node"]);
    } finally {
      restore();
    }
  });

  it("R23F-LEGACY-WAITING-RESUME: a stored run without capability metadata resumes after upgrade", async () => {
    const h = await setup({ waiting: true });
    expect(h.parent.status).toBe("waiting");
    await recordBeforeCapability(h);
    expect((await h.devStore.runs.get(h.parent.id))!.workflow.metadata).not.toHaveProperty("bridgeCheckpointReplay");
    expect(h.devStore.index.get(h.parent.id)!.workflow.metadata).not.toHaveProperty("bridgeCheckpointReplay");
    const resumed = await h.client.resume(h.parent.id, { checkpointId: h.parent.checkpoints.at(-1)!.id });
    expect([resumed.id, resumed.status]).toEqual([h.parent.id, "succeeded"]);
    expect(h.sent).toHaveLength(2);
    expect(h.sent[1]!.route).toBe("/omega-bridge/v1/runs");
  });

  it("R23F-LEGACY-INTERRUPTED-CONTINUE: the same compatibility rule covers Continue's index snapshot", async () => {
    const h = await setup({ waiting: true });
    const record = await recordBeforeCapability(h);
    h.devStore.index.start({ id: record.id, workflowId: record.workflowId, traceId: record.traceId, executionId: record.run.id,
      createdAt: record.createdAt, startedAt: record.startedAt, workflow: record.workflow, input: record.input,
      steps: record.run.steps, checkpoints: record.run.checkpoints, status: "interrupted" }, undefined);
    // The legacy envelope passes the identity check (no "Workflow changed"); its waiting checkpoint is then answered,
    // not continued.
    await expect(h.client.continueRun(record.id)).rejects.toMatchObject({ status: 409, details: { refusal: "interrupt_pending" } });
    expect(h.sent).toHaveLength(1);
  });

  it("R23F-IDENTITY-CONTROLS: genuine graph changes and unknown capability fields still conflict before transport", async () => {
    for (const change of ["name", "unknown-capability", "different-adapter"] as const) {
      const h = await setup({ waiting: true });
      const record = await recordBeforeCapability(h);
      const workflow = change === "name" ? { ...record.workflow, name: "Changed graph" }
        : { ...record.workflow, metadata: { ...record.workflow.metadata,
          ...(change === "unknown-capability" ? { bridgeCheckpointReplay: "unknown" } : { studioAdapter: "ordinary" }) } };
      await h.devStore.runs.save({ ...record, workflow });
      const error = await refusal(h.client.resume(record.id, { checkpointId: record.run.checkpoints.at(-1)!.id }));
      expect([error.status, error.code]).toEqual([409, "invalid_run"]);
      expect(h.sent).toHaveLength(1);
    }
  });

  for (const [refused, code] of [["thread_busy", "thread_busy"], ["checkpoint_replay_unsupported", "checkpoint_not_forkable"]] as const) {
    it(`R23F-REFUSAL-${refused}: sync and async replay refuse 409 without phantom runs`, async () => {
      const { client, sent, parent, checkpoint, thread } = await setup({ refusal: refused });
      for (const background of [false, true]) {
        const error = await refusal(client.fork(parent.id, { checkpointId: checkpoint.id }, { background }));
        expect([error.status, error.code]).toEqual([409, code]);
        expect((await client.getThread(thread.id)).runCount).toBe(1);
        expect((await client.listRuns()).runs.map((run) => run.id)).toEqual([parent.id]);
      }
      expect(sent).toHaveLength(3);
    });
  }

  for (const when of ["before", "after"] as const) {
    it(`R23F-CONTROL-STATIC-${when}: a static-breakpoint entry refuses forks without creating a run`, async () => {
      const h = await setup({ staticBreakpoint: when });
      expect(h.parent.status).toBe("waiting");
      for (const attempt of [() => h.client.previewFork(h.parent.id, { checkpointId: h.checkpoint.id }),
        () => h.client.fork(h.parent.id, { checkpointId: h.checkpoint.id }),
        () => h.client.fork(h.parent.id, { checkpointId: h.checkpoint.id }, { background: true })]) {
        const error = await refusal(attempt());
        expect([error.status, error.code]).toEqual([409, "checkpoint_not_forkable"]);
        expect((await h.client.getThread(h.thread.id)).runCount).toBe(1);
        expect((await h.client.listRuns()).runs.map((run) => run.id)).toEqual([h.parent.id]);
      }
      expect(h.sent).toHaveLength(1);
      expect(threadAdmission.threadsBeingAdmitted(h.devStore)).toBe(0);
    });
  }

  for (const when of ["before", "after"] as const) {
    it(`R3-CONTROL-STATEEDIT-${when}: a state-edit-only compile-time-interrupt entry still refuses forks and replays`, async () => {
      // Identity serves these entries (to pin an edit), so only the replay gates keep them from /replay.
      const h = await setup({ staticBreakpoint: when, stateEdit: true });
      expect(h.parent.status).toBe("waiting");
      for (const attempt of [() => h.client.previewFork(h.parent.id, { checkpointId: h.checkpoint.id }),
        () => h.client.fork(h.parent.id, { checkpointId: h.checkpoint.id }),
        () => h.client.fork(h.parent.id, { checkpointId: h.checkpoint.id }, { background: true })]) {
        const error = await refusal(attempt());
        expect([error.status, error.code]).toEqual([409, "checkpoint_not_forkable"]);
      }
      expect((await h.client.getThread(h.thread.id)).runCount).toBe(1);
      expect(h.sent.map((call) => call.route.split("/").at(-1))).not.toContain("replay");
      expect(h.sent[0]!.body.checkpointIdentity).toBe(true);
    });
  }

  it("R23F-CONTROL-NONCAPABLE: a bridge without checkpointReplay stays checkpoint_not_forkable 409", async () => {
    const { client, sent, parent, checkpoint } = await setup({ capable: false });
    const error = await refusal(client.fork(parent.id, { checkpointId: checkpoint.id }));
    expect([error.status, error.code]).toEqual([409, "checkpoint_not_forkable"]);
    expect(sent).toHaveLength(1);
  });

  it("R23F-CONTROL-NO-SDK-ID: a capable bridge's unmapped checkpoint stays checkpoint_not_forkable 409", async () => {
    const { client, sent, parent } = await setup();
    const error = await refusal(client.fork(parent.id, { checkpointId: parent.checkpoints.at(-1)!.id }));
    expect([error.status, error.code]).toEqual([409, "checkpoint_not_forkable"]);
    expect(sent).toHaveLength(1);
  });

  it("R23F-CONTROL-OMEGA-AGENT: direct execution still refuses append-only Omega Agent sessions", async () => {
    const { checkpoint } = await setup();
    const ctx = { registry: { closing: false }, fixture: { workflow: { metadata: { studioAdapter: "omega-agent" } } } } as unknown as StudioExecutionContext;
    expect(() => startStudioExecution(ctx, { kind: "fork", input: { input: null }, from: {
      checkpoint, previousSteps: [], previousCheckpoints: []
    } })).toThrowError(expect.objectContaining({ code: "checkpoint_not_forkable", status: 409 }));
  });

  it("R23F-CONTROL-OMEGA: an Omega workflow fork still uses the core planner and never bridge replay", async () => {
    const { client, sent } = await setup();
    const thread = await client.createThread({ entryId: "omega" });
    const parent = await client.runOnThread(thread.id, { input: { note: "omega" } });
    const checkpoint = parent.checkpoints.find((item) => item.phase === "after_superstep")!;
    const fork = await client.fork(parent.id, { checkpointId: checkpoint.id });
    expect([fork.run.status, fork.run.threadId, fork.plan.kind]).toEqual(["succeeded", thread.id, "replay"]);
    expect(sent).toHaveLength(1);
  });
});

it("forwards saved before breakpoints on a bridge fork replay", async () => {
  const { client, sent, parent, checkpoint } = await setup({ schemaless: true, bridgeGraphNodes: ["review"] });
  await client.fork(parent.id, { checkpointId: checkpoint.id, breakpoints: { before: ["review"] } });
  const replayCall = sent.find((call) => call.route.includes("/replay"));
  expect(replayCall).toBeDefined();
  expect(replayCall!.body.interruptBefore).toEqual(["review"]);
});

it("a plain replay fork with a before breakpoint on its first node pauses there, and Continue replays it once", async () => {
  const { client, sent, parent, checkpoint } = await setup({ schemaless: true, bridgeGraphNodes: ["last"] });
  expect(checkpoint.nextNodeIds).toEqual(["last"]);
  const fork = await client.fork(parent.id, { checkpointId: checkpoint.id, breakpoints: { before: ["last"] } });
  expect(fork.plan.kind).toBe("replay");
  expect(fork.run.status).toBe("paused");
  expect(fork.run.pause).toMatchObject({ kind: "breakpoint", before: ["last"] });
  expect(sent).toHaveLength(1); // the pause makes no bridge call
  const continued = await client.continueRun(fork.run.id, {});
  expect(continued.status).toBe("succeeded");
  expect(sent).toHaveLength(2);
  expect(sent[1]!.route.endsWith("/replay")).toBe(true);
  expect(sent[1]!.body).toMatchObject({ entryId: "graph", checkpointId: "native-first", checkpointIdentity: true });
});

it("an edited fork with a before breakpoint on its first node runs through and applies its edit once, never stopping where Continue refuses", async () => {
  const { client, sent, parent, checkpoint } = await setup({ schemaless: true, stateEditContinue: true, bridgeGraphNodes: ["last"] });
  expect(checkpoint.nextNodeIds).toEqual(["last"]);
  const fork = await client.fork(parent.id, { checkpointId: checkpoint.id, breakpoints: { before: ["last"] },
    patch: { state: [{ channel: "count", update: 2 }] } });
  expect(fork.run.status).toBe("succeeded");
  expect(sent).toHaveLength(2);
  expect(sent.filter((call) => isEditCommand(call.body.resume))).toHaveLength(1);
  expect(sent[1]).toMatchObject({ route: "/omega-bridge/v1/runs", body: { entryId: "graph",
    resume: { __omega_command__: { update: { count: 2 }, checkpoint_id: "native-first", continue: true } } } });
  // A finished run has nothing to continue; the edit is never sent again.
  await expect(client.continueRun(fork.run.id, {})).rejects.toMatchObject({ status: 409 });
  expect(sent).toHaveLength(2);
});

it("an edited bridge fork preview and execution both drop breakpoints while still validating unknown nodes", async () => {
  const { client, sent, parent, checkpoint } = await setup({ schemaless: true, stateEditContinue: true, bridgeGraphNodes: ["last"] });
  expect(checkpoint.nextNodeIds).toEqual(["last"]);
  const request = {
    checkpointId: checkpoint.id,
    breakpoints: { before: ["last"], after: ["last"] },
    patch: { state: [{ channel: "count", update: 2 }] }
  };

  // Plain replay preview (including an empty state patch) keeps the before breakpoint on its first node.
  const replayPreview = await client.previewFork(parent.id, { checkpointId: checkpoint.id, breakpoints: { before: ["last"] } });
  expect(replayPreview.plan.breakpoints).toEqual({ before: ["last"] });
  const emptyPatchPreview = await client.previewFork(parent.id, { checkpointId: checkpoint.id, breakpoints: { before: ["last"] }, patch: { state: [] } });
  expect(emptyPatchPreview.plan.breakpoints).toEqual({ before: ["last"] });
  expect(sent).toHaveLength(1);

  // Edited bridge fork runs through updateAndContinue (no per-run breakpoints, no pause-at-start): preview must not advertise them.
  const editedPreview = await client.previewFork(parent.id, request);
  expect(editedPreview.plan.breakpoints).toBeUndefined();
  expect(sent).toHaveLength(1);

  // Unknown breakpoint nodes are still refused 422 before dropping.
  const bad = await refusal(client.previewFork(parent.id, { ...request, breakpoints: { before: ["no-such-node"] } }));
  expect([bad.status, bad.code]).toEqual([422, "breakpoint_unknown_node"]);
  expect(sent).toHaveLength(1);

  // Execution agrees with preview: drops breakpoints, runs through once, and stores no phantom breakpoints on the run.
  const fork = await client.fork(parent.id, request);
  expect(fork.plan.breakpoints).toBeUndefined();
  expect(fork.run.status).toBe("succeeded");
  expect(sent).toHaveLength(2);
  expect(sent[1]!.body).not.toHaveProperty("interruptBefore");
  expect(sent[1]!.body).not.toHaveProperty("interruptAfter");
  expect((await getRunBreakpoints(client, fork.run.id)).breakpoints).toEqual({ before: [], after: [] });
});
