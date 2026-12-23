import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { StudioDevStore } from "@omega/studio";
import { afterEach, describe, expect, it, vi } from "vitest";
import { agentStepRecord, joinedRecords } from "../../../fixtures/agent-step-record.js";
import { startFrontServer } from "../front-server.js";
import { ServeOriginPolicy } from "../origin-policy.js";
import type { ServeAuthHandlers } from "../auth/actions.js";
import { bindThreadResourceAuth } from "../auth/thread-resources.js";
import { resetBuckets } from "./channel-cue.js";
import { ChannelInbox } from "./channel-inbox.js";
import { CHANNEL_RUN_TEXT } from "./channel-send.js";
import { SERVE_MOUNTS } from "./index.js";
import type { ServeMount } from "./types.js";

// Fixtures: a fake Studio with a run stream that emits `messages` frames and a join held until released, plus a stand-in
// Telegram Bot API behind the mount's fetch option. The preview interval is driven by faked setInterval and Date only.
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  resetBuckets(); // the per-chat message bucket is shared process-wide; each fixture starts with a full one
  vi.useRealTimers();
  for (const close of cleanups.splice(0).reverse()) await close();
  vi.restoreAllMocks();
});
const secret = () => randomBytes(32).toString("hex");
const realTimeout = globalThis.setTimeout; // the fixtures fake every timer; real waits are for the HTTP stand-ins
const nap = (ms = 60) => new Promise<void>(resolve => realTimeout(resolve, ms));
// While real I/O is awaited the faked clock creeps on, so the HTTP client's own timers (an idle socket is validated before reuse) fire.
async function until(check: () => boolean, label = "condition") {
  for (let i = 0; i < 400; i += 1) { if (check()) return; if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(10); await nap(i < 20 ? 3 : 20); }
  throw new Error(`timed out waiting for ${label}`);
}
/** Waits for `work` while the faked clock is stepped on, for work that sleeps on a faked timer (a retry wait, a close grace). */
async function drive<T>(work: Promise<T>): Promise<T> {
  let done = false; const watched = work.finally(() => { done = true; });
  for (let i = 0; i < 2_400 && !done; i += 1) { if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(50); await nap(2); }
  return watched;
}
const base = (extra: Record<string, unknown> = {}) => ({ indicators: false, deploymentId: "fixture-deployment", entryId: "greet", allowedChats: ["-1001", "555"],
  botTokenRef: { env: "FIXTURE_TELEGRAM_BOT_TOKEN" }, secretTokenRef: { env: "FIXTURE_TELEGRAM_SECRET_TOKEN" }, ...extra });
// A group chat (a supergroup) with id 555: the edit-in-place path. Private chats stream through drafts (channels-telegram-timeline.test.ts).
const groupChatUpdate = (id = 41, text = "Compare plan A and plan B") => ({ update_id: id,
  message: { message_id: id + 100, from: { id: 7 }, chat: { id: 555, type: "supergroup" }, text } });
const groupUpdate = () => ({ update_id: 42, message: { message_id: 142, from: { id: 7 }, chat: { id: -1001, type: "supergroup" }, text: "Ada" } });
const header = "x-telegram-bot-api-secret-token";
type Mount = ServeMount & { settled(): Promise<void>; close(graceMs: number): Promise<void> };
type Factory = (config: Record<string, unknown>, options: { env: NodeJS.ProcessEnv; upstream: { host: string; port: number; token: string };
  auth: ServeAuthHandlers; draining: () => boolean; stopped?: () => boolean; fetch: typeof fetch; inbox: ChannelInbox }) => Mount;
