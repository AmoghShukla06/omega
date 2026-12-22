import { createHash, createHmac, randomBytes } from "node:crypto";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startFrontServer } from "../front-server.js";
import { ServeOriginPolicy } from "../origin-policy.js";
import { CHANNEL_RUN_TEXT } from "./channel-send.js";
import { SERVE_MOUNTS } from "./index.js";
import { createSlackChannelMount } from "./channels-slack.js";
import type { ServeMount } from "./types.js";

// Fixtures copied from channels-slack-fixes.test.ts: a fake Studio with a run stream that emits `messages` frames (with the
// LangGraph `message` the Studio producer adds) and a join held for release, plus a stand-in Slack Web API. The preview interval
// is driven by faked setInterval and Date only.
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const close of cleanups.splice(0).reverse()) await close();
  vi.restoreAllMocks();
});
const secret = () => randomBytes(32).toString("hex");
const nap = (ms = 60) => new Promise<void>(resolve => setTimeout(resolve, ms));
async function waitFor(check: () => boolean, label = "condition") {
  for (let i = 0; i < 200; i += 1) { if (check()) return; await nap(20); }
  throw new Error(`timed out waiting for ${label}`);
}
const ROOT = "1700000000.000100", STREAM_TS = "1700000000.000200";
type Mount = ServeMount & { settled(): Promise<void>; close(graceMs: number): Promise<void> };
async function listen(server: Server) {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  return (server.address() as AddressInfo).port;
}
type Frame = { text?: string | null; callId?: string; nodeId?: string; turn?: number; message?: Record<string, unknown> };
type Call = { method: string; body: Record<string, unknown> };
async function serve(options: { status?: string } = {}) {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
  const token = secret(), upstreamToken = secret(), signingSecret = secret(), botToken = secret();
  const threads: Array<{ id: string; entryId: string; metadata: Record<string, unknown> }> = [];
  const runs: Array<{ id: string; entryId: string; threadId: string; status: string; output: unknown }> = [];
  const held: Array<() => void> = [], streams: ServerResponse[] = [], backlog: string[] = [], calls: Call[] = [];
  const state = { hold: true, output: "Plan A costs less than plan B." };
  const port = await listen(createServer((req, res) => {
    void (async () => {
      let raw = ""; for await (const chunk of req) raw += String(chunk);
      const url = new URL(req.url ?? "/", "http://fixture.invalid"), method = req.method ?? "GET";
      const body = raw ? JSON.parse(raw) : {};
      const reply = (value: unknown, status = 200) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
      if (url.pathname === "/studio/v1/threads" && method === "GET") return reply({ threads, total: threads.length, nextOffset: null });
      if (url.pathname === "/studio/v1/threads" && method === "POST") {
        const thread = { id: `thread-${threads.length + 1}`, entryId: body.entryId, metadata: body.metadata }; threads.push(thread); return reply(thread, 201);
      }
      const getThread = /^\/studio\/v1\/threads\/([^/]+)$/.exec(url.pathname);
      if (getThread && method === "GET") { const thread = threads.find(t => t.id === getThread[1]); return reply(thread ?? { error: { code: "not_found", message: "x" } }, thread ? 200 : 404); }
      if (/^\/studio\/v1\/threads\/([^/]+)\/runs$/.test(url.pathname) && method === "GET") return reply({ runs: [], total: 0, nextOffset: null });
      const start = /^\/studio\/v1\/threads\/([^/]+)\/runs$/.exec(url.pathname);
      if (start && method === "POST") {
        const run = { id: `run-${runs.length + 1}`, entryId: threads.find(t => t.id === start[1])!.entryId, threadId: start[1]!, status: "running", output: null };
        runs.push(run); return reply(run, 202);
      }
      const join = /^\/studio\/v1\/runs\/([^/]+)\/join$/.exec(url.pathname);
      if (join) {
        const run = runs.find(r => r.id === join[1]);
        const status = options.status ?? "succeeded";
        const answer = () => { try { reply({ ...run, ...(status === "succeeded" ? {} : { error: "upstream exploded: secret-detail" }), status, output: status === "succeeded" ? state.output : null }); } catch { /* connection gone */ } };
        if (state.hold) held.push(answer); else answer(); return;
      }
      const stream = /^\/studio\/v1\/runs\/([^/]+)\/stream$/.exec(url.pathname);
      if (stream && method === "GET") {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        res.write(": open\n\n"); for (const frame of backlog) res.write(frame);
        streams.push(res); res.on("close", () => { const at = streams.indexOf(res); if (at >= 0) streams.splice(at, 1); }); return;
      }
      if (url.pathname === "/studio/v1/interrupts" && method === "GET") return reply({ interrupts: [], pending: 0, lastEventId: null });
      reply({ error: { code: "not_found", message: "Fixture route not found" } }, 404);
    })().catch(() => { res.writeHead(500); res.end(); });
  }));
  const slackPort = await listen(createServer((req, res) => {
    void (async () => {
      let raw = ""; for await (const chunk of req) raw += String(chunk);
      const method = String(req.url).split("/").pop()!, body = JSON.parse(raw) as Record<string, unknown>;
      if (!method.startsWith("reactions.")) calls.push({ method, body }); // working-indicator reactions are not part of the reply
      res.writeHead(200, { "content-type": "application/json" });
      const created = calls.filter(call => call.method === "chat.startStream" || call.method === "chat.postMessage").length;
      const ts = method === "chat.startStream" || method === "chat.postMessage" ? (created <= 1 ? STREAM_TS : `1700000000.${String(899 + created).padStart(6, "0")}`) : body.ts;
      res.end(JSON.stringify({ ok: true, ts }));
    })().catch(() => { res.writeHead(500); res.end(); });
  }));
  const mount = createSlackChannelMount({ deploymentId: "fixture-deployment", entryId: "greet", teamId: "T0FIXTURE", appId: "A-fixture",
    botUserId: "U-bot", requireMention: false, allowedChannels: ["C-fixture"], allowedUsers: ["U0FIXTURE"],
    signingSecretRef: { env: "FIXTURE_SLACK_SIGNING_SECRET" }, botTokenRef: { env: "FIXTURE_SLACK_BOT_TOKEN" }, apiBaseUrl: `http://127.0.0.1:${slackPort}/api/` },
    { env: { FIXTURE_SLACK_SIGNING_SECRET: signingSecret, FIXTURE_SLACK_BOT_TOKEN: botToken }, upstream: { host: "127.0.0.1", port, token: upstreamToken }, draining: () => false,
      // The fixture fakes the clock, which the shared workspace caps do not follow: the cadences stay, the caps are off.
      pacing: { caps: false } }) as Mount;
  const front = await startFrontServer({ host: "127.0.0.1", port: 0,
    tokenDigest: `sha256:${createHash("sha256").update(token).digest("hex")}`, upstream: { host: "127.0.0.1", port, token: upstreamToken },
    studioPage: false, origins: new ServeOriginPolicy([]), draining: () => false,
    mounts: [{ name: "slack-roles", matches: c => mount.matches(c), access: c => mount.access(c), handle: c => mount.handle(c) }, ...SERVE_MOUNTS], health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }) });
  const release = () => { state.hold = false; for (const answer of held.splice(0)) answer(); };
  cleanups.push(async () => { release(); await front.close(100); await mount.close(100); });
  const url = `http://127.0.0.1:${front.port}`;
  const signed = (raw: string) => { const timestamp = String(Math.floor(Date.now() / 1000));
    return { "content-type": "application/json", "x-slack-request-timestamp": timestamp,
      "x-slack-signature": `v0=${createHmac("sha256", signingSecret).update(`v0:${timestamp}:${raw}`).digest("hex")}` }; };
  let seq = 0;
  const frameText = (frame: Frame) => `event: messages\ndata: ${JSON.stringify({ mode: "messages", runId: "run-1", seq: ++seq, ns: [],
    data: { nodeId: frame.nodeId ?? "agent", text: frame.text ?? null, model: null, turn: frame.turn ?? 1, callId: frame.callId ?? "call-1",
      ...(frame.message === undefined ? {} : { message: frame.message, metadata: { langgraph_node: frame.nodeId ?? "agent", langgraph_step: frame.turn ?? 1 } }) } })}\n\n`;
  const of = (method: string) => calls.filter(call => call.method === method);
  return { calls, of, release, settle: () => mount.settled(),
    post() {
      const raw = JSON.stringify({ type: "event_callback", team_id: "T0FIXTURE", api_app_id: "A-fixture", event_id: "Ev-one",
        event: { type: "message", user: "U0FIXTURE", channel: "C-fixture", channel_type: "channel", text: "Compare plan A and plan B", ts: ROOT } });
      return fetch(`${url}/channels/slack/greet`, { method: "POST", headers: signed(raw), body: raw });
    },
    async emit(frame: Frame) { const text = frameText(frame); backlog.push(text); for (const s of streams) s.write(text); await nap(); },
    connected: () => waitFor(() => streams.length > 0, "the run stream"),
    async advance(ms: number) { await vi.advanceTimersByTimeAsync(ms); await nap(); } };
}

