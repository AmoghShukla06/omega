import { createHash, createHmac, randomBytes } from "node:crypto";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdir, writeFile } from "node:fs/promises";
import { runControlRecord, type RunControlAction, type RunControlRecord } from "@omega/studio-protocol";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { startFrontServer } from "../front-server.js";
import { ServeOriginPolicy } from "../origin-policy.js";
import { SERVE_MOUNTS } from "./index.js";
import { ChannelInbox } from "./channel-inbox.js";
import { CHANNEL_RUN_TEXT } from "./channel-send.js";
import type { ChannelRunControlSource, ChannelStopState } from "./channel-run-control.js";
import { createSlackChannelMount, type SlackChannelConfig } from "./channels-slack.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
  vi.restoreAllMocks();
});
const secret = () => randomBytes(32).toString("hex");
const nap = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function listen(server: Server) {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
function event(id: string, ts: string, extra: Record<string, unknown> = {}) {
  return { type: "event_callback", team_id: "T-fixture", api_app_id: "A-fixture", event_id: id,
    event: { type: "message", user: "U-one", channel: "C-fixture", channel_type: "channel", text: "Ada", ts, ...extra } };
}
function signed(raw: string, key: string) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  return { "content-type": "application/json", "x-slack-request-timestamp": timestamp,
    "x-slack-signature": `v0=${createHmac("sha256", key).update(`v0:${timestamp}:${raw}`).digest("hex")}` };
}

/** Studio's deployment stop as the channels see it: control records, the last one, and the stop state. */
function fakeControl() {
  const listeners = new Set<(record: RunControlRecord) => void>();
  const box = { stopped: null as ChannelStopState | null, last: undefined as RunControlRecord | undefined, at: 0 };
  const source: ChannelRunControlSource = {
    onControl: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    lastControl: () => box.last,
    state: () => ({ stopped: box.stopped })
  };
  /** Applies an action as Studio would: the state first, then one record to every listener. */
  const emit = (action: RunControlAction, options: { by?: string; display?: string; reason?: string; affected?: string[] } = {}) => {
    const at = new Date(Date.UTC(2026, 10, 29, 12, 0, box.at++)).toISOString();
    const record = runControlRecord({ scope: "deployment", target: "fixture-deployment", action, at, version: box.at,
      actor: { kind: "operator", display: options.display ?? "ops" }, ...(options.reason === undefined ? {} : { reason: options.reason }),
      result: { status: "applied", ...(options.affected === undefined ? {} : { affected: options.affected.map(runId => ({ runId, from: "running", to: "cancelled" })) }) } });
    box.stopped = action === "resume" ? null : { at, by: options.by ?? "token", ...(options.reason === undefined ? {} : { reason: options.reason }), cancelInFlight: action === "emergency_stop" };
    box.last = record;
    for (const listener of [...listeners]) listener(record);
    return record;
  };
  return { source, emit, box, listeners };
}

