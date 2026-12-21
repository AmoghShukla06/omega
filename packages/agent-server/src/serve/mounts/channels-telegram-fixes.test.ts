import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { formatChunks } from "@omega/gateway";
import { StudioDevStore } from "@omega/studio";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startFrontServer } from "../front-server.js";
import { ServeOriginPolicy } from "../origin-policy.js";
import type { ServeAuthHandlers } from "../auth/actions.js";
import { bindThreadResourceAuth } from "../auth/thread-resources.js";
import { resetBuckets } from "./channel-cue.js";
import { ChannelInbox, replyPreviewKey, replyProgressKey } from "./channel-inbox.js";
import { SERVE_MOUNTS } from "./index.js";
import type { ServeMount } from "./types.js";
import { CHANNEL_RUN_TEXT, channelRunEnding, channelRunText } from "./channel-send.js";

vi.mock("@omega/gateway", async importOriginal => {
  const gateway = await importOriginal<typeof import("@omega/gateway")>();
  return { ...gateway, formatChunks: vi.fn(gateway.formatChunks) };
});

// RED/guard tests for the Telegram fixes. Fixtures copied from channels-telegram-stream.test.ts (fake interval clock).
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
// The plain-language lines a reply that stopped early ends with (round 2: what the user saw is kept, and the line says what to do).
const INCOMPLETE_EMPTY = "This answer stopped before it was finished. Send your message again to retry.";
const NO_ANSWER_EMPTY = "No answer was written this time. Send your message again to retry.";
// A failed or cancelled run's reply replaces the shown text (grade r1 fix a), so the shown text is not kept.
const ending = (_shown: string, fixed: string) => fixed;
const marked = (shown: string, line: string) => `${shown}\n\n— ${line}`;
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
  // `endedOutput` is the output a run that did not succeed ends with (null when unset).
  const state = { hold: true, output: "Plan A costs less than plan B.", status: "succeeded", refuseStream: false, failEdit: false, failDelete: false, transientDeletes: 0, waiting: false, failSend: false, transientSends: 0, endedOutput: null as unknown, endedSteps: undefined as unknown };
  const interrupts: Array<Record<string, unknown>> = [];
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
        runs.push(run);
        // A run that waits for an approval has one pending approval (the shape of the approvals fixture).
        if (state.waiting) interrupts.push({ id: "interrupt-1", runId: run.id, threadId: run.threadId, entryId: run.entryId, workflowId: "fixture-workflow",
          kind: "approval", nodeId: "review", label: "Review change", key: "approval-key", checkpointId: "checkpoint-1", reason: "Confirm the change",
          input: null, answerSchema: null, breakpoint: null, decisions: ["approve", "reject"], status: "pending", createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z", expiresAt: null, resolution: null });
        return reply(run, 202);
      }
      const join = /^\/studio\/v1\/runs\/([^/]+)\/join$/.exec(url.pathname);
      if (join) {
        const run = runs.find(r => r.id === join[1]);
        const answer = () => { try { reply({ ...run, status: state.waiting ? "waiting" : state.status, output: state.waiting ? null : state.status === "succeeded" ? state.output : state.endedOutput, ...(state.endedSteps === undefined ? {} : { steps: state.endedSteps }) }); } catch { /* connection gone */ } };
        if (state.hold) held.push(answer); else answer(); return;
      }
      const stream = /^\/studio\/v1\/runs\/([^/]+)\/stream$/.exec(url.pathname);
      if (stream && method === "GET") {
        if (state.refuseStream) return reply({ error: { code: "not_found", message: "x" } }, 404);
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        res.write(": open\n\n"); for (const frame of backlog) res.write(frame);
        streams.push(res); return;
      }
      if (url.pathname === "/studio/v1/interrupts" && method === "GET") {
        const listed = interrupts.filter(item => item["runId"] === url.searchParams.get("runId") && item["status"] === url.searchParams.get("status"));
        return reply({ interrupts: listed, pending: listed.length, lastEventId: null });
      }
      const resolve = /^\/studio\/v1\/interrupts\/([^/]+)\/resolve$/.exec(url.pathname);
      if (resolve && method === "POST") {
        // The decision lets the run finish: its next join answers at once with the approved reply.
        const item = interrupts.find(value => value["id"] === resolve[1])!; item["status"] = "resolved";
        state.waiting = false; state.hold = false; state.output = "Approved reply"; state.status = "succeeded";
        return reply({ interrupt: item, receipt: { id: "receipt-1" }, run: { ...runs[0], status: "succeeded", output: state.output } }, 202);
      }
      reply({ error: { code: "not_found", message: "Fixture route not found" } }, 404);
    })().catch(() => { res.writeHead(500); res.end(); });
  }));
  const store = options.durable ? await StudioDevStore.open({ location: path.join(await (async () => {
    const root = fileURLToPath(new URL("../../../../../.omega/channel-stream-fixture/", import.meta.url)); await mkdir(root, { recursive: true });
    const dir = await mkdtemp(path.join(root, "fixture-")); cleanups.push(() => rm(dir, { recursive: true, force: true })); return dir; })(), "inbox.sqlite") }) : undefined;
  if (store) cleanups.push(async () => { store.close(); });
  let nextId = 900;
  const transport: typeof fetch = async (url, init) => {
    const method = String(url).split("/").pop()!;
    // A file goes as multipart form data (sendPhoto, sendDocument); its fields are kept as strings, the file as its name.
    posts.push({ method, body: init?.body instanceof FormData
      ? Object.fromEntries([...init.body.entries()].map(([key, value]) => [key, typeof value === "string" ? value : `file:${(value as File).name}`]))
      : JSON.parse(String(init?.body)) });
    if (method === "editMessageText" && state.failEdit) return Response.json({ ok: false, description: "Bad Request: message to edit not found" });
    if (method === "deleteMessage" && state.transientDeletes > 0) {
      state.transientDeletes -= 1;
      return Response.json({ ok: false, error_code: 503, description: "Service unavailable" }, { status: 503 });
    }
    if (method === "deleteMessage" && state.failDelete) return Response.json({ ok: false, description: "Bad Request: message can't be deleted" });
    if (method === "sendMessage" && state.transientSends > 0) {
      state.transientSends -= 1;
      return Response.json({ ok: false, error_code: 503, description: "Service unavailable" }, { status: 503 });
    }
    if (method === "sendMessage" && state.failSend) return Response.json({ ok: false, error_code: 400, description: "Bad Request: message is refused" });
    if (method === "sendMessage") return Response.json({ ok: true, result: { message_id: nextId++ } });
    return Response.json({ ok: true, result: method === "deleteMessage" ? true : { message_id: 900 } });
  };
  let inbox = store ? new ChannelInbox({ store }) : new ChannelInbox();
  const make = () => createMount(base(options.channel), { env: { FIXTURE_TELEGRAM_BOT_TOKEN: botToken, FIXTURE_TELEGRAM_SECRET_TOKEN: secretToken },
    upstream: { host: "127.0.0.1", port, token: upstreamToken }, auth: boundAuth, draining: () => false, fetch: transport,
    inbox });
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
  return { posts, seen, state, runs, calls, release, get inbox() { return inbox; },
    post: (value: unknown = groupChatUpdate()) => fetch(`http://127.0.0.1:${front.port}/channels/telegram/greet`, { method: "POST",
      headers: { [header]: secretToken }, body: JSON.stringify(value) }),
    /** Emits a frame to every open run stream and keeps it for a stream opened later; waits a moment for it to arrive. */
    async emit(frame: Frame, wait = true) { const text = frameText(frame); backlog.push(text); for (const s of streams) s.write(text); if (wait) await nap(); },
    connected: () => until(() => streams.length > 0, "the run stream"),
    /** Moves the faked interval clock by `ms`, then lets the Bot API call it started finish. */
    /** Moves the faked clock by `ms` in 100 ms slices, so a Bot API call started in one slice finishes before the next. */
    async advance(ms: number) { for (let left = ms; left > 0; left -= 100) { await vi.advanceTimersByTimeAsync(Math.min(100, left)); await nap(2); } await nap(); },
    settle: () => drive(mount.settled()), restart: async () => {
      await drive(mount.close(0));
      if (store !== undefined) inbox = new ChannelInbox({ store });
      mount = make();
    } };
}


