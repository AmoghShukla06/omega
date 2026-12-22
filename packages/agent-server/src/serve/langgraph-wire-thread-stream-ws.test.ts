// The LangGraph SDK v3 thread-stream protocol over WebSocket on the LangGraph-wire mount: a GET upgrade on
// `/threads/{id}/stream/events` carries `subscription.subscribe` / `subscription.unsubscribe` and every other protocol command
// (the JS SDK sends `run.start` and `input.respond` over the socket), and pushes the same protocol events, with the same `seq` and
// `event_id`, that the SSE transport (`POST /threads/{id}/stream/events`) sends. Raw wire frames against a real front
// server, Studio, worker and an omega-bridge/1 child (the bridge package's fake-bridge.mjs): a deterministic simulation, NOT a
// Python/LangGraph run. The official SDK clients are driven over the WebSocket by langgraph-sdk-v3.integration.test.ts.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { connect as tcpConnect, type Socket } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startAgentServer, type AgentServerHandle } from "./agent-server.js";

const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const FAKE_BRIDGE = fileURLToPath(new URL("../../../studio-adapter-bridge/test/fake-bridge.mjs", import.meta.url));
const TOKEN = "synthetic-thread-stream-ws-token-00000000000000";
const ENTRIES = [{ id: "graph", label: "Graph", framework: "langgraph", state: "native", streams: ["message"], interrupts: true }];

type Json = Record<string, any>;
interface ProtocolEvent { type: "event"; method: string; params: { namespace: string[]; timestamp: number; data: Json }; seq: number; event_id: string }
interface Closed { readonly code: number; readonly reason: string }
/** One WebSocket client (Node's own WebSocket, so the handshake can carry a credential header as the SDKs' factories do). */
interface Ws {
  readonly frames: Json[];
  readonly events: ProtocolEvent[];
  readonly opened: Promise<boolean>;
  readonly closed: Promise<Closed>;
  send(value: unknown): void;
  /** Sends a protocol command with the next id and waits for the response frame that names that id. */
  command(method: string, params: unknown, ms?: number): Promise<Json>;
  until(test: (event: ProtocolEvent) => boolean, ms?: number): Promise<ProtocolEvent>;
  close(): void;
}

const sockets: Array<{ close(): void }> = [];
async function startServer(prefix: string, extra: { auth?: string } = {}): Promise<{ handle: AgentServerHandle; dir: string }> {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, prefix));
  await writeFile(path.join(dir, "agent.mjs"), readFileSync(FAKE_BRIDGE, "utf8"));
  if (extra.auth !== undefined) await writeFile(path.join(dir, "auth.mjs"), extra.auth);
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({ entries: [], ...(extra.auth === undefined ? {} : { auth: { path: "./auth.mjs:auth" } }),
    bridge: { command: [process.execPath, "agent.mjs", "--entries", JSON.stringify(ENTRIES)] } }));
  const handle = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath: path.join(dir, "runs.sqlite"), env: { ...process.env, OMEGA_RUN_SOURCE: "check", OMEGA_DEPLOY_NAME: "" } });
  return { handle, dir };
}

