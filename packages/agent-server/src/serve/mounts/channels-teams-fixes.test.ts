import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { StudioDevStore } from "@omega/studio";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startFrontServer } from "../front-server.js";
import { ServeOriginPolicy } from "../origin-policy.js";
import { bindThreadResourceAuth } from "../auth/thread-resources.js";
import { SERVE_MOUNTS } from "./index.js";
import { ChannelInbox } from "./channel-inbox.js";
import { CHANNEL_RUN_TEXT, INCOMPLETE_EMPTY, INCOMPLETE_FAILED, NO_ANSWER_EMPTY, NO_ANSWER_FAILED } from "./channel-send.js";
import type { ServeMount } from "./types.js";

// Fixtures: a fake Studio with a run stream that emits `messages` frames and a join held until released, plus a stand-in Bot
// Framework behind the mount's fetch option. The one-second interval is driven by faked setInterval and Date only.
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const close of cleanups.splice(0).reverse()) await close();
  vi.restoreAllMocks();
});
const secret = () => randomBytes(32).toString("hex");
// Real timers for the fixture's own I/O waits: the mount's timers are faked.
const realSetTimeout = globalThis.setTimeout;
const nap = (ms = 60) => new Promise<void>(resolve => realSetTimeout(resolve, ms));
const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
const SERVICE = "https://smba.trafficmanager.net/teams/";
const ACTIVITIES = SERVICE + "v3/conversations/a%3Afixture/activities";
const marked = (shown: string, line: string) => `${shown}\n\n— ${line}`;
// A failed or cancelled run ends the shown text with Core's fixed sentence as its own paragraph after a plain label
// ("Stopped:" or "Cancelled:"), with no incomplete line.
const ended = (shown: string, fixed: string) => `${shown}\n\n${fixed === CHANNEL_RUN_TEXT.cancelled ? "Cancelled:" : "Stopped:"} ${fixed}`;
const config = (extra: Record<string, unknown> = {}) => ({ indicators: false, deploymentId: "fixture-deployment", entryId: "greet", appId: "fixture-app", tenantId: "tenant-fixture",
  allowedTenants: ["tenant-fixture"], allowedUsers: ["aad-one"], appPasswordRef: { env: "FIXTURE_TEAMS_APP_PASSWORD" }, ...extra });
function bearer() {
  const head = Buffer.from(JSON.stringify({ alg: "RS256", kid: "fixture-key" })).toString("base64url");
  const body = Buffer.from(JSON.stringify({ iss: "https://api.botframework.com", aud: "fixture-app",
    exp: Math.floor(Date.now() / 1000) + 3600, nbf: Math.floor(Date.now() / 1000) - 10 })).toString("base64url");
  return `Bearer ${head}.${body}.${sign("RSA-SHA256", Buffer.from(`${head}.${body}`), pair.privateKey).toString("base64url")}`;
}
const personal = (id = "act-1", chat = "a:fixture") => ({ type: "message", id, channelId: "msteams", serviceUrl: SERVICE,
  conversation: { id: chat, conversationType: "personal", tenantId: "tenant-fixture" }, channelData: { tenant: { id: "tenant-fixture" } },
  from: { id: "teams-one", aadObjectId: "aad-one" }, recipient: { id: "28:fixture-app" }, text: "Compare plan A and plan B" });
type Mount = ServeMount & { settled(): Promise<void>; close(graceMs: number): Promise<void> };
type Factory = (config: Record<string, unknown>, options: { env: NodeJS.ProcessEnv; upstream: { host: string; port: number; token: string };
  auth: unknown; draining: () => boolean; fetch: typeof fetch; inbox: ChannelInbox }) => Mount;