/** What the user sees: the calls replayed onto a message list (a stream and its updates edit one message; a delete removes it). */
function visible(calls: Call[]): Map<string, string> {
  const messages = new Map<string, string>(); let created = 0;
  for (const { method, body } of calls) {
    const ts = String(body.ts ?? "");
    if (method === "chat.startStream" || method === "chat.postMessage") messages.set(++created <= 1 ? STREAM_TS : `1700000000.${String(899 + created).padStart(6, "0")}`, String(body.markdown_text ?? body.text));
    else if (method === "chat.appendStream" || method === "chat.stopStream") messages.set(ts, (messages.get(ts) ?? "") + String(body.markdown_text ?? ""));
    else if (method === "chat.update") messages.set(ts, String(body.text));
    else if (method === "chat.delete") messages.delete(ts);
  }
  return messages;
}

// LangGraph pieces as the Studio producer frames them: `callId` is the message id, `message` the LangGraph message.
const ai = (id: string, text: string): Frame => ({ text, callId: id, message: { type: "AIMessageChunk", id, content: text } });
const TOOL_TEXT = "ROW secret-row-42.", HUMAN_TEXT = "HUMAN-ECHO-7 compare again.", TOOL_ERROR_TEXT = "Error: TOOL-FAIL-9 lookup refused.";
const tool: Frame = { text: TOOL_TEXT, callId: "tool-msg-1", nodeId: "tools", turn: 2,
  message: { type: "tool", id: "tool-msg-1", content: TOOL_TEXT, tool_call_id: "tool-call-1", name: "lookup", status: "success" } };
