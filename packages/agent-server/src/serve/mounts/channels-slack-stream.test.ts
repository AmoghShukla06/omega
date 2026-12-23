import { createHash, createHmac, randomBytes } from "node:crypto";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { agentStepRecord, joinedRecords } from "../../../fixtures/agent-step-record.js";
import { startFrontServer } from "../front-server.js";
import { ServeOriginPolicy } from "../origin-policy.js";
import { SERVE_MOUNTS } from "./index.js";
import type { ServeMount } from "./types.js";

// A preview shows whole words only, so the last word of a frame waits for the next one: frames here end one word past the text a
// preview is expected to show.
// Fixtures: a fake Studio with a run stream that emits `messages` frames and a join held until released, plus a stand-in
// Slack Web API. The preview interval is driven by faked setInterval and Date only.
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const close of cleanups.splice(0).reverse()) await close();
  vi.restoreAllMocks();
});
const secret = () => randomBytes(32).toString("hex");
const nap = (ms = 60) => new Promise<void>(resolve => setTimeout(resolve, ms));
async function until(check: () => boolean, label = "condition") {
  for (let i = 0; i < 200; i += 1) { if (check()) return; await nap(20); }
  throw new Error(`timed out waiting for ${label}`);
}
const INCOMPLETE_EMPTY = "This answer stopped before it was finished. Send your message again to retry.";
const ROOT = "1700000000.000100", STREAM_TS = "1700000000.000200", BUTTON_TS = "1700000000.000300";
type Mount = ServeMount & { settled(): Promise<void>; close(graceMs: number): Promise<void> };
async function listen(server: Server) {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  return (server.address() as AddressInfo).port;
}
type Frame = { text?: string | null; callId?: string; turn?: number; retracted?: boolean };
type Call = { method: string; body: Record<string, unknown> };
async function serve(options: { dm?: boolean; approval?: boolean; indicators?: boolean; startError?: string; streaming?: boolean } = {}) {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
  const modulePath = "./channels-slack.ts";
  const module = await import(modulePath).catch(() => undefined);
  expect(module?.createSlackChannelMount, "Slack channel mount must be implemented").toBeTypeOf("function");
  const token = secret(), upstreamToken = secret(), signingSecret = secret(), botToken = secret();
  const threads: Array<{ id: string; entryId: string; metadata: Record<string, unknown> }> = [];
  const runs: Array<{ id: string; entryId: string; threadId: string; status: string; output: unknown }> = [];
  const interrupts: Array<Record<string, unknown>> = [];
  const held: Array<() => void> = [], streams: ServerResponse[] = [], backlog: string[] = [], calls: Call[] = [];
  const state = { hold: true, output: "Plan A costs less than plan B." as unknown, startError: options.startError };
  const port = await listen(createServer((req, res) => {
    void (async () => {
      let raw = ""; for await (const chunk of req) raw += String(chunk);
      const url = new URL(req.url ?? "/", "http://fixture.invalid"), method = req.method ?? "GET";
      const body = raw ? JSON.parse(raw) : {};
      const reply = (value: unknown, status = 200) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
      if (url.pathname === "/studio/v1/threads" && method === "GET") return reply({ threads: [], total: 0, nextOffset: null });
      if (url.pathname === "/studio/v1/threads" && method === "POST") {
        const thread = { id: `thread-${threads.length + 1}`, entryId: body.entryId, metadata: body.metadata }; threads.push(thread); return reply(thread, 201);
      }
      if (/^\/studio\/v1\/threads\/([^/]+)\/runs$/.test(url.pathname) && method === "GET") return reply({ runs: [], total: 0, nextOffset: null });
      const start = /^\/studio\/v1\/threads\/([^/]+)\/runs$/.exec(url.pathname);
      if (start && method === "POST") {
        const run = { id: `run-${runs.length + 1}`, entryId: threads.find(t => t.id === start[1])!.entryId, threadId: start[1]!,
          status: options.approval ? "waiting" : "running", output: null };
        runs.push(run);
        if (options.approval) interrupts.push({ id: "interrupt-1", runId: run.id, threadId: run.threadId, entryId: run.entryId, workflowId: "fixture-workflow",
          kind: "approval", nodeId: "review", label: "Review change", key: "approval-key", checkpointId: "checkpoint-1", reason: "Confirm the change",
          input: null, answerSchema: null, breakpoint: null, decisions: ["approve", "reject"], status: "pending", createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z", expiresAt: null, resolution: null });
        return reply(run, 202);
      }
      const join = /^\/studio\/v1\/runs\/([^/]+)\/join$/.exec(url.pathname);
      if (join) {
        const run = runs.find(r => r.id === join[1]);
        const answer = () => { try { reply({ ...run, ...(run?.status === "running" ? { status: "succeeded" } : {}), ...(run?.status !== "waiting" ? { output: state.output } : {}) }); } catch { /* connection gone */ } };
        if (state.hold) held.push(answer); else answer(); return;
      }
      const stream = /^\/studio\/v1\/runs\/([^/]+)\/stream$/.exec(url.pathname);
      if (stream && method === "GET") {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        res.write(": open\n\n"); for (const frame of backlog) res.write(frame);
        streams.push(res); return;
      }
      if (url.pathname === "/studio/v1/interrupts" && method === "GET") {
        return reply({ interrupts: interrupts.filter(i => i.runId === url.searchParams.get("runId") && i.status === url.searchParams.get("status")), pending: 1, lastEventId: null });
      }
      const resolve = /^\/studio\/v1\/interrupts\/([^/]+)\/resolve$/.exec(url.pathname);
      if (resolve && method === "POST") {
        const item = interrupts[0]!, run = runs[0]!;
        interrupts[0] = { ...item, status: "resolved" }; run.status = "succeeded"; run.output = "Approved reply"; state.output = "Approved reply";
        return reply({ interrupt: interrupts[0], receipt: { id: "receipt-1" }, run }, 202);
      }
      reply({ error: { code: "not_found", message: "Fixture route not found" } }, 404);
    })().catch(() => { res.writeHead(500); res.end(); });
  }));
  const slackPort = await listen(createServer((req, res) => {
    void (async () => {
      let raw = ""; for await (const chunk of req) raw += String(chunk);
      const method = String(req.url).split("/").pop()!, body = JSON.parse(raw) as Record<string, unknown>;
      calls.push({ method, body });
      res.writeHead(200, { "content-type": "application/json" });
      if (method === "chat.startStream" && state.startError !== undefined) return void res.end(JSON.stringify({ ok: false, error: state.startError }));
      const ts = method === "chat.startStream" ? STREAM_TS : method === "chat.postMessage" ? (body.blocks === undefined ? STREAM_TS : BUTTON_TS) : body.ts;
      res.end(JSON.stringify({ ok: true, ts }));
    })().catch(() => { res.writeHead(500); res.end(); });
  }));
  const chat = options.dm ? "D-fixture" : "C-fixture";
  const mount: Mount = module!.createSlackChannelMount({ deploymentId: "fixture-deployment", entryId: "greet", teamId: "T0FIXTURE", appId: "A-fixture",
    botUserId: "U-bot", requireMention: false, allowedChannels: ["C-fixture"], allowedUsers: ["U0FIXTURE"], indicators: options.indicators === true,
    ...(options.dm ? { allowDirectMessages: true } : {}), ...(options.streaming === undefined ? {} : { streaming: options.streaming }),
    signingSecretRef: { env: "FIXTURE_SLACK_SIGNING_SECRET" }, botTokenRef: { env: "FIXTURE_SLACK_BOT_TOKEN" }, apiBaseUrl: `http://127.0.0.1:${slackPort}/api/` },
    { env: { FIXTURE_SLACK_SIGNING_SECRET: signingSecret, FIXTURE_SLACK_BOT_TOKEN: botToken }, upstream: { host: "127.0.0.1", port, token: upstreamToken }, draining: () => false,
      // The fixture fakes the clock, which the shared workspace caps do not follow: the cadences stay, the caps are off.
      pacing: { caps: false } });
  const front = await startFrontServer({ host: "127.0.0.1", port: 0,
    tokenDigest: `sha256:${createHash("sha256").update(token).digest("hex")}`, upstream: { host: "127.0.0.1", port, token: upstreamToken },
    studioPage: false, origins: new ServeOriginPolicy([]), draining: () => false,
    mounts: [mount, ...SERVE_MOUNTS], health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }) });
  const release = () => { state.hold = false; for (const answer of held.splice(0)) answer(); };
  cleanups.push(async () => { release(); await front.close(100); await mount.close(100); });
  const url = `http://127.0.0.1:${front.port}`;
  const signed = (raw: string) => { const timestamp = String(Math.floor(Date.now() / 1000));
    return { "content-type": "application/json", "x-slack-request-timestamp": timestamp,
      "x-slack-signature": `v0=${createHmac("sha256", signingSecret).update(`v0:${timestamp}:${raw}`).digest("hex")}` }; };
  let seq = 0;
  const frameText = (frame: Frame) => `event: messages\ndata: ${JSON.stringify({ mode: "messages", runId: "run-1", seq: ++seq, ns: [],
    data: { nodeId: "agent", text: frame.text ?? null, model: null, turn: frame.turn ?? 1, callId: frame.callId ?? "call-1",
      ...(frame.retracted === undefined ? {} : { retracted: frame.retracted }) } })}\n\n`;
  const of = (method: string) => calls.filter(call => call.method === method);
  return { calls, state, runs, of, release, settle: () => mount.settled(),
    post() {
      const raw = JSON.stringify({ type: "event_callback", team_id: "T0FIXTURE", api_app_id: "A-fixture", event_id: "Ev-one",
        event: { type: "message", user: "U0FIXTURE", channel: chat, ...(options.dm ? { channel_type: "im" } : { channel_type: "channel" }), text: "Compare plan A and plan B", ts: ROOT } });
      return fetch(`${url}/channels/slack/greet`, { method: "POST", headers: signed(raw), body: raw });
    },
    async interact() {
      const buttons = of("chat.postMessage").find(call => call.body.blocks !== undefined)!.body.blocks as Array<{ elements?: Array<{ value: string }> }>;
      const value = buttons.find(block => block.elements)!.elements![0]!.value;
      const raw = new URLSearchParams({ payload: JSON.stringify({ type: "block_actions", api_app_id: "A-fixture", team: { id: "T0FIXTURE" }, user: { id: "U0FIXTURE" },
        channel: { id: chat }, container: { type: "message", channel_id: chat, message_ts: BUTTON_TS, thread_ts: ROOT }, actions: [{ action_id: "omega_approve", value }] }) }).toString();
      return fetch(`${url}/channels/slack/greet/interactions`, { method: "POST", body: raw, headers: { ...signed(raw), "content-type": "application/x-www-form-urlencoded" } });
    },
    async emit(frame: Frame) { const text = frameText(frame); backlog.push(text); for (const s of streams) s.write(text); await nap(); },
    connected: () => until(() => streams.length > 0, "the run stream"),
    async advance(ms: number) { await vi.advanceTimersByTimeAsync(ms); await nap(); } };
}

