// The official @langchain/langgraph-sdk (JS) v3 thread-stream protocol over SSE and over WebSocket against omega serve's
// LangGraph-wire mount.
// Usage: node driver.mjs URL KEY (run from a folder whose node_modules holds the SDK pinned in
// packages/agent-server/src/serve/langgraph-sdk-v3/js/package-lock.json). A test fixture: only
// src/serve/langgraph-sdk-v3.integration.test.ts runs it, as its own process, so it lives outside the package's src.
// Prints one line `ROWS:{name: {outcome, status, detail}}`. Each row drives the SDK's own client (`client.threads.stream`,
// `thread.run.start`, `thread.values`, `thread.output`, `thread.subscribe`, `thread.input.respond`) or its own SSE transport
// (`ProtocolSseTransportAdapter`), with no request built by hand. The `ws-` rows drive the same client over the SDK's own
// WebSocket transport (`ProtocolWebSocketTransportAdapter`, every command and subscription on the socket). The SDK refuses
// `defaultHeaders` on that transport (a browser WebSocket cannot send headers), so the credential rides the handshake through the
// SDK's `webSocketFactory` hook: Node's WebSocket with the `x-api-key` header.
import { Client, ProtocolSseTransportAdapter, ProtocolWebSocketTransportAdapter } from "@langchain/langgraph-sdk";

const [URL_, KEY] = process.argv.slice(2);
const INPUT = { steps: ["input"], note: "" };
const ROWS = {};
const STATE = {};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const check = (condition, detail) => { if (!condition) throw Object.assign(new Error(JSON.stringify(detail).slice(0, 500)), { assertion: true }); };
const withTimeout = (promise, ms) => Promise.race([promise, sleep(ms).then(() => { throw new Error(`timed out after ${ms} ms`); })]);
async function row(name, fn) {
  try {
    const detail = await withTimeout(fn(), 90_000);
    ROWS[name] = { outcome: "pass", status: null, detail: JSON.stringify(detail ?? null).slice(0, 600) };
  } catch (error) {
    ROWS[name] = { outcome: "error", status: error?.assertion ? null : typeof error?.status === "number" ? error.status : null, detail: String(error?.message ?? error).slice(0, 600) };
  }
}
const rootTerminal = (event) => event.method === "lifecycle" && event.params.namespace.length === 0 && ["completed", "failed"].includes(event.params.data.event);
const transportFor = (threadId, key = KEY) => new ProtocolSseTransportAdapter({ apiUrl: URL_, threadId, defaultHeaders: { "x-api-key": key }, maxReconnectAttempts: 0 });
/** The events of one SDK event stream up to the first root terminal lifecycle event (the stream itself stays open). */
async function collect(transport, params) {
  const handle = transport.openEventStream(params);
  await withTimeout(handle.ready, 15_000);
  const got = [];
  try {
    for await (const event of handle.events) { got.push(event); if (rootTerminal(event)) break; }
  } finally { handle.close(); }
  return got;
}

await row("complete", async () => {
  const client = new Client({ apiUrl: URL_, apiKey: KEY });
  const thread = await client.threads.create();
  const stream = client.threads.stream(thread.thread_id, { assistantId: "plain", transport: "sse" });
  try {
    const started = await stream.run.start({ input: INPUT });
    check(typeof started?.run_id === "string", started);
    const snapshots = [];
    for await (const value of stream.values) snapshots.push(value);
    const output = await stream.output;
    check(JSON.stringify(output?.steps) === JSON.stringify(["input", "before", "finish"]), output);
    STATE.complete = thread.thread_id;
    return { run_id: started.run_id, steps: output.steps, values: snapshots.length };
  } finally { await stream.close(); }
});