async function factory(): Promise<Factory> {
  const modulePath = "./channels-teams.ts";
  const module = await import(modulePath).catch(() => undefined);
  expect(module?.createTeamsChannelMount, "Teams channel mount must be implemented").toBeTypeOf("function");
  return module!.createTeamsChannelMount;
}
async function listen(server: Server) {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  return (server.address() as AddressInfo).port;
}
type Frame = { text?: string | null; callId?: string; retracted?: boolean };
type Posted = { method: string; url: string; body: Record<string, unknown> };
async function serve(options: { channel?: Record<string, unknown>; durable?: boolean } = {}) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  const createMount = await factory();
  const token = secret(), upstreamToken = secret(), password = secret();
  const threads: Array<{ id: string; entryId: string; metadata: Record<string, unknown> }> = [];
  const runs: Array<{ id: string; entryId: string; threadId: string; status: string; output: unknown }> = [];
  const held: Array<() => void> = [], streams: ServerResponse[] = [], backlog: string[] = [];
  const posts: Posted[] = [];
  const state = { hold: true, output: "Plan A costs less than plan B." as string, status: "succeeded", refuseFinal: false, refuseAll: false, refusePut: false,
    refuseUpdates: false, approval: false, resolved: false, refuseTypingOnce: false, refuseDelete: false, throttleUpdates: 0, throttlePuts: 0 };
  const boundAuth = bindThreadResourceAuth({}, { threads: {
    get: (id: string) => threads.find(thread => thread.id === id), linkOf: (id: string) => runs.find(run => run.id === id) } } as unknown as StudioDevStore)!;
  const port = await listen(createServer((req, res) => {
    void (async () => {
      let raw = ""; for await (const chunk of req) raw += String(chunk);
      const url = new URL(req.url ?? "/", "http://fixture.invalid"), method = req.method ?? "GET";
      const body = raw ? JSON.parse(raw) : {};
      const reply = (value: unknown, status = 200) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
      if (url.pathname === "/studio/v1/threads" && method === "GET") { const wanted = url.searchParams.get("metadata"); const found = wanted === null ? [] : threads.filter(t => JSON.stringify(t.metadata) === wanted);
        return reply({ threads: found, total: found.length, nextOffset: null }); }
      if (url.pathname === "/studio/v1/threads" && method === "POST") {
        const thread = { id: `thread-${threads.length + 1}`, entryId: body.entryId, metadata: body.metadata }; threads.push(thread); return reply(thread, 201);
      }
      const start = /^\/studio\/v1\/threads\/([^/]+)\/runs$/.exec(url.pathname);
      if (start && method === "POST") {
        if (runs[0]) return reply(runs[0], 202); // idempotent start after a restart
        const run = { id: `run-${runs.length + 1}`, entryId: threads.find(t => t.id === start[1])!.entryId, threadId: start[1]!, status: "running", output: null };
        runs.push(run); return reply(run, 202);
      }
      const interrupt = { id: "interrupt-1", runId: "run-1", threadId: "thread-1", entryId: "greet", workflowId: "fixture-workflow", kind: "approval", nodeId: "review",
        label: "Review change", key: "approval-key", checkpointId: "checkpoint-1", reason: "Confirm the change", input: null, answerSchema: null, breakpoint: null,
        decisions: ["approve", "reject"], status: state.resolved ? "resolved" : "pending", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", expiresAt: null, resolution: null };
      if (url.pathname === "/studio/v1/interrupts") {
        const listed = state.approval && url.searchParams.get("status") === interrupt.status ? [interrupt] : [];
        return reply({ interrupts: listed, pending: listed.length, lastEventId: null });
      }
      if (url.pathname === "/studio/v1/interrupts/interrupt-1/resolve" && method === "POST") {
        state.resolved = true; state.status = "succeeded"; state.output = "Approved reply";
        return reply({ interrupt: { ...interrupt, status: "resolved" }, receipt: { id: "receipt-1" }, run: { ...runs[0], status: "succeeded", output: "Approved reply" } }, 202);
      }
      const getRun = /^\/studio\/v1\/runs\/([^/]+)$/.exec(url.pathname);
      if (getRun && method === "GET") return reply(runs.find(r => r.id === getRun[1]) ?? { error: { code: "not_found", message: "x" } }, runs.length ? 200 : 404);
      const join = /^\/studio\/v1\/runs\/([^/]+)\/join$/.exec(url.pathname);
      if (join) {
        const run = runs.find(r => r.id === join[1]);
        const answer = () => { try { reply({ ...run, status: state.status, output: state.status === "succeeded" ? state.output : null }); } catch { /* connection gone */ } };
        if (state.hold) held.push(answer); else answer(); return;
      }
      if (/^\/studio\/v1\/runs\/([^/]+)\/stream$/.test(url.pathname) && method === "GET") {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        res.write(": open\n\n"); for (const frame of backlog) res.write(frame);
        streams.push(res); return;
      }
      reply({ error: { code: "not_found", message: "Fixture route not found" } }, 404);
    })().catch(() => { res.writeHead(500); res.end(); });
  }));
  const transport: typeof fetch = async (url, init) => {
    const href = String(url);
    if (href === "https://login.botframework.com/v1/.well-known/openidconfiguration") return Response.json({ jwks_uri: "https://login.botframework.com/v1/.well-known/keys" });
    if (href === "https://login.botframework.com/v1/.well-known/keys") return Response.json({ keys: [{ ...pair.publicKey.export({ format: "jwk" }), kid: "fixture-key" }] });
    if (href === "https://login.microsoftonline.com/tenant-fixture/oauth2/v2.0/token") return Response.json({ access_token: secret(), expires_in: 3600 });
    if (!href.startsWith(SERVICE + "v3/")) throw new Error("Unexpected fixture request");
    const body = (init?.body === undefined ? {} : JSON.parse(String(init.body))) as Record<string, unknown>, method = init?.method ?? "GET";
    posts.push({ method, url: href, body });
    if (method === "DELETE") return state.refuseDelete ? Response.json({ error: "refused" }, { status: 403 }) : new Response(null, { status: 200 });
    const info = (body.entities as Array<Record<string, unknown>> | undefined)?.[0];
    if (state.throttlePuts > 0 && method === "PUT") { state.throttlePuts -= 1; return Response.json({ error: "slow down" }, { status: 429, headers: { "retry-after": "2" } }); }
    if (state.throttleUpdates > 0 && info?.streamType === "streaming" && info.streamId !== undefined) { state.throttleUpdates -= 1; return Response.json({ error: "slow down" }, { status: 429, headers: { "retry-after": "2" } }); }
    if (state.refusePut && method === "PUT") return Response.json({ error: "refused" }, { status: 400 });
    if (state.refuseAll && method === "POST" && info !== undefined) return Response.json({ error: "refused" }, { status: 400 });
    if (state.refuseFinal && info?.streamType === "final") return Response.json({ error: "refused" }, { status: 400 });
    if (state.refuseUpdates && info?.streamType === "streaming" && info.streamId !== undefined) return Response.json({ error: "refused" }, { status: 403 });
    if (state.refuseTypingOnce && body.type === "typing" && info === undefined) { state.refuseTypingOnce = false; return Response.json({ error: "refused" }, { status: 403 }); }
    if ((info?.streamType === "streaming" || info?.streamType === "informative") && info.streamId === undefined) return Response.json({ id: "stream-1" }, { status: 201 });
    if (info?.streamType === "streaming") return Response.json({}, { status: 202 });
    return Response.json({ id: method === "PUT" ? String(body.id) : "reply-one" });
  };
  const store = options.durable ? await StudioDevStore.open({ location: path.join(await (async () => {
    const root = fileURLToPath(new URL("../../../../../.omega/channel-stream-fixture/", import.meta.url)); await mkdir(root, { recursive: true });
    const dir = await mkdtemp(path.join(root, "fixes-")); cleanups.push(() => rm(dir, { recursive: true, force: true })); return dir; })(), "inbox.sqlite") }) : undefined;
  if (store) cleanups.push(async () => { store.close(); });
  const make = () => createMount(config(options.channel), { env: { FIXTURE_TEAMS_APP_PASSWORD: password },
    upstream: { host: "127.0.0.1", port, token: upstreamToken }, auth: boundAuth, draining: () => false, fetch: transport, inbox: store ? new ChannelInbox({ store }) : new ChannelInbox() });
  let mount = make();
  const front = await startFrontServer({ host: "127.0.0.1", port: 0, tokenDigest: `sha256:${createHash("sha256").update(token).digest("hex")}`,
    upstream: { host: "127.0.0.1", port, token: upstreamToken }, studioPage: false, origins: new ServeOriginPolicy([]), draining: () => false, auth: boundAuth,
    mounts: [{ name: "teams-fixes", matches: c => mount.matches(c), access: c => mount.access(c), handle: c => mount.handle(c) }, ...SERVE_MOUNTS], health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }) });
  const release = () => { state.hold = false; for (const answer of held.splice(0)) answer(); };
  cleanups.push(async () => { release(); await front.close(100); await mount.close(100); });
  let seq = 0;
  const frameText = (frame: Frame) => `event: messages\ndata: ${JSON.stringify({ mode: "messages", runId: "run-1", seq: ++seq, ns: [],
    data: { nodeId: "agent", text: frame.text ?? null, model: null, turn: 1, callId: frame.callId ?? "call-1",
      ...(frame.retracted === undefined ? {} : { retracted: frame.retracted }) } })}\n\n`;
  const info = (post: Posted) => (post.body.entities as Array<Record<string, unknown>> | undefined)?.[0];
  return { posts, state, release, info,
    post: (value: unknown = personal()) => fetch(`http://127.0.0.1:${front.port}/channels/teams/greet`, { method: "POST",
      headers: { "content-type": "application/json", authorization: bearer() }, body: JSON.stringify(value) }),
    async emit(frame: Frame) { const text = frameText(frame); backlog.push(text); for (const s of streams) s.write(text); await nap(); },
    // Time stays put while the run connects: only timers due now fire.
    connected: async () => { for (let i = 0; i < 200 && streams.length === 0; i += 1) { await vi.advanceTimersByTimeAsync(0); await nap(20); } expect(streams.length).toBeGreaterThan(0); },
    async advance(ms: number) { await vi.advanceTimersByTimeAsync(ms); await nap(); },
    settle: () => mount.settled(),
    restart: async () => { const closed = mount.close(0); await vi.advanceTimersByTimeAsync(50); await closed; mount = make(); } };
}

