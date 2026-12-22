import { createHmac, randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChannelInbox } from "../serve/mounts/channel-inbox.js";
import type { SlackChannelHandler, SlackChannelRunResult, SlackChannelUpstream, SlackChannelUpstreamRequest } from "./slack-handler.js";

// Deterministic fixtures: a stand-in Slack Web API and a scripted upstream, on a faked clock. Every Slack call is logged with its time
// (ms since the inbound event), method and body. The cue rules under test: the reaction is added once and removed once after the final
// message; the assistant status refreshes every 2.5 s and is cleared after the final; at every instant at least one cue is visible.
const modulePath = "./slack-handler.js";
const load = () => import(modulePath) as Promise<typeof import("./slack-handler.js")>;

beforeEach(() => { vi.useFakeTimers(); });
const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) { const done = close(); await vi.advanceTimersByTimeAsync(200); await done; }
  vi.useRealTimers(); vi.restoreAllMocks();
});

const secret = () => randomBytes(32).toString("hex");
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
let teams = 0;
interface Entry { t: number; method: string; body: Record<string, unknown> }
const STATUS = "assistant.threads.setStatus";
const TEXT_METHODS = ["chat.startStream", "chat.appendStream", "chat.stopStream", "chat.update", "chat.postMessage"];

async function rig(options: { assistant?: boolean } = {}) {
  const { createSlackChannelHandler } = await load();
  const team = `T-r8-${++teams}`, keys = { signing: secret(), bot: secret() }, log: Entry[] = [];
  const state = { t0: Date.now() };
  const slackFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const method = new URL(String(input instanceof Request ? input.url : input)).pathname.split("/").at(-1)!, body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    log.push({ t: Date.now() - state.t0, method, body });
    return Response.json({ ok: true, ts: `1700000000.${String(900 + log.length).padStart(6, "0")}` });
  }) as unknown as typeof globalThis.fetch;
  const threads = new Map<string, string>(); const waits: Array<() => Promise<Partial<SlackChannelRunResult>>> = [];
  const upstream: SlackChannelUpstream = {
    async findOrCreateThread(request) { let id = threads.get(request.channelKey); if (id === undefined) { id = `thread-${threads.size + 1}`; threads.set(request.channelKey, id); } return { threadId: id }; },
    async startRun(request) { return { runId: `run-${request.idempotencyKey.slice(0, 8)}` }; },
    async waitForRun(request: SlackChannelUpstreamRequest & { runId: string }) {
      const answer = await waits[0]!();
      return { runId: request.runId, threadId: [...threads.values()].at(-1)!, entryId: "agent-1", status: "succeeded", output: "Hello, Ada", ...answer } as SlackChannelRunResult;
    },
    async listApprovals() { return []; }, async getApproval() { return null; },
    async resolveApproval() { throw new Error("not used"); }
  };
  const handler: SlackChannelHandler = createSlackChannelHandler({
    config: { deploymentId: "scope-1", entryId: "agent-1", teamId: team, appId: "A-fixture", botUserId: "U-bot", requireMention: false, allowedChannels: ["C-fixture"], allowedUsers: ["U-one"],
      ...(options.assistant === true ? { assistantThreads: true, allowDirectMessages: true } : {}) } as never,
    secrets: { signingSecret: () => keys.signing, botToken: () => keys.bot }, upstream, fetch: slackFetch, inbox: new ChannelInbox() } as never);
  closers.push(() => handler.close(10));
  const post = () => {
    const raw = JSON.stringify({ type: "event_callback", team_id: team, api_app_id: "A-fixture", event_id: "Ev-one",
      event: options.assistant === true
        ? { type: "message", user: "U-one", channel: "D-fixture", channel_type: "im", thread_ts: "1700000000.000", text: "Ada", ts: "1700000000.001" }
        : { type: "message", user: "U-one", channel: "C-fixture", channel_type: "channel", text: "Ada", ts: "1700000000.001" } });
    const timestamp = String(Math.floor(Date.now() / 1000));
    state.t0 = Date.now();
    return handler.events(new Request("http://host.invalid/slack/events", { method: "POST", body: raw, headers: { "content-type": "application/json", "x-slack-request-timestamp": timestamp,
      "x-slack-signature": `v0=${createHmac("sha256", keys.signing).update(`v0:${timestamp}:${raw}`).digest("hex")}` } }));
  };
  return { log, waits, post, of: (method: string) => log.filter(entry => entry.method === method) };
}
const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const finalIndex = (log: Entry[]) => log.findLastIndex(entry => TEXT_METHODS.includes(entry.method));
/** Runs one quiet reply of `workMs` and lets 10 s pass after it, so a late cue call would show in the log. */
async function quietRun(assistant: boolean, workMs = 9_000) {
  const r = await rig({ assistant }); r.waits.push(async () => { await sleep(workMs); return { output: "Done." }; });
  await r.post(); await advance(workMs + 10_000);
  const at = finalIndex(r.log);
  return { ...r, at, before: r.log.slice(0, at), final: r.log[at]!, after: r.log.slice(at + 1) };
}

