// The LangGraph-wire mount: the thread-level join stream (GET /threads/{thread_id}/stream, as langgraph_sdk's
// `client.threads.join_stream` and the JS SDK's `threads.joinStream` send it), against a real startAgentServer on the serve fixture.
// Deterministic local fixture (the `wait` entry holds a run for 1.5 s), never a live provider.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioDevStore } from "@omega/studio";
import { findOperation } from "@omega/studio-protocol";
import { afterEach, describe, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";
import { serveActionOf } from "./auth/actions.js";
import { fromLangGraphThreadJoinStream, LANGGRAPH_ROUTES, LangGraphRequestError, matchLangGraphRoute } from "./mounts/langgraph/translate.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-langgraph-thread-join-token-0000000000";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

// `alice` and `bob` own the threads they create; every other thread operation is scoped to its caller's owner stamp.
const SCOPED_AUTH = `
  export const auth = {
    authenticate: ({ headers }) => ({ kind: 'user', id: typeof headers['x-fixture-user'] === 'string' ? headers['x-fixture-user'] : 'alice' }),
    auth: { '*': request => {
      const user = request.principal.id;
      if (request.operationId === 'createThread') return { allow: true, metadata: { owner: user } };
      if (['streamThread', 'getThread', 'createThreadRun'].includes(request.operationId)) return { allow: true, filter: { owner: user } };
      return { allow: true };
    } }
  };
`;

async function serve(options: { auth?: string } = {}) {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "langgraph-thread-join-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  if (options.auth !== undefined) {
    await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({ entries: [
      { id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" },
      { id: "wait", kind: "workflow", module: "./entries/wait.ts", export: "workflow" }
    ], auth: { path: "./auth.mjs:auth" } }));
    await writeFile(path.join(dir, "auth.mjs"), options.auth);
  }
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath: path.join(dir, "runs.sqlite"), env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const call = async (method: string, route: string, body?: unknown, headers: Record<string, string> = {}, replayOnly = false) => {
    const response = await fetch(server.url + route, {
      method, headers: { "x-api-key": TOKEN, ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(30_000)
    });
    const text = replayOnly && response.ok ? await readReplay(response) : await response.text();
    let json: any;
    try { json = text === "" ? undefined : JSON.parse(text); } catch { json = undefined; }
    return { status: response.status, headers: response.headers, text, json };
  };
  /** A thread with one run of `entry`, started in the background. */
  const startRun = async (entry: string, input: unknown, headers: Record<string, string> = {}) => {
    const thread = await call("POST", "/threads", {}, headers);
    expect(thread.status, thread.text).toBe(200);
    const threadId = thread.json.thread_id as string;
    const run = await call("POST", `/threads/${threadId}/runs`, { assistant_id: entry, input }, headers);
    expect(run.status, run.text).toBe(200);
    return { threadId, runId: run.json.run_id as string };
  };
  const runStatus = async (threadId: string, runId: string) => (await call("GET", `/threads/${threadId}/runs/${runId}`)).json?.status as string | undefined;
  const settled = async (threadId: string, runId: string) => {
    for (let attempt = 0; attempt < 400; attempt += 1) {
      const status = await runStatus(threadId, runId);
      if (status !== undefined && !["pending", "running"].includes(status)) return status;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error("the run did not settle");
  };
  return { server, call, startRun, runStatus, settled, storePath: path.join(dir, "runs.sqlite") };
}

interface Frame { readonly id: string | undefined; readonly event: string; readonly data: any }
function frames(text: string): Frame[] {
  return text.split("\n\n").filter(block => block.trim() !== "" && !block.startsWith(":")).map(block => {
    const lines = block.split("\n");
    const field = (name: string) => lines.find(line => line.startsWith(`${name}: `))?.slice(name.length + 2);
    return { id: field("id"), event: field("event") ?? "message", data: JSON.parse(field("data") ?? "null") };
  });
}

async function readReplay(response: Response): Promise<string> {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) throw new Error("the join ended without a replay boundary");
      text += decoder.decode(value, { stream: true });
      const marker = /(?:^|\n\n)event: studio\.replayed\ndata: [^\n]*\n\n/.exec(text);
      if (marker !== null) return text.slice(0, marker.index + marker[0].length);
    }
  } finally { await reader.cancel(); }
}