describe("Teams reply fixes", () => {
  it("closes the stream keeping the shown text and the incomplete line when the reply is empty after streaming", async () => {
    const f = await serve(); f.state.output = ""; await f.post(); await f.connected();
    await f.emit({ text: "Plan A " }); await f.advance(1500);
    f.release(); await f.settle();
    expect(f.posts.at(-1)).toEqual({ method: "POST", url: ACTIVITIES, body: { type: "message", replyToId: "act-1", text: marked("Plan A", INCOMPLETE_EMPTY),
      entities: [{ type: "streaminfo", streamId: "stream-1", streamType: "final" }] } });
    expect(f.posts.filter(post => post.body.type === "message" && String(post.body.text).trim() === "")).toHaveLength(0);
  });

  it("sends a visible no-answer line when an empty reply had no draft", async () => {
    const f = await serve(); f.state.output = ""; await f.post(); await f.connected();
    await f.advance(3000); f.release(); await f.settle(); await f.advance(1500);
    expect(f.posts.map(post => post.body.text)).toEqual([NO_ANSWER_EMPTY]);
    expect(f.posts[0]?.body).toMatchObject({ type: "message", replyToId: "act-1" });
  });

  it("closes a stream recorded before a restart with a final activity carrying the committed text", async () => {
    const f = await serve({ durable: true }); await f.post(); await f.connected();
    await f.emit({ text: "Plan A " }); await f.advance(1500);
    expect(f.posts.filter(post => f.info(post)?.streamId === undefined && f.info(post)?.streamType === "streaming")).toHaveLength(1);
    await f.restart(); await nap(300);
    f.release(); await f.settle(); await f.advance(1500);
    const finals = f.posts.filter(post => f.info(post)?.streamType === "final");
    expect(finals).toEqual([{ method: "POST", url: ACTIVITIES, body: { type: "message", replyToId: "act-1", text: "Plan A costs less than plan B.",
      entities: [{ type: "streaminfo", streamId: "stream-1", streamType: "final" }] } }]);
  });
});