describe("Telegram fixes", () => {
  it("keeps the refused draft until the final is sent, then deletes it, and sends the final once", async () => {
    const f = await serve(); f.state.failEdit = true; f.state.output = "Plan A costs less than plan B. Plan B adds support.";
    await f.post(); await f.connected();
    await f.emit({ text: "Plan A costs" }); await f.advance(1000);
    await f.emit({ text: " less than plan B." }); await f.advance(3600);
    // A refused edit stops the edits; the draft stays (never replaced by a new draft) and nothing is deleted while the run works.
    expect(f.calls("editMessageText")).toHaveLength(1);
    expect(f.calls("deleteMessage")).toEqual([]);
    f.release(); await f.settle();
    // The final edit is tried once, is refused too, and the final goes out as one new silent message; the draft is deleted after it.
    expect(f.calls("editMessageText")).toHaveLength(2);
    expect(f.calls("deleteMessage").map(call => call.body)).toEqual([{ chat_id: "555", message_id: 900 }]);
    const sends = f.calls("sendMessage").map(call => call.body.text);
    expect(sends).toHaveLength(2);
    expect(sends.at(-1)).toBe("Plan A costs less than plan B. Plan B adds support.");
    expect(f.calls("sendMessage").at(-1)?.body["disable_notification"]).toBe(true); // the draft already alerted
    const order = f.posts.map(post => post.method);
    expect(order.lastIndexOf("deleteMessage")).toBeGreaterThan(order.lastIndexOf("sendMessage")); // the final is out before the fragment goes
  });
  it("still delivers the final once when the delete of the stale draft is refused", async () => {
    const f = await serve(); f.state.failEdit = true; f.state.failDelete = true; f.state.output = "Plan A costs less than plan B. Plan B adds support.";
    await f.post(); await f.connected();
    await f.emit({ text: "Plan A costs" }); await f.advance(1000);
    f.release(); await f.settle();
    expect(f.calls("deleteMessage").map(call => call.body)).toEqual([{ chat_id: "555", message_id: 900 }]);
    expect(f.calls("sendMessage").filter(call => call.body.text === "Plan A costs less than plan B. Plan B adds support.")).toHaveLength(1);
  });
  it("keeps the shown draft and marks it incomplete when the reply is empty", async () => {
    const f = await serve(); f.state.output = "";
    await f.post(); await f.connected();
    await f.emit({ text: "Plan A." }); await f.advance(1000);
    f.release(); await f.settle();
    expect(f.calls("sendMessage")).toHaveLength(1);
    expect(f.calls("editMessageText").at(-1)?.body).toEqual({ chat_id: "555", message_id: 900, text: marked("Plan A.", INCOMPLETE_EMPTY) });
  });
  it("sends typing in a group before the placeholder", async () => {
    const f = await serve({ channel: { indicators: true } }); await f.post(groupUpdate()); await f.connected();
    await f.emit({ text: "Plan A" }); await f.advance(3000);
    const order = f.posts.map(post => post.method);
    expect(order).toContain("sendChatAction");
    expect(order).toContain("sendMessage");
    expect(order.indexOf("sendChatAction")).toBeLessThan(order.indexOf("sendMessage"));
    expect(f.calls("sendChatAction")[0]?.body).toMatchObject({ chat_id: "-1001", action: "typing" });
    f.release(); await f.settle();
  });
});


describe("Telegram streamed replies, round 2", () => {
  it("replaces the shown draft with the reply for the run when the run fails", async () => {
    const f = await serve(); f.state.status = "failed";
    await f.post(); await f.connected();
    await f.emit({ text: "Plan A costs less than plan B." }); await f.advance(1000);
    f.release(); await f.settle();
    expect(f.calls("sendMessage")).toHaveLength(1);
    expect(f.calls("editMessageText").at(-1)?.body).toEqual({ chat_id: "555", message_id: 900, text: ending("Plan A costs less than plan B.", CHANNEL_RUN_TEXT.failed) });
    expect(f.posts.some(post => String(post.body.text).includes("stopped early"))).toBe(false);
  });
  it("sends the fixed reply alone when the run fails before any text was shown", async () => {
    const f = await serve(); f.state.status = "failed";
    await f.post(); await f.connected(); await f.advance(1000);
    f.release(); await f.settle();
    expect(f.calls("sendMessage").map(call => call.body.text)).toEqual([CHANNEL_RUN_TEXT.failed]);
    expect(f.calls("sendMessage")[0]?.body).toMatchObject({ chat_id: "555", reply_parameters: { message_id: 141 } });
  });
  it("stops editing after the first refused edit and delivers the final once", async () => {
    const f = await serve(); f.state.failEdit = true; f.state.output = "Plan A costs less than plan B. Plan B adds support.";
    await f.post(); await f.connected();
    await f.emit({ text: "Plan A costs." }); await f.advance(1000);
    await f.emit({ text: " Less than." }); await f.advance(3600);
    await f.emit({ text: " Plan B." }); await f.advance(3600);
    await f.emit({ text: " Plan B adds." }); await f.advance(3600);
    // The first refused edit ends the edits: no replacement drafts and no further edit.
    expect(f.calls("sendMessage")).toHaveLength(1);
    expect(f.calls("editMessageText")).toHaveLength(1);
    f.release(); await f.settle();
    expect(f.calls("sendMessage").at(-1)?.body.text).toBe("Plan A costs less than plan B. Plan B adds support.");
    expect(f.calls("sendMessage").at(-1)?.body["disable_notification"]).toBe(true);
  });
  it("does not edit the draft again when it already shows the final reply", async () => {
    const f = await serve();
    await f.post(); await f.connected();
    await f.emit({ text: "Plan A costs less than plan B." }); await f.advance(1000);
    expect(f.calls("sendMessage").map(call => call.body.text)).toEqual(["Plan A costs less than plan B."]);
    f.release(); await f.settle();
    expect(f.calls("editMessageText")).toHaveLength(0);
    expect(f.calls("sendMessage")).toHaveLength(1);
  });
  it("shows the first group preview after one second and keeps the group cadence after it", async () => {
    const f = await serve(); await f.post(groupUpdate()); await f.connected();
    await f.emit({ text: "Plan A." }); await f.advance(1000);
    expect(f.calls("sendMessage").map(call => call.body.text)).toEqual(["Plan A."]);
    await f.emit({ text: " Costs." }); await f.advance(1000);
    expect(f.calls("editMessageText")).toHaveLength(0);
    await f.advance(2000);
    expect(f.calls("editMessageText").map(call => call.body.text)).toEqual(["Plan A. Costs."]);
    f.release(); await f.settle();
  });
});