const wsUrl = (server: AgentServerHandle, thread: string) => `${server.url.replace(/^http/, "ws")}/threads/${encodeURIComponent(thread)}/stream/events`;
let commandId = 0;
function connect(server: AgentServerHandle, thread: string, headers: Record<string, string> = { "x-api-key": TOKEN }): Ws {
  const socket = new WebSocket(wsUrl(server, thread), { headers } as unknown as string[]);
  const frames: Json[] = [], events: ProtocolEvent[] = [];
  const waiters: Array<() => void> = [];
  const wake = () => { for (const waiter of waiters.splice(0)) waiter(); };
  let ended = false;
  const opened = new Promise<boolean>(resolve => {
    socket.addEventListener("open", () => resolve(true), { once: true });
    socket.addEventListener("close", () => resolve(false), { once: true });
  });
  const closed = new Promise<Closed>(resolve => socket.addEventListener("close", event => { ended = true; wake(); resolve({ code: event.code, reason: event.reason }); }, { once: true }));
  socket.addEventListener("error", () => { /* the close event reports it */ });
  socket.addEventListener("message", message => {
    const value = JSON.parse(String(message.data)) as Json;
    frames.push(value);
    if (value.type === "event") events.push(value as ProtocolEvent);
    wake();
  });
  const wait = async <T>(find: () => T | undefined, ms: number, what: string): Promise<T> => {
    const deadline = Date.now() + ms;
    for (;;) {
      const found = find();
      if (found !== undefined) return found;
      if (ended) throw new Error(`socket closed before ${what}; got ${JSON.stringify(frames.map(f => f.type === "event" ? [f.method, f.params?.data?.event ?? ""] : f))}`);
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}; got ${JSON.stringify(frames.map(f => f.type === "event" ? [f.method, f.params?.data?.event ?? ""] : f))}`);
      await new Promise<void>(resolve => { waiters.push(resolve); setTimeout(resolve, 200); });
    }
  };
  const ws: Ws = {
    frames, events, opened, closed,
    send: value => socket.send(typeof value === "string" ? value : JSON.stringify(value)),
    command: async (method, params, ms = 30_000) => {
      if (!await opened) throw new Error("the socket did not open");
      const id = ++commandId;
      socket.send(JSON.stringify({ id, method, params }));
      return await wait(() => frames.find(frame => frame.type !== "event" && frame.id === id), ms, `the response to ${method}`);
    },
    until: (test, ms = 30_000) => wait(() => events.find(test), ms, "the event"),
    close: () => socket.close()
  };
  sockets.push(ws);
  return ws;
}

/** A raw RFC 6455 client on a TCP socket, for what Node's WebSocket will not send (unmasked, binary, oversized frames, a stalled reader). */
interface Raw {
  readonly socket: Socket;
  readonly status: number;
  readonly head: string;
  /** Server frames as they arrive: opcode and payload. */
  readonly frames: Array<{ opcode: number; payload: Buffer }>;
  sendFrame(opcode: number, payload: Buffer | string, options?: { mask?: boolean; fin?: boolean }): void;
  next(test: (frame: { opcode: number; payload: Buffer }) => boolean, ms?: number): Promise<{ opcode: number; payload: Buffer }>;
  ended(): Promise<void>;
}
async function rawConnect(server: AgentServerHandle, thread: string, headers: Record<string, string> = { "x-api-key": TOKEN }, handshake: Record<string, string | undefined> = {}): Promise<Raw> {
  const url = new URL(server.url);
  const socket = tcpConnect({ host: url.hostname, port: Number(url.port) });
  await new Promise<void>((resolve, reject) => { socket.once("connect", resolve); socket.once("error", reject); });
  const fields: Record<string, string | undefined> = { host: url.host, connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": randomBytes(16).toString("base64"), ...headers, ...handshake };
  socket.write(`GET /threads/${encodeURIComponent(thread)}/stream/events HTTP/1.1\r\n${Object.entries(fields).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}: ${v}\r\n`).join("")}\r\n`);
  let buffer = Buffer.alloc(0);
  let head = "";
  const frames: Array<{ opcode: number; payload: Buffer }> = [];
  const waiters: Array<() => void> = [];
  let done = false;
  const wake = () => { for (const waiter of waiters.splice(0)) waiter(); };
  const status = await new Promise<number>((resolve, reject) => {
    const onData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      const end = buffer.indexOf("\r\n\r\n");
      if (end < 0) return;
      head = buffer.subarray(0, end).toString("latin1");
      buffer = buffer.subarray(end + 4);
      socket.off("data", onData);
      resolve(Number(/^HTTP\/1\.1 (\d{3})/.exec(head)?.[1] ?? 0));
    };
    socket.on("data", onData);
    socket.once("error", reject);
    socket.once("close", () => resolve(0));
  });
  const parse = () => {
    for (;;) {
      if (buffer.length < 2) return;
      const opcode = buffer[0]! & 0x0f;
      let length = buffer[1]! & 0x7f, offset = 2;
      if (length === 126) { if (buffer.length < 4) return; length = buffer.readUInt16BE(2); offset = 4; }
      else if (length === 127) { if (buffer.length < 10) return; length = Number(buffer.readBigUInt64BE(2)); offset = 10; }
      if (buffer.length < offset + length) return;
      frames.push({ opcode, payload: Buffer.from(buffer.subarray(offset, offset + length)) });
      buffer = buffer.subarray(offset + length);
    }
  };
  parse();
  socket.on("data", (chunk: Buffer) => { buffer = Buffer.concat([buffer, chunk]); parse(); wake(); });
  socket.on("close", () => { done = true; wake(); });
  socket.on("error", () => { /* close follows */ });
  const raw: Raw = {
    socket, status, head, frames,
    sendFrame: (opcode, payload, options = {}) => {
      const data = typeof payload === "string" ? Buffer.from(payload, "utf8") : payload;
      const mask = options.mask ?? true;
      const header: number[] = [(options.fin ?? true ? 0x80 : 0) | opcode];
      const maskBit = mask ? 0x80 : 0;
      if (data.length < 126) header.push(maskBit | data.length);
      else if (data.length < 65536) header.push(maskBit | 126, data.length >> 8, data.length & 0xff);
      else { header.push(maskBit | 127); const big = Buffer.alloc(8); big.writeBigUInt64BE(BigInt(data.length)); header.push(...big); }
      const key = randomBytes(4);
      const body = mask ? Buffer.from(data.map((byte, index) => byte ^ key[index % 4]!)) : data;
      socket.write(Buffer.concat([Buffer.from(header), ...(mask ? [key] : []), body]));
    },
    next: async (test, ms = 30_000) => {
      const deadline = Date.now() + ms;
      for (;;) {
        const found = frames.find(test);
        if (found !== undefined) return found;
        if (done) throw new Error(`socket closed; frames ${JSON.stringify(frames.map(f => [f.opcode, f.payload.toString("utf8").slice(0, 80)]))}`);
        if (Date.now() > deadline) throw new Error("timed out waiting for a frame");
        await new Promise<void>(resolve => { waiters.push(resolve); setTimeout(resolve, 200); });
      }
    },
    ended: () => new Promise<void>(resolve => { if (done) resolve(); else socket.once("close", () => resolve()); })
  };
  sockets.push({ close: () => socket.destroy() });
  return raw;
}
const closeCodeOf = (frame: { payload: Buffer }) => frame.payload.length >= 2 ? frame.payload.readUInt16BE(0) : 1005;
const textOf = (frame: { payload: Buffer }) => JSON.parse(frame.payload.toString("utf8")) as Json;

