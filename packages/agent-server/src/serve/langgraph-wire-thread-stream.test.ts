// The LangGraph SDK v3 thread-stream protocol over SSE on the LangGraph-wire mount: `POST /threads/{id}/commands` (JSON command in,
// JSON response out) and `POST /threads/{id}/stream/events` (a filtered SSE stream of protocol events with a thread-wide `seq`
// and a stable `event_id`). Raw wire requests against a real front server, Studio, worker and an omega-bridge/1 child (the bridge
// package's fake-bridge.mjs): a deterministic simulation, NOT a Python/LangGraph run. The official SDK clients are driven by
// langgraph-sdk-v3.integration.test.ts; the WebSocket transport by langgraph-wire-thread-stream-ws.test.ts. Wire shapes: @langchain/protocol 0.0.21 (the version @langchain/langgraph-sdk 1.17.0 uses).
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startAgentServer, type AgentServerHandle } from "./agent-server.js";
import { createThreadStreamTranslator, fromProtocolCommand, matchesThreadStreamFilter, type ProtocolEvent as Translated } from "./mounts/langgraph/thread-stream.js";

const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const FAKE_BRIDGE = fileURLToPath(new URL("../../../studio-adapter-bridge/test/fake-bridge.mjs", import.meta.url));
const TOKEN = "synthetic-thread-stream-token-0000000000000000";

interface ProtocolEvent { type: string; method: string; params: { namespace: string[]; timestamp: number; data: Record<string, unknown> }; seq: number; event_id: string }
interface Opened { readonly status: number; readonly headers: Headers; readonly events: ProtocolEvent[]; readonly raw: string[]; until(test: (event: ProtocolEvent) => boolean, ms?: number): Promise<ProtocolEvent>; open(): boolean; close(): void }

let server: AgentServerHandle | undefined;
let dir = "";
const streams: Opened[] = [];

beforeAll(async () => {
  await mkdir(SCRATCH, { recursive: true });
  dir = await mkdtemp(path.join(SCRATCH, "langgraph-thread-stream-"));
  await writeFile(path.join(dir, "agent.mjs"), readFileSync(FAKE_BRIDGE, "utf8"));
  const entries = [{ id: "graph", label: "Graph", framework: "langgraph", state: "native", streams: ["message"], interrupts: true }];
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({ entries: [], bridge: { command: [process.execPath, "agent.mjs", "--entries", JSON.stringify(entries)] } }));
  server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath: path.join(dir, "runs.sqlite"), env: { ...process.env, OMEGA_RUN_SOURCE: "check", OMEGA_DEPLOY_NAME: "" } });
}, 120_000);

afterAll(async () => {
  for (const stream of streams) stream.close();
  try { await server?.close(); } finally { if (dir !== "") await rm(dir, { recursive: true, force: true }); }
});