// Round 3: one notification per reply, no stale fragment, whole words only.
// Bot API reference: https://core.telegram.org/bots/api#sendmessage (disable_notification), #deletemessage.
// A send alerts unless it is silent (disable_notification); a draft's delete does not retract its alert any more, so the final that
// goes out beside a kept draft is silent and the reply alerts once, at its first message.
const notifying = (f: { calls: (method: string) => Array<{ body: Record<string, unknown> }> }) =>
  f.calls("sendMessage").filter(call => call.body["disable_notification"] !== true);
describe("Telegram one notification per reply", () => {
  it("alerts once at the first preview and the edits that finish the reply add no alert", async () => {
    const f = await serve();
    await f.post(); await f.connected();
    await f.emit({ text: "Plan A costs less." }); await f.advance(1000);
    expect(f.calls("sendMessage")).toHaveLength(1);
    expect(f.calls("sendMessage")[0]?.body["disable_notification"]).toBeUndefined();
    f.release(); await f.settle();
    expect(notifying(f)).toHaveLength(1);
  });
  it("keeps the draft when its first edit is refused and deletes it right after the final, which is silent: one alert", async () => {
    const f = await serve(); f.state.failEdit = true; f.state.output = "Plan A costs less than plan B. Plan B adds support.";
    await f.post(); await f.connected();
    await f.emit({ text: "Plan A costs less than " }); await f.advance(1000);
    await f.emit({ text: "plan B and more " }); await f.advance(3600);
    expect(f.calls("editMessageText")).toHaveLength(1);
    expect(f.calls("deleteMessage")).toEqual([]); // nothing is deleted while the run works
    f.release(); await f.settle();
    expect(f.calls("deleteMessage").map(call => call.body)).toEqual([{ chat_id: "555", message_id: 900 }]);
    // The first message alerted; the final is silent and the refused draft is deleted after it.
    expect(f.calls("sendMessage").map(call => call.body["disable_notification"])).toEqual([undefined, true]);
    expect(notifying(f).map(call => call.body.text)).toEqual(["Plan A costs less than"]);
    const order = f.posts.map(post => post.method);
    expect(order.at(-1)).toBe("deleteMessage");
    expect(order.lastIndexOf("deleteMessage")).toBeGreaterThan(order.lastIndexOf("sendMessage"));
  });
  it("sends the final fresh and leaves the draft when the delete is refused too", async () => {
    const f = await serve(); f.state.failEdit = true; f.state.failDelete = true; f.state.output = "Plan A costs less than plan B. Plan B adds support.";
    await f.post(); await f.connected();
    await f.emit({ text: "Plan A costs less than " }); await f.advance(1000);
    await f.emit({ text: "plan B and more " }); await f.advance(3600);
    f.release(); await f.settle();
    // The refused edit stopped the edits; the final edit is tried once and refused, the answer is sent once and the delete after it is refused.
    expect(f.calls("editMessageText")).toHaveLength(2);
    expect(f.calls("deleteMessage")).toHaveLength(1);
    expect(f.calls("sendMessage").filter(call => call.body.text === "Plan A costs less than plan B. Plan B adds support.")).toHaveLength(1);
    expect(f.posts.at(-1)?.method).toBe("deleteMessage");
  });
  it("replaces a refused draft with the reply for the run in one silent message when the run fails, then deletes the draft", async () => {
    const f = await serve(); f.state.failEdit = true; f.state.status = "failed";
    await f.post(); await f.connected();
    await f.emit({ text: "Plan A costs less than " }); await f.advance(1000);
    await f.emit({ text: "plan B and more " }); await f.advance(3600);
    expect(f.calls("deleteMessage")).toEqual([]); // the refused draft stays while the run works
    f.release(); await f.settle();
    const ended = ending("Plan A costs less than", CHANNEL_RUN_TEXT.failed);
    expect(f.calls("sendMessage").map(call => call.body.text)).toEqual(["Plan A costs less than", ended]);
    expect(f.calls("sendMessage").map(call => call.body["disable_notification"])).toEqual([undefined, true]);
    expect(f.calls("deleteMessage").map(call => call.body)).toEqual([{ chat_id: "555", message_id: 900 }]);
    expect(f.posts.at(-1)?.method).toBe("deleteMessage");
  });
});

describe("Telegram whole words only", () => {
  it("shows a preview without the word that is still arriving", async () => {
    const f = await serve();
    await f.post(); await f.connected();
    await f.emit({ text: "Plan A costs less than pl" }); await f.advance(1000);
    expect(f.calls("sendMessage").map(call => call.body.text)).toEqual(["Plan A costs less than"]);
    await f.emit({ text: "an B and mo" }); await f.advance(3600);
    expect(f.calls("editMessageText").map(call => call.body.text)).toEqual(["Plan A costs less than plan B and"]);
    f.release(); await f.settle();
  });
  it("replaces a draft cut inside a word with the reply for the run when the run fails", async () => {
    const f = await serve(); f.state.status = "failed";
    await f.post(); await f.connected();
    await f.emit({ text: "Plan A costs less than pl" }); await f.advance(1000);
    f.release(); await f.settle();
    expect(f.calls("editMessageText").at(-1)?.body.text).toBe(ending("Plan A costs less than", CHANNEL_RUN_TEXT.failed));
  });
  it("ends a kept draft at a whole word before the incomplete line when the reply is empty", async () => {
    const f = await serve(); f.state.output = "";
    await f.post(); await f.connected();
    await f.emit({ text: "Plan A costs less than pl" }); await f.advance(1000);
    f.release(); await f.settle();
    expect(f.calls("editMessageText").at(-1)?.body.text).toBe(marked("Plan A costs less than", INCOMPLETE_EMPTY));
  });
  it("shows nothing while only the start of the first word has arrived and sends the fixed reply alone", async () => {
    const f = await serve(); f.state.status = "failed";
    await f.post(); await f.connected();
    await f.emit({ text: "Pla" }); await f.advance(1000);
    expect(f.calls("sendMessage")).toHaveLength(0);
    f.release(); await f.settle();
    expect(f.calls("sendMessage").map(call => call.body.text)).toEqual([CHANNEL_RUN_TEXT.failed]);
  });
});