type Post = { method: string; body: Record<string, unknown> };
async function serve(channel: Partial<SlackChannelConfig> = {}, withControl = true) {
  const upstreamToken = secret(), signingSecret = secret(), botToken = secret();
  const threads: Array<{ id: string; entryId: string; metadata: Record<string, unknown> }> = [];
  const runs: Array<{ id: string; entryId: string; threadId: string; status: string; output: unknown }> = [];
  const posts: Post[] = [], streams: ServerResponse[] = [];
  const held = new Map<string, () => void>();
  const state = { stopped: false, hold: false, output: "Hello, Ada" as unknown, joined: {} as Record<string, unknown>,
    refuse: undefined as ((post: Post) => string | undefined) | undefined, steps: [] as string[] };
  const control = fakeControl();
  const upstream = createServer((req, res) => {
    void (async () => {
      let raw = ""; for await (const chunk of req) raw += String(chunk);
      const url = new URL(req.url ?? "/", "http://fixture.invalid"), method = req.method ?? "GET";
      const body = raw ? JSON.parse(raw) as Record<string, unknown> : {};
      const reply = (value: unknown, status = 200) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
      if (url.pathname === "/studio/v1/threads" && method === "GET") {
        const metadata = JSON.parse(url.searchParams.get("metadata") ?? "{}") as Record<string, unknown>;
        const matches = threads.filter(thread => Object.entries(metadata).every(([key, value]) => thread.metadata[key] === value));
        return reply({ threads: matches, total: matches.length, nextOffset: null });
      }
      if (url.pathname === "/studio/v1/threads" && method === "POST") {
        const thread = { id: `thread-${threads.length + 1}`, entryId: String(body.entryId), metadata: body.metadata as Record<string, unknown> };
        threads.push(thread); return reply(thread, 201);
      }
      const start = /^\/studio\/v1\/threads\/([^/]+)\/runs$/.exec(url.pathname);
      if (start && method === "GET") return reply({ runs: runs.filter(run => run.threadId === start[1]), total: 0, nextOffset: null });
      if (start && method === "POST") {
        const run = { id: `run-${runs.length + 1}`, entryId: "greet", threadId: start[1]!, status: "running", output: null };
        runs.push(run); return reply(run, 202);
      }
      const join = /^\/studio\/v1\/runs\/([^/]+)\/join$/.exec(url.pathname);
      if (join) {
        const run = runs.find(item => item.id === join[1])!;
        const answer = () => { try { reply({ ...run, status: "succeeded", output: state.output, ...state.joined }); } catch { /* gone */ } };
        if (state.hold) held.set(run.id, answer); else answer();
        return;
      }
      const stream = /^\/studio\/v1\/runs\/([^/]+)\/stream$/.exec(url.pathname);
      if (stream && method === "GET") {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        res.write(": open\n\n");
        let seq = 0;
        for (const step of state.steps) res.write(`id: ${++seq}\nevent: tasks\ndata: ${JSON.stringify({ nodeId: step, phase: "started", superstep: seq, attempt: 1 })}\n\n`);
        streams.push(res); return;
      }
      // A failed or cancelled run's resolved approvals: none.
      if (url.pathname === "/studio/v1/interrupts" && method === "GET") return reply({ interrupts: [], pending: 0, lastEventId: null });
      reply({ error: { code: "not_found", message: "Fixture route not found" } }, 404);
    })().catch(() => { res.writeHead(500); res.end(); });
  });
  const base = await listen(upstream);
  let ts = 0;
  const slack = createServer((req, res) => {
    void (async () => {
      let raw = ""; for await (const chunk of req) raw += String(chunk);
      const post = { method: String(req.url).split("/").pop()!, body: JSON.parse(raw) as Record<string, unknown> };
      posts.push(post);
      res.writeHead(200, { "content-type": "application/json" });
      const error = state.refuse?.(post);
      if (error !== undefined) return void res.end(JSON.stringify({ ok: false, error }));
      res.end(JSON.stringify({ ok: true, ts: post.method === "chat.postMessage" ? `1700000100.${String(++ts).padStart(3, "0")}` : post.body.ts }));
    })().catch(() => { res.writeHead(500); res.end(); });
  });
  const slackBase = await listen(slack);
  const installation: SlackChannelConfig = { deploymentId: "fixture-deployment", entryId: "greet", teamId: "T-fixture", appId: "A-fixture", botUserId: "U-bot", requireMention: false,
    allowedChannels: ["C-fixture"], allowedUsers: ["U-one"], indicators: false,
    signingSecretRef: { env: "FIXTURE_SLACK_SIGNING_SECRET" }, botTokenRef: { env: "FIXTURE_SLACK_BOT_TOKEN" }, ...channel, apiBaseUrl: `${slackBase}/api/` };
  const inbox = new ChannelInbox();
  const mount = createSlackChannelMount(installation, {
    env: { FIXTURE_SLACK_SIGNING_SECRET: signingSecret, FIXTURE_SLACK_BOT_TOKEN: botToken }, auth: {}, inbox,
    upstream: { host: "127.0.0.1", port: Number(new URL(base).port), token: upstreamToken }, draining: () => false,
    stopped: () => control.box.stopped !== null, ...(withControl ? { control: control.source } : {}),
    pacing: { caps: false, updateMs: 0, streamMs: 0 }
  });
  const front = await startFrontServer({ host: "127.0.0.1", port: 0, tokenDigest: `sha256:${createHash("sha256").update(secret()).digest("hex")}`,
    upstream: { host: "127.0.0.1", port: Number(new URL(base).port), token: upstreamToken }, studioPage: false, auth: {},
    origins: new ServeOriginPolicy(["https://allowed.example"]), draining: () => false, mounts: [mount, ...SERVE_MOUNTS],
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }) });
  const releaseAll = () => { state.hold = false; for (const answer of [...held.values()]) answer(); held.clear(); for (const res of streams.splice(0)) { try { res.end(); } catch { /* gone */ } } };
  cleanups.push(async () => { releaseAll(); await front.close(100); await mount.close(100); });
  const post = async (value: unknown) => {
    const raw = JSON.stringify(value);
    const response = await fetch(`http://127.0.0.1:${front.port}/channels/slack/greet`, { method: "POST", headers: signed(raw, signingSecret), body: raw });
    return { status: response.status, body: await response.json() as unknown };
  };
  const release = (runId: string) => { held.get(runId)?.(); held.delete(runId); };
  const texts = () => posts.map(item => [item.method, item.body.text]);
  return { posts, runs, held, state, control, inbox, post, release, releaseAll, texts, settle: () => mount.settled() };
}

