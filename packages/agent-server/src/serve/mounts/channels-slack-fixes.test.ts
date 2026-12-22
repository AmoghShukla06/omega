import { createHash, createHmac, randomBytes } from "node:crypto";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { agent, agentStep, AgentWorkflowRunner, defineTool, defineWorkflow, OmegaRuntime, ProviderRegistry, ToolRegistry } from "@omega/core";
import { scriptedModel } from "@omega/core/testing";
import { StudioDevStore } from "@omega/studio";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startFrontServer } from "../front-server.js";
import { ServeOriginPolicy } from "../origin-policy.js";
import { ChannelInbox } from "./channel-inbox.js";
import { CHANNEL_RUN_TEXT } from "./channel-send.js";
import { SERVE_MOUNTS } from "./index.js";
import { createSlackChannelMount } from "./channels-slack.js";
import type { ServeMount } from "./types.js";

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
const ROOT = "1700000000.000100", STREAM_TS = "1700000000.000200", FRESH_TS = "1700000000.000900";
const INCOMPLETE_FAILED = "This answer stopped early because something went wrong. Send your message again to retry.";
const STUDIO_ERROR = "upstream exploded: secret-detail";
const INCOMPLETE_EMPTY = "This answer stopped before it was finished. Send your message again to retry.";
const NO_ANSWER_FAILED = "Something went wrong before an answer was written. Send your message again to retry.";
const NO_ANSWER_EMPTY = "No answer was written this time. Send your message again to retry.";
const WHERE = "\n\nStudio shows the failed step and its error in run run-1.";
const closed = (shown: string, fixed: string) => `${shown}\n\nStopped: ${fixed}`;
const marked = (shown: string, line: string) => `${shown}\n\n— ${line}`;
type Mount = ServeMount & { settled(): Promise<void>; close(graceMs: number): Promise<void> };
async function listen(server: Server) {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  return (server.address() as AddressInfo).port;
}
type Frame = { text?: string | null; callId?: string; turn?: number; retracted?: boolean };
type Call = { method: string; body: Record<string, unknown>; refused?: boolean };
async function serve(options: { dm?: boolean; startError?: string; refuseUpdate?: boolean; refuseDelete?: boolean; refuseAppend?: boolean; output?: string; status?: string; steps?: unknown; restartable?: boolean } = {}) {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
  const token = secret(), upstreamToken = secret(), signingSecret = secret(), botToken = secret();
  const threads: Array<{ id: string; entryId: string; metadata: Record<string, unknown> }> = [];
  const runs: Array<{ id: string; entryId: string; threadId: string; status: string; output: unknown }> = [];
    const joins: number[] = [], held: Array<() => void> = [], streams: ServerResponse[] = [], backlog: string[] = [], calls: Call[] = [], reactions: string[] = [];
  const state = { hold: true, output: options.output ?? "Plan A costs less than plan B.", startError: options.startError };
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
        const run = { id: `run-${runs.length + 1}`, entryId: threads.find(t => t.id === start[1])!.entryId, threadId: start[1]!,
          status: "running", output: null };
        runs.push(run);
        return reply(run, 202);
      }
      const join = /^\/studio\/v1\/runs\/([^/]+)\/join$/.exec(url.pathname);
      if (join) {
        const run = runs.find(r => r.id === join[1]);
        joins.push(1);
        const answer = () => { try { reply({ ...run, ...(options.status === undefined || options.status === "succeeded" ? {} : { error: "upstream exploded: secret-detail" }), status: options.status ?? "succeeded", ...(options.steps === undefined ? {} : { steps: options.steps }), output: (options.status ?? "succeeded") === "succeeded" ? state.output : null }); } catch { /* connection gone */ } };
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
      else reactions.push(method);
      res.writeHead(200, { "content-type": "application/json" });
      if (method === "chat.startStream" && state.startError !== undefined) { calls[calls.length - 1]!.refused = true; return void res.end(JSON.stringify({ ok: false, error: state.startError })); }
      if (method === "chat.update" && options.refuseUpdate === true) return void res.end(JSON.stringify({ ok: false, error: "message_not_found" }));
      if (method === "chat.appendStream" && options.refuseAppend === true) { calls[calls.length - 1]!.refused = true; return void res.end(JSON.stringify({ ok: false, error: "message_not_in_streaming_state" })); }
      if (method === "chat.delete" && options.refuseDelete === true) return void res.end(JSON.stringify({ ok: false, error: "cant_delete_message" }));
      // The first message the mount creates is STREAM_TS; a later one is FRESH_TS.
      const created = calls.filter(call => (call.method === "chat.startStream" || call.method === "chat.postMessage") && call.refused !== true).length;
      const ts = method === "chat.startStream" || method === "chat.postMessage" ? (created <= 1 ? STREAM_TS : `1700000000.${String(899 + created).padStart(6, "0")}`) : body.ts;
      res.end(JSON.stringify({ ok: true, ts }));
    })().catch(() => { res.writeHead(500); res.end(); });
  }));
  const chat = options.dm ? "D-fixture" : "C-fixture";
  const root = fileURLToPath(new URL("../../../../../.omega/channel-stream-fixture/", import.meta.url)); await mkdir(root, { recursive: true });
  const dir = await mkdtemp(path.join(root, "fixes-")); cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const store = options.restartable === true ? await StudioDevStore.open({ location: path.join(dir, "inbox.sqlite") }) : undefined;
  if (store !== undefined) cleanups.push(async () => { store.close(); });
  const make = (): Mount => createSlackChannelMount({ deploymentId: "fixture-deployment", entryId: "greet", teamId: "T0FIXTURE", appId: "A-fixture",
    botUserId: "U-bot", requireMention: false, allowedChannels: ["C-fixture"], allowedUsers: ["U0FIXTURE"], ...(options.dm ? { allowDirectMessages: true } : {}),
    signingSecretRef: { env: "FIXTURE_SLACK_SIGNING_SECRET" }, botTokenRef: { env: "FIXTURE_SLACK_BOT_TOKEN" }, apiBaseUrl: `http://127.0.0.1:${slackPort}/api/` },
    { env: { FIXTURE_SLACK_SIGNING_SECRET: signingSecret, FIXTURE_SLACK_BOT_TOKEN: botToken }, upstream: { host: "127.0.0.1", port, token: upstreamToken }, draining: () => false,
      // The fixture fakes the clock, which the shared workspace caps do not follow: the cadences stay, the caps are off.
      pacing: { caps: false },
      ...(store === undefined ? {} : { inbox: new ChannelInbox({ store }) }) }) as Mount;
  let mount = make();
  const front = await startFrontServer({ host: "127.0.0.1", port: 0,
    tokenDigest: `sha256:${createHash("sha256").update(token).digest("hex")}`, upstream: { host: "127.0.0.1", port, token: upstreamToken },
    studioPage: false, origins: new ServeOriginPolicy([]), draining: () => false,
    mounts: [{ name: "slack-fixes", matches: c => mount.matches(c), access: c => mount.access(c), handle: c => mount.handle(c) }, ...SERVE_MOUNTS], health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }) });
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
  return { calls, state, runs, of, release, joins, reactions, settle: () => mount.settled(),
    async restart() { const before = joins.length; await mount.close(0); mount = make(); await until(() => joins.length > before, "the join after the restart"); await until(() => streams.length > 0, "the run stream after the restart"); },
    post() {
      const raw = JSON.stringify({ type: "event_callback", team_id: "T0FIXTURE", api_app_id: "A-fixture", event_id: "Ev-one",
        event: { type: "message", user: "U0FIXTURE", channel: chat, ...(options.dm ? { channel_type: "im" } : { channel_type: "channel" }), text: "Compare plan A and plan B", ts: ROOT } });
      return fetch(`${url}/channels/slack/greet`, { method: "POST", headers: signed(raw), body: raw });
    },
    async emit(frame: Frame) { const text = frameText(frame); backlog.push(text); for (const s of streams) s.write(text); await nap(); },
    connected: () => until(() => streams.length > 0, "the run stream"),
    async advance(ms: number) { await vi.advanceTimersByTimeAsync(ms); await nap(); } };
}