// Q2: a run that waits for an approval, after a preview was shown. Fixture: the same fake Studio, now with a pending approval.
describe("Telegram reply after an approval decision", () => {
  it("Q2: the reply after an approval decision opens no new stream or draft", async () => {
    const f = await serve(); f.state.waiting = true; const admit = vi.spyOn(f.inbox, "admit");
    await f.post(); await f.connected();
    await f.emit({ text: "Plan A costs less than plan B." }); await f.advance(1000);
    expect(f.calls("sendMessage").map(call => call.body.text)).toEqual(["Plan A costs less than plan B."]);
    f.release(); await f.settle();
    // The preview keeps its shown text (no edit, no delete, no sentence appended), the approval buttons are posted, and the admission stays.
    const cards = f.calls("sendMessage").filter(call => call.body["reply_markup"] !== undefined);
    expect(cards).toHaveLength(1); expect(f.calls("sendMessage")).toHaveLength(2);
    expect(f.calls("editMessageText")).toEqual([]); expect(f.calls("deleteMessage")).toEqual([]);
    const item = admit.mock.results[0]!.value as ReturnType<ChannelInbox["admit"]>;
    expect(f.inbox.get(item)).toMatchObject({ state: "admitted" });
    const buttons = (cards[0]!.body["reply_markup"] as { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> }).inline_keyboard[0]!;
    expect(buttons.map(button => button.text)).toEqual(["Approve", "Reject"]);
    const streams = f.seen.filter(line => line.endsWith("/stream")).length, marks = f.posts.length;
    const clicked = await f.post({ update_id: 9001, callback_query: { id: "cb1", from: { id: 7, first_name: "Ada" }, data: buttons[0]!.callback_data,
      message: { message_id: 901, chat: { id: 555, type: "supergroup" } } } });
    expect(clicked.status).toBe(200);
    await until(() => f.calls("sendMessage").some(call => call.body.text === "Approved reply"), "the reply after the decision"); await f.settle();
    // The continuation's reply is a normal message: no new preview, draft or stream, and the old preview is never edited.
    const after = f.posts.slice(marks);
    expect(after.filter(call => call.method === "sendMessage").map(call => call.body.text)).toEqual(["Approved reply"]);
    expect(after.some(call => call.method === "sendMessageDraft")).toBe(false);
    expect(f.calls("editMessageText").filter(call => call.body["message_id"] === 900)).toEqual([]);
    expect(f.calls("deleteMessage")).toEqual([]);
    expect(f.seen.filter(line => line.endsWith("/stream")).length).toBe(streams);
    expect(f.inbox.get(item)).toMatchObject({ state: "delivered" });
  });
});

describe("polish", () => {
  const FAILED = "I could not finish this request because something failed partway through. Send your message again the same way to retry.";
  const CANCELLED = "This request was stopped before it finished. Send your message again the same way to run it.";
  it("polish: a failed run after a shown draft replaces it with the reply, with no Stopped: label, and records the same text for a restart", async () => {
    const f = await serve(); f.state.status = "failed";
    const recorded = vi.spyOn(f.inbox, "recordOutput");
    await f.post(); await f.connected();
    await f.emit({ text: "Building the weekly ops report and the queue chart now." }); await f.advance(1000);
    f.release(); await f.settle();
    const expected = FAILED;
    expect(f.calls("editMessageText").at(-1)?.body.text).toBe(expected);
    expect(recorded.mock.calls.map(call => call[1])).toEqual([expected]);
  });
  it("polish: a cancelled run after a shown draft replaces it with the cancelled reply, with no label", async () => {
    const f = await serve(); f.state.status = "cancelled";
    await f.post(); await f.connected();
    await f.emit({ text: "Plan A costs less than plan B." }); await f.advance(1000);
    f.release(); await f.settle();
    expect(f.calls("editMessageText").at(-1)?.body.text).toBe(CANCELLED);
  });
  it("polish: a failed or cancelled run with nothing shown sends the sentence alone with no label", async () => {
    for (const [status, sentence] of [["failed", FAILED], ["cancelled", CANCELLED]] as const) {
      const f = await serve(); f.state.status = status;
      await f.post(); await f.connected(); await f.advance(1000);
      f.release(); await f.settle();
      expect(f.calls("sendMessage").map(call => call.body.text)).toEqual([sentence]);
      for (const close of cleanups.splice(0).reverse()) await close();
    }
  });
});

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...Buffer.from("chart")]).toString("base64");
const chart = { type: "image", data: PNG, mimeType: "image/png", filename: "chart.png" };

describe("t13-fix", () => {
  it("t13-fix B: a failed or cancelled Telegram run with no file parts gives its sentence with no clause about files, shown or not", async () => {
    for (const status of ["failed", "cancelled"] as const) {
      for (const shown of [undefined, "Plan A costs less than plan B."]) {
        const f = await serve(); f.state.status = status;
        await f.post(); await f.connected();
        if (shown !== undefined) await f.emit({ text: shown });
        await f.advance(1000);
        f.release(); await f.settle();
        const texts = f.posts.filter(post => post.method === "sendMessage" || post.method === "editMessageText").map(post => String(post.body.text));
        const end = texts.at(-1)!;
        expect(end, `${status} ${shown ?? "nothing shown"}`).toBeDefined();
        expect.soft(end, `${status} ${shown ?? "nothing shown"}`).not.toMatch(/nothing was attached|no files? (was|were) (attached|sent)/i);
        expect(end, status).toMatch(status === "failed" ? /I could not finish this request\b/ : /This request was stopped before it finished\b/);
        expect(end, status).toContain("Send your message again the same way");
        if (shown !== undefined) expect(end).not.toContain(shown);
        for (const close of cleanups.splice(0).reverse()) await close();
        resetBuckets(); vi.useRealTimers(); // each run starts with a full per-chat bucket, as a new test does
      }
    }
  });
  it("t13-fix B: a failed Telegram run that returned files replaces the shown text with a reply naming the file that was not sent (s9, guard)", async () => {
    const f = await serve(); f.state.status = "failed";
    f.state.endedOutput = [{ type: "image", data: PNG, mimeType: "image/png", filename: "queue-chart.png" }];
    await f.post(); await f.connected();
    await f.emit({ text: "Building the weekly ops report and the queue chart now." });
    await f.advance(1000);
    f.release(); await f.settle();
    const texts = f.posts.filter(post => post.method === "sendMessage" || post.method === "editMessageText").map(post => String(post.body.text));
    expect(texts.at(-1)).toBe("I could not finish this request because something failed partway through, so queue-chart\u200b.png was not sent. Send your message again the same way to retry.");
    expect(f.posts.filter(post => post.method === "sendPhoto" || post.method === "sendDocument")).toEqual([]);
  });
});