describe("Slack working cue (r8)", () => {
  // The reactions on the message at each instant, rebuilt from the call log: an add puts one on, a remove takes it off.
  const reactionsAt = (log: Entry[], t: number) => {
    const on = new Set<string>();
    for (const entry of log) if (entry.t <= t) { if (entry.method === "reactions.add") on.add(String(entry.body.name)); if (entry.method === "reactions.remove") on.delete(String(entry.body.name)); }
    return on;
  };

  it("r8: the reaction cue alternates between two reactions, adding the next one before removing the previous one", async () => {
    const r = await quietRun(false);
    const adds = r.before.filter(entry => entry.method === "reactions.add"), removes = r.before.filter(entry => entry.method === "reactions.remove");
    expect(new Set(adds.map(entry => entry.body.name)).size).toBe(2);
    expect(adds.length).toBeGreaterThanOrEqual(4);
    expect(adds[0]!.t).toBeLessThanOrEqual(1_000);
    // Each add after the first is followed by the removal of the other reaction; the removal never comes first.
    expect(removes.length).toBe(adds.length - 1);
    removes.forEach((removal, i) => {
      expect(removal.t).toBeGreaterThanOrEqual(adds[i + 1]!.t);
      expect(removal.body.name).toBe(adds[i]!.body.name);
      expect(adds[i + 1]!.body.name).not.toBe(adds[i]!.body.name);
    });
    // The two reactions alternate at most every 2.5 s, and a visible change comes at least every 3.0 s.
    adds.slice(1).forEach((entry, i) => { expect(entry.t - adds[i]!.t).toBeGreaterThanOrEqual(2_500); expect(entry.t - adds[i]!.t).toBeLessThanOrEqual(3_000); });
    expect(r.final.method).toBe("chat.postMessage");
  });

  it("r8: no instant between the first cue and the final has zero cues (reaction path)", async () => {
    const r = await quietRun(false);
    const first = r.log.find(entry => entry.method === "reactions.add")!;
    expect(first).toBeDefined();
    const dark: number[] = [];
    for (let t = first.t; t <= r.final.t; t += 10) if (reactionsAt(r.before, t).size === 0) dark.push(t);
    expect(dark).toEqual([]);
    // Calls logged at the same millisecond: the add is logged before the remove, so the set is never empty between them either.
    r.before.filter(entry => entry.method === "reactions.remove").forEach(removal => {
      const index = r.log.indexOf(removal);
      expect(reactionsAt(r.log.slice(0, index), removal.t).size).toBeGreaterThanOrEqual(2);
    });
  });

  it("r8: an assistant thread refreshes its status every 2.5 s and clears it after the final, with no gap", async () => {
    const r = await quietRun(true);
    const sets = r.before.filter(entry => entry.method === STATUS && entry.body.status !== "");
    expect(sets.length).toBeGreaterThanOrEqual(4);
    expect(r.before.filter(entry => entry.method === STATUS && entry.body.status === "")).toHaveLength(0);
    const times = [...sets.map(entry => entry.t), r.final.t];
    expect(times[0]).toBeLessThanOrEqual(1_000);
    times.slice(1).forEach((t, i) => expect(t - times[i]!).toBeLessThanOrEqual(2_500 + 150));
    const clears = r.after.filter(entry => entry.method === STATUS);
    expect(clears.map(entry => entry.body.status)).toEqual([""]);
    expect(clears[0]!.t).toBeGreaterThanOrEqual(r.final.t);
  });

  it("r8: no cue call after the final is visible except the single removal", async () => {
    const reaction = await quietRun(false);
    expect(reaction.after.map(entry => entry.method)).toEqual(["reactions.remove"]);
    expect(reaction.after[0]!.t).toBeGreaterThanOrEqual(reaction.final.t);
    // The one removal takes off the reaction that is on, and nothing else is on afterwards.
    expect([...reactionsAt(reaction.before, reaction.final.t)]).toEqual([reaction.after[0]!.body.name]);
    expect(reactionsAt(reaction.log, reaction.log.at(-1)!.t).size).toBe(0);
    const assistant = await quietRun(true);
    expect(assistant.after.map(entry => `${entry.method}:${String(entry.body.status)}`)).toEqual([`${STATUS}:`]);
    // Nothing is sent in the 10 s after the removal either.
    for (const run of [reaction, assistant]) expect(run.log.at(-1)!.t - run.final.t).toBeLessThan(1_000);
  });
});