await row("resume-since", async () => {
  check(STATE.complete !== undefined, "the complete row did not run");
  const channels = ["lifecycle", "values", "updates"];
  const full = await collect(transportFor(STATE.complete), { channels, since: 0 });
  check(full.length > 3, full);
  const seqs = full.map((event) => event.seq);
  check(JSON.stringify(seqs) === JSON.stringify([...seqs].sort((a, b) => a - b)) && new Set(seqs).size === seqs.length, seqs);
  const cursor = full[1].seq;
  const later = await collect(transportFor(STATE.complete), { channels, since: cursor });
  const want = full.filter((event) => event.seq > cursor).map((event) => [event.seq, event.event_id]);
  check(JSON.stringify(later.map((event) => [event.seq, event.event_id])) === JSON.stringify(want), { want, got: later });
  return { replayed: full.length, after_cursor: later.length };
});

await row("interrupt-resume", async () => {
  const client = new Client({ apiUrl: URL_, apiKey: KEY });
  const thread = await client.threads.create();
  const stream = client.threads.stream(thread.thread_id, { assistantId: "agent", transport: "sse" });
  try {
    const subscription = await stream.subscribe({ channels: ["lifecycle", "values"] });
    const untilTerminal = async () => { let last; for await (const event of subscription) if (event.method === "values") last = event.params.data; return last; };
    await stream.run.start({ input: INPUT });
    await untilTerminal();
    check(stream.interrupted === true && stream.interrupts.length === 1, { interrupted: stream.interrupted, interrupts: stream.interrupts });
    const [pending] = stream.interrupts;
    check(JSON.stringify(pending.payload) === JSON.stringify({ question: "Approve?" }), pending);
    await stream.input.respond({ namespace: pending.namespace, interrupt_id: pending.interruptId, response: "yes" });
    const final = await untilTerminal();
    check(JSON.stringify(final?.steps?.slice(-2)) === JSON.stringify(["ask:yes", "finish"]), final);
    return { interrupt: pending.payload, steps: final.steps };
  } finally { await stream.close(); }
});

await row("cancelled", async () => {
  const client = new Client({ apiUrl: URL_, apiKey: KEY });
  const thread = await client.threads.create();
  const stream = client.threads.stream(thread.thread_id, { assistantId: "slow", transport: "sse" });
  try {
    const subscription = await stream.subscribe({ channels: ["lifecycle"] });
    const started = await stream.run.start({ input: INPUT });
    await sleep(500);
    await client.runs.cancel(thread.thread_id, started.run_id, false, "interrupt");
    let last;
    for await (const event of subscription) last = event;
    check(last?.params?.namespace?.length === 0 && last.params.data.event === "failed" && /cancel/i.test(String(last.params.data.error)), last);
    return { lifecycle: last.params.data };
  } finally { await stream.close(); }
});

await row("auth-401", async () => {
  const bad = new Client({ apiUrl: URL_, apiKey: "not-the-deployment-key" });
  const stream = bad.threads.stream(crypto.randomUUID(), { assistantId: "plain", transport: "sse" });
  let command;
  try { await stream.run.start({ input: INPUT }); } catch (error) { command = error?.status; } finally { await stream.close(); }
  check(command === 401, { command });
  const handle = transportFor(crypto.randomUUID(), "not-the-deployment-key").openEventStream({ channels: ["lifecycle"] });
  let events;
  try { await withTimeout(handle.ready, 15_000); } catch (error) { events = error?.status; } finally { handle.close(); }
  check(events === 401, { events });
  return { commands: command, "stream/events": events };
});

await row("unknown-thread-404", async () => {
  const transport = transportFor(crypto.randomUUID());
  const handle = transport.openEventStream({ channels: ["lifecycle", "values"] });
  let events, command;
  try { await withTimeout(handle.ready, 15_000); } catch (error) { events = error?.status; } finally { handle.close(); }
  try { await transport.send({ id: 1, method: "input.respond", params: { namespace: [], interrupt_id: "x", response: "y" } }); } catch (error) { command = error?.status; }
  await transport.close();
  check(events === 404 && command === 404, { events, command });
  return { "stream/events": events, "input.respond": command };
});