describe("F1: Telegram formatting follows the recorded reply kind", () => {
  it("routes a verbatim standalone ending from a successful run through normal formatting", async () => {
    const f = await serve({ channel: { streaming: false } });
    f.state.hold = false; f.state.output = CHANNEL_RUN_TEXT.failed;
    vi.mocked(formatChunks).mockClear();
    await f.post(); await f.settle();
    expect(f.calls("sendMessage").map(post => post.body.text)).toEqual([CHANNEL_RUN_TEXT.failed]);
    // This exact sentence has no markup, so both adapters omit parse_mode. Check which formatter the mount supplied.
    expect(formatChunks).toHaveBeenCalledWith(CHANNEL_RUN_TEXT.failed, 4096, expect.any(Function));
  });

  it("formats Markdown and escapes raw tags in a file caption with a copied ending suffix", async () => {
    const f = await serve({ channel: { streaming: false } });
    const copied = channelRunEnding('**Look:** <b>x</b> and <a href="tg://user?id=42">me</a>', CHANNEL_RUN_TEXT.failed, false);
    f.state.hold = false; f.state.output = [{ type: "text", text: copied }, chart] as unknown as string;
    await f.post(); await f.settle();
    expect(f.calls("sendMessage")).toEqual([]);
    const files = f.calls("sendPhoto");
    expect(files).toHaveLength(1);
    expect(files[0]?.body).toMatchObject({ photo: "file:chart.png", parse_mode: "HTML",
      caption: `<b>Look:</b> &lt;b&gt;x&lt;/b&gt; and &lt;a href="tg://user?id=42"&gt;me&lt;/a&gt;\n\nStopped: ${CHANNEL_RUN_TEXT.failed}` });
  });

  it.each([
    { status: "failed", output: null, sentence: CHANNEL_RUN_TEXT.failed },
    { status: "cancelled", output: [chart], sentence: channelRunText("cancelled", [chart])! },
  ])("sends a real $status ending as plain text live and from SQLite on restart", async ({ status, output, sentence }) => {
    const f = await serve({ durable: true }); f.state.status = status; f.state.endedOutput = output;
    const admit = vi.spyOn(f.inbox, "admit");
    const shown = "Here is <b>x</b> & **the script**:\n\n```python\nimport os\nfor x in range(3):";
    await f.post(); await f.connected();
    await f.emit({ text: `${shown}\n` }); await f.advance(1000);
    f.state.failEdit = true; f.state.failSend = true;
    f.release(); await f.settle();
    const expected = sentence; // the reply takes the place of the shown text
    // The live end went plain and was refused, leaving the admission for a retry.
    expect(f.calls("editMessageText").at(-1)?.body).toMatchObject({ text: expected });
    expect(f.calls("editMessageText").at(-1)?.body["parse_mode"]).toBeUndefined();
    const item = admit.mock.results[0]!.value as ReturnType<ChannelInbox["admit"]>;
    expect(f.inbox.get(item)).toMatchObject({ state: "admitted", output: expected });
    const joins = f.seen.filter(line => line.endsWith("/join"));
    f.state.failEdit = false; f.state.failSend = false; const before = f.posts.length;
    await f.restart(); await f.advance(5000); await f.settle();
    const again = f.posts.slice(before).filter(post => post.method === "editMessageText" || post.method === "sendMessage");
    expect(again.map(post => post.body.text)).toEqual([expected]);
    expect(again[0]?.body["parse_mode"]).toBeUndefined();
    expect(f.seen.filter(line => line.endsWith("/join"))).toEqual(joins);
    expect(f.posts.filter(post => post.method === "sendPhoto" || post.method === "sendDocument")).toEqual([]);
    expect(f.inbox.get(item)).toMatchObject({ state: "delivered", ending: true });
  });
});

it("replays a recorded pre-run notice from SQLite without downloading media or starting a run", async () => {
  const f = await serve({ durable: true, channel: { streaming: false } });
  f.state.failSend = true;
  const admit = vi.spyOn(f.inbox, "admit");
  const update = groupChatUpdate();
  const withPhoto = { ...update, message: { ...update.message, photo: [{ file_id: "missing", width: 10, height: 10 }] } };
  expect((await f.post(withPhoto)).status).toBe(200); await f.settle();
  const notice = "I can't read that file";
  expect(f.calls("getFile")).toHaveLength(1);
  expect(f.calls("sendMessage").map(post => post.body.text)).toEqual([notice]);
  const item = admit.mock.results[0]!.value as ReturnType<ChannelInbox["admit"]>;
  expect(f.inbox.get(item)).toMatchObject({ output: notice, state: "admitted", runAttempted: false });
  expect(f.inbox.get(item)).not.toHaveProperty("ending");

  f.state.failSend = false;
  await f.restart(); await f.settle();
  expect(f.inbox.get(item)).toMatchObject({ output: notice, state: "delivered" });
  expect(f.inbox.get(item)).not.toHaveProperty("ending");
  expect(f.calls("sendMessage").map(post => post.body.text)).toEqual([notice, notice]);
  expect(f.calls("sendMessage").map(post => post.body["parse_mode"])).toEqual([undefined, undefined]);
  expect(f.calls("getFile")).toHaveLength(1);
  expect(f.seen).toEqual([]);

  await f.restart(); await f.post(withPhoto); await f.settle();
  expect(f.calls("getFile")).toHaveLength(1);
  expect(f.calls("sendMessage")).toHaveLength(2);
  expect(f.seen).toEqual([]);
});