/** What the user sees: the calls replayed onto a message list (a stream and its updates edit one message; a delete removes it). */
function visible(calls: Call[]): Map<string, string> {
  const messages = new Map<string, string>(); let created = 0;
  for (const { method, body, refused } of calls) {
    if (refused === true) continue;
    const ts = String(body.ts ?? "");
    if (method === "chat.startStream" || method === "chat.postMessage") messages.set(++created <= 1 ? STREAM_TS : `1700000000.${String(899 + created).padStart(6, "0")}`, String(body.markdown_text ?? body.text));
    else if (method === "chat.appendStream" || method === "chat.stopStream") messages.set(ts, (messages.get(ts) ?? "") + String(body.markdown_text ?? ""));
    else if (method === "chat.update") messages.set(ts, String(body.text));
    else if (method === "chat.delete") messages.delete(ts);
  }
  return messages;
}

// A preview shows whole words only, so the last word of a frame waits for the next one: frames here end one word past the text a
// preview is expected to show.
describe("Slack streamed replies: failure and restart behaviour", () => {
  it("finishes the stream keeping the shown text and the incomplete line when the reply is empty", async () => {
    const f = await serve({ output: "" }); await f.post(); await f.connected();
    await f.emit({ text: "Plan A costs" }); await f.advance(1500);
    expect(f.of("chat.startStream")).toHaveLength(1);
    f.release(); await f.settle();
    expect(f.calls.map(call => call.method)).toEqual(["chat.startStream", "chat.stopStream"]);
    expect(f.of("chat.stopStream")[0]?.body).toEqual({ channel: "C-fixture", ts: STREAM_TS, markdown_text: `\n\n— ${INCOMPLETE_EMPTY}` });
    expect([...visible(f.calls).values()]).toEqual([marked("Plan A", INCOMPLETE_EMPTY)]);
  });

  it("posts the no-answer line in the thread when the reply is empty and no draft was shown", async () => {
    const f = await serve({ output: "" }); await f.post(); await f.connected();
    f.release(); await f.settle();
    expect(f.calls.map(call => call.method)).toEqual(["chat.postMessage"]);
    expect(f.of("chat.postMessage")[0]?.body).toMatchObject({ channel: "C-fixture", text: NO_ANSWER_EMPTY, thread_ts: ROOT });
  });

  it("does not open a second stream after a restart and finishes the recorded message", async () => {
    const f = await serve({ restartable: true }); await f.post(); await f.connected();
    await f.emit({ text: "Plan A costs" }); await f.advance(1500);
    expect(f.of("chat.startStream")).toHaveLength(1);
    await f.restart(); await f.advance(1500);
    f.release(); await f.settle(); await f.advance(1500);
    expect(f.of("chat.startStream")).toHaveLength(1);
    expect(f.of("chat.stopStream").some(call => call.body.ts === STREAM_TS)).toBe(true);
    const shown = [...visible(f.calls).values()];
    expect(shown).toEqual(["Plan A costs less than plan B."]);
  });

  it("keeps the refused draft while working, then posts the final once and deletes the draft after it", async () => {
    const final = "Plan A costs less than plan B because its monthly fee is lower.";
    const f = await serve({ startError: "missing_scope", refuseUpdate: true, output: final }); await f.post(); await f.connected();
    await f.emit({ text: "Plan A costs less" }); await f.advance(1500);
    await f.emit({ text: " than plan B" }); await f.advance(2500);
    // The first refused update ends the previews: nothing is posted or deleted while the run works.
    expect(f.of("chat.postMessage").map(call => call.body.text)).toEqual(["Plan A costs"]);
    expect(f.of("chat.update")).toHaveLength(1);
    expect(f.of("chat.delete")).toHaveLength(0);
    f.release(); await f.settle();
    expect(f.of("chat.update")).toHaveLength(2); // the final tries the edit once more
    expect(f.of("chat.delete").map(call => call.body)).toEqual([{ channel: "C-fixture", ts: STREAM_TS }]);
    expect(f.of("chat.postMessage").filter(call => call.body.text === final)).toHaveLength(1);
    expect(f.calls.at(-1)?.method).toBe("chat.delete");
    expect([...visible(f.calls).values()]).toEqual([final]);
  });

  it("still delivers the final once when the delete of the stale draft is refused", async () => {
    const final = "Plan A costs less than plan B because its monthly fee is lower.";
    const f = await serve({ startError: "missing_scope", refuseUpdate: true, refuseDelete: true, output: final }); await f.post(); await f.connected();
    await f.emit({ text: "Plan A costs less" }); await f.advance(1500);
    f.release(); await f.settle();
    expect(f.of("chat.delete")).toHaveLength(1);
    expect(f.of("chat.postMessage").filter(call => call.body.text === final)).toHaveLength(1);
  });
});