describe("GET /threads/{thread_id}/stream translation", () => {
  it("is an allowlisted route mapped to Studio's streamThread, an existing serve action", () => {
    const found = LANGGRAPH_ROUTES.find(route => route.method === "GET" && route.pattern === "/threads/{thread_id}/stream");
    expect(found).toMatchObject({ operationId: "streamThread", studioMethod: "GET", studioPath: "/studio/v1/threads/{thread_id}/stream" });
    expect(serveActionOf("streamThread")).toEqual({ resource: "threads", action: "stream" });
    expect(findOperation("get", "/studio/v1/threads/{thread_id}/stream")?.operationId).toBe("streamThread");
    expect(matchLangGraphRoute("GET", "/threads/t1/stream")?.route).toBe(found);
    expect(matchLangGraphRoute("POST", "/threads/t1/stream")).toBeUndefined();
  });

  it("accepts matching mode sets in different orders", () => {
    const params = new URLSearchParams("stream_modes=updates,values&stream_mode=values&stream_mode=updates");
    expect(new URLSearchParams(fromLangGraphThreadJoinStream(params)).get("streamMode")).toBe("values,updates");
  });

  it("quotes and bounds distinct unsupported modes in request order", () => {
    const params = new URLSearchParams("stream_modes=a%0Ab,two&stream_mode=two&stream_mode=three&stream_modes=four");
    params.append("stream_mode", "x".repeat(70));
    params.append("stream_modes", "six,seven,six");
    const start = `Unsupported stream modes "a\\nb" in stream_modes, "two" in stream_modes and stream_mode, "three" in stream_mode, "four" in stream_modes, "${"x".repeat(64)}" in stream_mode and 2 more. Accepted:`;
    expect(() => fromLangGraphThreadJoinStream(params)).toThrow(expect.objectContaining({ status: 422, reason: expect.stringContaining(start) }));
  });

  it("maps the SDK mode parameters and delegates the join lifetime to Studio", () => {
    expect(fromLangGraphThreadJoinStream(new URLSearchParams(""))).toBe("streamMode=values&subgraphs=false&untilIdle=afterLive");
    expect(fromLangGraphThreadJoinStream(new URLSearchParams("stream_mode=updates&stream_mode=messages-tuple&stream_modes=updates,messages-tuple&stream_subgraphs=true")))
      .toBe("streamMode=updates%2Cmessages-tuple&subgraphs=true&untilIdle=afterLive");
    expect(fromLangGraphThreadJoinStream(new URLSearchParams("stream_modes=run_modes")))
      .toBe("streamMode=values%2Cmessages-tuple&subgraphs=false&untilIdle=afterLive");
    expect(fromLangGraphThreadJoinStream(new URLSearchParams("cancel_on_disconnect=true"))).toBe("streamMode=values&subgraphs=false&untilIdle=afterLive&cancelOnDisconnect=true");
    expect(fromLangGraphThreadJoinStream(new URLSearchParams("cancel_on_disconnect=1"))).toContain("cancelOnDisconnect=true");
    expect(fromLangGraphThreadJoinStream(new URLSearchParams("cancel_on_disconnect=false"))).not.toContain("cancelOnDisconnect");
    for (const bad of ["stream_mode=telepathy", "cancel_on_disconnect=maybe", "stream_subgraphs=2", "extra=1"]) {
      expect(() => fromLangGraphThreadJoinStream(new URLSearchParams(bad)), bad).toThrow(LangGraphRequestError);
    }
  });
});