async function factory(): Promise<Factory> {
  const modulePath = "./channels-telegram.ts";
  const module = await import(modulePath).catch(() => undefined);
  expect(module?.createTelegramChannelMount, "Telegram channel mount must be implemented").toBeTypeOf("function");
  return module!.createTelegramChannelMount;
}
async function listen(server: Server) {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  return (server.address() as AddressInfo).port;
}
type Frame = { text?: string | null; callId?: string; nodeId?: string; turn?: number; retracted?: boolean; ns?: unknown[] };
async function serve(options: { auth?: ServeAuthHandlers; channel?: Record<string, unknown>; durable?: boolean; fakeTimers?: boolean } = {}) {
  if (options.fakeTimers !== false) vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  const createMount = await factory();
  const token = secret(), upstreamToken = secret(), botToken = `123456789:${secret()}`, secretToken = secret();
  const threads: Array<{ id: string; entryId: string; metadata: Record<string, unknown> }> = [];
  const runs: Array<{ id: string; entryId: string; threadId: string; status: string; output: unknown }> = [];
  const held: Array<() => void> = [], streams: ServerResponse[] = [], backlog: string[] = [], seen: string[] = [];
  const posts: Array<{ method: string; body: Record<string, unknown> }> = [];
  const state = { hold: true, output: "Plan A costs less than plan B." as unknown, status: "succeeded", refuseStream: false, failEdit: false,
    /** Answers the nth editMessageText (1-based) instead of the default acceptance. */
    sendAnswer: undefined as undefined | ((nth: number) => Response | undefined),
    editAnswer: undefined as undefined | ((nth: number) => Response | undefined),
    deleteAnswer: undefined as undefined | ((nth: number) => Response | undefined) };
  const boundAuth = bindThreadResourceAuth(options.auth ?? {}, { threads: {
    get: (id: string) => threads.find(thread => thread.id === id), linkOf: (id: string) => runs.find(run => run.id === id) } } as unknown as StudioDevStore)!;
  const port = await listen(createServer((req, res) => {
    void (async () => {
      let raw = ""; for await (const chunk of req) raw += String(chunk);
      const url = new URL(req.url ?? "/", "http://fixture.invalid"), method = req.method ?? "GET";
      seen.push(`${method} ${url.pathname}`);
      const body = raw ? JSON.parse(raw) : {};
      const reply = (value: unknown, status = 200) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
      if (url.pathname === "/studio/v1/threads" && method === "GET") return reply({ threads: [], total: 0, nextOffset: null });
      if (url.pathname === "/studio/v1/threads" && method === "POST") {
        const thread = { id: `thread-${threads.length + 1}`, entryId: body.entryId, metadata: body.metadata }; threads.push(thread); return reply(thread, 201);
      }
      const getThread = /^\/studio\/v1\/threads\/([^/]+)$/.exec(url.pathname);
      if (getThread && method === "GET") { const thread = threads.find(t => t.id === getThread[1]); return reply(thread ?? { error: { code: "not_found", message: "x" } }, thread ? 200 : 404); }
      const start = /^\/studio\/v1\/threads\/([^/]+)\/runs$/.exec(url.pathname);
      if (start && method === "POST") {
        const run = { id: `run-${runs.length + 1}`, entryId: threads.find(t => t.id === start[1])!.entryId, threadId: start[1]!, status: "running", output: null };
        runs.push(run); return reply(run, 202);
      }
      const join = /^\/studio\/v1\/runs\/([^/]+)\/join$/.exec(url.pathname);
      if (join) {
        const run = runs.find(r => r.id === join[1]);
        const answer = () => { try { reply({ ...run, status: state.status, output: state.status === "succeeded" ? state.output : null }); } catch { /* connection gone */ } };
        if (state.hold) held.push(answer); else answer(); return;
      }
      const stream = /^\/studio\/v1\/runs\/([^/]+)\/stream$/.exec(url.pathname);
      if (stream && method === "GET") {
        if (state.refuseStream) return reply({ error: { code: "not_found", message: "x" } }, 404);
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        res.write(": open\n\n"); for (const frame of backlog) res.write(frame);
        streams.push(res); return;
      }
      if (url.pathname === "/studio/v1/interrupts" && method === "GET") return reply({ interrupts: [], pending: 0, lastEventId: null });
      reply({ error: { code: "not_found", message: "Fixture route not found" } }, 404);
    })().catch(() => { res.writeHead(500); res.end(); });
  }));
  const store = options.durable ? await StudioDevStore.open({ location: path.join(await (async () => {
    const root = fileURLToPath(new URL("../../../../../.omega/channel-stream-fixture/", import.meta.url)); await mkdir(root, { recursive: true });
    const dir = await mkdtemp(path.join(root, "fixture-")); cleanups.push(() => rm(dir, { recursive: true, force: true })); return dir; })(), "inbox.sqlite") }) : undefined;
  if (store) cleanups.push(async () => { store.close(); });
  const transport: typeof fetch = async (url, init) => {
    const method = String(url).split("/").pop()!;
    posts.push({ method, body: JSON.parse(String(init?.body)) });
    if (method === "sendMessage" && state.sendAnswer) { const answer = state.sendAnswer(posts.filter(post => post.method === method).length); if (answer) return answer; }
    if (method === "editMessageText") { const answer = state.editAnswer?.(posts.filter(post => post.method === method).length); if (answer) return answer; }
    if (method === "deleteMessage") { const answer = state.deleteAnswer?.(posts.filter(post => post.method === method).length); if (answer) return answer; }
    if (method === "editMessageText" && state.failEdit) return Response.json({ ok: false, description: "Bad Request: message to edit not found" });
    return Response.json({ ok: true, result: { message_id: 900 } });
  };
  const make = () => createMount(base(options.channel), { env: { FIXTURE_TELEGRAM_BOT_TOKEN: botToken, FIXTURE_TELEGRAM_SECRET_TOKEN: secretToken },
    upstream: { host: "127.0.0.1", port, token: upstreamToken }, auth: boundAuth, draining: () => false, fetch: transport,
    inbox: store ? new ChannelInbox({ store }) : new ChannelInbox() });
  let mount = make();
  const front = await startFrontServer({ host: "127.0.0.1", port: 0,
    tokenDigest: `sha256:${createHash("sha256").update(token).digest("hex")}`, upstream: { host: "127.0.0.1", port, token: upstreamToken },
    studioPage: false, origins: new ServeOriginPolicy([]), draining: () => false, auth: boundAuth,
    mounts: [{ name: "telegram-fixture", matches: c => mount.matches(c), access: c => mount.access(c), handle: c => mount.handle(c) }, ...SERVE_MOUNTS],
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }) });
  const release = () => { state.hold = false; for (const answer of held.splice(0)) answer(); };
  cleanups.push(async () => { release(); await drive(Promise.allSettled([front.close(100), mount.close(100)])); });
  let seq = 0;
  const frameText = (frame: Frame) => `event: messages\ndata: ${JSON.stringify({ mode: "messages", runId: "run-1", seq: ++seq, ns: frame.ns ?? [],
    data: { nodeId: "agent", text: frame.text ?? null, model: null, turn: frame.turn ?? 1, callId: frame.callId ?? "call-1",
      ...(frame.retracted === undefined ? {} : { retracted: frame.retracted }) } })}\n\n`;
  const calls = (method: string) => posts.filter(post => post.method === method);
  return { posts, seen, state, runs, calls, release,
    post: (value: unknown = groupChatUpdate()) => fetch(`http://127.0.0.1:${front.port}/channels/telegram/greet`, { method: "POST",
      headers: { [header]: secretToken }, body: JSON.stringify(value) }),
    /** Emits a frame to every open run stream and keeps it for a stream opened later; waits a moment for it to arrive. */
    async emit(frame: Frame, wait = true) { const text = frameText(frame); backlog.push(text); for (const s of streams) s.write(text); if (wait) await nap(); },
    connected: () => until(() => streams.length > 0, "the run stream"),
    /** Moves the faked interval clock by `ms`, then lets the Bot API call it started finish. */
    /** Moves the faked clock by `ms` in 100 ms slices, so a Bot API call started in one slice finishes before the next. */
    async advance(ms: number) { for (let left = ms; left > 0; left -= 100) { await vi.advanceTimersByTimeAsync(Math.min(100, left)); await nap(2); } await nap(); },
    settle: () => drive(mount.settled()), restart: async () => { await drive(mount.close(0)); mount = make(); } };
}