describe("Slack final that extends or replaces the shown text", () => {
  it("Q3: the final over a plain preview goes through Core's format (mrkdwn), the preview stays plain", async () => {
    const f = await serve({ startError: "missing_scope", output: "Plan A costs less than **plan B** & more." }); await f.post(); await f.connected();
    await f.emit({ text: "Plan A costs less than **plan B**" }); await f.advance(1500);
    f.release(); await f.settle();
    // The preview is the text as the run wrote it; the chat.update that finishes the reply carries Slack mrkdwn (bold with one asterisk, & escaped).
    expect(f.of("chat.postMessage")[0]!.body.text).toMatch(/^Plan A costs less than \*\*plan/);
    expect(f.of("chat.update").map(call => call.body.text)).toEqual(["Plan A costs less than *plan B* &amp; more."]);
  });
  it("keeps the shown prefix byte-identical when the final extends it in a thread message that streams by chat.update", async () => {
    const f = await serve({ startError: "missing_scope", output: "Plan A costs less than plan B." }); await f.post(); await f.connected();
    await f.emit({ text: "Plan A costs less" }); await f.advance(1500);
    f.release(); await f.settle();
    const shown = f.of("chat.postMessage")[0]!.body.text as string;
    const updates = f.of("chat.update").map(call => call.body.text as string);
    expect(updates).toEqual(["Plan A costs less than plan B."]);
    expect(updates[0]!.startsWith(shown)).toBe(true);
    expect(f.of("chat.delete")).toHaveLength(0);
  });
  it("replaces the draft in place with the final and a context line when the final does not start with the shown text", async () => {
    const f = await serve({ startError: "missing_scope", output: "Plan B wins." }); await f.post(); await f.connected();
    await f.emit({ text: "Plan A costs less" }); await f.advance(1500);
    f.release(); await f.settle();
    expect(f.of("chat.update").map(call => call.body.text)).toEqual(["Plan B wins."]);
    expect(f.of("chat.update")[0]!.body.blocks).toEqual([{ type: "section", text: { type: "mrkdwn", text: "Plan B wins." } },
      { type: "context", elements: [{ type: "mrkdwn", text: "Updated with the final answer." }] }]);
    expect(f.of("chat.postMessage").map(call => call.body.text)).toEqual(["Plan A costs"]);
    expect(f.of("chat.delete")).toHaveLength(0);
  });
});