describe("the thread join stream on a real agent server", () => {
  it("sends a live run's events in the SDK's SSE shape and ends when the run ends", { timeout: 120_000 }, async () => {
    const { call, startRun } = await serve();
    const { threadId } = await startRun("wait", {});
    const joined = await call("GET", `/threads/${threadId}/stream?stream_mode=values&stream_mode=updates`);
    expect(joined.status, joined.text).toBe(200);
    expect(joined.headers.get("content-type")).toContain("text/event-stream");
    const events = frames(joined.text);
    const names = events.map(frame => frame.event);
    expect(names.filter(name => name === "values").length).toBeGreaterThan(0);
    expect(names.filter(name => name === "updates").length).toBeGreaterThan(0);
    expect(names).not.toContain("end");
    expect(names.every(name => ["values", "updates", "metadata", "error", "studio.replayed"].includes(name))).toBe(true);
    // Each data frame carries LangGraph's payload, not Studio's envelope.
    for (const frame of events.filter(item => item.event === "values")) expect(frame.data).not.toHaveProperty("runId");
  });

  it("filters the events by stream_mode", { timeout: 120_000 }, async () => {
    const { call, startRun } = await serve();
    const { threadId } = await startRun("wait", {});
    const only = frames((await call("GET", `/threads/${threadId}/stream?stream_mode=updates`)).text).map(frame => frame.event);
    expect(only).toContain("updates");
    expect(only).not.toContain("values");
    expect(only).not.toContain("end");
  });

  it("resumes after Last-Event-ID, and -1 replays from the start", { timeout: 120_000 }, async () => {
    const { call, startRun, settled } = await serve();
    const { threadId, runId } = await startRun("wait", {});
    await settled(threadId, runId);
    const all = frames((await call("GET", `/threads/${threadId}/stream?stream_mode=values&stream_mode=updates`, undefined, {}, true)).text);
    const ids = all.map(frame => frame.id).filter((id): id is string => id !== undefined);
    expect(ids.length).toBeGreaterThan(1);
    const resumed = frames((await call("GET", `/threads/${threadId}/stream?stream_mode=values&stream_mode=updates`, undefined, { "last-event-id": ids[0]! }, true)).text);
    const after = resumed.map(frame => frame.id).filter((id): id is string => id !== undefined);
    expect(after).toEqual(ids.slice(1));
    expect(resumed.map(frame => frame.event)).not.toContain("end");
    const fromStart = frames((await call("GET", `/threads/${threadId}/stream?stream_mode=values&stream_mode=updates`, undefined, { "last-event-id": "-1" }, true)).text);
    expect(fromStart.map(frame => frame.id).filter(id => id !== undefined)).toEqual(ids);
  });

  it("WIRE-JOIN-IDLE-WAITS-FOR-RUN: an empty thread emits a replay marker, then streams the next run and closes when it ends", { timeout: 120_000 }, async () => {
    const { server, call, settled } = await serve();
    const thread = await call("POST", "/threads", {});
    const threadId = thread.json.thread_id as string;
    const response = await fetch(`${server.url}/threads/${threadId}/stream?stream_mode=values&stream_mode=updates`, { headers: { "x-api-key": TOKEN } });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    let closed = false;
    const pump = (async () => {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) { closed = true; return; }
        text += decoder.decode(value, { stream: true });
      }
    })();
    await new Promise(resolve => setTimeout(resolve, 800));
    expect(closed).toBe(false);
    expect(frames(text)).toEqual([{ id: undefined, event: "studio.replayed", data: { kind: "studio.replayed", runId: null, threadId, lastEventId: null } }]);
    const run = await call("POST", `/threads/${threadId}/runs`, { assistant_id: "wait", input: {} });
    expect(run.status, run.text).toBe(200);
    await Promise.race([pump, new Promise((_, reject) => setTimeout(() => reject(new Error("the joined stream did not close after the run ended")), 60_000))]);
    expect(await settled(threadId, run.json.run_id)).toBe("success");
    const names = frames(text).map(frame => frame.event);
    expect(names.filter(name => name === "values").length).toBeGreaterThan(0);
    expect(names.filter(name => name === "updates").length).toBeGreaterThan(0);
    expect(names).not.toContain("end");
    expect(names.every(name => ["values", "updates", "metadata", "error", "studio.replayed"].includes(name))).toBe(true);
  });

  it("a settled run's values precede the replay marker and Studio's end follows it", { timeout: 120_000 }, async () => {
    const { call, startRun, settled } = await serve();
    const { threadId, runId } = await startRun("wait", {});
    await settled(threadId, runId);
    const joined = await call("GET", `/threads/${threadId}/stream?stream_mode=values`, undefined, {}, true);
    expect(joined.status).toBe(200);
    const replay = frames(joined.text);
    expect(replay.slice(0, -1).map(frame => frame.event)).toContain("values");
    expect(replay.at(-1)).toMatchObject({ event: "studio.replayed", data: { threadId } });
    const studio = await call("GET", `/studio/v1/threads/${threadId}/stream?streamMode=values&untilIdle=true`, undefined, { authorization: `Bearer ${TOKEN}` });
    expect(frames(studio.text).slice(-2).map(frame => frame.event)).toEqual(["studio.replayed", "studio.end"]);
  });

  it("WIRE-JOIN-IDLE-CLIENT-CLOSE: a client that leaves an idle join releases the thread's run-link subscription", { timeout: 120_000 }, async () => {
    // The thread store's run-link listeners are the only thing a waiting join holds on the server: count subscribe minus unsubscribe.
    const probe = await StudioDevStore.open({ location: path.join(await mkdtemp(path.join(await mkdir(SCRATCH, { recursive: true }).then(() => SCRATCH), "join-probe-")), "probe.sqlite") });
    const proto = Object.getPrototypeOf(probe.threads) as { onRunLinked: (threadId: string, listener: (runId: string) => void) => () => void };
    probe.close();
    const original = proto.onRunLinked;
    let live = 0;
    proto.onRunLinked = function (this: unknown, threadId, listener) {
      const stop = original.call(this, threadId, listener);
      live += 1;
      let stopped = false;
      return () => { if (!stopped) { stopped = true; live -= 1; } stop(); };
    };
    cleanups.push(() => { proto.onRunLinked = original; });
    const until = async (condition: () => boolean, what: string) => {
      for (let attempt = 0; attempt < 100 && !condition(); attempt += 1) await new Promise(resolve => setTimeout(resolve, 50));
      expect(condition(), what).toBe(true);
    };
    const { server, call } = await serve();
    const threadId = (await call("POST", "/threads", {})).json.thread_id as string;
    const controller = new AbortController();
    const response = await fetch(`${server.url}/threads/${threadId}/stream`, { headers: { "x-api-key": TOKEN }, signal: controller.signal });
    expect(response.status).toBe(200);
    await until(() => live === 1, "the waiting join holds its run-link subscription");
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(live).toBe(1);
    controller.abort();
    await response.body!.cancel().catch(() => undefined);
    await until(() => live === 0, "the subscription is released after the client left");
  });

  it("WIRE-JOIN-IDLE-WAITS-FOR-RUN: the wait is bounded by the server's own limits: closing the server ends a waiting join", { timeout: 60_000 }, async () => {
    const { server, call } = await serve();
    const threadId = (await call("POST", "/threads", {})).json.thread_id as string;
    const response = await fetch(`${server.url}/threads/${threadId}/stream`, { headers: { "x-api-key": TOKEN } });
    const reader = response.body!.getReader();
    let ended = false;
    const pump = reader.read().then(function next(result): Promise<void> | void {
      if (result.done) { ended = true; return; }
      return reader.read().then(next);
    }).catch(() => { ended = true; });
    await new Promise(resolve => setTimeout(resolve, 500));
    expect(ended).toBe(false);
    await server.close();
    await Promise.race([pump, new Promise((_, reject) => setTimeout(() => reject(new Error("a waiting join outlived the server")), 20_000))]);
    expect(ended).toBe(true);
  });

  it("cancel_on_disconnect=true cancels the run when the client leaves; false leaves it running", { timeout: 120_000 }, async () => {
    const { server, call, startRun, settled } = await serve();
    const leave = async (query: string) => {
      const { threadId, runId } = await startRun("wait", {});
      const controller = new AbortController();
      const response = await fetch(`${server.url}/threads/${threadId}/stream${query}`, { headers: { "x-api-key": TOKEN }, signal: controller.signal });
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      await reader.read();
      controller.abort();
      await reader.cancel().catch(() => undefined);
      return { threadId, runId };
    };
    const cancelled = await leave("?cancel_on_disconnect=true");
    expect(await settled(cancelled.threadId, cancelled.runId)).toBe("interrupted");
    const kept = await leave("?cancel_on_disconnect=false");
    expect(await settled(kept.threadId, kept.runId)).toBe("success");
    const plain = await leave("");
    expect(await settled(plain.threadId, plain.runId)).toBe("success");
    expect(call).toBeDefined();
  });

  it("answers an unknown thread 404 with the fixed {detail}", { timeout: 60_000 }, async () => {
    const { call } = await serve();
    const missing = await call("GET", "/threads/thread_absent/stream");
    expect(missing.status).toBe(404);
    expect(Object.keys(missing.json)).toEqual(["detail"]);
    expect(typeof missing.json.detail).toBe("string");
  });

  it("returns the mode and recovery step in HTTP 422 detail", { timeout: 60_000 }, async () => {
    const { call } = await serve();
    const thread = await call("POST", "/threads", {});
    const recovery = "Accepted: values, updates, messages, messages-tuple, custom, debug, events, tasks, checkpoints, run_modes, lifecycle, state_update. Retry with stream_mode=values, or omit both mode parameters to use the default, values.";
    for (const [query, detail] of [
      ["stream_mode=bogus", `Unsupported stream mode "bogus" in stream_mode. ${recovery}`],
      ["stream_modes=values,bogus", `Unsupported stream mode "bogus" in stream_modes. ${recovery}`],
      ["stream_mode=values&stream_modes=messages-tuple", 'stream_mode selects "values" and stream_modes selects "messages-tuple"; send the modes in one of the two parameters, or the same modes in both.'],
    ] as const) {
      const reply = await call("GET", `/threads/${thread.json.thread_id}/stream?${query}`);
      expect(reply.status, query).toBe(422);
      expect(reply.json).toEqual({ detail });
    }
  });

  it("refuses a bad stream_mode, an unknown parameter and a bad cancel_on_disconnect with 422 {detail}", { timeout: 60_000 }, async () => {
    const { call } = await serve();
    const thread = await call("POST", "/threads", {});
    for (const query of ["stream_mode=telepathy", "extra=1", "cancel_on_disconnect=maybe"]) {
      const refused = await call("GET", `/threads/${thread.json.thread_id}/stream?${query}`);
      expect([query, refused.status]).toEqual([query, 422]);
      expect(Object.keys(refused.json)).toEqual(["detail"]);
    }
  });

  it("answers a filter-scoped caller 404 for another scope's thread, the bytes an unknown thread gets", { timeout: 120_000 }, async () => {
    const { call, startRun } = await serve({ auth: SCOPED_AUTH });
    const bob = { "x-fixture-user": "bob" }, alice = { "x-fixture-user": "alice" };
    const { threadId } = await startRun("wait", {}, bob);
    const own = await call("GET", `/threads/${threadId}/stream`, undefined, bob);
    expect(own.status).toBe(200);
    expect(frames(own.text).map(frame => frame.event)).not.toContain("end");
    const unknown = await call("GET", "/threads/thread_absent/stream", undefined, alice);
    const foreign = await call("GET", `/threads/${threadId}/stream`, undefined, alice);
    expect([unknown.status, foreign.status]).toEqual([404, 404]);
    expect(foreign.text.split(threadId).join("<id>")).toBe(unknown.text.split("thread_absent").join("<id>"));
  });
});