describe("Teams streamed replies, round 2", () => {
  it("keeps the streamed text and closes the stream ending with the fixed sentence when the run fails", async () => {
    const f = await serve(); f.state.status = "failed"; await f.post(); await f.connected();
    await f.emit({ text: "Plan A costs less than plan B." }); await f.advance(1500);
    f.release(); await f.settle();
    expect(f.posts.at(-1)).toEqual({ method: "POST", url: ACTIVITIES, body: { type: "message", replyToId: "act-1", text: ended("Plan A costs less than plan B.", CHANNEL_RUN_TEXT.failed),
      entities: [{ type: "streaminfo", streamId: "stream-1", streamType: "final" }] } });
    expect(f.posts.some(post => String(post.body.text).includes(INCOMPLETE_FAILED))).toBe(false);
  });
  it("sends the fixed reply alone when the run fails before any text was shown", async () => {
    const f = await serve(); f.state.status = "failed"; await f.post(); await f.connected();
    await f.advance(1500); f.release(); await f.settle();
    expect(f.posts.map(post => post.body.text)).toEqual([CHANNEL_RUN_TEXT.failed]);
  });
  it("Q1: failed run with nothing shown sends Core's fixed reply alone", async () => {
    const f = await serve(); f.state.status = "failed"; await f.post(); await f.connected();
    await f.advance(1500); f.release(); await f.settle();
    expect(f.posts.map(post => post.body.text)).toEqual([CHANNEL_RUN_TEXT.failed]);
    expect(f.posts[0]).toEqual({ method: "POST", url: ACTIVITIES + "/act-1", body: { type: "message", replyToId: "act-1", text: "I could not finish this request because something failed partway through. Send your message again the same way to retry." } });
    expect(f.posts.filter(post => f.info(post) !== undefined)).toHaveLength(0);
    expect(f.posts.some(post => [NO_ANSWER_FAILED, INCOMPLETE_FAILED].some(line => String(post.body.text).includes(line)))).toBe(false);
  });

  it("Q1: cancelled run with nothing shown sends Core's fixed reply alone", async () => {
    const f = await serve(); f.state.status = "cancelled"; await f.post(); await f.connected();
    await f.advance(1500); f.release(); await f.settle();
    expect(f.posts.map(post => post.body.text)).toEqual([CHANNEL_RUN_TEXT.cancelled]);
    expect(f.posts[0]?.body.text).toBe("This request was stopped before it finished. Send your message again the same way to run it.");
  });

  it("Q1: failed run with only the informative stream open closes it with the fixed reply and no second message", async () => {
    const f = await serve({ channel: { indicators: true } }); f.state.status = "failed"; await f.post(); await f.connected();
    await f.advance(1500); f.release(); await f.settle();
    const finals = f.posts.filter(post => f.info(post)?.streamType === "final");
    expect(finals).toEqual([{ method: "POST", url: ACTIVITIES, body: { type: "message", replyToId: "act-1", text: CHANNEL_RUN_TEXT.failed,
      entities: [{ type: "streaminfo", streamId: "stream-1", streamType: "final" }] } }]);
    expect(f.posts.filter(post => post.body.type === "message" && f.info(post) === undefined)).toHaveLength(0);
  });

  it("Q1: failed run with text shown keeps the text and ends it with the fixed sentence", async () => {
    const f = await serve(); f.state.status = "failed"; await f.post(); await f.connected();
    await f.emit({ text: "Plan A costs less than plan B." }); await f.advance(1500);
    f.release(); await f.settle();
    const finals = f.posts.filter(post => f.info(post)?.streamType === "final");
    expect(finals.map(post => post.body.text)).toEqual(["Plan A costs less than plan B.\n\nStopped: I could not finish this request because something failed partway through. Send your message again the same way to retry."]);
    expect(f.posts.filter(post => post.body.type === "message" && f.info(post) === undefined)).toHaveLength(0);
    expect(f.posts.some(post => String(post.body.text).includes("—"))).toBe(false);
  });

  it("Q1: cancelled run with text shown keeps the text and ends it with the cancelled sentence", async () => {
    const f = await serve(); f.state.status = "cancelled"; await f.post(); await f.connected();
    await f.emit({ text: "Plan A costs less than plan B." }); await f.advance(1500);
    f.release(); await f.settle();
    expect(f.posts.filter(post => f.info(post)?.streamType === "final").map(post => post.body.text)).toEqual(["Plan A costs less than plan B.\n\nCancelled: This request was stopped before it finished. Send your message again the same way to run it."]);
  });

  it("Q1: succeeded run with empty output keeps the empty line after shown text", async () => {
    const shown = await serve(); shown.state.output = ""; await shown.post(); await shown.connected();
    await shown.emit({ text: "Plan A costs less than plan B." }); await shown.advance(1500);
    shown.release(); await shown.settle();
    expect(shown.posts.filter(post => shown.info(post)?.streamType === "final").map(post => post.body.text)).toEqual([marked("Plan A costs less than plan B.", INCOMPLETE_EMPTY)]);
  });

  it("Q1: succeeded run with empty output and nothing shown keeps the no-answer line alone", async () => {
    const alone = await serve(); alone.state.output = ""; await alone.post(); await alone.connected();
    await alone.advance(1500); alone.release(); await alone.settle();
    expect(alone.posts.map(post => post.body.text)).toEqual([NO_ANSWER_EMPTY]);
  });

  it("Q2: the reply after an approval decision opens no new stream", async () => {
    const f = await serve({ channel: { indicators: true } }); f.state.status = "waiting"; f.state.approval = true; await f.post(); await f.connected();
    await f.emit({ text: "Plan A costs less than plan B." }); await f.advance(1500);
    f.release(); await f.settle();
    const cards = f.posts.filter(post => Array.isArray(post.body.attachments));
    expect(cards).toHaveLength(1);
    const closing = f.posts.filter(post => f.info(post)?.streamType === "final");
    expect(closing.map(post => post.body.text)).toEqual(["Plan A costs less than plan B."]);
    expect(f.posts.indexOf(closing[0]!)).toBeLessThan(f.posts.indexOf(cards[0]!));
    const token = ((cards[0]!.body.attachments as Array<{ content: { actions: Array<{ data: { token: string } }> } }>)[0]!.content.actions[0]!.data.token);
    const before = f.posts.length;
    const click = await f.post({ type: "invoke", name: "actionableMessage/executeAction", id: "click-1", channelId: "msteams", serviceUrl: SERVICE,
      conversation: { id: "a:fixture", conversationType: "personal", tenantId: "tenant-fixture" }, channelData: { tenant: { id: "tenant-fixture" } },
      from: { id: "teams-one", aadObjectId: "aad-one" }, recipient: { id: "28:fixture-app" }, value: { action: "omega_approve", token } });
    expect(click.status).toBe(200); await f.advance(1500); await f.settle(); await f.advance(1500);
    const after = f.posts.slice(before);
    const replies = after.filter(post => post.body.text === "Approved reply");
    expect(replies).toEqual([{ method: "POST", url: ACTIVITIES + "/act-1", body: { type: "message", replyToId: "act-1", text: "Approved reply" } }]);
    expect(after.filter(post => f.info(post) !== undefined)).toHaveLength(0);
    expect(after.filter(post => post.method === "PUT" && !Array.isArray(post.body.attachments))).toHaveLength(0);
    expect(after.filter(post => post.method === "DELETE")).toHaveLength(0);
  });
  it("hands the stream over to PUT edits after the first refused stream update, keeps typing while quiet, and ends with one final edit", async () => {
    const f = await serve({ channel: { indicators: true } }); await f.post(); await f.connected();
    await f.emit({ text: "Plan A " }); await f.advance(1500);
    f.state.refuseUpdates = true;
    await f.emit({ text: "costs " }); await f.advance(1500); // refused: the stream closes with a final activity holding the newest text
    const refusedAt = f.posts.length;
    await f.emit({ text: "less " }); await f.advance(1500);
    await f.emit({ text: "than plan B. " }); await f.advance(1500); await f.advance(3000);
    const after = f.posts.slice(refusedAt);
    expect(after.filter(post => f.info(post)?.streamType === "streaming")).toHaveLength(0);
    expect(after.filter(post => post.method === "DELETE")).toHaveLength(0);
    expect(after.filter(post => post.method === "PUT").map(post => post.body.text)).toEqual(["Plan A costs less", "Plan A costs less than plan B."]);
    expect(after.filter(post => post.body.type === "typing" && f.info(post) === undefined).length).toBeGreaterThanOrEqual(1);
    f.release(); await f.settle();
    expect(f.posts.filter(post => f.info(post)?.streamType === "final").map(post => post.body.text)).toEqual(["Plan A costs"]);
    expect(f.posts.filter(post => post.method === "PUT").at(-1)?.body.text).toBe("Plan A costs less than plan B.");
    expect(f.posts.filter(post => post.method === "DELETE")).toHaveLength(0);
  });
  it("keeps sending typing after one refused typing call", async () => {
    const f = await serve({ channel: { indicators: true } }); f.state.refuseTypingOnce = true; await f.post(); await f.connected();
    await f.advance(3000); await f.advance(3000); await f.advance(3000);
    expect(f.posts.filter(post => post.body.type === "typing" && f.info(post) === undefined).length).toBeGreaterThanOrEqual(3);
    f.release(); await f.settle();
  });
});