// --- The WebSocket transport ---
const wsTransportFor = (threadId, key = KEY) => new ProtocolWebSocketTransportAdapter({
  apiUrl: URL_, threadId, maxReconnectAttempts: 0, webSocketFactory: (url) => new WebSocket(url, { headers: { "x-api-key": key } })
});
let wsCommandId = 0;
/** One subscription on the SDK's WebSocket transport: its response, then its events up to the first root terminal lifecycle event. */
async function collectWs(threadId, params, { delayMs = 0 } = {}) {
  const transport = wsTransportFor(threadId);
  await withTimeout(transport.open(), 15_000);
  try {
    const response = await withTimeout(transport.send({ id: ++wsCommandId, method: "subscription.subscribe", params }), 15_000);
    check(response?.type === "success" && typeof response.result?.subscription_id === "string", response);
    const got = [];
    for await (const event of transport.events()) {
      got.push(event);
      if (delayMs > 0) await sleep(delayMs);
      if (rootTerminal(event)) break;
    }
    return got;
  } finally { await transport.close(); }
}

await row("ws-complete", async () => {
  const client = new Client({ apiUrl: URL_, apiKey: KEY });
  const thread = await client.threads.create();
  const stream = client.threads.stream(thread.thread_id, { assistantId: "plain", transport: wsTransportFor(thread.thread_id) });
  try {
    const started = await stream.run.start({ input: INPUT });
    check(typeof started?.run_id === "string", started);
    const snapshots = [];
    for await (const value of stream.values) snapshots.push(value);
    const output = await stream.output;
    check(JSON.stringify(output?.steps) === JSON.stringify(["input", "before", "finish"]), output);
    STATE.wsComplete = thread.thread_id;
    return { run_id: started.run_id, steps: output.steps, values: snapshots.length };
  } finally { await stream.close(); }
});

await row("ws-resume-since", async () => {
  check(STATE.wsComplete !== undefined, "the ws-complete row did not run");
  const channels = ["lifecycle", "values", "updates"];
  const full = await collectWs(STATE.wsComplete, { channels, since: 0 });
  check(full.length > 3, full);
  const seqs = full.map((event) => event.seq);
  check(JSON.stringify(seqs) === JSON.stringify([...seqs].sort((a, b) => a - b)) && new Set(seqs).size === seqs.length, seqs);
  // The same events, with the same seq and event_id, as the SSE transport replays.
  const sse = await collect(transportFor(STATE.wsComplete), { channels, since: 0 });
  check(JSON.stringify(full.map((event) => [event.seq, event.event_id])) === JSON.stringify(sse.map((event) => [event.seq, event.event_id])), { ws: full.length, sse: sse.length });
  const cursor = full[1].seq;
  const later = await collectWs(STATE.wsComplete, { channels, since: cursor });
  const want = full.filter((event) => event.seq > cursor).map((event) => [event.seq, event.event_id]);
  check(JSON.stringify(later.map((event) => [event.seq, event.event_id])) === JSON.stringify(want), { want, got: later });
  return { replayed: full.length, after_cursor: later.length };
});

await row("ws-interrupt-resume", async () => {
  const client = new Client({ apiUrl: URL_, apiKey: KEY });
  const thread = await client.threads.create();
  const stream = client.threads.stream(thread.thread_id, { assistantId: "agent", transport: wsTransportFor(thread.thread_id) });
  try {
    const subscription = await stream.subscribe({ channels: ["lifecycle", "values"] });
    const untilTerminal = async () => { let last; for await (const event of subscription) if (event.method === "values") last = event.params.data; return last; };
    await stream.run.start({ input: INPUT });
    await untilTerminal();
    check(stream.interrupted === true && stream.interrupts.length === 1, { interrupted: stream.interrupted, interrupts: stream.interrupts });
    const [pending] = stream.interrupts;
    check(JSON.stringify(pending.payload) === JSON.stringify({ question: "Approve?" }), pending);
    await stream.input.respond({ namespace: pending.namespace, interrupt_id: pending.interruptId, response: "yes" });
    const final = await untilTerminal();
    check(JSON.stringify(final?.steps?.slice(-2)) === JSON.stringify(["ask:yes", "finish"]), final);
    return { interrupt: pending.payload, steps: final.steps };
  } finally { await stream.close(); }
});