describe("Slack streamed replies", () => {
  it("streams with chat.startStream and chat.appendStream before the run ends, then stops the stream", async () => {
    const f = await serve({ dm: true }); expect((await f.post()).status).toBe(200); await f.connected();
    await f.emit({ text: "Plan A costs" }); await f.advance(1500);
    expect(f.of("chat.startStream")).toEqual([{ method: "chat.startStream", body: { channel: "D-fixture", thread_ts: ROOT, markdown_text: "Plan A" } }]);
    await f.emit({ text: " less than" }); await f.advance(1500);
    expect(f.of("chat.appendStream")).toEqual([{ method: "chat.appendStream", body: { channel: "D-fixture", ts: STREAM_TS, markdown_text: " costs less" } }]);
    expect(f.runs[0]?.status).toBe("running"); expect(f.of("chat.stopStream")).toHaveLength(0);
    f.release(); await f.settle();
    expect(f.calls.map(call => call.method)).toEqual(["chat.startStream", "chat.appendStream", "chat.stopStream"]);
    // The reply extends the stream, so the unstreamed tail rides on the stop (documented markdown_text) and no chat.update follows.
    expect(f.of("chat.stopStream")[0]?.body).toEqual({ channel: "D-fixture", ts: STREAM_TS, markdown_text: " than plan B." });
    expect(f.of("chat.update")).toHaveLength(0);
    expect(f.of("chat.postMessage")).toHaveLength(0);
  });
  it("an agent step's record ends the stream with the rest of its answer, and the shown text is not rewritten", async () => {
    const f = await serve({ dm: true }); f.state.output = agentStepRecord("Plan A costs less than plan B."); await f.post(); await f.connected();
    await f.emit({ text: "Plan A costs" }); await f.advance(1500);
    f.release(); await f.settle();
    expect(f.calls).toEqual([{ method: "chat.startStream", body: { channel: "D-fixture", thread_ts: ROOT, markdown_text: "Plan A" } },
      { method: "chat.stopStream", body: { channel: "D-fixture", ts: STREAM_TS, markdown_text: " costs less than plan B." } }]);
  });
  it("a cut answer ends the stream with the line that says it was cut, and the shown text is not rewritten", async () => {
    const f = await serve({ dm: true }); f.state.output = agentStepRecord("Plan A costs less", "greeter", { outputTruncation: { reason: "output_limit", providerStopReason: "max_tokens" } });
    await f.post(); await f.connected(); await f.emit({ text: "Plan A costs" }); await f.advance(1500);
    f.release(); await f.settle();
    expect(f.of("chat.stopStream").map(call => call.body)).toEqual([{ channel: "D-fixture", ts: STREAM_TS, markdown_text: " costs less\n\nCut at the model's output limit." }]);
    expect(f.of("chat.update")).toHaveLength(0);
  });
  it("joined agent answers replace the streamed draft, which names no agent, in the same message", async () => {
    const f = await serve({ dm: true }); f.state.output = joinedRecords();
    await f.post(); await f.connected(); await f.emit({ text: "Plan A costs" }); await f.advance(1500);
    f.release(); await f.settle();
    expect(f.calls.map(call => call.method)).toEqual(["chat.startStream", "chat.stopStream", "chat.update"]);
    expect(f.of("chat.update")[0]?.body).toMatchObject({ ts: STREAM_TS, text: "*price_check*\n\nPlan A costs\n\nCut at the model's output limit.\n\n*legal*\n\nBoth are legal." });
  });
  it("passes recipient_user_id and recipient_team_id when streaming in a channel thread", async () => {
    const f = await serve(); await f.post(); await f.connected();
    await f.emit({ text: "Plan A costs" }); await f.advance(1500);
    expect(f.of("chat.startStream")[0]?.body).toEqual({ channel: "C-fixture", thread_ts: ROOT, recipient_user_id: "U0FIXTURE", recipient_team_id: "T0FIXTURE", markdown_text: "Plan A" });
    f.release(); await f.settle();
  });
  it("falls back to chat.postMessage and chat.update when chat.startStream is refused and keeps the indicators on", async () => {
    const f = await serve({ indicators: true, startError: "missing_scope" }); await f.post(); await f.connected();
    await f.emit({ text: "Plan A costs" }); await f.advance(1500);
    expect(f.of("chat.startStream")).toHaveLength(1);
    expect(f.of("chat.postMessage")).toEqual([{ method: "chat.postMessage", body: { channel: "C-fixture", text: "Plan A", thread_ts: ROOT } }]);
    await f.emit({ text: " less than" }); await f.advance(1500);
    expect(f.of("chat.update").map(call => call.body)).toEqual([{ channel: "C-fixture", ts: STREAM_TS, text: "Plan A costs less" }]);
    f.release(); await f.settle();
    expect(f.of("chat.update").at(-1)?.body).toEqual({ channel: "C-fixture", ts: STREAM_TS, text: "Plan A costs less than plan B." });
    expect(f.of("chat.appendStream")).toHaveLength(0); expect(f.of("chat.postMessage")).toHaveLength(1);
    expect(f.of("reactions.add")).toHaveLength(1); expect(f.of("reactions.remove")).toHaveLength(1); // a stream's missing_scope leaves the indicators on
  });
  it("stops the stream and updates the message when a draft is retracted", async () => {
    const f = await serve(); await f.post(); await f.connected();
    await f.emit({ text: "Draft one", callId: "c1" }); await f.advance(1500);
    await f.emit({ retracted: true, callId: "c1" }); await f.emit({ text: "Plan A costs less than", callId: "c2", turn: 2 }); await f.advance(1500);
    expect(f.calls.map(call => call.method)).toEqual(["chat.startStream", "chat.stopStream", "chat.update"]);
    expect(f.of("chat.update")[0]?.body).toEqual({ channel: "C-fixture", ts: STREAM_TS, text: "Plan A costs less" });
    f.release(); await f.settle();
    expect(f.of("chat.update").at(-1)?.body.text).toBe("Plan A costs less than plan B.");
    expect(f.of("chat.stopStream")).toHaveLength(1);
  });
  it("closes the stream before approval buttons and posts the reply after the decision as a new message", async () => {
    const f = await serve({ approval: true }); await f.post(); await f.connected();
    await f.emit({ text: "Plan A costs" }); await f.advance(1500);
    f.release(); await f.settle();
    expect(f.calls.map(call => call.method)).toEqual(["chat.startStream", "chat.stopStream", "chat.postMessage"]);
    expect(f.of("chat.postMessage")[0]?.body.blocks).toBeDefined();
    f.state.hold = false; expect((await f.interact()).status).toBe(200); await f.settle();
    const posted = f.of("chat.postMessage");
    expect(posted.at(-1)?.body).toEqual({ channel: "C-fixture", thread_ts: ROOT, text: "Approved reply" });
    expect(f.of("chat.stopStream")).toHaveLength(1);
    expect(f.of("chat.update").every(call => call.body.ts === BUTTON_TS)).toBe(true);
  });
  for (const reply of ["Plan A costs less than plan B.", ""]) {
    it(`shows whole words only: a frame that ends inside a word waits for the rest of it (${reply === "" ? "empty reply, incomplete line" : "stream"})`, async () => {
      const f = await serve({ dm: true }); await f.post(); await f.connected();
      f.state.output = reply;
      await f.emit({ text: "Plan A costs le" }); await f.advance(1500);
      expect(f.of("chat.startStream")[0]?.body.markdown_text).toBe("Plan A costs");
      await f.emit({ text: "ss than pl" }); await f.advance(1500);
      expect(f.of("chat.appendStream")[0]?.body.markdown_text).toBe(" less than");
      f.release(); await f.settle();
      const tail = f.of("chat.stopStream")[0]?.body.markdown_text;
      expect(tail).toBe(reply === "" ? `\n\n— ${INCOMPLETE_EMPTY}` : " plan B.");
    });
  }
  it("posts one message and no preview call when streaming is off", async () => {
    const f = await serve({ streaming: false }); await f.post(); await new Promise(resolve => setTimeout(resolve, 100));
    f.release(); await f.settle();
    expect(f.calls.map(call => call.method)).toEqual(["chat.postMessage"]);
  });
});
