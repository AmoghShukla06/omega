import { createHmac, randomBytes } from "node:crypto";
import { runControlRecord, type RunControlRecord } from "@omega/studio-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChannelInbox } from "../serve/mounts/channel-inbox.js";
import type { ChannelRunControlSource, ChannelStopState } from "../serve/mounts/channel-run-control.js";
import { createSlackChannelHandler, type SlackChannelHandlerOptions, type SlackChannelRunResult, type SlackChannelUpstream } from "./slack-handler.js";

const closers: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of closers.splice(0).reverse()) await close(); vi.restoreAllMocks(); });
const secret = () => randomBytes(32).toString("hex");
const nap = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
function eventBody(id: string, ts: string) {
  return JSON.stringify({ type: "event_callback", team_id: "T-fixture", api_app_id: "A-fixture", event_id: id,
    event: { type: "message", user: "U-one", channel: "C-fixture", channel_type: "channel", text: "Ada", ts } });
}
function signedRequest(raw: string, key: string) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  return new Request("http://host.invalid/slack/events", { method: "POST", body: raw, headers: { "content-type": "application/json",
    "x-slack-request-timestamp": timestamp, "x-slack-signature": `v0=${createHmac("sha256", key).update(`v0:${timestamp}:${raw}`).digest("hex")}` } });
}

function fixture(options: { source?: ChannelRunControlSource; stopped?: () => boolean; configExtra?: Partial<SlackChannelHandlerOptions["config"]>;
  wait?: (request: Parameters<SlackChannelUpstream["waitForRun"]>[0]) => Promise<Partial<SlackChannelRunResult>>; updateMs?: number } = {}) {
  const keys = { signing: secret(), bot: secret() }, starts: string[] = [];
  const posts: Array<{ method: string; body: Record<string, unknown> }> = [];
  let ts = 0;
  const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const method = new URL(String(input instanceof Request ? input.url : input)).pathname.split("/").at(-1)!;
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    posts.push({ method, body });
    return Response.json({ ok: true, ts: method === "chat.postMessage" ? `1700000200.${String(++ts).padStart(3, "0")}` : body.ts });
  });
  const upstream: SlackChannelUpstream = {
    findOrCreateThread: async () => ({ threadId: "thread-1" }),
    startRun: async request => { starts.push(request.idempotencyKey); return { runId: `run-${starts.length}` }; },
    waitForRun: async request => ({ runId: request.runId, threadId: "thread-1", entryId: "agent-1", status: "succeeded", output: "Hello, Ada",
      ...(await options.wait?.(request) ?? {}) }) as SlackChannelRunResult,
    listApprovals: async () => [], getApproval: async () => null,
    resolveApproval: async () => { throw new Error("not used"); }
  };
  const handler = createSlackChannelHandler({
    config: { deploymentId: "scope-1", entryId: "agent-1", teamId: "T-fixture", appId: "A-fixture", botUserId: "U-bot", requireMention: false,
      allowedChannels: ["C-fixture"], allowedUsers: ["U-one"], indicators: false, ...options.configExtra },
    secrets: { signingSecret: () => keys.signing, botToken: () => keys.bot }, upstream, inbox: new ChannelInbox(),
    fetch: fetch as unknown as typeof globalThis.fetch, ...(options.stopped === undefined ? {} : { stopped: options.stopped }),
    ...(options.source === undefined ? {} : { control: options.source }),
    pacing: { streamMs: 0, updateMs: options.updateMs ?? 0, caps: false }
  });
  closers.push(() => handler.close(50));
  const send = async (raw: string) => { const response = await handler.events(signedRequest(raw, keys.signing)); return { status: response.status, body: await response.json() as unknown }; };
  return { handler, posts, starts, send };
}

describe("Slack handler run control", () => {
  it("without onControl, a message while stopped is held with one reply per thread, and the stop hold's check posts the resume from the last record", async () => {
    const box = { stopped: { at: "2026-11-29T12:00:00.000Z", by: "user:ana", cancelInFlight: false } as ChannelStopState | null, last: undefined as RunControlRecord | undefined };
    const f = fixture({ source: { state: () => ({ stopped: box.stopped }), lastControl: () => box.last }, stopped: () => box.stopped !== null,
      configExtra: { identity: { name: "Planner" } } });
    expect(await f.send(eventBody("Ev-1", "1700000000.001"))).toEqual({ status: 200, body: { ok: true } });
    expect(await f.send(eventBody("Ev-1", "1700000000.001"))).toEqual({ status: 200, body: { ok: true } }); // Slack's own retry
    await f.handler.settled();
    // The held reply is from the agent too (username), and names the stop actor from the stop state.
    expect(f.posts).toEqual([{ method: "chat.postMessage", body: { channel: "C-fixture", thread_ts: "1700000000.001",
      text: "This agent is stopped by ana. It will answer after it is resumed.", username: "Planner" } }]);
    expect(f.starts).toEqual([]);
    box.stopped = null;
    box.last = runControlRecord({ scope: "deployment", target: "scope-1", action: "resume", actor: { kind: "user", display: "Ana" }, at: "2026-11-29T12:05:00.000Z", result: { status: "applied" } });
    await vi.waitFor(() => expect(f.starts).toHaveLength(1), { timeout: 15_000, interval: 100 });
    await f.handler.settled();
    expect(f.posts.map(post => post.body.text)).toEqual(["This agent is stopped by ana. It will answer after it is resumed.", "Resumed by Ana.", "Hello, Ada"]);
  }, 30_000);

  it("the working message shows the newest step at most once per pacing window, and a failed run's ending replaces it", async () => {
    const f = fixture({ configExtra: { streaming: false, working: true }, updateMs: 300,
      wait: async request => { request.onStep?.("planner"); request.onStep?.("search_web"); request.onStep?.("reviewer"); await nap(450); return { status: "failed" }; } });
    await f.send(eventBody("Ev-1", "1700000000.001")); await f.handler.settled();
    expect(f.posts.map(post => [post.method, post.body.text])).toEqual([
      ["chat.postMessage", "Working…"],
      ["chat.update", "Working… reviewer"],
      ["chat.update", "I could not finish this request because something failed partway through. Send your message again the same way to retry."]]);
    expect(new Set(f.posts.slice(1).map(post => post.body.ts))).toEqual(new Set(["1700000200.001"]));
  });

  it("a stop record delivered twice posts once in a thread with a running reply, and the reply still goes after it", async () => {
    const listeners: Array<(record: RunControlRecord) => void> = [];
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const f = fixture({ source: { onControl: listener => { listeners.push(listener); return () => undefined; } }, wait: async () => { await hold; return {}; } });
    await f.send(eventBody("Ev-1", "1700000000.001"));
    await vi.waitFor(() => expect(f.starts).toHaveLength(1));
    const record = runControlRecord({ scope: "deployment", target: "scope-1", action: "stop", actor: { kind: "operator", display: "operator key" }, at: "2026-11-29T12:00:00.000Z", result: { status: "applied" } });
    for (const listener of listeners) { listener(record); listener(record); }
    await vi.waitFor(() => expect(f.posts.map(post => post.body.text)).toEqual(["Stopped by operator key."]));
    release(); await f.handler.settled();
    expect(f.posts.map(post => post.body.text)).toEqual(["Stopped by operator key.", "Hello, Ada"]);
  });
});