const human: Frame = { text: HUMAN_TEXT, callId: "human-msg-1", nodeId: "agent", turn: 2, message: { type: "human", id: "human-msg-1", content: HUMAN_TEXT } };
const toolError: Frame = { text: TOOL_ERROR_TEXT, callId: "tool-msg-2", nodeId: "tools", turn: 3,
  message: { type: "tool", id: "tool-msg-2", content: TOOL_ERROR_TEXT, tool_call_id: "tool-call-2", name: "lookup", status: "error" } };
const OTHER_TEXTS = ["secret-row-42", "HUMAN-ECHO-7", "TOOL-FAIL-9"];

describe("Slack previews and message roles", () => {
  it("tool, human and tool error frames leave the preview as it was, and an AI chunk then changes it", async () => {
    const f = await serve(); await f.post(); await f.connected();
    await f.emit(ai("ai-msg-1", "Plan A costs less.")); await f.advance(1500);
    expect([...visible(f.calls).values()]).toEqual(["Plan A costs less."]);
    const before = f.calls.length;
    await f.emit(tool); await f.advance(1500);
    await f.emit(human); await f.advance(1500);
    await f.emit(toolError); await f.advance(1500);
    expect(f.calls.length).toBe(before);
    for (const other of OTHER_TEXTS) expect(JSON.stringify(f.calls)).not.toContain(other);
    expect([...visible(f.calls).values()]).toEqual(["Plan A costs less."]);
    await f.emit(ai("ai-msg-2", "Plan B adds support.")); await f.advance(1500);
    expect(f.calls.slice(before).some(call => JSON.stringify(call.body).includes("Plan B adds support."))).toBe(true);
    expect([...visible(f.calls).values()]).toEqual(["Plan A costs less.\n\nPlan B adds support."]);
    f.release(); await f.settle();
  });

  it("a failed run whose frames include tool output ends with the AI text and the fixed sentence, and no call carries the tool output", async () => {
    const f = await serve({ status: "failed" }); await f.post(); await f.connected();
    await f.emit(ai("ai-msg-1", "Plan A costs less.")); await f.advance(1500);
    await f.emit(tool); await f.advance(1500);
    await f.emit(toolError); await f.advance(1500);
    await f.emit(ai("ai-msg-2", "Plan B adds support.")); await f.advance(1500);
    f.release(); await f.settle();
    for (const call of f.calls) for (const other of OTHER_TEXTS) expect(JSON.stringify(call.body)).not.toContain(other);
    const shown = [...visible(f.calls).values()];
    expect(shown).toEqual([`Plan A costs less.\n\nPlan B adds support.\n\nStopped: ${CHANNEL_RUN_TEXT.failed}\n\nStudio shows the failed step and its error in run run-1.`]);
  });
});