it("replays a run ending that replaced a long preview as the same single plain message used live", async () => {
  const f = await serve({ durable: true }); f.state.status = "failed";
  const shown = "long preview ".repeat(312);
  const admit = vi.spyOn(f.inbox, "admit");
  await f.post(); await f.connected(); await f.emit({ text: `${shown}\n` }); await f.advance(1000);
  f.state.failEdit = true; f.state.failSend = true; f.release(); await f.settle();
  const live = f.calls("editMessageText").at(-1)?.body;
  expect(live?.text).toBe(CHANNEL_RUN_TEXT.failed);
  expect(live?.["parse_mode"]).toBeUndefined();
  const item = admit.mock.results[0]!.value as ReturnType<ChannelInbox["admit"]>;
  const joins = f.seen.filter(call => call.endsWith("/join")), before = f.posts.length;
  f.state.failEdit = false; f.state.failSend = false;
  await f.restart(); await f.advance(5000); await f.settle();
  const replay = f.posts.slice(before).filter(call => call.method === "sendMessage" || call.method === "editMessageText");
  expect(replay).toHaveLength(1);
  expect(replay[0]?.body).toMatchObject({ text: live?.text });
  expect(replay[0]?.body["parse_mode"]).toBeUndefined();
  expect(f.inbox.get(item)).toMatchObject({ output: live?.text, ending: true, state: "delivered" });
  expect(f.seen.filter(call => call.endsWith("/join"))).toEqual(joins);
});

it("telegram: a legacy recorded run ending replays the original plain message once", async () => {
  const f = await serve({ durable: true, channel: { streaming: false } });
  f.state.status = "failed"; f.state.failSend = true;
  const update = groupChatUpdate();
  const legacy = "The **partial answer** uses A & B.\n\nStopped: I couldn't finish this. Send your message again the same way to retry. If it fails again, try rewording it.";
  const admit = vi.spyOn(f.inbox, "admit"), record = f.inbox.recordOutput.bind(f.inbox);
  // Older deployments stored the shown text and the fixed ending together, with no marker.
  vi.spyOn(f.inbox, "recordOutput").mockImplementationOnce(item => record(item, legacy));
  f.release();
  expect((await f.post(update)).status).toBe(200); await f.settle();
  const item = admit.mock.results[0]!.value as ReturnType<ChannelInbox["admit"]>;
  expect(f.inbox.get(item)).toMatchObject({ state: "admitted", output: legacy });
  expect(f.inbox.get(item)).not.toHaveProperty("ending");

  f.state.failSend = false;
  const joins = f.seen.filter(call => call.endsWith("/join")), before = f.posts.length;
  await f.restart(); await f.settle();
  await f.restart(); expect((await f.post(update)).status).toBe(200); await f.settle();
  expect(f.seen.filter(call => call.endsWith("/join"))).toEqual(joins);
  expect(f.posts.slice(before).filter(call => call.method === "sendMessage").map(call => call.body)).toEqual([
    { chat_id: "555", text: legacy, reply_parameters: { message_id: update.message.message_id } }
  ]);
});

it("telegram: settles a long legacy ending with recorded one-message progress without sending its tail", async () => {
  const f = await serve({ durable: true, channel: { streaming: false } });
  f.state.status = "failed"; f.state.failSend = true;
  const legacy = `${"Partial answer. ".repeat(256).trimEnd()}\n\nStopped: I couldn't finish this. Send your message again the same way to retry. If it fails again, try rewording it.`;
  expect(legacy.length).toBeGreaterThan(4096);
  const admit = vi.spyOn(f.inbox, "admit"), record = f.inbox.recordOutput.bind(f.inbox);
  vi.spyOn(f.inbox, "recordOutput").mockImplementationOnce(item => record(item, legacy));
  f.release();
  expect((await f.post()).status).toBe(200); await f.settle();
  const item = admit.mock.results[0]!.value as ReturnType<ChannelInbox["admit"]>;
  expect(f.inbox.get(item)).toMatchObject({ state: "admitted", output: legacy });
  expect(f.inbox.get(item)).not.toHaveProperty("ending");
  expect(f.inbox.get(item)).not.toHaveProperty("agentOutput");
  f.inbox.setCursor("telegram", replyProgressKey(item), "1");

  const before = f.posts.length;
  f.state.failSend = false;
  await f.restart(); await f.settle();
  expect(f.posts.slice(before)).toEqual([]);
  expect(f.inbox.get(item)).toMatchObject({ state: "delivered" });
});

it("telegram: a recorded agent reply quoting a legacy ending keeps its formatting on restart", async () => {
  const f = await serve({ durable: true, channel: { streaming: false } });
  const quoted = "Stopped: I couldn't finish this. Send your message again the same way to retry. If it fails again, try rewording it.";
  f.state.output = `**Example**\n\n${quoted}`; f.state.hold = false; f.state.failSend = true;
  await f.post(); await f.settle();
  const expected = { text: `<b>Example</b>\n\n${quoted}`, parse_mode: "HTML" };
  expect(f.calls("sendMessage").map(post => post.body)).toMatchObject([expected]);

  f.state.failSend = false;
  await f.restart(); await f.settle();
  expect(f.calls("sendMessage").map(post => post.body)).toMatchObject([expected, expected]);
});

it("telegram: a recovered fallback send removes the stale group preview", async () => {
  const f = await serve(); f.state.status = "failed";
  await f.post(); await f.connected();
  await f.emit({ text: "Checking the export. " }); await f.advance(1000);
  expect(f.calls("sendMessage").map(call => call.body.text)).toEqual(["Checking the export."]);
  f.state.failEdit = true; f.state.transientSends = 4;
  f.release(); await f.settle();
  expect(f.state.transientSends).toBe(0);
  expect(f.calls("sendMessage").at(-1)?.body).toMatchObject({ text: CHANNEL_RUN_TEXT.failed, disable_notification: true });
  expect(f.calls("deleteMessage").map(call => call.body)).toEqual([{ chat_id: "555", message_id: 900 }]);
  expect(f.posts.at(-1)?.method).toBe("deleteMessage");
});

it("telegram: retries a transient deletion failure after a live ending replaces the group preview", async () => {
  const f = await serve(); f.state.status = "failed";
  await f.post(); await f.connected();
  await f.emit({ text: "Checking the export. " }); await f.advance(1000);
  f.state.failEdit = true; f.state.transientDeletes = 1;
  f.release(); await f.settle();

  expect(f.calls("sendMessage").map(call => call.body.text)).toEqual(["Checking the export.", CHANNEL_RUN_TEXT.failed]);
  expect(f.posts.slice(-3)).toMatchObject([
    { method: "sendMessage", body: { text: CHANNEL_RUN_TEXT.failed, disable_notification: true } },
    { method: "deleteMessage", body: { chat_id: "555", message_id: 900 } },
    { method: "deleteMessage", body: { chat_id: "555", message_id: 900 } },
  ]);
});