// Round 3: one notifying message per reply, whole words at every cut, and the documented shape of a restart recovery.
const notifying = (posts: Posted[]) => posts.filter(post => post.method === "POST" && post.body.type === "message");
describe("Teams reply streaming, round 3", () => {
  it("hands the stream over when its first update is refused and finishes the one message in place with the answer", async () => {
    const f = await serve({ channel: { indicators: true } }); await f.post(); await f.connected();
    await f.emit({ text: "Plan A costs less " }); await f.advance(1500);
    f.state.refuseUpdates = true;
    await f.emit({ text: "than plan B because it has a lower base fee." }); await f.advance(1500);
    // At the refusal, before the run ends: the stream was closed with the newest text and nothing was deleted.
    expect(f.posts.filter(post => post.method === "DELETE")).toHaveLength(0);
    expect(f.posts.filter(post => f.info(post)?.streamType === "final").map(post => post.body.text)).toEqual(["Plan A costs less than plan B because it has a lower base fee."]);
    f.release(); await f.settle();
    expect(f.posts.filter(post => post.method === "PUT").map(post => post.body.text)).toEqual(["Plan A costs less than plan B."]);
    expect(notifying(f.posts).filter(post => f.info(post) === undefined)).toHaveLength(0);
    expect(f.posts.filter(post => post.method === "DELETE")).toHaveLength(0);
  });

  it("sends the answer as a new message and deletes the stream right after it when the stream cannot take the answer", async () => {
    const f = await serve({ channel: { indicators: true } }); await f.post(); await f.connected();
    await f.emit({ text: "Plan A costs less " }); await f.advance(1500);
    f.state.refuseUpdates = true; f.state.refuseFinal = true; f.state.refusePut = true;
    await f.emit({ text: "than plan B because it has a lower base fee." }); await f.advance(1500);
    expect(f.posts.filter(post => post.method === "DELETE")).toHaveLength(0);
    f.release(); await f.settle();
    const sent = notifying(f.posts).filter(post => f.info(post) === undefined && post.body.text !== "Writing the answer…");
    expect(sent.map(post => post.body.text)).toEqual(["Plan A costs less than plan B."]);
    const deletes = f.posts.filter(post => post.method === "DELETE");
    // The stream goes right after the final, the only delete.
    expect(deletes.map(post => post.url)).toEqual([ACTIVITIES + "/stream-1"]);
    expect(f.posts.indexOf(deletes[0]!)).toBeGreaterThan(f.posts.indexOf(sent[0]!));
    expect(f.posts.at(-1)).toBe(deletes[0]);
  });

  it("closes the kept stream with its own text when it cannot be deleted either, and still sends one message", async () => {
    const f = await serve(); await f.post(); await f.connected();
    await f.emit({ text: "Plan A costs less " }); await f.advance(1500);
    f.state.refuseUpdates = true; f.state.refuseFinal = true; f.state.refusePut = true; f.state.refuseDelete = true;
    await f.emit({ text: "than plan B because it has a lower base fee. " }); await f.advance(1500);
    f.release(); await f.settle();
    expect(notifying(f.posts).filter(post => f.info(post) === undefined).map(post => post.body.text)).toEqual(["Plan A costs less than plan B."]);
    expect(f.posts.filter(post => post.method === "DELETE")).toHaveLength(1);
    const closes = f.posts.filter(post => f.info(post)?.streamType === "final");
    expect(closes.at(-1)?.body.text).toBe("Plan A costs less");
  });

  it("replaces a kept stream that cannot take the line with its text and the fixed sentence, then deletes the stream", async () => {
    const f = await serve({ channel: { indicators: true } }); f.state.status = "failed"; await f.post(); await f.connected();
    await f.emit({ text: "Plan A costs less " }); await f.advance(1500);
    f.state.refuseUpdates = true; f.state.refuseFinal = true; f.state.refusePut = true;
    await f.emit({ text: "than plan B because it has a lower base fee." }); await f.advance(1500);
    expect(f.posts.filter(post => post.method === "DELETE")).toHaveLength(0);
    f.release(); await f.settle();
    const sent = notifying(f.posts).filter(post => f.info(post) === undefined && post.body.text !== "Writing the answer…");
    expect(sent.map(post => post.body.text)).toEqual([ended("Plan A costs less", CHANNEL_RUN_TEXT.failed)]);
    expect(f.posts.at(-1)).toMatchObject({ method: "DELETE" });
  });

  it("opens no stream when Teams refuses it, keeps typing every 2.5 seconds, and edits one plain message in place", async () => {
    const f = await serve({ channel: { indicators: true } }); f.state.refuseAll = true; await f.post(); await f.connected();
    await f.emit({ text: "Plan A costs less " }); await f.advance(1500);
    await f.advance(3000); await f.advance(3000);
    expect(f.posts.filter(post => post.body.type === "typing" && f.info(post) === undefined).length).toBeGreaterThanOrEqual(3);
    expect(f.posts.filter(post => post.method === "DELETE")).toHaveLength(0);
    f.release(); await f.settle();
    expect(notifying(f.posts).map(post => post.body.text)).toEqual(["Plan A costs less"]); // the one message; the answer is an edit of it
    expect(f.posts.filter(post => post.method === "PUT").map(post => post.body.text)).toEqual(["Plan A costs less than plan B."]);
  });

  it("shows only whole words in a stream update", async () => {
    const f = await serve(); await f.post(); await f.connected();
    await f.emit({ text: "Plan A costs less and Plan B pays f" }); await f.advance(1500);
    await f.emit({ text: "or support " }); await f.advance(1500);
    const texts = f.posts.filter(post => f.info(post)?.streamType === "streaming").map(post => String(post.body.text));
    expect(texts).toEqual(["Plan A costs less and Plan B pays", "Plan A costs less and Plan B pays for support"]);
    f.release(); await f.settle();
  });

  it("keeps whole words before the fixed sentence after a failed run", async () => {
    const f = await serve(); f.state.status = "failed"; await f.post(); await f.connected();
    await f.emit({ text: "Plan A costs less than Plan B pays f" }); await f.advance(1500);
    f.release(); await f.settle();
    expect(f.posts.at(-1)?.body.text).toBe(ended("Plan A costs less than Plan B pays", CHANNEL_RUN_TEXT.failed));
  });

  it("keeps whole words before the incomplete line after an empty reply", async () => {
    const f = await serve(); f.state.output = ""; await f.post(); await f.connected();
    await f.emit({ text: "Plan A costs less than Plan B pays f" }); await f.advance(1500);
    f.release(); await f.settle();
    expect(f.posts.at(-1)?.body.text).toBe(marked("Plan A costs less than Plan B pays", INCOMPLETE_EMPTY));
  });

  it("repairs a recorded text that ends inside a word before the fixed sentence after a restart", async () => {
    const f = await serve({ durable: true }); f.state.status = "failed"; await f.post(); await f.connected();
    await f.emit({ text: "Plan A costs less than Plan B pays f" }); await f.advance(1500);
    await f.restart(); await nap(300);
    f.release(); await f.settle(); await f.advance(1500);
    const closing = f.posts.filter(post => f.info(post)?.streamType === "final");
    expect(closing.map(post => post.body.text)).toEqual([ended("Plan A costs less than Plan B pays", CHANNEL_RUN_TEXT.failed)]);
  });

  it("continues a recorded stream after a restart with PUT edits of the stream id, then one final POST that closes it", async () => {
    const f = await serve({ durable: true }); await f.post(); await f.connected();
    await f.emit({ text: "Plan A costs less " }); await f.advance(1500);
    await f.restart(); await nap(300);
    const restartAt = f.posts.length;
    await f.connected();
    await f.emit({ text: "than plan B " }); await f.advance(1500);
    f.release(); await f.settle(); await f.advance(1500);
    const after = f.posts.slice(restartAt).filter(post => post.body.type === "message");
    // The documented shape: edits are PUT message activities carrying the stream id; the close is a POST message activity with
    // entities streaminfo {streamId, streamType: "final"} and no streamSequence. A real client's handling of the PUT edits on an
    // open stream is not verified by this fixture.
    expect(after.filter(post => post.method === "PUT").every(post => post.url === ACTIVITIES + "/stream-1" && post.body.id === "stream-1" && post.body.type === "message")).toBe(true);
    const finals = after.filter(post => post.method === "POST");
    expect(finals).toEqual([{ method: "POST", url: ACTIVITIES, body: { type: "message", replyToId: "act-1", text: "Plan A costs less than plan B.",
      entities: [{ type: "streaminfo", streamId: "stream-1", streamType: "final" }] } }]);
    expect(after.at(-1)).toBe(finals[0]);
    expect(after.filter(post => post.method === "PUT" && post.body.text === "Plan A costs less than plan B.")).toHaveLength(0);
  });

  it("skips the closing edit of a handed-over message that already shows the final text", async () => {
    const f = await serve(); f.state.output = "Plan B costs less."; await f.post(); await f.connected();
    await f.emit({ text: "Plan A " }); await f.advance(1500);
    await f.emit({ retracted: true }); await f.emit({ text: "Plan B costs less." }); await f.advance(1500);
    // The rewrite closed the stream with a final activity that already holds the answer; the reply then repeats it.
    expect(f.posts.filter(post => f.info(post)?.streamType === "final").map(post => post.body.text)).toEqual(["Plan B costs less."]);
    f.release(); await f.settle();
    expect(f.posts.filter(post => post.method === "PUT")).toHaveLength(0);
    expect(notifying(f.posts)).toHaveLength(1);
  });
});