describe("Slack stream finish through documented calls", () => {
  it("finishes an extending reply through stopStream markdown_text without chat.update", async () => {
    const f = await serve(); await f.post(); await f.connected();
    await f.emit({ text: "Plan A costs" }); await f.advance(1500);
    f.release(); await f.settle();
    expect(f.of("chat.update")).toHaveLength(0);
    expect(f.of("chat.stopStream").map(call => call.body)).toEqual([{ channel: "C-fixture", ts: STREAM_TS, markdown_text: " costs less than plan B." }]);
    expect([...visible(f.calls).values()]).toEqual(["Plan A costs less than plan B."]);
  });

  it("stops the stream then updates when the final does not extend the stream", async () => {
    const f = await serve({ output: "Plan B wins." }); await f.post(); await f.connected();
    await f.emit({ text: "Plan A costs less" }); await f.advance(1500);
    f.release(); await f.settle();
    expect(f.calls.map(call => call.method)).toEqual(["chat.startStream", "chat.stopStream", "chat.update"]);
    expect(f.of("chat.stopStream")[0]?.body).toEqual({ channel: "C-fixture", ts: STREAM_TS });
    // Not an extension: the streamed message is replaced in place by the final with a context line; no second message.
    expect(f.of("chat.update")[0]?.body).toMatchObject({ channel: "C-fixture", ts: STREAM_TS, text: "Plan B wins." });
  });
});


