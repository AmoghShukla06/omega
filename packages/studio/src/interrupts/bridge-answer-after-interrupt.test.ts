// Scripted omega-bridge/1 transport, real Studio routes + SQLite, and a fake bridge app for the native thread's pending
// interrupt ids; NOT real LangGraph execution proof. A bridged run whose attempt was cut off while it waited on a
// question is answered only when the native thread still holds that same interrupt id (readBridgePendingInterrupts).
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BridgeClient, BridgeThreadStore, bridgeDataRoot, bridgeEntryKind, type BridgeDescribedEntry, type BridgeRunRequest } from "@omega/studio-adapter-bridge";
import { StudioClient, StudioClientError } from "@omega/studio-protocol";
import type { AgentWorkflow } from "@omega/core";
import { nativeReadSettings, newestNativeHead } from "./native-question.js";
import { StudioWorkerExited } from "../worker/dev-control.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { remoteProject, type StudioRemoteExecute } from "../worker/remote-project.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllEnvs();
});

const ENTRY: BridgeDescribedEntry = {
  id: "graph", label: "Graph", framework: "langgraph", state: "native", streams: ["update"], interrupts: true,
  requiredEnv: [], checkpointReplay: "idle-root-sdk-v1", pauseMarker: "marked-pause-v1"
};
const frame = (kind: string, data: unknown) => `event: ${kind}\ndata: ${JSON.stringify(data)}\n\n`;
const sse = (body: string) => new Response(body, { headers: { "content-type": "text/event-stream" } });