const updates = (f: { posts: Posted[]; info: (post: Posted) => Record<string, unknown> | undefined }) =>
  f.posts.filter(post => f.info(post)?.streamType === "streaming" && f.info(post)?.streamId !== undefined);
const cue = (f: { posts: Posted[]; info: (post: Posted) => Record<string, unknown> | undefined }) =>
  f.posts.filter(post => post.body.type === "typing" && f.info(post) === undefined);
describe("Teams throttled stream updates", () => {
  it("waits the stated time after a 429, keeps typing during the wait and resumes with the newest text", async () => {
    const f = await serve({ channel: { indicators: true } }); await f.post(); await f.connected();
    await f.emit({ text: "Plan A " }); await f.advance(1500);
    f.state.throttleUpdates = 1;
    const beforeWait = cue(f).length;
    await f.emit({ text: "costs " }); await f.advance(1500);
    expect(updates(f)).toHaveLength(2); // the accepted one and the throttled one
    await f.emit({ text: "less than plan B " }); await f.advance(1500);
    expect(updates(f)).toHaveLength(2); // still inside the 2 s wait
    expect(cue(f).length).toBeGreaterThan(beforeWait); // the cue goes on during the wait
    await f.advance(1500); await f.advance(1500);
    expect(updates(f).map(post => post.body.text)).toEqual(["Plan A", "Plan A costs", "Plan A costs less than plan B"]);
    const typingAfter = cue(f).length;
    await f.advance(3000); await f.advance(3000);
    expect(cue(f).length).toBeGreaterThan(typingAfter); // accepted again, then quiet: typing refreshes
    f.release(); await f.settle();
    expect(f.posts.filter(post => f.info(post)?.streamType === "final")).toHaveLength(1);
  });
  it("stops waiting after 30 s of throttles without a refusal and closes the open stream with one final activity", async () => {
    const f = await serve({ channel: { indicators: true } }); await f.post(); await f.connected();
    await f.emit({ text: "Plan A " }); await f.advance(1500);
    f.state.throttleUpdates = 99;
    await f.emit({ text: "costs less " });
    for (let i = 0; i < 40; i += 1) await f.advance(1500);
    expect(updates(f).length).toBeGreaterThanOrEqual(10); expect(updates(f).length).toBeLessThanOrEqual(19); // waits of 2 s and up to 10% total 30 s
    f.release(); await f.settle();
    expect(f.posts.filter(post => f.info(post)?.streamType === "final").map(post => post.body.text)).toEqual(["Plan A costs less than plan B."]);
    expect(notifying(f.posts).filter(post => f.info(post) === undefined)).toHaveLength(0);
    expect(f.posts.filter(post => post.method === "PUT")).toHaveLength(0);
    expect(f.posts.filter(post => post.method === "DELETE")).toHaveLength(0);
  });
  it("waits after a 429 on a PUT edit and resumes with the newest text", async () => {
    const f = await serve({ channel: { indicators: true } }); await f.post(); await f.connected();
    await f.emit({ text: "Plan A " }); await f.advance(1500);
    await f.emit({ retracted: true }); await f.emit({ text: "Plan B " }); await f.advance(1500); // hands over to PUT edits
    f.state.throttlePuts = 1;
    await f.emit({ text: "costs " }); await f.advance(1500);
    expect(f.posts.filter(post => post.method === "PUT")).toHaveLength(1);
    await f.emit({ text: "less " }); await f.advance(1500); await f.advance(1500); await f.advance(1500);
    expect(f.posts.filter(post => post.method === "PUT").map(post => post.body.text)).toEqual(["Plan B costs", "Plan B costs less"]);
    f.release(); await f.settle();
  });
  it("falls back to a message and a delete when the final activity is refused after refused updates", async () => {
    const f = await serve(); await f.post(); await f.connected();
    await f.emit({ text: "Plan A " }); await f.advance(1500);
    f.state.refuseUpdates = true; f.state.refuseFinal = true; f.state.refusePut = true;
    await f.emit({ text: "costs less " }); await f.advance(1500);
    f.release(); await f.settle();
    expect(notifying(f.posts).filter(post => f.info(post) === undefined).map(post => post.body.text)).toEqual(["Plan A costs less than plan B."]);
    expect(f.posts.filter(post => post.method === "DELETE")).toHaveLength(1);
  });
});