describe("Studio's thread stream in modes", () => {
  it("streamMode turns each event into mode frames with run-qualified ids, untilIdle ends it after the last run, cancelOnDisconnect cancels", { timeout: 120_000 }, async () => {
    const { server, call, startRun, settled } = await serve();
    const get = (route: string, signal?: AbortSignal) => fetch(`${server.url}${route}`, { headers: { authorization: `Bearer ${TOKEN}` }, ...(signal === undefined ? {} : { signal }) });
    const { threadId, runId } = await startRun("wait", {});
    const text = await (await get(`/studio/v1/threads/${threadId}/stream?streamMode=values,updates&subgraphs=false&untilIdle=true`)).text();
    const events = frames(text);
    const modeFrames = events.filter(frame => frame.event === "values" || frame.event === "updates");
    expect(modeFrames.length).toBeGreaterThan(0);
    for (const frame of modeFrames) expect(frame.data).toMatchObject({ mode: frame.event, runId });
    for (const frame of events.filter(item => item.id !== undefined)) expect(frame.id).toMatch(new RegExp(`^${runId}:\\d+$`));
    expect(events.at(-1)).toMatchObject({ event: "studio.end" });
    expect(events.filter(frame => frame.event === "studio.end")).toHaveLength(1);
    // A bad mode is the 400 the run stream gives; the raw thread stream without a mode is unchanged (envelope frames).
    expect((await get(`/studio/v1/threads/${threadId}/stream?streamMode=telepathy`)).status).toBe(400);
    expect((await get(`/studio/v1/threads/${threadId}/stream?untilIdle=maybe`)).status).toBe(400);
    expect((await get(`/studio/v1/threads/${threadId}/stream?cancelOnDisconnect=maybe`)).status).toBe(400);
    const controller = new AbortController();
    const second = await startRun("wait", {});
    const live = await get(`/studio/v1/threads/${second.threadId}/stream?cancelOnDisconnect=true`, controller.signal);
    const reader = live.body!.getReader();
    await reader.read();
    controller.abort();
    await reader.cancel().catch(() => undefined);
    expect(await settled(second.threadId, second.runId)).toBe("interrupted");
    expect(call).toBeDefined();
  });
});