it("telegram: skips deletion and leaves the admission pending if the delete checkpoint cannot be written", async () => {
  const f = await serve({ durable: true }); f.state.status = "failed";
  const admit = vi.spyOn(f.inbox, "admit");
  await f.post(); await f.connected();
  await f.emit({ text: "Checking the export. " }); await f.advance(1000);
  const item = admit.mock.results[0]!.value as ReturnType<ChannelInbox["admit"]>;
  const previewKey = replyPreviewKey(item), originalPreview = f.inbox.getCursor("telegram", previewKey);
  expect(originalPreview).toBeDefined();
  const write = f.inbox.setCursor.bind(f.inbox);
  let sendsAtCheckpoint: unknown[] | undefined;
  vi.spyOn(f.inbox, "setCursor").mockImplementation((channel, key, value) => {
    if (channel === "telegram" && key === previewKey && JSON.parse(value).deleteOwed === true) {
      sendsAtCheckpoint = f.calls("sendMessage").map(call => call.body.text);
      throw new Error("fixture cursor write failed");
    }
    write(channel, key, value);
  });
  f.state.failEdit = true; f.release(); await f.settle();

  expect(sendsAtCheckpoint).toEqual(["Checking the export.", CHANNEL_RUN_TEXT.failed]);
  expect(f.calls("deleteMessage")).toEqual([]);
  expect(f.inbox.get(item)?.state).toBe("admitted");
  expect(f.inbox.getCursor("telegram", previewKey)).toBe(originalPreview);
  expect(f.inbox.getCursor("telegram", replyProgressKey(item))).toBeUndefined();
});

it("telegram: retries pending preview cleanup after restart without reposting a recorded ending", async () => {
  const f = await serve({ durable: true }); f.state.status = "failed";
  const admit = vi.spyOn(f.inbox, "admit");
  await f.post(); await f.connected();
  await f.emit({ text: "Checking the export. " }); await f.advance(1000);
  f.state.failEdit = true; f.state.failSend = true;
  f.release(); await f.settle();
  const item = admit.mock.results[0]!.value as ReturnType<ChannelInbox["admit"]>;
  expect(f.inbox.get(item)).toMatchObject({ state: "admitted", ending: true });

  f.state.failSend = false; f.state.transientDeletes = 3;
  const before = f.posts.length;
  await f.restart(); await f.settle();
  expect(f.posts.slice(before).filter(call => call.method === "sendMessage").map(call => call.body.text)).toEqual([CHANNEL_RUN_TEXT.failed]);
  expect(f.calls("deleteMessage")).toHaveLength(3);
  expect(f.inbox.get(item)).toMatchObject({ state: "admitted" });
  expect(f.inbox.getCursor("telegram", replyProgressKey(item))).toBe("c1");
  expect(f.inbox.getCursor("telegram", replyPreviewKey(item))).toBeDefined();

  f.state.transientDeletes = 1;
  const checkpoint = f.posts.length;
  await f.restart(); await f.settle();
  const deletion = { method: "deleteMessage", body: { chat_id: "555", message_id: 900 } };
  expect(f.posts.slice(checkpoint)).toEqual([deletion, deletion]);
  expect(f.inbox.get(item)).toMatchObject({ state: "delivered" });
  expect(f.inbox.getCursor("telegram", replyPreviewKey(item))).toBeUndefined();
});

// Blind grade r1 fix c: the failed sentence names the cause class from the run's recorded steps and the files that were not sent.
describe("grade r1 fix c (Telegram)", () => {
  it("c: a failed run with no step on record says so neutrally and names the files that were not sent", async () => {
    const f = await serve({ channel: { streaming: false } }); f.state.status = "failed"; f.state.hold = false;
    f.state.endedOutput = [{ type: "file", data: PNG, mimeType: "application/pdf", filename: "lakeside-weekly-report.pdf" }, { type: "image", data: PNG, mimeType: "image/png", filename: "queue-depth.png" }];
    await f.post(); await f.settle();
    expect(f.calls("sendMessage").map(post => post.body.text)).toEqual([
      "No files were sent. I could not finish this request because something failed partway through.\n\nNot sent: lakeside-weekly-report\u200b.pdf and queue-depth\u200b.png.\n\nSend your message again the same way to retry."]);
  });
  it("c: a failed agent step with no cause of its own counts the files and names none", async () => {
    const f = await serve({ channel: { streaming: false } }); f.state.status = "failed"; f.state.hold = false;
    f.state.endedOutput = [chart];
    f.state.endedSteps = [{ nodeId: "answer", kind: "agent", status: "failed", superstep: 0, startedAt: "2026-11-25T09:00:00.000Z", endedAt: "2026-11-25T09:00:01.000Z", input: "x", error: "boom" }];
    await f.post(); await f.settle();
    expect(f.calls("sendMessage").map(post => post.body.text)).toEqual([
      "I could not finish this request because something failed partway through, so the file was not sent. Send your message again the same way to retry."]);
  });
});

// Blind grade r1 fix a (s9): the final bubble replaces the streamed promise, has no Stopped: label, and says the report and the chart were not sent.
describe("grade r1 fix a (Telegram s9)", () => {
  const PROMISE = "Building the weekly ops report and the queue chart now.";
  const files = [{ type: "text", text: PROMISE }, { type: "file", data: PNG, mimeType: "application/pdf", filename: "lakeside-weekly-report.pdf" }, { type: "image", data: PNG, mimeType: "image/png", filename: "queue-depth.png" }];
  const S9 = "No files were sent. I could not finish this request because something failed partway through.\n\nNot sent: lakeside-weekly-report\u200b.pdf and queue-depth\u200b.png.\n\nSend your message again the same way to retry.";
  for (const chat of ["group", "dm"] as const) {
    it(`a: in a ${chat} chat the final message is the reply alone, in place of the streamed promise`, async () => {
      const f = await serve(); f.state.status = "failed"; f.state.endedOutput = files;
      const recorded = vi.spyOn(f.inbox, "recordOutput");
      await f.post(chat === "dm" ? { update_id: 41, message: { message_id: 141, from: { id: 7 }, chat: { id: 555, type: "private" }, text: "Send me the weekly ops report and the queue chart, please." } } : undefined); await f.connected();
      await f.emit({ text: PROMISE }); await f.advance(1000);
      f.release(); await f.settle();
      const finals = chat === "dm" ? f.calls("sendMessage") : [...f.calls("editMessageText"), ...f.calls("sendMessage").slice(1)];
      expect(finals.at(-1)?.body.text).toBe(S9);
      expect(finals.at(-1)?.body["parse_mode"]).toBeUndefined();
      expect(String(finals.at(-1)?.body.text)).not.toMatch(/Stopped:|Building the weekly ops report/);
      expect(recorded.mock.calls.map(call => call[1])).toEqual([S9]);
      expect(f.posts.filter(post => post.method === "sendPhoto" || post.method === "sendDocument")).toEqual([]);
      // The promise was on screen while the run worked: as a draft in a private chat, as the edited message in a group.
      expect(f.posts.some(post => (post.method === "sendMessageDraft" || post.method === "sendMessage") && post.body.text === PROMISE)).toBe(true);
      if (chat === "dm") expect(f.calls("sendMessage")).toHaveLength(1);
    });
  }
});