const proof: Record<string, unknown> = {};
const keep = (name: string, value: Post | Post[]) => { proof[name] = value; };
afterAll(async () => {
  const dir = "/tmp/omega-slack-control-proof";
  if (Object.keys(proof).length === 0) return;
  try { await mkdir(dir, { recursive: true }); await writeFile(`${dir}/channels-payloads.json`, `${JSON.stringify(proof, null, 2)}\n`); } catch { /* proof is optional */ }
});

describe("Slack run control (omega serve, real HTTP Slack stand-in)", () => {
  it("a stop posts once in a thread with a running reply, the same record again posts nothing, and the resume posts once", async () => {
    const f = await serve(); f.state.hold = true;
    expect(await f.post(event("Ev-1", "1700000000.001"))).toEqual({ status: 200, body: { ok: true } });
    await vi.waitFor(() => expect(f.held.has("run-1")).toBe(true));
    const record = f.control.emit("stop", { reason: "maintenance window" });
    await vi.waitFor(() => expect(f.texts()).toEqual([["chat.postMessage", "Stopped by ops: maintenance window"]]));
    expect(f.posts[0]!.body).toEqual({ channel: "C-fixture", text: "Stopped by ops: maintenance window", thread_ts: "1700000000.001" });
    keep("stop", f.posts[0]!);
    // The same record delivered twice is one notice.
    for (const listener of f.control.listeners) listener(record);
    f.control.emit("resume");
    await vi.waitFor(() => expect(f.texts()).toEqual([["chat.postMessage", "Stopped by ops: maintenance window"], ["chat.postMessage", "Resumed by ops."]]));
    keep("resume", f.posts[1]!);
    f.release("run-1"); await f.settle();
    expect(f.texts().at(-1)).toEqual(["chat.postMessage", "Hello, Ada"]);
  });

  it("a message while stopped is admitted, answered once per thread with the held text and 200, and runs once after the resume", async () => {
    const f = await serve();
    f.control.emit("stop", { by: "token" });
    // No record names the actor here: the stop state's `by` ("token") is mapped with studioRunControlActor.
    f.control.box.last = undefined;
    expect(await f.post(event("Ev-1", "1700000000.001"))).toEqual({ status: 200, body: { ok: true } });
    expect(await f.post(event("Ev-2", "1700000000.002", { thread_ts: "1700000000.001" }))).toEqual({ status: 200, body: { ok: true } });
    await f.settle(); await nap(50);
    const held = "This agent is stopped by operator key. It will answer after it is resumed.";
    expect(f.texts()).toEqual([["chat.postMessage", held]]);
    keep("held", f.posts[0]!);
    expect(f.runs).toEqual([]);
    f.control.emit("resume", { display: "Ana" });
    await vi.waitFor(() => expect(f.texts().filter(([, text]) => text === "Hello, Ada")).toHaveLength(2), { timeout: 10_000 });
    await f.settle();
    expect(f.texts()).toEqual([["chat.postMessage", held], ["chat.postMessage", "Resumed by Ana."], ["chat.postMessage", "Hello, Ada"], ["chat.postMessage", "Hello, Ada"]]);
    expect(f.runs).toHaveLength(2);
  });

  it("without a control source a message while stopped keeps the 503", async () => {
    const f = await serve({}, false);
    f.control.emit("stop");
    expect(await f.post(event("Ev-1", "1700000000.001"))).toEqual({ status: 503, body: { error: "Deployment stopped" } });
    await f.settle();
    expect(f.posts).toEqual([]);
  });

  it("an emergency stop posts the emergency text where it cancelled the running reply and the stop text in the other thread", async () => {
    const f = await serve(); f.state.hold = true;
    await f.post(event("Ev-1", "1700000000.001"));
    await f.post(event("Ev-2", "1700000000.002"));
    await vi.waitFor(() => expect([...f.held.keys()].sort()).toEqual(["run-1", "run-2"]));
    f.control.emit("emergency_stop", { affected: ["run-1"] });
    await vi.waitFor(() => expect(f.posts).toHaveLength(2));
    expect(f.posts.map(item => [item.body.thread_ts, item.body.text]).sort()).toEqual([
      ["1700000000.001", "Stopped by ops; the running reply was cancelled."],
      ["1700000000.002", "Stopped by ops."]]);
    keep("emergency", f.posts.find(item => item.body.thread_ts === "1700000000.001")!);
    // The cancelled run's view names who stopped it.
    f.state.joined = { status: "cancelled", output: null, control: { action: "stop", actor: { kind: "operator", display: "ops" }, at: "2026-11-29T12:00:00.000Z" } };
    f.release("run-1"); await vi.waitFor(() => expect(f.posts).toHaveLength(3));
    expect(f.posts[2]!.body).toEqual({ channel: "C-fixture", text: "Stopped by ops before it finished. Send your message again to run it.", thread_ts: "1700000000.001" });
  });

  it("a cancelled run's reply names the actor from the run view's control, and keeps the standard text without it", async () => {
    const f = await serve();
    f.state.joined = { status: "cancelled", output: null, control: { action: "cancel", actor: { kind: "user", display: "Ana" }, reason: "wrong data", at: "2026-11-29T12:00:00.000Z" } };
    await f.post(event("Ev-1", "1700000000.001")); await f.settle();
    expect(f.posts).toEqual([{ method: "chat.postMessage", body: { channel: "C-fixture", text: "Stopped by Ana before it finished. Send your message again to run it.", thread_ts: "1700000000.001" } }]);
    keep("cancel", f.posts[0]!);
    f.state.joined = { status: "cancelled", output: null };
    await f.post(event("Ev-2", "1700000000.002")); await f.settle();
    expect(f.posts[1]!.body.text).toBe(CHANNEL_RUN_TEXT.cancelled);
  });

  it("working: one Working… message names the current step by chat.update and the answer replaces it", async () => {
    const f = await serve({ streaming: false, working: true }); f.state.hold = true; f.state.steps = ["planner"];
    await f.post(event("Ev-1", "1700000000.001"));
    await vi.waitFor(() => expect(f.texts()).toEqual([["chat.postMessage", "Working…"], ["chat.update", "Working… planner"]]));
    f.release("run-1"); await f.settle();
    expect(f.posts).toEqual([
      { method: "chat.postMessage", body: { channel: "C-fixture", text: "Working…", thread_ts: "1700000000.001" } },
      { method: "chat.update", body: { channel: "C-fixture", ts: "1700000100.001", text: "Working… planner" } },
      { method: "chat.update", body: { channel: "C-fixture", ts: "1700000100.001", text: "Hello, Ada" } }]);
    keep("working", f.posts);
  });

  it("identity: each post carries the agent's username and icon_url; a refused identity posts once as the bot with the name in bold", async () => {
    const f = await serve({ identity: { name: "Planner", iconUrl: "https://agents.example/planner.png" } });
    await f.post(event("Ev-1", "1700000000.001")); await f.settle();
    expect(f.posts).toEqual([{ method: "chat.postMessage", body: { channel: "C-fixture", text: "Hello, Ada", thread_ts: "1700000000.001",
      username: "Planner", icon_url: "https://agents.example/planner.png" } }]);
    keep("identity", f.posts[0]!);
    const g = await serve({ identity: { name: "Planner" } });
    g.state.refuse = post => post.body.username === undefined ? undefined : "missing_scope";
    await g.post(event("Ev-1", "1700000000.001")); await g.settle();
    await g.post(event("Ev-2", "1700000000.002")); await g.settle();
    expect(g.posts.map(item => [item.body.username, item.body.text])).toEqual([["Planner", "Hello, Ada"], [undefined, "*Planner*: Hello, Ada"], [undefined, "*Planner*: Hello, Ada"]]);
    keep("identityFallback", g.posts[1]!);
  });

  it("a team reply whose parts name their agents posts one message per agent, each from that agent", async () => {
    const f = await serve({ identity: { name: "Team" }, agents: { Planner: { name: "Planner", iconUrl: "https://agents.example/planner.png" } } });
    f.state.output = [{ type: "text", text: "Plan: ship on Monday.", agent: "Planner" }, { type: "text", text: "Looks good to me.", agent: "Reviewer" }];
    await f.post(event("Ev-1", "1700000000.001")); await f.settle();
    expect(f.posts.map(item => item.body)).toEqual([
      { channel: "C-fixture", text: "Plan: ship on Monday.", thread_ts: "1700000000.001", username: "Planner", icon_url: "https://agents.example/planner.png" },
      { channel: "C-fixture", text: "Looks good to me.", thread_ts: "1700000000.001", username: "Reviewer" }]);
    keep("team", f.posts);
  });
});