describe("the thread join stream serves public checkpoint state", () => {
  // A stored checkpoint whose state holds the scheduling fields `gotoRuns` and `gotoRun` (what a thread command's goto leaves for the runner).
  const PRIVATE = /gotoRuns?\b/;
  const seedPrivateKeys = async (storePath: string, runId: string) => {
    const store = await StudioDevStore.open({ location: storePath });
    try {
      const mark = (checkpoint: any) => checkpoint?.state !== null && typeof checkpoint?.state === "object" && !Array.isArray(checkpoint.state)
        ? { ...checkpoint, state: { ...checkpoint.state, gotoRuns: ["d"], gotoRun: { arrived: {} } } } : checkpoint;
      const marked = store.events.list(runId).map(({ seq, event }: { seq: number; event: any }) => ({
        seq, event: { ...event, ...(event.checkpoint === undefined ? {} : { checkpoint: mark(event.checkpoint) }), ...(Array.isArray(event.checkpoints) ? { checkpoints: event.checkpoints.map(mark) } : {}) }
      }));
      store.events.completeUnsaved(runId, marked, () => undefined);
      return store.events.list(runId).filter(item => PRIVATE.test(JSON.stringify(item.event))).length;
    } finally { store.close(); }
  };

  it("leaves gotoRuns and gotoRun out of every frame, and keeps the graph's own state keys", { timeout: 120_000 }, async () => {
    const { call, startRun, settled, storePath } = await serve();
    const { threadId, runId } = await startRun("wait", {});
    await settled(threadId, runId);
    expect(await seedPrivateKeys(storePath, runId)).toBeGreaterThan(0); // The stored events do hold the private keys.
    const studio = await call("GET", `/studio/v1/threads/${threadId}/stream?untilIdle=true`, undefined, { authorization: `Bearer ${TOKEN}` });
    expect(studio.status, studio.text).toBe(200);
    expect(studio.text).not.toMatch(PRIVATE);
    for (const query of ["", "?stream_mode=values", "?stream_mode=values&stream_mode=updates", "?stream_mode=debug", "?stream_mode=checkpoints", "?stream_mode=values&stream_mode=debug&stream_mode=checkpoints&stream_mode=tasks"]) {
      const joined = await call("GET", `/threads/${threadId}/stream${query}`, undefined, {}, true);
      expect([query, joined.status]).toEqual([query, 200]);
      expect(frames(joined.text).map(frame => frame.event), query).not.toContain("end");
      expect(joined.text, query).not.toMatch(PRIVATE);
    }
    const values = frames((await call("GET", `/threads/${threadId}/stream?stream_mode=values`, undefined, {}, true)).text).filter(frame => frame.event === "values");
    expect(values.length).toBeGreaterThan(0);
    expect(JSON.stringify(values.map(frame => frame.data))).toContain('"nodes"');
  });
});