const lifecycle = (name: string) => (event: ProtocolEvent) => event.method === "lifecycle" && event.params.namespace.length === 0 && event.params.data.event === name;
const terminal = (event: ProtocolEvent) => event.method === "lifecycle" && event.params.namespace.length === 0 && ["completed", "failed"].includes(String(event.params.data.event));
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
/** The process-wide WebSocket counters the server keeps (open connections, subscriptions, queued bytes); read where the server runs. */
const socketStats = async (): Promise<Json> => (await import("./mounts/langgraph/thread-stream-ws.js")).threadStreamSocketStats() as unknown as Json;

async function call(server: AgentServerHandle, method: string, route: string, body?: unknown, extra: Record<string, string> = {}) {
  const response = await fetch(`${server.url}${route}`, { method, headers: { "x-api-key": TOKEN, "content-type": "application/json", ...extra }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text();
  let json: Json | undefined;
  try { json = JSON.parse(text) as Json; } catch { json = undefined; }
  return { status: response.status, headers: response.headers, text, json: json as Json };
}
/** The SSE transport's events for the same thread and filter, up to `stop` (the reference the WebSocket must equal). */
async function sseEvents(server: AgentServerHandle, thread: string, body: Json, stop: (event: ProtocolEvent) => boolean): Promise<ProtocolEvent[]> {
  const abort = new AbortController();
  const response = await fetch(`${server.url}/threads/${encodeURIComponent(thread)}/stream/events`, { method: "POST", headers: { "x-api-key": TOKEN, "content-type": "application/json", accept: "text/event-stream" }, body: JSON.stringify(body), signal: abort.signal });
  expect(response.status).toBe(200);
  const events: ProtocolEvent[] = [];
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const deadline = Date.now() + 30_000;
  try {
    while (Date.now() < deadline) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      let end: number, stopped = false;
      while ((end = buffer.indexOf("\n\n")) >= 0) {
        const block = buffer.slice(0, end); buffer = buffer.slice(end + 2);
        const data = block.split("\n").filter(line => line.startsWith("data:")).map(line => line.slice(5).replace(/^ /, "")).join("\n");
        if (data === "") continue;
        const event = JSON.parse(data) as ProtocolEvent;
        events.push(event);
        if (stop(event)) { stopped = true; break; }
      }
      if (stopped) break;
    }
  } finally { abort.abort(); }
  return events;
}

describe("LangGraph wire: the v3 thread-stream protocol over WebSocket (GET upgrade on /threads/{id}/stream/events)", () => {
  let server: AgentServerHandle | undefined;
  let dir = "";
  beforeAll(async () => { ({ handle: server, dir } = await startServer("langgraph-thread-stream-ws-")); }, 120_000);
  afterAll(async () => {
    for (const socket of sockets) socket.close();
    try { await server?.close(); } finally { if (dir !== "") await rm(dir, { recursive: true, force: true }); }
  });
  const newThread = async () => { const created = await call(server!, "POST", "/threads", {}); expect(created.status).toBe(200); return created.json.thread_id as string; };

  it("THREAD-STREAM-WS-RUN: subscribe, then run.start over the socket: the success envelopes, then started, values and completed with the SAME seq and event_id the SSE transport sends", async () => {
    const thread = await newThread();
    const ws = connect(server!, thread);
    expect(await ws.opened).toBe(true);
    const subscribed = await ws.command("subscription.subscribe", { channels: ["lifecycle", "values"] });
    expect(subscribed).toMatchObject({ type: "success", id: commandId });
    expect(typeof subscribed.result.subscription_id).toBe("string");
    const started = await ws.command("run.start", { assistant_id: "graph", input: "hello" });
    expect(started).toMatchObject({ type: "success", id: commandId });
    expect(typeof started.result.run_id).toBe("string");
    await ws.until(lifecycle("completed"));
    const kinds = ws.events.map(event => event.method === "lifecycle" ? `lifecycle:${String(event.params.data.event)}` : event.method);
    expect(kinds[0]).toBe("lifecycle:started");
    expect(kinds.at(-1)).toBe("lifecycle:completed");
    expect(kinds).toContain("values");
    expect(ws.events.every(event => event.method === "lifecycle" || event.method === "values")).toBe(true);
    const seqs = ws.events.map(event => event.seq);
    expect([...seqs].sort((a, b) => a - b)).toEqual(seqs);
    // One engine: the SSE transport replays the same events with the same numbering.
    const sse = await sseEvents(server!, thread, { channels: ["lifecycle", "values"], since: 0 }, lifecycle("completed"));
    expect(ws.events.map(event => [event.method, event.seq, event.event_id])).toEqual(sse.map(event => [event.method, event.seq, event.event_id]));
    // The subscription outlives the run: the thread's next run arrives on the same socket.
    await ws.command("run.start", { assistant_id: "graph", input: "second" });
    await ws.until(event => lifecycle("completed")(event) && event.seq > ws.events.find(lifecycle("completed"))!.seq);
    expect(ws.events.filter(lifecycle("started"))).toHaveLength(2);
    ws.close();
    expect([1000, 1005]).toContain((await ws.closed).code);
  });

  it("THREAD-STREAM-WS-SINCE: a subscription with `since` replays only the events after that seq, with the same seq and event_id", async () => {
    const thread = await newThread();
    await call(server!, "POST", `/threads/${thread}/commands`, { id: 1, method: "run.start", params: { assistant_id: "graph", input: "replay me" } });
    const channels = ["lifecycle", "values", "updates", "messages"];
    const all = connect(server!, thread);
    await all.command("subscription.subscribe", { channels, since: 0 });
    await all.until(lifecycle("completed"));
    expect(all.events.length).toBeGreaterThan(2);
    const cursor = all.events[1]!.seq;
    const later = all.events.filter(event => event.seq > cursor).map(event => [event.seq, event.event_id]);
    const since = connect(server!, thread);
    await since.command("subscription.subscribe", { channels, since: cursor });
    await since.until(lifecycle("completed"));
    expect(since.events.map(event => [event.seq, event.event_id])).toEqual(later);
  });

  it("THREAD-STREAM-WS-UNSUBSCRIBE: two subscriptions on one socket each get their own filter; an unsubscribed one stops; an unknown id is no_such_subscription", async () => {
    const thread = await newThread();
    const ws = connect(server!, thread);
    const a = await ws.command("subscription.subscribe", { channels: ["lifecycle"] });
    const b = await ws.command("subscription.subscribe", { channels: ["values"] });
    expect(a.result.subscription_id).not.toBe(b.result.subscription_id);
    await ws.command("run.start", { assistant_id: "graph", input: "two filters" });
    await ws.until(lifecycle("completed"));
    await sleep(300);
    expect(ws.events.some(event => event.method === "values")).toBe(true);
    const off = await ws.command("subscription.unsubscribe", { subscription_id: b.result.subscription_id });
    expect(off).toMatchObject({ type: "success", id: commandId });
    const before = ws.events.length;
    await ws.command("run.start", { assistant_id: "graph", input: "lifecycle only" });
    await ws.until(event => lifecycle("completed")(event) && ws.events.indexOf(event) >= before);
    await sleep(300);
    expect(ws.events.slice(before).every(event => event.method === "lifecycle")).toBe(true);
    const unknown = await ws.command("subscription.unsubscribe", { subscription_id: "no-such-subscription" });
    expect(unknown).toMatchObject({ type: "error", id: commandId, error: "no_such_subscription" });
  });

  it("THREAD-STREAM-WS-INTERRUPT: input.requested then lifecycle interrupted; input.respond over the socket resumes the run to completed", async () => {
    const thread = await newThread();
    const ws = connect(server!, thread);
    await ws.command("subscription.subscribe", { channels: ["lifecycle", "input", "values"] });
    await ws.command("run.start", { assistant_id: "graph", input: "please interrupt" });
    const interrupted = await ws.until(lifecycle("interrupted"));
    const requested = ws.events.find(event => event.method === "input.requested");
    expect(requested, JSON.stringify(ws.events)).toBeDefined();
    expect(requested!.seq).toBeLessThan(interrupted.seq);
    expect(requested!.params.data.payload).toEqual({ question: "Approve?" });
    const responded = await ws.command("input.respond", { namespace: [], interrupt_id: requested!.params.data.interrupt_id, response: "yes" });
    expect(responded).toMatchObject({ type: "success", id: commandId, result: {} });
    await ws.until(lifecycle("completed"));
    const state = await call(server!, "GET", `/threads/${thread}/state`);
    expect(JSON.stringify(state.json.values)).toContain("resumed: yes");
    // A second answer to the same interrupt is the error envelope the HTTP command route answers, on the socket.
    const again = await ws.command("input.respond", { namespace: [], interrupt_id: requested!.params.data.interrupt_id, response: "again" });
    expect(again).toMatchObject({ type: "error", id: commandId });
  });

  it("THREAD-STREAM-WS-CANCEL: a run cancelled through the runs cancel route ends with lifecycle failed naming the cancel, on the socket", async () => {
    const thread = await newThread();
    const ws = connect(server!, thread);
    await ws.command("subscription.subscribe", { channels: ["lifecycle"] });
    const started = await ws.command("run.start", { assistant_id: "graph", input: "slow one" });
    await ws.until(lifecycle("started"));
    const cancelled = await call(server!, "POST", `/threads/${thread}/runs/${started.result.run_id as string}/cancel?wait=true&action=interrupt`);
    expect(cancelled.status).toBe(204);
    const end = await ws.until(terminal);
    expect(end.params.data.event).toBe("failed");
    expect(String(end.params.data.error)).toMatch(/cancel/i);
  });

  it("THREAD-STREAM-WS-401: a missing or wrong credential gets the HTTP routes' refusal as close 4401, nothing is read or run, and no credential reaches the logs", async () => {
    const thread = await newThread();
    const wrong = "wrong-ws-key-" + randomBytes(8).toString("hex");
    const written: string[] = [];
    const [out, err] = [process.stdout.write.bind(process.stdout), process.stderr.write.bind(process.stderr)];
    process.stdout.write = ((chunk: unknown, ...rest: unknown[]) => { written.push(String(chunk)); return (out as (...a: unknown[]) => boolean)(chunk, ...rest); }) as typeof process.stdout.write;
    process.stderr.write = ((chunk: unknown, ...rest: unknown[]) => { written.push(String(chunk)); return (err as (...a: unknown[]) => boolean)(chunk, ...rest); }) as typeof process.stderr.write;
    try {
      for (const headers of [{}, { "x-api-key": wrong }, { authorization: `Bearer ${wrong}` }]) {
        const ws = connect(server!, thread, headers);
        // The JS SDK sends its first command as soon as the socket opens; the refusal must reach it as a close code it reads as 401.
        if (await ws.opened) ws.send({ id: 1, method: "run.start", params: { assistant_id: "graph", input: "must not run" } });
        const closed = await ws.closed;
        expect(closed.code).toBe(4401);
        expect(closed.reason).toBe("Unauthorized");
        expect(ws.events).toEqual([]);
      }
      const raw = await rawConnect(server!, thread, { "x-api-key": wrong });
      expect(raw.status).toBe(101);
      raw.sendFrame(1, JSON.stringify({ id: 1, method: "subscription.subscribe", params: { channels: ["lifecycle"] } }));
      const close = await raw.next(frame => frame.opcode === 8);
      expect(closeCodeOf(close)).toBe(4401);
      expect(raw.frames.filter(frame => frame.opcode === 1)).toEqual([]);
    } finally {
      process.stdout.write = out as typeof process.stdout.write;
      process.stderr.write = err as typeof process.stderr.write;
    }
    expect(written.join("")).not.toContain(wrong);
    expect(written.join("")).not.toContain(TOKEN);
    const runs = await call(server!, "GET", `/threads/${thread}/runs`);
    expect(runs.json).toEqual([]);
  });

  it("THREAD-STREAM-WS-404: an unknown thread's subscription is no_such_run then close 4404; input.respond there is no_such_run on an open socket; run.start over the socket creates the thread it names", async () => {
    const unknown = "00000000-0000-4000-8000-00000000f404";
    const ws = connect(server!, unknown);
    expect(await ws.opened).toBe(true);
    const subscribed = await ws.command("subscription.subscribe", { channels: ["lifecycle"] });
    expect(subscribed).toMatchObject({ type: "error", id: commandId, error: "no_such_run" });
    expect((await ws.closed).code).toBe(4404);
    const commands = connect(server!, unknown);
    const respond = await commands.command("input.respond", { namespace: [], interrupt_id: "x", response: "y" });
    expect(respond).toMatchObject({ type: "error", id: commandId, error: "no_such_run" });
    const minted = "00000000-0000-4000-8000-00000000f405";
    const lazy = connect(server!, minted);
    const started = await lazy.command("run.start", { assistant_id: "graph", input: "lazy" });
    expect(started).toMatchObject({ type: "success", id: commandId });
    await lazy.command("subscription.subscribe", { channels: ["lifecycle"] });
    await lazy.until(lifecycle("completed"));
    expect((await call(server!, "GET", `/threads/${minted}`)).status).toBe(200);
  });

  it("THREAD-STREAM-WS-ERRORS: a frame that is not a command, an unknown method, subscription.reconnect and an invalid filter answer the protocol error envelope", async () => {
    const thread = await newThread();
    const ws = connect(server!, thread);
    await ws.opened;
    ws.send("not json");
    ws.send({ method: "run.start" });
    const unknown = await ws.command("no.such.method", {});
    expect(unknown).toMatchObject({ type: "error", id: commandId, error: "unknown_command" });
    const nulls = ws.frames.filter(frame => frame.type === "error" && frame.id === null);
    expect(nulls.map(frame => frame.error)).toEqual(["invalid_argument", "invalid_argument"]);
    const reconnect = await ws.command("subscription.reconnect", { run_id: "r" });
    expect(reconnect).toMatchObject({ type: "error", id: commandId, error: "not_supported" });
    const invalidStart = await ws.command("run.start", { input: "no assistant" });
    expect(invalidStart).toMatchObject({ type: "error", id: commandId, error: "invalid_argument" });
    const badFilter = await ws.command("subscription.subscribe", { channels: "values" });
    expect(badFilter).toMatchObject({ type: "error", id: commandId, error: "invalid_argument" });
    expect((await ws.closed).code).toBe(4422);
  });

  it("THREAD-STREAM-WS-FRAMES: ping is answered with pong; binary, unmasked and oversized frames close 1003, 1002 and 1009", async () => {
    const thread = await newThread();
    const ping = await rawConnect(server!, thread);
    expect(ping.status).toBe(101);
    expect(ping.head).toMatch(/\r\nsec-websocket-accept: /i);
    ping.sendFrame(9, "heartbeat");
    const pong = await ping.next(frame => frame.opcode === 10);
    expect(pong.payload.toString()).toBe("heartbeat");
    ping.sendFrame(1, JSON.stringify({ id: 7, method: "subscription.subscribe", params: { channels: ["lifecycle"] } }));
    expect(textOf(await ping.next(frame => frame.opcode === 1))).toMatchObject({ type: "success", id: 7 });
    ping.sendFrame(8, Buffer.from([0x03, 0xe8]));
    expect(closeCodeOf(await ping.next(frame => frame.opcode === 8))).toBe(1000);
    await ping.ended();
    for (const [send, code] of [
      [(raw: Raw) => raw.sendFrame(2, Buffer.from([1, 2, 3])), 1003],
      [(raw: Raw) => raw.sendFrame(1, "{}", { mask: false }), 1002],
      [(raw: Raw) => raw.sendFrame(1, Buffer.alloc(2 * 1024 * 1024, 0x20)), 1009]
    ] as const) {
      const raw = await rawConnect(server!, thread);
      expect(raw.status).toBe(101);
      send(raw);
      expect(closeCodeOf(await raw.next(frame => frame.opcode === 8))).toBe(code);
      await raw.ended();
    }
  });

  it("THREAD-STREAM-WS-HANDSHAKE: a bad version is 426, a missing key is 400, a plain GET is 405 naming both transports", async () => {
    const thread = await newThread();
    const version = await rawConnect(server!, thread, { "x-api-key": TOKEN }, { "sec-websocket-version": "8" });
    expect(version.status).toBe(426);
    expect(version.head).toMatch(/\r\nsec-websocket-version: 13/i);
    const key = await rawConnect(server!, thread, { "x-api-key": TOKEN }, { "sec-websocket-key": undefined });
    expect(key.status).toBe(400);
    // A browser page on an origin the server does not allow is refused as its HTTP requests are (403), here as close 4403.
    const foreign = await rawConnect(server!, thread, { "x-api-key": TOKEN, origin: "https://not-allowed.example" });
    expect(foreign.status).toBe(101);
    foreign.sendFrame(1, JSON.stringify({ id: 1, method: "subscription.subscribe", params: { channels: ["lifecycle"] } }));
    expect(closeCodeOf(await foreign.next(frame => frame.opcode === 8))).toBe(4403);
    const plain = await call(server!, "GET", `/threads/${thread}/stream/events`);
    expect(plain.status).toBe(405);
    expect(plain.text).toContain("WebSocket");
    expect(plain.text).not.toContain("not supported yet");
  });

  it("THREAD-STREAM-WS-DISCONNECT: a client that drops mid-run leaves no connection or subscription behind, and the run still completes", async () => {
    const thread = await newThread();
    // The counters are process-wide: this socket's own are what it adds to them.
    const baseline = await socketStats();
    const raw = await rawConnect(server!, thread);
    raw.sendFrame(1, JSON.stringify({ id: 1, method: "subscription.subscribe", params: { channels: ["lifecycle"] } }));
    await raw.next(frame => frame.opcode === 1 && textOf(frame).id === 1);
    raw.sendFrame(1, JSON.stringify({ id: 2, method: "run.start", params: { assistant_id: "graph", input: "slow one" } }));
    const started = textOf(await raw.next(frame => frame.opcode === 1 && textOf(frame).id === 2));
    expect(started).toMatchObject({ type: "success", id: 2 });
    await raw.next(frame => frame.opcode === 1 && textOf(frame).method === "lifecycle");
    const during = await socketStats();
    expect(during.connections).toBe(baseline.connections + 1);
    expect(during.subscriptions).toBe(baseline.subscriptions + 1);
    raw.socket.destroy();
    const deadline = Date.now() + 10_000;
    for (let stats = await socketStats(); stats.connections !== baseline.connections || stats.subscriptions !== baseline.subscriptions; stats = await socketStats()) {
      if (Date.now() > deadline) throw new Error(`the server kept the dropped socket: ${JSON.stringify(stats)}`);
      await sleep(100);
    }
    const runId = started.result.run_id as string;
    let status = "";
    for (const end = Date.now() + 25_000; Date.now() < end && !["success", "error", "interrupted"].includes(status); await sleep(250)) {
      status = String((await call(server!, "GET", `/threads/${thread}/runs/${runId}`)).json?.status ?? "");
    }
    expect(status).toBe("success");
  }, 45_000);

  it("THREAD-STREAM-WS-BACKPRESSURE: a reader that stops reading does not grow the server's queue past its bound, and then receives every event", async () => {
    const { THREAD_STREAM_SOCKET_LIMITS } = await import("./mounts/langgraph/thread-stream-ws.js");
    const thread = await newThread();
    // Four runs of about 30 KB each (the thread's values echo the input, and each run carries the thread's history to the bridge,
    // so the thread stays small): about 250 KB of events to replay.
    const big = "x".repeat(30 * 1024);
    for (let index = 0; index < 4; index += 1) {
      const done = await call(server!, "POST", `/threads/${thread}/runs/wait`, { assistant_id: "graph", input: `${index} ${big}` });
      expect(done.status).toBe(200);
    }
    const channels = ["lifecycle", "values", "updates", "messages"];
    const reference = await sseEvents(server!, thread, { channels, since: 0 }, event => terminal(event) && event.seq >= 4 * 2 ** 32);
    const total = reference.reduce((sum, event) => sum + JSON.stringify(event).length, 0);
    expect(total).toBeGreaterThan(200 * 1024);
    // Sixteen subscriptions (the most one connection may open) replaying it at once on one socket the client stops reading: far
    // more than the socket buffers hold.
    const SUBSCRIPTIONS = THREAD_STREAM_SOCKET_LIMITS.maxSubscriptions;
    const raw = await rawConnect(server!, thread);
    raw.socket.pause();
    for (let id = 1; id <= SUBSCRIPTIONS; id += 1) raw.sendFrame(1, JSON.stringify({ id, method: "subscription.subscribe", params: { channels, since: 0 } }));
    let stalled = await socketStats();
    for (const end = Date.now() + 10_000; Date.now() < end && stalled.pausedSubscriptions < SUBSCRIPTIONS; await sleep(100)) stalled = await socketStats();
    expect(stalled.pausedSubscriptions).toBe(SUBSCRIPTIONS);
    await sleep(1000);
    stalled = await socketStats();
    expect(stalled.maxQueuedBytes).toBeLessThanOrEqual(THREAD_STREAM_SOCKET_LIMITS.highWaterMark + THREAD_STREAM_SOCKET_LIMITS.maxMessageBytes);
    raw.socket.resume();
    const last = reference.at(-1)!;
    const count = (seq: number) => raw.frames.filter(frame => frame.opcode === 1 && textOf(frame).seq === seq).length;
    for (const end = Date.now() + 60_000; count(last.seq) < SUBSCRIPTIONS; await sleep(200)) if (Date.now() > end) throw new Error(`only ${String(count(last.seq))} subscriptions finished`);
    const got = raw.frames.filter(frame => frame.opcode === 1).map(textOf).filter(frame => frame.type === "event");
    expect(got).toHaveLength(SUBSCRIPTIONS * reference.length);
    const times = new Map<string, number>();
    for (const event of got) times.set(event.event_id as string, (times.get(event.event_id as string) ?? 0) + 1);
    expect(new Set(times.values())).toEqual(new Set([SUBSCRIPTIONS]));
    expect([...times.keys()].sort()).toEqual(reference.map(event => event.event_id).sort());
    expect((await socketStats()).pausedSubscriptions).toBe(0);
    raw.socket.destroy();
  }, 120_000);
});

describe("the v3 thread stream over WebSocket under a project auth handler: the HTTP routes' decisions and tenancy", () => {
  let scoped: AgentServerHandle | undefined;
  let scopedDir = "";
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
  beforeAll(async () => { ({ handle: scoped, dir: scopedDir } = await startServer("langgraph-thread-stream-ws-auth-", { auth: SCOPED_AUTH })); }, 120_000);
  afterAll(async () => { try { await scoped?.close(); } finally { if (scopedDir !== "") await rm(scopedDir, { recursive: true, force: true }); } });
  const as = (user: string) => ({ authorization: `Bearer ${TOKEN}`, "x-fixture-user": user });

  it("THREAD-STREAM-WS-AUTH: the owner subscribes and runs over the socket; another caller's subscription closes 4404 and its commands get error envelopes, as the HTTP routes refuse them", async () => {
    const created = await fetch(`${scoped!.url}/threads`, { method: "POST", headers: { ...as("alice"), "content-type": "application/json" }, body: "{}" });
    expect(created.status).toBe(200);
    const thread = ((await created.json()) as Json).thread_id as string;
    const own = connect(scoped!, thread, as("alice"));
    expect(await own.command("subscription.subscribe", { channels: ["lifecycle"] })).toMatchObject({ type: "success" });
    expect(await own.command("run.start", { assistant_id: "graph", input: "hello" })).toMatchObject({ type: "success" });
    await own.until(lifecycle("completed"));
    const start = await connect(scoped!, thread, as("bob")).command("run.start", { assistant_id: "graph", input: "mine now" });
    expect(start).toMatchObject({ type: "error", id: commandId });
    expect(["no_such_run", "permission_denied"]).toContain(start.error);
    const respond = await connect(scoped!, thread, as("bob")).command("input.respond", { namespace: [], interrupt_id: "x", response: "y" });
    expect(respond).toMatchObject({ type: "error", id: commandId });
    expect(["no_such_run", "permission_denied"]).toContain(respond.error);
    const foreign = connect(scoped!, thread, as("bob"));
    const subscribed = await foreign.command("subscription.subscribe", { channels: ["lifecycle"], since: 0 });
    expect(subscribed).toMatchObject({ type: "error", error: "no_such_run" });
    expect((await foreign.closed).code).toBe(4404);
    expect(foreign.events).toEqual([]);
    const runs = await fetch(`${scoped!.url}/threads/${thread}/runs`, { headers: as("alice") });
    expect(((await runs.json()) as unknown[]).length).toBe(1);
  });
});

describe("the WebSocket connections end with the server", () => {
  it("THREAD-STREAM-WS-SHUTDOWN: closing the server closes its sockets with 1001 and does not wait on them", async () => {
    const { handle, dir } = await startServer("langgraph-thread-stream-ws-close-");
    try {
      const created = await call(handle, "POST", "/threads", {});
      const ws = connect(handle, created.json.thread_id as string);
      await ws.command("subscription.subscribe", { channels: ["lifecycle"] });
      const started = Date.now();
      await handle.close();
      expect(Date.now() - started).toBeLessThan(15_000);
      expect((await ws.closed).code).toBe(1001);
    } finally { await rm(dir, { recursive: true, force: true }); }
  }, 120_000);
});