// While the stream is unavailable or refused the user sees a change at least every 2.5 seconds: typing while quiet, and the reply as one
// message edited in place (no separate progress line).
const cueOf = (f: { posts: Posted[]; info: (post: Posted) => unknown }, from = 0) =>
  f.posts.slice(from).filter(post => post.body.type === "typing" && f.info(post) === undefined);
describe("Teams reply streaming: the stream is unavailable", () => {
  it("F2a: a refused stream open gets typing every 2.5 seconds and one message edited in place, then the final as an edit, with no progress line", async () => {
    const f = await serve({ channel: { indicators: true } }); f.state.refuseAll = true; await f.post(); await f.connected();
    await f.emit({ text: "Plan A costs less " }); await f.advance(1500);
    expect(notifying(f.posts).map(post => post.body.text)).toEqual(["Plan A costs less"]);
    const from = f.posts.length;
    await f.advance(2500); await f.advance(2500); await f.advance(2500);
    expect(cueOf(f, from).length).toBeGreaterThanOrEqual(3);
    await f.emit({ text: "than plan B. It has a lower fee." }); await f.advance(1500);
    expect(f.posts.filter(post => post.method === "PUT").map(post => post.body.text)).toEqual(["Plan A costs less than plan B. It has a lower fee."]);
    f.release(); await f.settle();
    expect(notifying(f.posts)).toHaveLength(1);
    expect(f.posts.filter(post => post.method === "PUT").at(-1)?.body.text).toBe("Plan A costs less than plan B.");
    expect(f.posts.filter(post => post.method === "DELETE")).toHaveLength(0);
    expect(f.posts.some(post => post.body.text === "Writing the answer…")).toBe(false);
  });

  it("F2a-updates: an open stream whose updates are refused is handed over to one message edited in place, with typing while quiet", async () => {
    const f = await serve({ channel: { indicators: true } }); await f.post(); await f.connected();
    await f.emit({ text: "Plan A costs less " }); await f.advance(1500);
    f.state.refuseUpdates = true;
    await f.emit({ text: "than plan B. It has a lower fee." }); await f.advance(1500);
    const from = f.posts.length;
    await f.advance(2500); await f.advance(2500); await f.advance(2500);
    expect(cueOf(f, from).length).toBeGreaterThanOrEqual(3);
    f.release(); await f.settle();
    expect(f.posts.filter(post => f.info(post)?.streamType === "final")).toHaveLength(1);
    expect(f.posts.filter(post => post.method === "PUT").at(-1)?.body.text).toBe("Plan A costs less than plan B.");
    expect(notifying(f.posts).filter(post => f.info(post) === undefined)).toHaveLength(0);
    expect(f.posts.filter(post => post.method === "DELETE")).toHaveLength(0);
  });

  it("F2b: a stream that broke after several updates is handed over the same way and no message repeats", async () => {
    const f = await serve({ channel: { indicators: true } }); await f.post(); await f.connected();
    await f.emit({ text: "Plan A " }); await f.advance(1500);
    await f.emit({ text: "costs " }); await f.advance(1500);
    f.state.refuseUpdates = true;
    await f.emit({ text: "less. " }); await f.advance(1500);
    const from = f.posts.length;
    for (let i = 0; i < 4; i += 1) { await f.emit({ text: "More " }); await f.advance(2500); }
    expect(cueOf(f, from).length).toBeGreaterThanOrEqual(1);
    expect(f.posts.filter(post => post.method === "PUT").length).toBeGreaterThanOrEqual(3);
    f.release(); await f.settle();
    expect(f.posts.filter(post => f.info(post)?.streamType === "final")).toHaveLength(1);
    expect(notifying(f.posts).filter(post => f.info(post) === undefined)).toHaveLength(0);
    expect(f.posts.filter(post => post.method === "DELETE")).toHaveLength(0);
  });
});