await row("ws-cancelled", async () => {
  const client = new Client({ apiUrl: URL_, apiKey: KEY });
  const thread = await client.threads.create();
  const stream = client.threads.stream(thread.thread_id, { assistantId: "slow", transport: wsTransportFor(thread.thread_id) });
  try {
    const subscription = await stream.subscribe({ channels: ["lifecycle"] });
    const started = await stream.run.start({ input: INPUT });
    await sleep(500);
    await client.runs.cancel(thread.thread_id, started.run_id, false, "interrupt");
    let last;
    for await (const event of subscription) last = event;
    check(last?.params?.namespace?.length === 0 && last.params.data.event === "failed" && /cancel/i.test(String(last.params.data.error)), last);
    return { lifecycle: last.params.data };
  } finally { await stream.close(); }
});

await row("ws-auth-401", async () => {
  const bad = new Client({ apiUrl: URL_, apiKey: null });
  const threadId = crypto.randomUUID();
  const stream = bad.threads.stream(threadId, { assistantId: "plain", transport: wsTransportFor(threadId, "not-the-deployment-key") });
  let command;
  try { await withTimeout(stream.run.start({ input: INPUT }), 15_000); } catch (error) { command = error?.status; } finally { await stream.close(); }
  check(command === 401, { command });
  const transport = wsTransportFor(crypto.randomUUID(), "not-the-deployment-key");
  let subscribe;
  try {
    await withTimeout(transport.open(), 15_000);
    await withTimeout(transport.send({ id: ++wsCommandId, method: "subscription.subscribe", params: { channels: ["lifecycle"] } }), 15_000);
  } catch (error) { subscribe = error?.status; } finally { await transport.close(); }
  check(subscribe === 401, { subscribe });
  return { "run.start": command, "subscription.subscribe": subscribe };
});

await row("ws-unknown-thread-404", async () => {
  const transport = wsTransportFor(crypto.randomUUID());
  await withTimeout(transport.open(), 15_000);
  const response = await withTimeout(transport.send({ id: ++wsCommandId, method: "subscription.subscribe", params: { channels: ["lifecycle", "values"] } }), 15_000);
  let closed;
  try { for await (const event of transport.events()) check(false, event); } catch (error) { closed = error?.status; } finally { await transport.close(); }
  check(response?.type === "error" && response.error === "no_such_run" && closed === 404, { response, closed });
  const commands = wsTransportFor(crypto.randomUUID());
  await withTimeout(commands.open(), 15_000);
  const respond = await withTimeout(commands.send({ id: ++wsCommandId, method: "input.respond", params: { namespace: [], interrupt_id: "x", response: "y" } }), 15_000);
  await commands.close();
  check(respond?.type === "error" && respond.error === "no_such_run", respond);
  return { "subscription.subscribe": [response.error, closed], "input.respond": respond.error };
});

await row("ws-disconnect", async () => {
  const client = new Client({ apiUrl: URL_, apiKey: KEY });
  const thread = await client.threads.create();
  const stream = client.threads.stream(thread.thread_id, { assistantId: "slow", transport: wsTransportFor(thread.thread_id) });
  const subscription = await stream.subscribe({ channels: ["lifecycle"] });
  const started = await stream.run.start({ input: INPUT });
  for await (const event of subscription) if (event.method === "lifecycle" && event.params.data.event === "started") break;
  // The client goes away mid-run; the run is the server's and still completes.
  await stream.close();
  await client.runs.join(thread.thread_id, started.run_id);
  const run = await client.runs.get(thread.thread_id, started.run_id);
  check(run.status === "success", run);
  return { status: run.status };
});

await row("ws-backpressure", async () => {
  check(STATE.wsComplete !== undefined, "the ws-complete row did not run");
  const channels = ["lifecycle", "values", "updates", "custom"];
  const fast = await collectWs(STATE.wsComplete, { channels, since: 0 });
  const slow = await collectWs(STATE.wsComplete, { channels, since: 0 }, { delayMs: 100 });
  check(JSON.stringify(slow.map((event) => event.event_id)) === JSON.stringify(fast.map((event) => event.event_id)), { fast: fast.length, slow: slow.length });
  return { events: slow.length };
});

console.log(`ROWS:${JSON.stringify(ROWS)}`);
process.exit(0);