// The scripted child asks one question on a fresh run and finishes on a resume, or asks again with `askAgain`.
// `crash` makes the next attempt's worker exit after the child answered, before Studio settled the attempt.
async function serve(options: { crash?: boolean; askAgain?: boolean; pending?: unknown; capability?: boolean; method?: boolean; read?: () => Promise<unknown> } = {}) {
  vi.stubEnv("OMEGA_DEPLOY_NAME", "");
  const root = await mkdtemp(path.join(tmpdir(), "studio-bridge-continue-waiting-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const requests: BridgeRunRequest[] = [];
  let head = 0;
  const bridge = new BridgeClient({ port: 1, token: "scripted-token" }, async (url, init) => {
    if (url.endsWith("/history") || url.endsWith("/replay")) return Response.json({ error: "unsupported" }, { status: 404 });
    const request = JSON.parse(String(init.body)) as BridgeRunRequest;
    requests.push(request);
    head += 1;
    const identity = request.checkpointIdentity ? frame("checkpoint", { checkpointId: `sdk-${head}`, next: request.resume === null ? ["ask"] : [] }) : "";
    return request.resume === null || options.askAgain === true
      ? sse(frame("update", { node: "ask", data: { event: "graph_update" } }) + identity + frame("interrupt", { pause: "interrupt", value: [{ id: "i-1", value: { question: "Approve?" } }] }))
      : sse(frame("update", { node: "ask", data: { event: "graph_update" } }) + identity + frame("final", { output: { answered: request.resume } }));
  });
  const threads = new BridgeThreadStore(bridgeDataRoot(root, process.env), ENTRY.id);
  const body = bridgeEntryKind.load({ omegaBridgeEntry: true, entry: ENTRY, client: bridge, threads, hidden: [], lastLine: () => "" });
  const devStore = await StudioDevStore.open({ location: path.join(root, "studio.sqlite") });
  const described = { id: ENTRY.id, kind: "bridge", label: ENTRY.label, source: { module: "./omega.studio.json#bridge", export: ENTRY.id } };
  // The shipped remote-app seam, with a scripted worker dispatcher (not process/IPC execution proof).
  const execute: StudioRemoteExecute = async (_generation, attempt) => {
    const crash = options.crash === true;
    options.crash = false;
    const result = await (attempt.from === undefined
      ? body.fixture.app.runWorkflow(body.workflow, attempt.input, attempt.options)
      : body.fixture.app.resumeWorkflow(body.workflow, attempt.input, { ...attempt.options, ...attempt.from }));
    if (crash) throw new StudioWorkerExited(12345, null, "SIGKILL", "exit");
    return result;
  };
  const project = remoteProject({ root, name: "Bridge continue", source: "manifest", secretValues: [], tracing: "off", entries: [
    { ...described, body: { workflow: body.workflow, agents: [], tools: [], runnable: true } }
  ] }, 1, execute);
  // The native-thread read the way a bridge app offers it (the adapter's own read is rsi's; this is the contract's shape).
  const asked: string[] = [];
  const entryBody = project.entries[0]!.body!;
  if (options.capability !== false) (entryBody.workflow!.metadata as Record<string, unknown>).bridgePendingInterrupts = "head-v1";
  if (options.method !== false) {
    Object.assign((entryBody as { fixture: { app: object } }).fixture.app, {
      readBridgePendingInterrupts: async (threadId: string) => { asked.push(threadId); if (options.read !== undefined) return options.read(); return options.pending ?? { checkpointId: `sdk-${head}`, interruptIds: ["i-1"] }; }
    });
  }
  const server = await startStudioServer({ devStore, project });
  cleanups.push(async () => { await server.close(); devStore.close(); });
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const thread = await client.createThread({ entryId: ENTRY.id });
  const started = await client.runOnThread(thread.id, { input: { message: "first message" } }).then(() => undefined, (error: unknown) => error);
  if (started !== undefined && !(started instanceof StudioClientError && started.status === 503)) throw started;
  const first = await client.getRun(devStore.threads.runsOf(thread.id)[0]!);
  return { client, thread, first, requests, devStore, options, asked };
}

const decide = (client: StudioClient, runId: string, answer: unknown = "yes") =>
  client.send<{ interrupts: Array<{ id: string }> }>("GET", `/studio/v1/interrupts?runId=${encodeURIComponent(runId)}`).then((list) =>
    client.send("POST", `/studio/v1/interrupts/${encodeURIComponent(list.interrupts[0]!.id)}/resolve`, { decision: "answer", answer }));
const resume = (client: StudioClient, runId: string, checkpointId: string | null | undefined) =>
  client.send("POST", `/studio/v1/runs/${encodeURIComponent(runId)}/resume`, { checkpointId });
const continueRun = (client: StudioClient, runId: string) =>
  client.send<{ status: string; output: unknown }>("POST", `/studio/v1/runs/${encodeURIComponent(runId)}/continue`, {});
async function refusal(promise: Promise<unknown>): Promise<StudioClientError> {
  const error = await promise.then(() => undefined, (caught: unknown) => caught);
  if (!(error instanceof StudioClientError)) throw new Error(`expected a Studio refusal, got ${String(error)}`);
  return error;
}


// The person's answer to the first question was dispatched and the worker died before Studio settled it; the run is interrupted
// with its question still listed.
async function cutOff(options: Parameters<typeof serve>[0] = {}) {
  const { pending, read, ...serveOptions } = options;
  const served = await serve(serveOptions);
  expect(served.first.status).toBe("waiting");
  Object.assign(served.options, { crash: true, askAgain: true });
  await expect(resume(served.client, served.first.id, served.first.lastCheckpointId)).rejects.toMatchObject({ status: 503 });
  // Simulate the native thread state observed AFTER the interrupted attempt.
  if (pending !== undefined) served.options.pending = pending;
  if (read !== undefined) served.options.read = read;
  served.asked.length = 0;
  const interrupted = await client_get(served);
  expect(interrupted.status).toBe("interrupted");
  return { ...served, first: interrupted, dispatched: served.requests.length };
}
const client_get = (served: { client: StudioClient; first: { id: string } }) => served.client.getRun(served.first.id);

const MOVED = "This question is no longer waiting in the agent (it may have been answered, or the thread moved on). Open the thread to see where it is.";

describe("answering a bridged question after an interrupted attempt", () => {
  it("an interrupted answer-resume whose native thread still has that interrupt pending is resumed with the answer", async () => {
    const { client, first, requests, asked, thread, dispatched, options } = await cutOff();
        Object.assign(options, { askAgain: false });
    await decide(client, first.id, "yes");
    expect(asked).toEqual([thread.id]);
    expect(requests).toHaveLength(dispatched + 1);
    expect(requests.at(-1)!.resume).toEqual({ __omega_command__: { resume_map: { "i-1": "yes" } } });
    expect(await client.getRun(first.id)).toMatchObject({ status: "succeeded" });
  });

  it("one whose native thread no longer has it is refused with the plain line and nothing changes", async () => {
    const { client, first, requests, devStore, dispatched } = await cutOff({ pending: { checkpointId: "sdk-2", interruptIds: ["i-2"] } });
    const indexed = devStore.index.get(first.id), stored = await devStore.runs.get(first.id);
    const error = await refusal(decide(client, first.id));
    expect(error).toMatchObject({ status: 409, code: "invalid_run" });
    expect(error.message).toBe(MOVED);
    expect(requests).toHaveLength(dispatched);
    expect(await client.getRun(first.id)).toEqual(first);
    expect(devStore.index.get(first.id)).toEqual(indexed);
    expect(await devStore.runs.get(first.id)).toEqual(stored);
  });

  it("the same interrupt id at a different native head is moved, never resumed", async () => {
    const { client, first, requests, dispatched } = await cutOff({ pending: { checkpointId: "sdk-99", interruptIds: ["i-1"] } });
    const error = await refusal(decide(client, first.id));
    expect(error).toMatchObject({ status: 409, code: "invalid_run" });
    expect(error.message).toBe(MOVED);
    expect(requests).toHaveLength(dispatched);
    expect(await client.getRun(first.id)).toEqual(first);
  });

  it("a sparse id list, or no native head, is unreadable", async () => {
    for (const pending of [{ checkpointId: "sdk-2", interruptIds: new Array<string>(1) }, { checkpointId: null, interruptIds: ["i-1"] }]) {
      const { client, first, requests, dispatched } = await cutOff({ pending });
      const error = await refusal(decide(client, first.id));
      expect(error.message).toContain("already being resumed by another caller");
      expect(requests).toHaveLength(dispatched);
    }
  });

  it("an unreadable native state keeps today's refusal", async () => {
    for (const options of [{ method: false }, { capability: false }, { pending: { status: "unsupported" } }]) {
      const { client, first, requests, dispatched } = await cutOff({ ...options });
      const error = await refusal(decide(client, first.id));
      expect(error).toMatchObject({ status: 409, code: "invalid_run" });
      expect(error.message).toContain("already being resumed by another caller");
      expect(requests).toHaveLength(dispatched);
      expect(await client.getRun(first.id)).toEqual(first);
    }
  });

  it("a busy agent says to try again in a moment and nothing changes", async () => {
    const { client, first, requests, dispatched } = await cutOff({ pending: { status: "busy" } });
    const error = await refusal(decide(client, first.id));
    expect(error.message).toBe("The agent is busy; try again in a moment");
    expect(requests).toHaveLength(dispatched);
    expect(await client.getRun(first.id)).toEqual(first);
  });

  it("a native read that never settles releases the run after the deadline and answers with today's refusal", async () => {
    const saved = nativeReadSettings.deadlineMs;
    nativeReadSettings.deadlineMs = 50;
    try {
      const { client, first, requests, dispatched, options } = await cutOff({ read: () => new Promise<never>(() => undefined) });
      const error = await refusal(decide(client, first.id));
      expect(error).toMatchObject({ status: 409, code: "invalid_run" });
      expect(error.message).toContain("already being resumed by another caller");
      expect(requests).toHaveLength(dispatched);
      // The run's action admission was released: with a readable thread the same answer now goes through.
      delete options.read;
      Object.assign(options, { askAgain: false });
      await decide(client, first.id, "yes");
      expect(await client.getRun(first.id)).toMatchObject({ status: "succeeded" });
    } finally { nativeReadSettings.deadlineMs = saved; }
  });

  it("a throwing index getter in interruptIds is unreadable", async () => {
    const ids = ["i-1"];
    Object.defineProperty(ids, 0, { get() { throw new Error("hostile"); }, enumerable: true });
    const { client, first, requests, dispatched } = await cutOff({ pending: { checkpointId: "sdk-2", interruptIds: ids } });
    const error = await refusal(decide(client, first.id));
    expect(error).toMatchObject({ status: 409, code: "invalid_run" });
    expect(error.message).toContain("already being resumed by another caller");
    expect(requests).toHaveLength(dispatched);
  });

  it("a failed read says try again and sends nothing", async () => {
    for (const status of ["failed", "invalid"]) {
      const { client, first, requests, dispatched } = await cutOff({ pending: { status } });
      const error = await refusal(decide(client, first.id));
      expect(error.message).toBe("Couldn't read the agent's pending questions; try again.");
      expect(requests).toHaveLength(dispatched);
      expect(await client.getRun(first.id)).toEqual(first);
    }
  });

  it("the expected head stops at the checkpoint being continued", () => {
    const native = (checkpoint: { id: string }) => (checkpoint.id.startsWith("n") ? checkpoint.id : undefined);
    const checkpoints = [{ id: "n1" }, { id: "n2" }, { id: "wait" }, { id: "n3" }];
    expect(newestNativeHead(checkpoints, "wait", native)).toBe("n2");
    expect(newestNativeHead(checkpoints, "n3", native)).toBe("n3");
    expect(newestNativeHead(checkpoints, "missing", native)).toBeUndefined();
  });

  it("Continue still refuses, with text that points at answering the pending question", async () => {
    const { client, first, requests, dispatched } = await cutOff();
    const error = await refusal(continueRun(client, first.id));
    expect(error).toMatchObject({ status: 409, details: { refusal: "interrupt_pending" } });
    expect(error.message).toContain("answer the pending question");
    expect(requests).toHaveLength(dispatched);
  });

  it("a never-interrupted waiting run checks the native-head anchor and succeeds when it matches", async () => {
    const { client, first, requests, asked, thread } = await serve();
    expect(first.status).toBe("waiting");
    await decide(client, first.id, "yes");
    expect(asked).toEqual([thread.id]);
    expect(requests).toHaveLength(2);
    expect(await client.getRun(first.id)).toMatchObject({ status: "succeeded" });
  });

  it("plain /resume rejects stale native checkpointId and missing interruptIds with 409", async () => {
    const moved = await serve({ pending: { checkpointId: "sdk-99", interruptIds: ["i-1"] } });
    const movedErr = await refusal(resume(moved.client, moved.first.id, moved.first.lastCheckpointId));
    expect(movedErr).toMatchObject({ status: 409, code: "invalid_run" });
    expect(moved.requests).toHaveLength(1);

    const missingId = await serve({ pending: { checkpointId: "sdk-1", interruptIds: ["i-other"] } });
    const missingErr = await refusal(missingId.client.send("POST", `/studio/v1/runs/${encodeURIComponent(missingId.first.id)}/resume`, {
      checkpointId: missingId.first.lastCheckpointId,
      metadata: { workflowResumes: { "langgraph:id:i-1": "yes" } }
    }));
    expect(missingErr).toMatchObject({ status: 409, code: "invalid_run" });
    expect(missingId.requests).toHaveLength(1);
  });

  it("waiting-run decision resolve rejects stale native checkpointId and missing interruptIds with 409", async () => {
    const moved = await serve({ pending: { checkpointId: "sdk-99", interruptIds: ["i-1"] } });
    const movedErr = await refusal(decide(moved.client, moved.first.id, "yes"));
    expect(movedErr).toMatchObject({ status: 409, code: "invalid_run" });
    expect(moved.requests).toHaveLength(1);

    const missingId = await serve({ pending: { checkpointId: "sdk-1", interruptIds: ["i-other"] } });
    const missingErr = await refusal(decide(missingId.client, missingId.first.id, "yes"));
    expect(missingErr).toMatchObject({ status: 409, code: "invalid_run" });
    expect(missingId.requests).toHaveLength(1);
  });

  it("batch interrupt resolve rejects stale native checkpointId and missing interruptIds with 409", async () => {
    const moved = await serve({ pending: { checkpointId: "sdk-99", interruptIds: ["i-1"] } });
    const list = await moved.client.send<{ interrupts: Array<{ id: string }> }>("GET", `/studio/v1/interrupts?runId=${encodeURIComponent(moved.first.id)}`);
    const movedErr = await refusal(moved.client.send("POST", "/studio/v1/interrupts/resolve", {
      resolutions: [{ interruptId: list.interrupts[0]!.id, decision: "answer", answer: "yes" }]
    }));
    expect(movedErr).toMatchObject({ status: 409, code: "invalid_run" });
    expect(moved.requests).toHaveLength(1);
  });
});