const headers = (extra: Record<string, string> = {}) => ({ "x-api-key": TOKEN, "content-type": "application/json", ...extra });
async function call(method: string, route: string, body?: unknown, extra: Record<string, string> = {}) {
  const response = await fetch(`${server!.url}${route}`, { method, headers: headers(extra), ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text();
  let json: unknown;
  try { json = JSON.parse(text); } catch { json = undefined; }
  return { status: response.status, headers: response.headers, text, json: json as Record<string, unknown> };
}
async function newThread(): Promise<string> {
  const created = await call("POST", "/threads", {});
  expect(created.status).toBe(200);
  return created.json.thread_id as string;
}
let commandId = 0;
const command = (thread: string, method: string, params: unknown, extra: Record<string, string> = {}) =>
  call("POST", `/threads/${encodeURIComponent(thread)}/commands`, { id: ++commandId, method, params }, extra);

/** Opens a v3 event stream and parses each SSE `data:` as one protocol event as it arrives; comments (heartbeats) are skipped. */
async function openStream(thread: string, body: Record<string, unknown>, extra: Record<string, string> = {}): Promise<Opened> {
  const abort = new AbortController();
  const response = await fetch(`${server!.url}/threads/${encodeURIComponent(thread)}/stream/events`, {
    method: "POST", headers: headers({ accept: "text/event-stream", ...extra }), body: JSON.stringify(body), signal: abort.signal
  });
  const events: ProtocolEvent[] = [], raw: string[] = [];
  const waiters: Array<() => void> = [];
  let ended = false;
  const wake = () => { for (const waiter of waiters.splice(0)) waiter(); };
  if (response.status === 200 && response.body !== null) {
    void (async () => {
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      try {
        for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
          buffer += decoder.decode(chunk.value, { stream: true }).replace(/\r\n?/g, "\n");
          let end: number;
          while ((end = buffer.indexOf("\n\n")) >= 0) {
            const block = buffer.slice(0, end); buffer = buffer.slice(end + 2);
            if (block === "" || block.split("\n").every(line => line.startsWith(":"))) continue;
            raw.push(block);
            const data = block.split("\n").filter(line => line.startsWith("data:")).map(line => line.slice(5).replace(/^ /, "")).join("\n");
            if (data !== "") events.push(JSON.parse(data) as ProtocolEvent);
            wake();
          }
        }
      } catch { /* aborted */ }
      ended = true; wake();
    })();
  } else { await response.text().catch(() => ""); ended = true; }
  const opened: Opened = {
    status: response.status, headers: response.headers, events, raw,
    until: async (test, ms = 30_000) => {
      const deadline = Date.now() + ms;
      for (;;) {
        const found = events.find(test);
        if (found !== undefined) return found;
        if (ended) throw new Error(`stream ended without the event; got ${JSON.stringify(events.map(e => [e.method, e.params?.data?.event ?? ""]))}`);
        if (Date.now() > deadline) throw new Error(`timed out; got ${JSON.stringify(events.map(e => [e.method, e.params?.data?.event ?? ""]))}`);
        await new Promise<void>(resolve => { waiters.push(resolve); setTimeout(resolve, 200); });
      }
    },
    open: () => !ended,
    close: () => abort.abort()
  };
  streams.push(opened);
  return opened;
}
const terminal = (event: ProtocolEvent) => event.method === "lifecycle" && event.params.namespace.length === 0 && ["completed", "failed", "interrupted"].includes(String(event.params.data.event));
const lifecycle = (name: string) => (event: ProtocolEvent) => event.method === "lifecycle" && event.params.namespace.length === 0 && event.params.data.event === name;
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

describe("LangGraph wire: the v3 thread-stream protocol over SSE (commands + stream/events)", () => {
  it("THREAD-STREAM-RUN: run.start answers the protocol envelope with the run id, and the stream sends started, values and completed with a thread-wide seq and an event_id", async () => {
    const thread = await newThread();
    const started = await command(thread, "run.start", { assistant_id: "graph", input: "hello" });
    expect(started.status).toBe(200);
    expect(started.json).toMatchObject({ type: "success", id: commandId });
    const runId = (started.json.result as Record<string, unknown>).run_id;
    expect(typeof runId).toBe("string");
    const stream = await openStream(thread, { channels: ["lifecycle", "values"] });
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toMatch(/^text\/event-stream/);
    await stream.until(lifecycle("completed"));
    const kinds = stream.events.map(event => event.method === "lifecycle" ? `lifecycle:${String(event.params.data.event)}` : event.method);
    expect(kinds[0]).toBe("lifecycle:started");
    expect(kinds.at(-1)).toBe("lifecycle:completed");
    expect(kinds).toContain("values");
    for (const event of stream.events) {
      expect(event.type).toBe("event");
      expect(Array.isArray(event.params.namespace)).toBe(true);
      expect(typeof event.params.timestamp).toBe("number");
      expect(Number.isSafeInteger(event.seq)).toBe(true);
      expect(typeof event.event_id).toBe("string");
    }
    const seqs = stream.events.map(event => event.seq);
    expect([...seqs].sort((a, b) => a - b)).toEqual(seqs);
    expect(new Set(seqs).size).toBe(seqs.length);
    expect(new Set(stream.events.map(event => event.event_id)).size).toBe(stream.events.length);
    // A run's own events only: every channel the filter did not name stays off the wire.
    expect(stream.events.every(event => event.method === "lifecycle" || event.method === "values")).toBe(true);
  });

  it("THREAD-STREAM-OPEN: the stream stays open after the run ends (heartbeats only), and the thread's next run arrives on the same connection", async () => {
    const thread = await newThread();
    const stream = await openStream(thread, { channels: ["lifecycle"] });
    expect(stream.status).toBe(200);
    await command(thread, "run.start", { assistant_id: "graph", input: "first" });
    await stream.until(lifecycle("completed"));
    await sleep(1500);
    expect(stream.open()).toBe(true);
    const second = await command(thread, "run.start", { assistant_id: "graph", input: "second" });
    expect(second.status).toBe(200);
    await stream.until(event => lifecycle("completed")(event) && event.seq > stream.events.find(lifecycle("completed"))!.seq);
    expect(stream.events.filter(lifecycle("started"))).toHaveLength(2);
    expect(stream.open()).toBe(true);
  });

  it("THREAD-STREAM-SINCE: a stream with `since` replays only the events after that seq, with the same seq and event_id; Last-Event-ID is the same cursor", async () => {
    const thread = await newThread();
    await command(thread, "run.start", { assistant_id: "graph", input: "replay me" });
    const all = await openStream(thread, { channels: ["lifecycle", "values", "updates", "messages"], since: 0 });
    await all.until(lifecycle("completed"));
    expect(all.events.length).toBeGreaterThan(2);
    const cursor = all.events[1]!.seq;
    const later = all.events.filter(event => event.seq > cursor).map(event => [event.seq, event.event_id]);
    const since = await openStream(thread, { channels: ["lifecycle", "values", "updates", "messages"], since: cursor });
    await since.until(lifecycle("completed"));
    expect(since.events.map(event => [event.seq, event.event_id])).toEqual(later);
    const header = await openStream(thread, { channels: ["lifecycle", "values", "updates", "messages"] }, { "last-event-id": String(cursor) });
    await header.until(lifecycle("completed"));
    expect(header.events.map(event => [event.seq, event.event_id])).toEqual(later);
    // Each SSE block carries its seq as the SSE id, so a browser EventSource resumes with it.
    expect(since.raw[0]).toMatch(new RegExp(`^id: ${String(later[0]![0])}\n`, "m"));
  });

  it("THREAD-STREAM-CURRENT-RUN: a stream with no cursor opened before run.start replays no earlier finished run, then follows the new run", async () => {
    const thread = await newThread();
    const old = await call("POST", `/threads/${thread}/runs/wait`, { assistant_id: "graph", input: "old run" });
    expect(old.status).toBe(200);
    const stream = await openStream(thread, { channels: ["lifecycle", "values"] });
    await sleep(800);
    expect(stream.events).toEqual([]);
    const started = await command(thread, "run.start", { assistant_id: "graph", input: "new run" });
    await stream.until(lifecycle("completed"));
    expect(stream.events.filter(lifecycle("started"))).toHaveLength(1);
    expect(stream.events.filter(lifecycle("completed"))).toHaveLength(1);
    expect(started.status).toBe(200);
  });

  it("THREAD-STREAM-LATE: a stream with no cursor opened after a fast run already ended still receives that run (the run.start it answered)", async () => {
    const thread = await newThread();
    await command(thread, "run.start", { assistant_id: "graph", input: "fast" });
    await sleep(1500);
    const stream = await openStream(thread, { channels: ["lifecycle", "values"] });
    await stream.until(lifecycle("completed"));
    expect(stream.events[0]).toMatchObject({ method: "lifecycle", params: { data: { event: "started" } } });
  });

  it("THREAD-STREAM-INTERRUPT: an interrupt sends input.requested (interrupt_id, payload) before lifecycle interrupted; input.respond resumes the run to completed on the same stream", async () => {
    const thread = await newThread();
    const stream = await openStream(thread, { channels: ["lifecycle", "input", "values"] });
    await command(thread, "run.start", { assistant_id: "graph", input: "please interrupt" });
    const interrupted = await stream.until(lifecycle("interrupted"));
    const requested = stream.events.find(event => event.method === "input.requested");
    expect(requested, JSON.stringify(stream.events)).toBeDefined();
    expect(requested!.seq).toBeLessThan(interrupted.seq);
    expect(typeof requested!.params.data.interrupt_id).toBe("string");
    expect(requested!.params.data.payload).toEqual({ question: "Approve?" });
    // langgraph_sdk (Python) reads `value`; the protocol and the JS SDK read `payload`: both are sent.
    expect(requested!.params.data.value).toEqual({ question: "Approve?" });
    const thread404 = await call("GET", `/threads/${thread}`);
    expect(thread404.json.status).toBe("interrupted");
    const responded = await command(thread, "input.respond", { namespace: [], interrupt_id: requested!.params.data.interrupt_id, response: "yes" });
    expect(responded.status).toBe(200);
    expect(responded.json).toMatchObject({ type: "success", id: commandId, result: {} });
    await stream.until(lifecycle("completed"));
    const state = await call("GET", `/threads/${thread}/state`);
    expect(JSON.stringify(state.json.values)).toContain("resumed: yes");
  });

  it("THREAD-STREAM-CANCEL: a run cancelled through the runs cancel route ends with lifecycle failed naming the cancel", async () => {
    const thread = await newThread();
    const stream = await openStream(thread, { channels: ["lifecycle"] });
    const started = await command(thread, "run.start", { assistant_id: "graph", input: "slow one" });
    const runId = (started.json.result as Record<string, unknown>).run_id as string;
    await stream.until(lifecycle("started"));
    const cancelled = await call("POST", `/threads/${thread}/runs/${runId}/cancel?wait=true&action=interrupt`);
    expect(cancelled.status).toBe(204);
    const end = await stream.until(terminal);
    expect(end.params.data.event).toBe("failed");
    expect(String(end.params.data.error)).toMatch(/cancel/i);
  });

  it("THREAD-STREAM-401: both routes refuse a missing or wrong credential with the server's existing challenge, before anything is read or run", async () => {
    const thread = await newThread();
    for (const route of [`/threads/${thread}/commands`, `/threads/${thread}/stream/events`]) {
      const missing = await fetch(`${server!.url}${route}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: 1, method: "run.start", params: { assistant_id: "graph", input: "x" } }) });
      expect(missing.status).toBe(401);
      expect(missing.headers.get("www-authenticate")).toBe('Bearer realm="omega-studio"');
      expect(await missing.json()).toEqual({ detail: "Unauthorized" });
      const wrong = await fetch(`${server!.url}${route}`, { method: "POST", headers: { "content-type": "application/json", "x-api-key": "wrong-key" }, body: JSON.stringify({ channels: ["values"] }) });
      expect(wrong.status).toBe(401);
      expect(wrong.headers.get("www-authenticate")).toBe('Bearer error="invalid_token"');
    }
    const runs = await call("GET", `/threads/${thread}/runs`);
    expect(runs.json).toEqual([]);
  });

  it("THREAD-STREAM-404: an unknown thread is 404 on the event stream and on input.respond; run.start creates the thread it names (lazily, as the protocol says)", async () => {
    const unknown = "00000000-0000-4000-8000-00000000abcd";
    const stream = await openStream(unknown, { channels: ["lifecycle"] });
    expect(stream.status).toBe(404);
    const respond = await command(unknown, "input.respond", { namespace: [], interrupt_id: "x", response: "y" });
    expect(respond.status).toBe(404);
    const minted = "00000000-0000-4000-8000-00000000abce";
    const started = await command(minted, "run.start", { assistant_id: "graph", input: "lazy" });
    expect(started.status).toBe(200);
    expect(started.json.type).toBe("success");
    const read = await call("GET", `/threads/${minted}`);
    expect(read.status).toBe(200);
  });

  it("THREAD-STREAM-ERRORS: an unknown command method answers the protocol error envelope; a body that is not a command is 422", async () => {
    const thread = await newThread();
    const unknown = await command(thread, "subscription.subscribe", { channels: ["values"] });
    expect(unknown.status).toBe(200);
    expect(unknown.json).toMatchObject({ type: "error", id: commandId, error: "unknown_command" });
    expect(typeof unknown.json.message).toBe("string");
    const invalid = await command(thread, "run.start", { input: "no assistant" });
    expect(invalid.status).toBe(200);
    expect(invalid.json).toMatchObject({ type: "error", id: commandId, error: "invalid_argument" });
    const notCommand = await call("POST", `/threads/${thread}/commands`, { method: "run.start" });
    expect(notCommand.status).toBe(422);
    const badFilter = await call("POST", `/threads/${thread}/stream/events`, { channels: "values" });
    expect(badFilter.status).toBe(422);
  });

  it("THREAD-STREAM-WS: a GET upgrade on the same path opens the WebSocket transport; a plain GET is 405", async () => {
    const thread = await newThread();
    const url = new URL(`${server!.url}/threads/${thread}/stream/events`);
    const answer = await new Promise<{ status: number; accept: string }>((resolve, reject) => {
      const req = httpRequest({ host: url.hostname, port: url.port, path: url.pathname, method: "GET",
        headers: { connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==", "x-api-key": TOKEN } });
      req.on("response", res => { res.resume(); res.on("end", () => resolve({ status: res.statusCode ?? 0, accept: "" })); });
      req.on("upgrade", (res, socket) => { socket.destroy(); resolve({ status: res.statusCode ?? 0, accept: String(res.headers["sec-websocket-accept"] ?? "") }); });
      req.on("error", reject);
      req.end();
    });
    expect(answer).toEqual({ status: 101, accept: "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=" });
    const plainGet = await call("GET", `/threads/${thread}/stream/events`);
    expect(plainGet.status).toBe(405);
    expect(plainGet.text).not.toContain("not supported yet");
  });
});

describe("the v3 thread-stream translation, as the official clients read it", () => {
  const event = (method: string, namespace: string[], data: Record<string, unknown> = {}): Translated =>
    ({ type: "event", method, params: { namespace, timestamp: 0, data }, seq: 1, event_id: "e" });

  it("THREAD-STREAM-FILTER: namespaces and depth match as the SDKs' isPrefixMatch does", () => {
    // No namespaces: every namespace, whatever the depth.
    expect(matchesThreadStreamFilter(event("values", ["child:t1"]), { channels: ["values"], depth: 0 })).toBe(true);
    // A segment with a task id matches exactly; one without matches the segment before its `:`.
    expect(matchesThreadStreamFilter(event("values", ["child:t2"]), { channels: ["values"], namespaces: [["child:t1"]] })).toBe(false);
    expect(matchesThreadStreamFilter(event("values", ["child:t1"]), { channels: ["values"], namespaces: [["child:t1"]] })).toBe(true);
    expect(matchesThreadStreamFilter(event("values", ["child:t2", "inner:x"]), { channels: ["values"], namespaces: [["child"]], depth: 0 })).toBe(false);
    expect(matchesThreadStreamFilter(event("values", ["child:t2", "inner:x"]), { channels: ["values"], namespaces: [["child"]], depth: 1 })).toBe(true);
    // Channels: input.requested is the input channel; a named custom event also matches custom:<name>.
    expect(matchesThreadStreamFilter(event("input.requested", []), { channels: ["input"] })).toBe(true);
    expect(matchesThreadStreamFilter(event("custom", [], { name: "progress", payload: 1 }), { channels: ["custom:progress"] })).toBe(true);
    expect(matchesThreadStreamFilter(event("custom", [], { name: "other", payload: 1 }), { channels: ["custom:progress"] })).toBe(false);
  });

  it("THREAD-STREAM-COMMANDS: the JS SDK's multitaskStrategy is carried; a LangGraph interrupt id is answered by id, another id by the value", () => {
    expect(fromProtocolCommand({ id: 4, method: "run.start", params: { assistant_id: "a", input: 1, multitaskStrategy: "enqueue", multitask_strategy: "enqueue" } }))
      .toEqual({ id: 4, method: "run.start", run: { assistant_id: "a", input: 1, if_not_exists: "create", multitask_strategy: "enqueue" } });
    const hex = "0123456789abcdef0123456789abcdef";
    expect(fromProtocolCommand({ id: 5, method: "input.respond", params: { namespace: [], interrupt_id: hex, response: "yes" } }))
      .toEqual({ id: 5, method: "input.respond", resume: { [hex]: "yes" }, interruptIds: [hex] });
    expect(fromProtocolCommand({ id: 6, method: "input.respond", params: { namespace: [], interrupt_id: "run:agent:0", response: "yes" } }))
      .toEqual({ id: 6, method: "input.respond", resume: "yes", interruptIds: ["run:agent:0"] });
    expect(fromProtocolCommand({ id: 7, method: "input.respond", params: { responses: [{ namespace: [], interrupt_id: "a", response: 1 }, { namespace: [], interrupt_id: "b", response: 2 }] } }))
      .toEqual({ id: 7, method: "input.respond", resume: { a: 1, b: 2 }, interruptIds: ["a", "b"] });
  });

  it("THREAD-STREAM-MESSAGES: every messages event names its message, a new message closes the one before it, and a pause then a cancel get increasing seqs", () => {
    const translate = createThreadStreamTranslator("t", () => 0);
    const frame = (seq: number, chunk: Record<string, unknown>) => translate("messages-tuple", JSON.stringify({ mode: "messages-tuple", runId: "r", seq, ns: null, data: [chunk, { langgraph_node: "speak" }] }));
    const out = [...frame(1, { type: "AIMessageChunk", id: "m1", content: "hel" }).events, ...frame(2, { type: "AIMessageChunk", id: "m1", content: "lo" }).events,
      ...frame(3, { type: "AIMessageChunk", id: "m2", content: "next" }).events];
    const messages = out.filter(e => e.method === "messages").map(e => e.params.data as Record<string, unknown>);
    expect(messages.map(m => [m.event, m.id])).toEqual([
      ["message-start", "m1"], ["content-block-start", "m1"], ["content-block-delta", "m1"], ["content-block-delta", "m1"],
      ["content-block-finish", "m1"], ["message-finish", "m1"], ["message-start", "m2"], ["content-block-start", "m2"], ["content-block-delta", "m2"]]);
    expect(messages[4]).toMatchObject({ content: { type: "text", text: "hello" } });
    const paused = translate("studio.end", JSON.stringify({ kind: "studio.end", runId: "r", status: "waiting" })).events;
    const cancelled = translate("studio.end", JSON.stringify({ kind: "studio.end", runId: "r", status: "cancelled" })).events;
    const pause = paused.find(e => e.method === "lifecycle")!, cancel = cancelled.find(e => e.method === "lifecycle")!;
    expect([pause.params.data, cancel.params.data]).toEqual([{ event: "interrupted" }, { event: "failed", error: "The run was cancelled." }]);
    expect(cancel.seq).toBeGreaterThan(pause.seq);
    const seqs = [...out, ...paused, ...cancelled].map(e => e.seq);
    expect(new Set(seqs).size).toBe(seqs.length);
  });
});

describe("the v3 thread stream under a project auth handler: the same decisions and tenancy as the thread run and thread stream routes", () => {
  let scoped: AgentServerHandle | undefined;
  let scopedDir = "";
  // `alice` and `bob` own the threads they create; thread reads, streams and runs are scoped to the caller's owner stamp.
  const SCOPED_AUTH = `
    export const auth = {
      authenticate: ({ headers }) => ({ kind: 'user', id: typeof headers['x-fixture-user'] === 'string' ? headers['x-fixture-user'] : 'alice' }),
      auth: { '*': request => {
        const user = request.principal.id;
        if (request.operationId === 'createThread') return { allow: true, metadata: { owner: user } };
        if (['streamThread', 'getThread', 'createThreadRun', 'listThreadRuns', 'resumeRun'].includes(request.operationId)) return { allow: true, filter: { owner: user } };
        return { allow: true };
      } }
    };
  `;
  beforeAll(async () => {
    scopedDir = await mkdtemp(path.join(SCRATCH, "langgraph-thread-stream-auth-"));
    await writeFile(path.join(scopedDir, "agent.mjs"), readFileSync(FAKE_BRIDGE, "utf8"));
    await writeFile(path.join(scopedDir, "auth.mjs"), SCOPED_AUTH);
    const entries = [{ id: "graph", label: "Graph", framework: "langgraph", state: "native", streams: ["message"], interrupts: true }];
    await writeFile(path.join(scopedDir, "omega.studio.json"), JSON.stringify({ entries: [], auth: { path: "./auth.mjs:auth" }, bridge: { command: [process.execPath, "agent.mjs", "--entries", JSON.stringify(entries)] } }));
    scoped = await startAgentServer({ projectPath: scopedDir, port: 0, token: TOKEN, storePath: path.join(scopedDir, "runs.sqlite"), env: { ...process.env, OMEGA_RUN_SOURCE: "check", OMEGA_DEPLOY_NAME: "" } });
  }, 120_000);
  afterAll(async () => { try { await scoped?.close(); } finally { if (scopedDir !== "") await rm(scopedDir, { recursive: true, force: true }); } });
  const as = (user: string) => ({ authorization: `Bearer ${TOKEN}`, "x-fixture-user": user, "content-type": "application/json" });
  const post = async (user: string, route: string, body: unknown) => {
    const response = await fetch(`${scoped!.url}${route}`, { method: "POST", headers: as(user), body: JSON.stringify(body) });
    const text = await response.text();
    let json: Record<string, unknown> | undefined;
    try { json = JSON.parse(text) as Record<string, unknown>; } catch { json = undefined; }
    return { status: response.status, json, text };
  };

  it("THREAD-STREAM-AUTH: the owner runs and streams; another caller gets the 404 the thread routes give; a command answered with an error envelope is not a 413", async () => {
    const created = await post("alice", "/threads", {});
    expect(created.status).toBe(200);
    const thread = created.json!.thread_id as string;
    const unknown = await post("alice", `/threads/${thread}/commands`, { id: 1, method: "state.get", params: { namespace: [] } });
    expect(unknown.status, unknown.text).toBe(200);
    expect(unknown.json).toMatchObject({ type: "error", id: 1, error: "not_supported" });
    const invalid = await post("alice", `/threads/${thread}/commands`, { id: 2, method: "run.start", params: { input: "x" } });
    expect(invalid.status, invalid.text).toBe(200);
    expect(invalid.json).toMatchObject({ type: "error", id: 2, error: "invalid_argument" });
    const started = await post("alice", `/threads/${thread}/commands`, { id: 3, method: "run.start", params: { assistant_id: "graph", input: "hello" } });
    expect(started.status, started.text).toBe(200);
    expect(started.json).toMatchObject({ type: "success", id: 3 });
    const own = await fetch(`${scoped!.url}/threads/${thread}/stream/events`, { method: "POST", headers: { ...as("alice"), accept: "text/event-stream" }, body: JSON.stringify({ channels: ["lifecycle"], since: 0 }) });
    expect(own.status).toBe(200);
    const reader = own.body!.getReader();
    let seen = "";
    const decoder = new TextDecoder();
    for (let chunk = await reader.read(); !chunk.done && !seen.includes('"completed"'); chunk = await reader.read()) seen += decoder.decode(chunk.value, { stream: true });
    await reader.cancel();
    expect(seen).toContain('"completed"');
    const foreign = await fetch(`${scoped!.url}/threads/${thread}/stream/events`, { method: "POST", headers: { ...as("bob"), accept: "text/event-stream" }, body: JSON.stringify({ channels: ["lifecycle"], since: 0 }) });
    expect(foreign.status).toBe(404);
    await foreign.text();
    const foreignStart = await post("bob", `/threads/${thread}/commands`, { id: 4, method: "run.start", params: { assistant_id: "graph", input: "mine now" } });
    expect([403, 404]).toContain(foreignStart.status);
    const foreignRespond = await post("bob", `/threads/${thread}/commands`, { id: 5, method: "input.respond", params: { namespace: [], interrupt_id: "x", response: "y" } });
    expect([403, 404]).toContain(foreignRespond.status);
  });
});