describe("polish", () => {
  const FAILED = "I could not finish this request because something failed partway through. Send your message again the same way to retry.";
  const CANCELLED = "This request was stopped before it finished. Send your message again the same way to run it.";
  const S9_SHOWN = "Building the weekly ops report and the queue chart now.";
  const finalTexts = (f: Awaited<ReturnType<typeof serve>>) => f.posts.filter(post => f.info(post)?.streamType === "final").map(post => post.body.text);
  it("polish: CHANNEL_RUN_TEXT holds one short constant sentence per status", () => {
    expect(CHANNEL_RUN_TEXT).toEqual({ failed: FAILED, cancelled: CANCELLED });
  });
  it("polish: failed sentence is short and constant when nothing was shown, with no label", async () => {
    const f = await serve(); f.state.status = "failed"; await f.post(); await f.connected();
    await f.advance(1500); f.release(); await f.settle();
    expect(f.posts.map(post => post.body)).toEqual([{ type: "message", replyToId: "act-1", text: FAILED }]);
  });
  it("polish: cancelled sentence is short and constant when nothing was shown, with no label", async () => {
    const f = await serve(); f.state.status = "cancelled"; await f.post(); await f.connected();
    await f.advance(1500); f.release(); await f.settle();
    expect(f.posts.map(post => post.body.text)).toEqual([CANCELLED]);
  });
  it("polish: the informative stream alone closes with the bare failed sentence", async () => {
    const f = await serve({ channel: { indicators: true } }); f.state.status = "failed"; await f.post(); await f.connected();
    await f.advance(1500); f.release(); await f.settle();
    expect(finalTexts(f)).toEqual([FAILED]);
  });
  it("polish: s9 kept streamed text is set apart from the failed sentence by a blank line and a plain Stopped: label", async () => {
    const f = await serve(); f.state.status = "failed"; await f.post(); await f.connected();
    await f.emit({ text: S9_SHOWN }); await f.advance(1500);
    f.release(); await f.settle();
    expect(finalTexts(f)).toEqual([`${S9_SHOWN}\n\nStopped: ${FAILED}`]);
    expect(finalTexts(f)[0]).toBe("Building the weekly ops report and the queue chart now.\n\nStopped: I could not finish this request because something failed partway through. Send your message again the same way to retry.");
  });
  it("polish: a code block the kept streamed text left open is closed before the label", async () => {
    const f = await serve(); f.state.status = "failed"; await f.post(); await f.connected();
    await f.emit({ text: "Here is the script:\n\n```python\nimport os\n" }); await f.advance(1500);
    f.release(); await f.settle();
    expect(finalTexts(f)).toEqual([`Here is the script:\n\n\`\`\`python\nimport os\n\`\`\`\n\nStopped: ${FAILED}`]);
  });
  it("polish: kept streamed text before the cancelled sentence gets a plain Cancelled: label", async () => {
    const f = await serve(); f.state.status = "cancelled"; await f.post(); await f.connected();
    await f.emit({ text: S9_SHOWN }); await f.advance(1500);
    f.release(); await f.settle();
    expect(finalTexts(f)).toEqual([`${S9_SHOWN}\n\nCancelled: ${CANCELLED}`]);
  });
  it("polish: the labelled closing goes out as plain text: no markup and no textFormat on the final activity", async () => {
    const f = await serve(); f.state.status = "failed"; await f.post(); await f.connected();
    await f.emit({ text: S9_SHOWN }); await f.advance(1500);
    f.release(); await f.settle();
    const final = f.posts.filter(post => f.info(post)?.streamType === "final");
    expect(final).toHaveLength(1);
    expect(final[0]!.body.textFormat).toBeUndefined();
    const closing = String(final[0]!.body.text).slice(S9_SHOWN.length);
    expect(closing).toBe(`\n\nStopped: ${FAILED}`);
    expect(closing).not.toMatch(/[*_`<>#\[\]]/);
  });
  it("polish: a kept stream replaced by a new message carries the labelled closing", async () => {
    const f = await serve({ channel: { indicators: true } }); f.state.status = "failed"; await f.post(); await f.connected();
    await f.emit({ text: "Plan A costs less " }); await f.advance(1500);
    f.state.refuseUpdates = true; f.state.refuseFinal = true; f.state.refusePut = true;
    await f.emit({ text: "than plan B because it has a lower base fee." }); await f.advance(1500);
    f.release(); await f.settle();
    const sent = notifying(f.posts).filter(post => f.info(post) === undefined && post.body.text !== "Writing the answer…");
    expect(sent.map(post => post.body.text)).toEqual([`Plan A costs less\n\nStopped: ${FAILED}`]);
  });
  it("polish: a restart re-sends the recorded text with the same labelled closing", async () => {
    const f = await serve({ durable: true }); f.state.status = "failed"; await f.post(); await f.connected();
    await f.emit({ text: S9_SHOWN }); await f.advance(1500);
    await f.restart(); await nap(300);
    f.release(); await f.settle(); await f.advance(1500);
    expect(finalTexts(f)).toEqual([`${S9_SHOWN}\n\nStopped: ${FAILED}`]);
  });
});