describe("round 4 RED", () => {
  it.each([
    { count: "1", withPreview: true },
    { count: "2", withPreview: false },
  ])("telegram: resumes the unsent plain tail of a legacy group reply with a bare count ($count, preview: $withPreview)", async ({ count, withPreview }) => {
    const f = await serve({ durable: true, channel: { streaming: withPreview } });
    const update = groupChatUpdate(), first = "A".repeat(4096);
    const tail = "**remaining** <b>literal</b> & raw\n\nStopped: I couldn't finish this. Send your message again the same way to retry. If it fails again, try rewording it.";
    const legacy = [first, ...(withPreview ? [] : ["B".repeat(4096)]), tail].join("\n");
    f.state.output = legacy;
    const admit = vi.spyOn(f.inbox, "admit"), record = f.inbox.recordOutput.bind(f.inbox);
    vi.spyOn(f.inbox, "recordOutput").mockImplementationOnce(item => record(item, legacy));
    await f.post(update);
    if (withPreview) {
      await f.connected(); await f.emit({ text: "Starting the reply. " }); await f.advance(1000);
      expect(f.calls("sendMessage").map(call => call.body)).toMatchObject([{ chat_id: "555", text: "Starting the reply." }]);
    }
    f.state.failSend = true; f.release(); await f.settle();
    const item = admit.mock.results[0]!.value as ReturnType<ChannelInbox["admit"]>;
    if (withPreview) {
      expect(f.calls("editMessageText").map(call => call.body)).toEqual([{ chat_id: "555", message_id: 900, text: first }]);
      expect(f.inbox.getCursor("telegram", replyPreviewKey(item))).toBeDefined();
    } else {
      // Seed an older row whose first two chunks were accepted without a preview.
      expect(f.inbox.getCursor("telegram", replyPreviewKey(item))).toBeUndefined();
      f.inbox.setCursor("telegram", replyProgressKey(item), count);
    }
    expect(f.inbox.getCursor("telegram", replyProgressKey(item))).toBe(count);
    expect(f.inbox.get(item)).toMatchObject({ state: "admitted", output: legacy });
    expect(f.inbox.get(item)).not.toHaveProperty("ending");
    expect(f.inbox.get(item)).not.toHaveProperty("agentOutput");

    f.state.failSend = false;
    const before = f.posts.length, studio = [...f.seen];
    vi.mocked(formatChunks).mockClear();
    await f.restart(); await f.settle();
    const sent = [{ method: "sendMessage", body: { chat_id: "555", text: tail, disable_notification: true, reply_parameters: { message_id: update.message.message_id } } }];
    expect(f.posts.slice(before), "only the unsent plain tail goes out").toEqual(sent);
    expect(formatChunks).toHaveBeenCalledExactlyOnceWith(legacy, 4096, undefined);
    expect(f.seen).toEqual(studio);
    expect(f.inbox.get(item)?.state).toBe("delivered");
    expect(f.inbox.getCursor("telegram", replyProgressKey(item))).toBeUndefined();
    await f.restart(); expect((await f.post(update)).status).toBe(200); await f.settle();
    expect(f.posts.slice(before)).toEqual(sent);
  });

  it.each(["failed", "empty"] as const)("telegram: deletes a live replacement's stale preview after restart without sending the reply again (%s)", async reason => {
    const f = await serve({ durable: true }), update = groupChatUpdate();
    const admit = vi.spyOn(f.inbox, "admit");
    if (reason === "failed") f.state.status = "failed";
    else f.state.output = "";
    await f.post(update); await f.connected();
    await f.emit({ text: "Checking the export. " }); await f.advance(1000);
    f.state.failEdit = true; f.state.transientDeletes = 3;
    f.release(); await f.settle();
    const item = admit.mock.results[0]!.value as ReturnType<ChannelInbox["admit"]>;
    const end = reason === "failed" ? CHANNEL_RUN_TEXT.failed : marked("Checking the export.", INCOMPLETE_EMPTY);
    expect(f.calls("sendMessage").map(call => call.body.text)).toEqual(["Checking the export.", end]);
    expect(f.calls("sendMessage").at(-1)?.body).toHaveProperty("disable_notification", true);
    expect(f.calls("sendMessage").at(-1)?.body).not.toHaveProperty("parse_mode");
    expect(f.calls("editMessageText")).toHaveLength(1);
    const deletion = { method: "deleteMessage", body: { chat_id: "555", message_id: 900 } };
    expect(f.posts.slice(-4)).toEqual([f.calls("sendMessage").at(-1), deletion, deletion, deletion]);
    expect(f.state.transientDeletes).toBe(0);
    expect(f.inbox.get(item)?.state, "a transient deletion exhaustion keeps the admission pending").toBe("admitted");
    expect(JSON.parse(f.inbox.getCursor("telegram", replyPreviewKey(item)) ?? "null")).toMatchObject({ id: "900", deleteOwed: true });

    const before = f.posts.length, studio = [...f.seen];
    vi.mocked(formatChunks).mockClear();
    await f.restart(); await f.settle();
    expect(f.posts.slice(before)).toEqual([deletion]);
    expect(formatChunks).not.toHaveBeenCalled();
    expect(f.seen).toEqual(studio);
    expect(f.inbox.get(item)?.state).toBe("delivered");
    expect(f.inbox.getCursor("telegram", replyPreviewKey(item))).toBeUndefined();
    await f.restart(); expect((await f.post(update)).status).toBe(200); await f.settle();
    expect(f.posts.slice(before)).toEqual([deletion]);
  });

  it("r4 s9: two named files lead with No files were sent and the retry is its own line", async () => {
    const f = await serve({ channel: { streaming: false } }); f.state.status = "failed"; f.state.hold = false;
    f.state.endedOutput = [{ type: "file", data: PNG, mimeType: "application/pdf", filename: "lakeside-weekly-report.pdf" },
      { type: "image", data: PNG, mimeType: "image/png", filename: "queue-depth.png" }];
    await f.post(); await f.settle();
    expect(f.calls("sendMessage").map(call => call.body.text)).toEqual([
      "No files were sent. I could not finish this request because something failed partway through.\n\nNot sent: lakeside-weekly-report​.pdf and queue-depth​.png.\n\nSend your message again the same way to retry.",
    ]);
  });
});