describe("Slack streamed replies, round 2", () => {
  it("keeps the streamed text and ends the stream with the fixed sentence when the run fails", async () => {
    const f = await serve({ status: "failed" }); await f.post(); await f.connected();
    await f.emit({ text: "Plan A costs" }); await f.advance(1500);
    f.release(); await f.settle();
    expect(f.of("chat.update")).toHaveLength(0);
    expect(f.of("chat.stopStream").map(call => call.body)).toEqual([{ channel: "C-fixture", ts: STREAM_TS, markdown_text: `\n\nStopped: ${CHANNEL_RUN_TEXT.failed}${WHERE}` }]);
    expect([...visible(f.calls).values()]).toEqual([closed("Plan A", CHANNEL_RUN_TEXT.failed + WHERE)]);
  });
  it("posts the fixed reply in the thread when the run fails before any text was shown", async () => {
    const f = await serve({ status: "failed" }); await f.post(); await f.connected();
    f.release(); await f.settle();
    expect(f.calls.map(call => call.method)).toEqual(["chat.postMessage"]);
    expect(f.of("chat.postMessage")[0]?.body).toMatchObject({ channel: "C-fixture", text: CHANNEL_RUN_TEXT.failed + WHERE, thread_ts: ROOT });
  });
  it("keeps the message after a refused chat.update, stops updating it, and delivers the final once", async () => {
    const final = "Plan A costs less than plan B because its monthly fee is lower.";
    const f = await serve({ startError: "missing_scope", refuseUpdate: true, output: final }); await f.post(); await f.connected();
    await f.emit({ text: "Plan A costs less" }); await f.advance(1500);
    await f.emit({ text: " than plan" }); await f.advance(2500);
    expect(f.of("chat.update")).toHaveLength(1);
    expect(f.of("chat.delete")).toHaveLength(0);
    expect(f.of("chat.postMessage").map(call => call.body.text)).toEqual(["Plan A costs"]);
    await f.emit({ text: " B" }); await f.advance(2500);
    await f.emit({ text: " because" }); await f.advance(2500);
    expect(f.of("chat.update")).toHaveLength(1); // no further preview after the refusal
    f.release(); await f.settle();
    expect(f.of("chat.postMessage").filter(call => call.body.text === final)).toHaveLength(1);
    expect([...visible(f.calls).values()]).toEqual([final]);
  });
  it("continues on the same message by chat.update after the first refused chat.appendStream: the stream is stopped, nothing is posted or deleted", async () => {
    const f = await serve({ refuseAppend: true }); await f.post(); await f.connected();
    await f.emit({ text: "Plan A costs" }); await f.advance(1500);
    await f.emit({ text: " less" }); await f.advance(1500);
    await f.emit({ text: " than" }); await f.advance(2500);
    expect(f.of("chat.appendStream")).toHaveLength(1);
    expect(f.calls.map(call => call.method).slice(0, 4)).toEqual(["chat.startStream", "chat.appendStream", "chat.stopStream", "chat.update"]);
    f.release(); await f.settle();
    expect(f.of("chat.appendStream")).toHaveLength(1);
    expect(f.of("chat.postMessage")).toHaveLength(0); expect(f.of("chat.delete")).toHaveLength(0);
    expect([...visible(f.calls).values()]).toEqual(["Plan A costs less than plan B."]);
  });
  it("after a restart continues the recorded stream, stops it once at the end with no edits, and refreshes the reaction once", async () => {
    const f = await serve({ restartable: true }); await f.post(); await f.connected();
    await f.emit({ text: "Plan A costs" }); await f.advance(1500);
    expect(f.reactions.filter(method => method === "reactions.add")).toHaveLength(1);
    await f.restart();
    await f.emit({ text: " less" }); await f.advance(1500);
    expect(f.of("chat.stopStream")).toHaveLength(0);
    f.release(); await f.settle(); await f.advance(1500);
    expect(f.of("chat.startStream")).toHaveLength(1);
    expect(f.of("chat.stopStream")).toHaveLength(1);
    expect(f.of("chat.update")).toHaveLength(0);
    // The close and the resumed run each show a cue first (the other reaction is added before the first is taken off, so one is always on the message).
    expect(f.reactions.filter(method => method === "reactions.add")).toHaveLength(3);
    expect([...visible(f.calls).values()]).toEqual(["Plan A costs less than plan B."]);
  });
});