describe("Telegram streamed replies", () => {
  it("sends a placeholder and edits it with the reply so far before the run ends", async () => {
    const f = await serve(); expect((await f.post()).status).toBe(200);
    await f.connected(); // The first preview alerts once and shows whole words only.
    await f.emit({ text: "Plan A." }); await f.advance(1000);
    expect(f.calls("sendMessage")).toEqual([{ method: "sendMessage", body: { chat_id: "555", text: "Plan A.", reply_parameters: { message_id: 141 } } }]);
    await f.emit({ text: " costs less." }); await f.advance(3500); // a group's edits are 3.5 seconds apart
    expect(f.calls("editMessageText")).toEqual([{ method: "editMessageText", body: { chat_id: "555", message_id: 900, text: "Plan A. costs less." } }]);
    expect(f.runs[0]?.status).toBe("running"); f.release(); await f.settle();
  });
  it("finalizes the streamed message with the committed output instead of sending a second message", async () => {
    const f = await serve(); await f.post(); await f.connected();
    await f.emit({ text: "Plan A costs less" }); await f.advance(1000);
    f.release(); await f.settle();
    expect(f.calls("sendMessage")).toHaveLength(1);
    expect(f.calls("editMessageText").at(-1)?.body).toEqual({ chat_id: "555", message_id: 900, text: "Plan A costs less than plan B." });
  });
  it("an agent step's record finalizes the streamed message with its answer, and a message that already shows it is left alone", async () => {
    const f = await serve(); f.state.output = agentStepRecord("Plan A costs less than plan B."); await f.post(); await f.connected();
    await f.emit({ text: "Plan A costs less" }); await f.advance(1000);
    f.release(); await f.settle();
    expect(f.calls("sendMessage")).toHaveLength(1);
    expect(f.calls("editMessageText").at(-1)?.body).toEqual({ chat_id: "555", message_id: 900, text: "Plan A costs less than plan B." });
    const whole = await serve(); whole.state.output = agentStepRecord("Plan A."); await whole.post(); await whole.connected();
    await whole.emit({ text: "Plan A." }); await whole.advance(1000);
    whole.release(); await whole.settle();
    expect(whole.posts.map(post => [post.method, post.body.text])).toEqual([["sendMessage", "Plan A."]]);
  });
  it("joined agent answers replace the streamed draft, which names no agent, in the same message", async () => {
    const f = await serve(); f.state.output = joinedRecords(); await f.post(); await f.connected();
    await f.emit({ text: "Plan A costs" }); await f.advance(1000);
    f.release(); await f.settle();
    expect(f.calls("sendMessage")).toHaveLength(1);
    expect(f.calls("editMessageText").at(-1)?.body).toEqual({ chat_id: "555", message_id: 900, parse_mode: "HTML",
      text: "<b>price_check</b>\n\nPlan A costs\n\nCut at the model's output limit.\n\n<b>legal</b>\n\nBoth are legal." });
  });
  it("replaces a retracted draft at the next tick with the following text or an ellipsis", async () => {
    const f = await serve(); await f.post(); await f.connected();
    await f.emit({ text: "Draft one", callId: "c1" }); await f.advance(1000);
    await f.emit({ retracted: true, callId: "c1" }); await f.emit({ text: "Plan A costs less.", callId: "c2", turn: 2 }); await f.advance(3600);
    expect(f.calls("editMessageText").map(call => call.body.text)).toEqual(["Plan A costs less."]);
    await f.emit({ retracted: true, callId: "c2" }); await f.advance(3600);
    expect(f.calls("editMessageText").map(call => call.body.text)).toEqual(["Plan A costs less.", "…"]);
    f.release(); await f.settle();
  });
  it("joins a second model call after a tool turn to the first with a blank line", async () => {
    const f = await serve(); await f.post(); await f.connected();
    await f.emit({ text: "Plan A costs less.", callId: "c1", turn: 1 }); await f.advance(1000);
    await f.emit({ text: "Plan B costs more.", callId: "c2", turn: 3 }); await f.advance(3600);
    expect(f.calls("editMessageText").map(call => call.body.text)).toEqual(["Plan A costs less.\n\nPlan B costs more."]);
    f.release(); await f.settle();
  });
  it("sends at most one edit per interval and only the newest text", async () => {
    const f = await serve(); await f.post(); await f.connected();
    await f.emit({ text: "A." }); await f.advance(1000); expect(f.calls("sendMessage")).toHaveLength(1);
    await f.advance(1000); expect(f.calls("editMessageText")).toHaveLength(0); // nothing new, nothing sent
    for (const piece of [" B", " C", " D."]) await f.emit({ text: piece });
    await f.advance(1000); expect(f.calls("editMessageText")).toHaveLength(0); // inside the 3.5 s interval
    await f.advance(1500);
    expect(f.calls("editMessageText").map(call => call.body.text)).toEqual(["A. B C D."]);
    await f.advance(2000); expect(f.calls("editMessageText")).toHaveLength(1);
    f.release(); await f.settle();
  });
  it("edits a recorded preview after a restart instead of posting a new message", async () => {
    const f = await serve({ durable: true }); await f.post(); await f.connected();
    await f.emit({ text: "Plan A" }); await f.advance(1000);
    expect(f.calls("sendMessage")).toHaveLength(1);
    await f.restart(); // the run is still working; the item is still pending in the durable inbox
    await until(() => f.seen.filter(line => line.endsWith("/join")).length >= 2, "the second join");
    f.release(); await f.settle();
    expect(f.calls("sendMessage")).toHaveLength(1);
    expect(f.calls("editMessageText").at(-1)?.body).toEqual({ chat_id: "555", message_id: 900, text: "Plan A costs less than plan B." });
  });
  it("replaces a shown preview with the reply for the run when the run fails", async () => {
    const f = await serve(); f.state.status = "failed"; await f.post(); await f.connected();
    await f.emit({ text: "Plan A." }); await f.advance(1000);
    f.release(); await f.settle();
    expect(f.calls("sendMessage")).toHaveLength(1);
    expect(f.calls("editMessageText").map(call => call.body)).toEqual([{ chat_id: "555", message_id: 900,
      text: CHANNEL_RUN_TEXT.failed }]);
  });
  it("uses a longer interval between edits in group chats", async () => {
    const f = await serve(); await f.post(groupUpdate()); await f.connected();
    await f.emit({ text: "Plan A" }); await f.advance(1000); expect(f.calls("sendMessage")).toHaveLength(1);
    await f.emit({ text: " costs" }); await f.advance(1000); expect(f.calls("editMessageText")).toHaveLength(0);
    await f.advance(2000); expect(f.calls("editMessageText")).toHaveLength(1);
    f.release(); await f.settle();
  });

  const limited = (seconds: number) => Response.json({ ok: false, error_code: 429, description: `Too Many Requests: retry after ${seconds}`, parameters: { retry_after: seconds } }, { status: 429 });
  const editTexts = (f: Awaited<ReturnType<typeof serve>>) => f.calls("editMessageText").map(call => call.body.text);
  it("waits the stated retry time after a 429 on an edit, resumes from the latest text, and ends with one send", async () => {
    const f = await serve(); f.state.editAnswer = nth => nth === 1 ? limited(2) : undefined; await f.post(); await f.connected();
    await f.emit({ text: "Plan A." }); await f.advance(1000);
    await f.emit({ text: " costs more." }); await f.advance(3600); // the refused edit
    expect(editTexts(f)).toEqual(["Plan A. costs more."]);
    await f.emit({ text: " less." }); await f.advance(600);
    expect(f.calls("editMessageText")).toHaveLength(1); // at least 300 ms inside the stated 2 seconds, also with no jitter
    await f.advance(3400);
    expect(editTexts(f)).toEqual(["Plan A. costs more.", "Plan A. costs more. less."]);
    await f.emit({ text: " Plan B costs more." }); await f.advance(3600);
    expect(editTexts(f).at(-1)).toBe("Plan A. costs more. less. Plan B costs more.");
    f.release(); await f.settle();
    expect(f.calls("sendMessage")).toHaveLength(1);
    expect(f.calls("deleteMessage")).toEqual([]);
    expect(editTexts(f).at(-1)).toBe("Plan A costs less than plan B.");
  });
  it("stops the previews, without a refusal, when the stated wait passes the 30 second budget, and the final edits the kept draft", async () => {
    const f = await serve(); f.state.editAnswer = nth => nth === 1 ? limited(60) : undefined; await f.post(); await f.connected();
    await f.emit({ text: "Plan A." }); await f.advance(1000);
    await f.emit({ text: " costs more." }); await f.advance(3600);
    expect(f.calls("editMessageText")).toHaveLength(1);
    await f.emit({ text: " less." }); await f.advance(40_000);
    expect(f.calls("editMessageText")).toHaveLength(1); // no preview after the budget; the draft and the cue stay
    f.release(); await f.settle();
    expect(editTexts(f).at(-1)).toBe("Plan A costs less than plan B."); expect(f.calls("sendMessage")).toHaveLength(1); expect(f.calls("deleteMessage")).toEqual([]);
  });
  it("keeps the typing action going while a rate-limited preview waits", async () => {
    const f = await serve({ channel: { indicators: true } }); f.state.editAnswer = nth => nth === 1 ? limited(10) : undefined; await f.post(); await f.connected();
    await f.emit({ text: "Plan A." }); await f.advance(1000);
    await f.emit({ text: " costs more." }); await f.advance(3600); // refused: the wait starts
    const before = f.calls("sendChatAction").length;
    await f.advance(8000);
    expect(f.calls("sendChatAction").length - before).toBeGreaterThanOrEqual(3);
    expect(f.calls("sendChatAction").at(-1)?.body).toEqual({ chat_id: "555", action: "typing" });
    f.release(); await f.settle();
  });
  it("keeps the kept draft when every edit is throttled and ends with one final edit retried after each throttle, then one silent message and one delete", async () => {
    const f = await serve(); f.state.editAnswer = () => limited(5); await f.post(); await f.connected();
    await f.emit({ text: "Plan A." }); await f.advance(1000);
    for (const piece of [" one.", " two.", " three.", " four.", " five.", " six.", " seven."]) { await f.emit({ text: piece }); await f.advance(6000); }
    const before = f.calls("editMessageText").length;
    expect(before).toBeLessThanOrEqual(6); // the waits of one reply total at most 30 seconds
    f.release(); await f.settle();
    expect(f.calls("editMessageText").length - before).toBeLessThanOrEqual(6); // the first attempt and up to five retries
    expect(f.calls("sendMessage").map(call => call.body.text)).toEqual(["Plan A.", "Plan A costs less than plan B."]);
    expect(f.calls("sendMessage")[1]?.body.disable_notification).toBe(true); // the draft alerted; the one alert
    expect(f.calls("deleteMessage")).toHaveLength(1);
  });
  it("retries the first preview after a 429 on the placeholder send and keeps one alerting final", async () => {
    const f = await serve(); f.state.sendAnswer = nth => nth === 1 ? limited(2) : undefined; await f.post(); await f.connected();
    await f.emit({ text: "Plan A." }); await f.advance(1000);
    await f.emit({ text: " costs more." }); await f.advance(3000);
    expect(f.calls("sendMessage").map(call => call.body.text)).toEqual(["Plan A.", "Plan A. costs more."]);
    f.release(); await f.settle();
    expect(f.calls("sendMessage")).toHaveLength(2);
  });
  it("a 429 on the final edit sends one alerting final and deletes the draft", async () => {
    const f = await serve(); f.state.editAnswer = nth => nth >= 2 ? limited(5) : undefined; await f.post(); await f.connected();
    await f.emit({ text: "Plan A." }); await f.advance(1000);
    await f.emit({ text: " costs more." }); await f.advance(3600);
    f.release(); await f.settle();
    expect(f.calls("sendMessage").map(call => call.body.text)).toEqual(["Plan A.", "Plan A costs less than plan B."]);
    expect(f.calls("sendMessage")[1]?.body.disable_notification).toBe(true); // the draft already alerted: one alert per reply
    expect(f.calls("deleteMessage")).toHaveLength(1);
  });
  const notFound = () => Response.json({ ok: false, error_code: 400, description: "Bad Request: message to edit not found" });
  const numbered = (f: Awaited<ReturnType<typeof serve>>) => { f.state.sendAnswer = nth => Response.json({ ok: true, result: { message_id: 900 + nth } }); };
  it("never replaces a draft whose edit is refused: the edits stop, the draft stays, and the final edit is tried once", async () => {
    const f = await serve(); numbered(f); f.state.editAnswer = nth => nth === 1 ? notFound() : undefined; await f.post(); await f.connected();
    await f.emit({ text: "Plan A." }); await f.advance(1000);
    await f.emit({ text: " costs." }); await f.advance(3600); // the refused edit
    await f.emit({ text: " less!" }); await f.advance(3600); await f.emit({ text: " more!" }); await f.advance(3600);
    expect(f.calls("sendMessage")).toHaveLength(1); expect(f.calls("editMessageText")).toHaveLength(1); expect(f.calls("deleteMessage")).toEqual([]);
    f.release(); await f.settle();
    expect(f.calls("sendMessage")).toHaveLength(1);
    expect(f.calls("editMessageText").at(-1)?.body).toEqual({ chat_id: "555", message_id: 901, text: "Plan A costs less than plan B." });
    expect(f.calls("deleteMessage")).toEqual([]);
  });
  it("sends the final silently when the draft was deleted by the user, even when deleting it fails too", async () => {
    const f = await serve(); numbered(f); f.state.editAnswer = () => notFound();
    f.state.deleteAnswer = () => Response.json({ ok: false, error_code: 400, description: "Bad Request: message to delete not found" });
    await f.post(); await f.connected();
    await f.emit({ text: "Plan A." }); await f.advance(1000);
    await f.emit({ text: " costs." }); await f.advance(3600);
    f.release(); await f.settle();
    expect(f.calls("sendMessage").map(call => call.body)).toEqual([{ chat_id: "555", text: "Plan A.", reply_parameters: { message_id: 141 } },
      { chat_id: "555", text: "Plan A costs less than plan B.", reply_parameters: { message_id: 141 }, disable_notification: true }]);
    expect(f.calls("deleteMessage")).toHaveLength(1);
  });
  it("posts no replacement drafts however many edits are refused", async () => {
    const f = await serve(); numbered(f); f.state.editAnswer = () => notFound(); await f.post(); await f.connected();
    await f.emit({ text: "Plan A." }); await f.advance(1000);
    for (const piece of Array.from({ length: 6 }, (_, i) => ` w${i}.`)) { await f.emit({ text: piece }); await f.advance(3600); }
    expect(f.calls("sendMessage")).toHaveLength(1); expect(f.calls("editMessageText")).toHaveLength(1); expect(f.calls("deleteMessage")).toEqual([]);
    f.release(); await f.settle();
  });

  // Guards: today's behaviour holds when streaming is off, refused, or too short to matter.
  it("streaming false sends exactly one sendMessage and no edit", async () => {
    const f = await serve({ channel: { streaming: false } }); await f.post(); await nap(100);
    await f.advance(3000); f.release(); await f.settle();
    expect(f.calls("sendMessage").map(call => call.body.text)).toEqual(["Plan A costs less than plan B."]);
    expect(f.calls("editMessageText")).toEqual([]); expect(f.seen.some(line => line.endsWith("/stream"))).toBe(false);
  });
  it("a refused run stream still delivers the final reply once", async () => {
    const f = await serve(); f.state.refuseStream = true; await f.post(); await nap(100);
    await f.advance(3000); f.release(); await f.settle();
    expect(f.calls("sendMessage").map(call => call.body.text)).toEqual(["Plan A costs less than plan B."]);
    expect(f.calls("editMessageText")).toEqual([]);
  });
  it("a denied run stream still delivers the final reply once", async () => {
    const f = await serve({ auth: { "runs:stream": () => ({ allow: false, status: 403, reason: "Denied" }) } }); await f.post(); await nap(100);
    await f.advance(3000); f.release(); await f.settle();
    expect(f.calls("sendMessage")).toHaveLength(1); expect(f.calls("editMessageText")).toEqual([]);
  });
  it("a run that ends inside one interval sends one message and no edit", async () => {
    const f = await serve(); await f.post();
    // settle() steps the faked clock on, so with a slow HTTP answer the first preview would go out before the reply. These waits leave it still.
    const wait = async (check: () => boolean) => { for (let i = 0; i < 200 && !check(); i += 1) await nap(10); };
    await wait(() => f.seen.some(line => line.endsWith("/stream")));
    await f.emit({ text: "Plan A" }); await f.advance(50); // half of the 100 ms before the first preview
    f.release(); await wait(() => f.calls("sendMessage").length > 0); await f.settle();
    expect(f.calls("sendMessage").map(call => call.body.text)).toEqual(["Plan A costs less than plan B."]); expect(f.calls("editMessageText")).toEqual([]);
  });
  it("content lane off sends no preview", async () => {
    const f = await serve(); await f.post(); await f.connected();
    await f.emit({ text: null }); await f.emit({ text: null, callId: "c2" }); await f.advance(3000);
    expect(f.posts).toEqual([]); f.release(); await f.settle();
    expect(f.calls("sendMessage").map(call => call.body.text)).toEqual(["Plan A costs less than plan B."]); expect(f.calls("editMessageText")).toEqual([]);
  });
});