describe("Slack runs that end failed, cancelled or empty", () => {
  it("Q1: failed run with nothing shown posts Core's fixed reply alone (and a cancelled run posts its own)", async () => {
    for (const [status, fixed] of [["failed", `I could not finish this request because something failed partway through. Send your message again the same way to retry.${WHERE}`], ["cancelled", "This request was stopped before it finished. Send your message again the same way to run it."]] as const) {
      const f = await serve({ status }); await f.post(); await f.connected();
      f.release(); await f.settle();
      expect(f.calls.map(call => call.method)).toEqual(["chat.postMessage"]);
      expect(f.of("chat.postMessage")[0]?.body).toMatchObject({ channel: "C-fixture", text: fixed, thread_ts: ROOT });
      expect(JSON.stringify(f.calls)).not.toContain(NO_ANSWER_FAILED);
      expect(JSON.stringify(f.calls)).not.toContain(NO_ANSWER_EMPTY);
      for (const close of cleanups.splice(0).reverse()) await close();
    }
  });
  it("Q1: failed run with text shown keeps the text and ends it with the fixed sentence", async () => {
    const f = await serve({ status: "failed" }); await f.post(); await f.connected();
    await f.emit({ text: "Plan A costs" }); await f.advance(1500);
    f.release(); await f.settle();
    expect(f.calls.map(call => call.method)).toEqual(["chat.startStream", "chat.stopStream"]);
    expect(f.of("chat.stopStream")[0]?.body).toEqual({ channel: "C-fixture", ts: STREAM_TS, markdown_text: `\n\nStopped: I could not finish this request because something failed partway through. Send your message again the same way to retry.${WHERE}` });
    expect([...visible(f.calls).values()]).toEqual([`Plan A\n\nStopped: I could not finish this request because something failed partway through. Send your message again the same way to retry.${WHERE}`]);
    const all = JSON.stringify(f.calls);
    for (const gone of [INCOMPLETE_FAILED, INCOMPLETE_EMPTY, NO_ANSWER_FAILED, "stopped early", "—", STUDIO_ERROR]) expect(all).not.toContain(gone);
  });
  it("Q1: succeeded run with empty output keeps the empty line", async () => {
    const f = await serve({ output: "" }); await f.post(); await f.connected();
    await f.emit({ text: "Plan A costs" }); await f.advance(1500);
    f.release(); await f.settle();
    expect(f.of("chat.stopStream")[0]?.body).toEqual({ channel: "C-fixture", ts: STREAM_TS, markdown_text: `\n\n— ${INCOMPLETE_EMPTY}` });
    expect([...visible(f.calls).values()]).toEqual([marked("Plan A", INCOMPLETE_EMPTY)]);
    expect(JSON.stringify(f.calls)).not.toContain("I could not finish this request because something failed partway through. Send your message again the same way to retry.");
  });
});

it("slack: an opaque tool raise inside an agent step gets the neutral failure reply", async () => {
  const execute = vi.fn(() => { throw new Error("The chart cache is offline"); });
  const lookup = defineTool({ name: "lookup", description: "Look up the chart", inputSchema: { type: "object" }, execute });
  const model = scriptedModel({ id: "fixture-tool-raise", turns: [{ toolCalls: [{ id: "call-1", name: "lookup", arguments: {} }] }] });
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model), tools: new ToolRegistry({ toolErrors: "raise" }).register(lookup) });
  const helper = agent({ id: "fixture-helper", name: "Helper", model: model.id, instructions: "Look up the chart", tools: [lookup] });
  const workflow = defineWorkflow({ name: "Chart lookup", steps: [agentStep("answer", helper, { inline: true })] }).workflow;
  const run = await new AgentWorkflowRunner({ runtime }).run(workflow, { input: "Find the chart" });
  expect(execute).toHaveBeenCalledTimes(1);
  expect(run.status).toBe("failed");
  const f = await serve({ status: run.status, steps: run.steps }); await f.post(); await f.connected();
  f.release(); await f.settle();
  const replies = [...visible(f.calls).values()];
  expect(replies).toHaveLength(1);
  expect(replies[0]).toMatch(/^I could not finish this request because something failed partway through\./);
  expect(replies[0]).not.toContain("a call to my AI model failed");
});
