import { createHmac, randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChannelInbox } from "../serve/mounts/channel-inbox.js";
import { CHANNEL_RUN_TEXT } from "../serve/mounts/channel-send.js";
import type { SlackChannelHandler, SlackChannelRunResult, SlackChannelUpstream, SlackChannelUpstreamRequest } from "./slack-handler.js";

// Dynamic import keeps the tests-only commit at named failures, not a collection failure.
const modulePath = "./slack-handler.js";
const load = () => import(modulePath) as Promise<typeof import("./slack-handler.js")>;

// Deterministic fixtures: a stand-in Slack Web API and a scripted upstream, on a faked clock. Every Slack call is logged with the time
// (ms since the inbound event), the method, the body and the answer, so cues, cadences and throttles are read off the log.
beforeEach(() => { vi.useFakeTimers(); });
const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) { const done = close(); await vi.advanceTimersByTimeAsync(200); await done; }
  vi.useRealTimers(); vi.restoreAllMocks();
});

const secret = () => randomBytes(32).toString("hex");
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
let teams = 0;
interface Entry { t: number; method: string; body: Record<string, unknown>; status: number }
type Answer = { status?: number; retryAfter?: string; error?: string } | undefined;
type Rule = (nth: number, body: Record<string, unknown>) => Answer;
const STATUS = "assistant.threads.setStatus";
const TEXT_METHODS = ["chat.startStream", "chat.appendStream", "chat.stopStream", "chat.update", "chat.postMessage"];

async function rig(options: { assistant?: boolean; inbox?: ChannelInbox; pacing?: { streamMs?: number; updateMs?: number; caps?: boolean }; extra?: Record<string, unknown> } = {}) {
  const { createSlackChannelHandler } = await load();
  const team = `T-cue-${++teams}`, keys = { signing: secret(), bot: secret() }, log: Entry[] = [], rules = new Map<string, Rule>(), counts = new Map<string, number>();
  const state = { t0: Date.now() };
  const slackFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const method = new URL(String(input instanceof Request ? input.url : input)).pathname.split("/").at(-1)!, body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    const nth = (counts.get(method) ?? 0) + 1; counts.set(method, nth);
    const answer = rules.get(method)?.(nth, body), at = Date.now() - state.t0;
    if (answer?.error !== undefined || (answer?.status ?? 200) !== 200) {
      log.push({ t: at, method, body, status: answer?.status ?? 400 });
      return new Response(JSON.stringify({ ok: false, error: answer?.error ?? "ratelimited" }), { status: answer?.status ?? 200,
        headers: { "content-type": "application/json", ...(answer?.retryAfter === undefined ? {} : { "retry-after": answer.retryAfter }) } });
    }
    log.push({ t: at, method, body, status: 200 });
    return Response.json({ ok: true, ts: `1700000000.${String(900 + log.length).padStart(6, "0")}` });
  }) as unknown as typeof globalThis.fetch;
  const threads = new Map<string, string>(); const waits: Array<(request: SlackChannelUpstreamRequest & { runId: string; onProgress?: (text: string) => void }, n: number) => Promise<Partial<SlackChannelRunResult>>> = [];
  let runs = 0;
  const upstream: SlackChannelUpstream = {
    async findOrCreateThread(request) { let id = threads.get(request.channelKey); if (id === undefined) { id = `thread-${threads.size + 1}`; threads.set(request.channelKey, id); } return { threadId: id }; },
    async startRun(request) { return { runId: `run-${request.idempotencyKey.slice(0, 8)}` }; },
    async waitForRun(request) {
      const script = waits[Math.min(runs, waits.length - 1)]; runs += 1;
      const answer = script === undefined ? {} : await script(request as never, runs - 1);
      return { runId: request.runId, threadId: [...threads.values()].at(-1)!, entryId: "agent-1", status: "succeeded", output: "Hello, Ada", ...answer } as SlackChannelRunResult;
    },
    async listApprovals() { return []; }, async getApproval() { return null; },
    async resolveApproval() { throw new Error("not used"); }
  };
  const inbox = options.inbox ?? new ChannelInbox();
  const make = (): SlackChannelHandler => {
    const handler = createSlackChannelHandler({
      config: { deploymentId: "scope-1", entryId: "agent-1", teamId: team, appId: "A-fixture", botUserId: "U-bot", requireMention: false, allowedChannels: ["C-fixture"], allowedUsers: ["U-one"],
        ...(options.assistant === true ? { assistantThreads: true, allowDirectMessages: true } : {}), ...(options.extra ?? {}) } as never,
      secrets: { signingSecret: () => keys.signing, botToken: () => keys.bot }, upstream, fetch: slackFetch, inbox,
      ...(options.pacing === undefined ? {} : { pacing: options.pacing }) } as never);
    closers.push(() => handler.close(10));
    return handler;
  };
  const post = (handler: SlackChannelHandler, id = "Ev-one") => {
    const raw = JSON.stringify({ type: "event_callback", team_id: team, api_app_id: "A-fixture", event_id: id,
      event: options.assistant === true
        ? { type: "message", user: "U-one", channel: "D-fixture", channel_type: "im", thread_ts: "1700000000.000", text: "Ada", ts: "1700000000.001" }
        : { type: "message", user: "U-one", channel: "C-fixture", channel_type: "channel", text: "Ada", ts: "1700000000.001" } });
    const timestamp = String(Math.floor(Date.now() / 1000));
    state.t0 = Date.now();
    return handler.events(new Request("http://host.invalid/slack/events", { method: "POST", body: raw, headers: { "content-type": "application/json", "x-slack-request-timestamp": timestamp,
      "x-slack-signature": `v0=${createHmac("sha256", keys.signing).update(`v0:${timestamp}:${raw}`).digest("hex")}` } }));
  };
  return { log, rules, waits, make, post, inbox, state, methods: () => log.map(entry => entry.method), of: (method: string) => log.filter(entry => entry.method === method) };
}
const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const throttle = (seconds: string, from = 1, to = Infinity): Rule => nth => nth >= from && nth <= to ? { status: 429, retryAfter: seconds } : undefined;
const refuse = (error: string): Rule => () => ({ error });
const visibleChange = (entry: Entry) => entry.status === 200 && (TEXT_METHODS.includes(entry.method) ||
  (entry.method === STATUS && entry.body.status !== "") || entry.method === "reactions.add" || entry.method === "reactions.remove") && entry.t >= 0;
/** The longest stretch with no visible change between `from` and `to` (a cue refresh counts as a change). */
function worstGap(log: Entry[], from: number, to: number, count: (entry: Entry) => boolean = visibleChange): number {
  const times = log.filter(count).map(entry => entry.t).filter(t => t >= from && t <= to).sort((a, b) => a - b);
  let worst = 0, last = from;
  for (const t of [...times, to]) { worst = Math.max(worst, t - last); last = t; }
  return worst;
}
const words = (count: number) => Array.from({ length: count }, (_unused, i) => `word${i}`);
/** Reports a growing reply, one more word every `everyMs`, until `until` ms after the call. */
async function typeWords(onProgress: ((text: string) => void) | undefined, everyMs: number, until: number) {
  for (let i = 1; i * everyMs <= until; i += 1) { await sleep(everyMs); onProgress?.(words(i).join(" ")); }
}

describe("Slack working cue", () => {
  it("sets the assistant status at once and sets it again every 2.5 s, alternating its text, then clears it", async () => {
    const r = await rig({ assistant: true }); r.waits.push(async () => { await sleep(8_000); return { output: "Done." }; });
    await r.post(r.make()); await advance(9_000);
    const statuses = r.of(STATUS).filter(entry => entry.body.status !== "");
    expect(statuses.map(entry => entry.body.status)).toEqual(["is writing…", "is still writing…", "is writing…", "is still writing…"]);
    statuses.forEach((entry, i) => { expect(entry.t).toBeGreaterThanOrEqual(i * 2_500); expect(entry.t).toBeLessThanOrEqual(i * 2_500 + 150); });
    expect(statuses[0]!.t).toBeLessThanOrEqual(1_000);
    expect(r.methods().at(-2)).toBe("chat.postMessage");
    expect(r.log.at(-1)).toMatchObject({ method: STATUS, body: { status: "" } });
    expect(worstGap(r.log, 0, 8_000)).toBeLessThanOrEqual(2_600);
  });

  it("alternates two reactions every 2.5 s without a thread status: add at once, then add the other, remove the first, and so on, and removes the one left at the end", async () => {
    const r = await rig(); r.waits.push(async () => { await sleep(8_000); return { output: "Done." }; });
    await r.post(r.make()); await advance(9_000);
    expect(r.methods()).toEqual(["reactions.add", "reactions.add", "reactions.remove", "reactions.add", "reactions.remove", "reactions.add", "reactions.remove", "chat.postMessage", "reactions.remove"]);
    const adds = r.of("reactions.add");
    adds.forEach((entry, i) => { expect(entry.t).toBeGreaterThanOrEqual(i * 2_500); expect(entry.t).toBeLessThanOrEqual(i * 2_500 + 150); });
    expect(adds[0]!.t).toBeLessThanOrEqual(1_000);
    expect(new Set(adds.map(entry => entry.body.name)).size).toBe(2);
  });

  it("keeps the first reaction on when the other one is refused, and removes it at the end", async () => {
    const r = await rig(); r.rules.set("reactions.add", nth => nth === 2 ? { error: "invalid_name" } : undefined);
    r.waits.push(async () => { await sleep(8_000); return { output: "Done." }; });
    await r.post(r.make()); await advance(9_000);
    const methods = r.methods();
    expect(methods).toEqual(["reactions.add", "reactions.add", "chat.postMessage", "reactions.remove"]);
    expect(r.log[1]!.status).not.toBe(200);
    expect(r.log.at(-1)!.body.name).toBe(r.log[0]!.body.name);
  });

  it("leaves the reaction alone while text keeps arriving: a text call counts as the change", async () => {
    const r = await rig(); r.waits.push(async request => { await typeWords(request.onProgress, 300, 6_000); return { output: `${words(20).join(" ")}.` }; });
    await r.post(r.make()); await advance(7_000);
    expect(r.of("reactions.add")).toHaveLength(1);
    expect(r.of("reactions.remove")).toHaveLength(1); // the clear at the end
    expect(r.of("chat.appendStream").length).toBeGreaterThanOrEqual(4);
  });

  it("shows one cue per working reply when the handler closes, and no reply", async () => {
    const r = await rig({ assistant: true }); r.waits.push(async request => { await new Promise<never>((_resolve, reject) => request.signal.addEventListener("abort", () => reject(request.signal.reason), { once: true })); throw new Error("unreachable"); });
    const handler = r.make(); await r.post(handler); await advance(3_000);
    const before = r.log.length, closeAt = Date.now() - r.state.t0;
    const closing = handler.close(1_000); await advance(1_000); await closing;
    const during = r.log.slice(before);
    expect(during.filter(entry => entry.method === STATUS && entry.body.status !== "")).toHaveLength(1);
    expect(during[0]!.t - closeAt).toBeLessThanOrEqual(50);
    expect(r.of("chat.postMessage")).toHaveLength(0);
  });

  it("on resume shows the cue first, within 0.2 s and before any text call, after a restart no longer than 1.5 s", async () => {
    const r = await rig({ assistant: true });
    r.waits.push(async request => { await new Promise<never>((_resolve, reject) => request.signal.addEventListener("abort", () => reject(request.signal.reason), { once: true })); throw new Error("unreachable"); });
    r.waits.push(async request => { await sleep(150); request.onProgress?.("Plan A costs less"); await sleep(3_000); return { output: "Plan A costs less than plan B." }; });
    const first = r.make(); await r.post(first); await advance(2_000);
    const closing = first.close(100); await advance(100); await closing;
    const downAt = Date.now() - r.state.t0, cueAtClose = r.log.filter(entry => entry.method === STATUS && entry.body.status !== "").at(-1)!.t;
    await advance(1_400);
    const resumedAt = Date.now() - r.state.t0, before = r.log.length;
    r.make(); await advance(5_000);
    const resumed = r.log.slice(before);
    expect(resumed[0]).toMatchObject({ method: STATUS });
    expect(resumed[0]!.body.status).not.toBe("");
    expect(resumed[0]!.t - resumedAt).toBeLessThanOrEqual(200);
    expect(resumed.findIndex(entry => TEXT_METHODS.includes(entry.method))).toBeGreaterThan(0);
    expect(resumed[0]!.t - cueAtClose).toBeLessThanOrEqual(1_700);
    expect(downAt).toBeGreaterThan(0);
  });
});

describe("Slack preview cadence", () => {
  it("appends to a native stream at most once a second, each time with the newest text", async () => {
    const r = await rig(); r.waits.push(async request => { await typeWords(request.onProgress, 100, 5_200); return { output: `${words(60).join(" ")}.` }; });
    await r.post(r.make()); await advance(6_000);
    const appends = r.of("chat.appendStream");
    expect(appends.length).toBeGreaterThanOrEqual(4);
    for (let i = 1; i < appends.length; i += 1) { const gap = appends[i]!.t - appends[i - 1]!.t; expect(gap).toBeGreaterThanOrEqual(1_000); expect(gap).toBeLessThanOrEqual(1_500); }
    // The text goes out whole: the stream's text so far is the words so far, joined by single spaces.
    const sent = [r.of("chat.startStream")[0]!.body.markdown_text, ...appends.map(entry => entry.body.markdown_text)].join("");
    expect(sent).toMatch(/^word0( word\d+)+$/);
  });

  it("edits the fallback message at most once every 2 s, each time with the newest text", async () => {
    const r = await rig(); r.rules.set("chat.startStream", refuse("missing_scope"));
    r.waits.push(async request => { await typeWords(request.onProgress, 100, 9_000); return { output: `${words(95).join(" ")}.` }; });
    await r.post(r.make()); await advance(10_000);
    const updates = r.of("chat.update").filter(entry => entry.t < 9_000);
    expect(updates.length).toBeGreaterThanOrEqual(3);
    for (let i = 1; i < updates.length; i += 1) { const gap = updates[i]!.t - updates[i - 1]!.t; expect(gap).toBeGreaterThanOrEqual(2_000); expect(gap).toBeLessThanOrEqual(2_500); }
    expect(worstGap(r.log, 0, 9_000)).toBeLessThanOrEqual(2_500);
  });

  it("keeps the stream within its workspace cap of 80 appends a minute", async () => {
    const r = await rig({ pacing: { streamMs: 50 } }); r.waits.push(async request => { await typeWords(request.onProgress, 50, 10_000); return { output: `${words(250).join(" ")}.` }; });
    await r.post(r.make()); await advance(11_000);
    expect(r.of("chat.appendStream").length).toBeLessThanOrEqual(4 + Math.ceil(10 * 80 / 60) + 1);
  });

  it("posts at most once a second to a channel: the chunks of a long final are one second apart", async () => {
    const r = await rig(); r.waits.push(async () => ({ output: `${"word ".repeat(1_700).trim()}` }));
    await r.post(r.make()); await advance(5_000);
    const posts = r.of("chat.postMessage");
    expect(posts.length).toBeGreaterThanOrEqual(2);
    for (let i = 1; i < posts.length; i += 1) expect(posts[i]!.t - posts[i - 1]!.t).toBeGreaterThanOrEqual(1_000);
  });
});

describe("Slack throttled previews", () => {
  it("waits the stated time with at most 10% jitter, resumes with the newest text, and keeps the cue going meanwhile", async () => {
    const r = await rig({ assistant: true }); r.rules.set("chat.appendStream", throttle("2", 1, 2));
    r.waits.push(async request => { await typeWords(request.onProgress, 400, 7_600); return { output: `${words(40).join(" ")}.` }; });
    await r.post(r.make()); await advance(9_000);
    const appends = r.of("chat.appendStream");
    expect(appends.slice(0, 3).map(entry => entry.status)).toEqual([429, 429, 200]);
    expect(appends[1]!.t - appends[0]!.t).toBeGreaterThanOrEqual(2_000); expect(appends[1]!.t - appends[0]!.t).toBeLessThanOrEqual(2_300);
    expect(appends[2]!.t - appends[1]!.t).toBeGreaterThanOrEqual(2_000); expect(appends[2]!.t - appends[1]!.t).toBeLessThanOrEqual(2_300);
    expect(String(appends[1]!.body.markdown_text).length).toBeGreaterThan(String(appends[0]!.body.markdown_text).length);
    expect(String(appends[2]!.body.markdown_text).length).toBeGreaterThan(String(appends[1]!.body.markdown_text).length);
    expect(worstGap(r.log, 0, 7_600)).toBeLessThanOrEqual(2_600);
  });

  it("waits out throttles for up to 30 s in all, then ends the previews without a refusal: the final closes the stream in place", async () => {
    const r = await rig({ assistant: true }); r.rules.set("chat.appendStream", throttle("1"));
    r.waits.push(async request => {
      request.onProgress?.("Plan A"); await sleep(400); request.onProgress?.("Plan A costs"); await sleep(39_600);
      return { output: "Plan A costs less than plan B." };
    });
    await r.post(r.make()); await advance(41_000);
    const attempts = r.of("chat.appendStream");
    expect(attempts.length).toBeGreaterThanOrEqual(24); expect(attempts.length).toBeLessThanOrEqual(32);
    for (let i = 1; i < attempts.length; i += 1) expect(attempts[i]!.t - attempts[i - 1]!.t).toBeGreaterThanOrEqual(1_000);
    expect(attempts.at(-1)!.t).toBeLessThanOrEqual(33_000); // the 30 s of waits are spent; no more previews after that
    expect(r.methods()).not.toContain("chat.postMessage"); expect(r.methods()).not.toContain("chat.delete");
    const stop = r.of("chat.stopStream");
    expect(stop).toHaveLength(1);
    expect(stop[0]!.body.markdown_text).toBe(" costs less than plan B.");
    expect(stop[0]!.t - 40_000).toBeLessThanOrEqual(1_000);
    expect(worstGap(r.log, 0, 40_000)).toBeLessThanOrEqual(3_000);
  });

  it("retries a throttled final five times: six attempts in all, each after the stated wait, and the stream still closes in place", async () => {
    const r = await rig(); r.rules.set("chat.stopStream", throttle("1", 1, 5));
    r.waits.push(async request => { request.onProgress?.("Plan A"); await sleep(1_800); return { output: "Plan A costs less." }; });
    await r.post(r.make()); await advance(12_000);
    const stops = r.of("chat.stopStream");
    expect(stops.map(entry => entry.status)).toEqual([429, 429, 429, 429, 429, 200]);
    for (let i = 1; i < stops.length; i += 1) expect(stops[i]!.t - stops[i - 1]!.t).toBeGreaterThanOrEqual(1_000);
    expect(r.methods()).not.toContain("chat.postMessage");
  });

  it("replaces a final that does not extend the stream by stopStream with no tail, then one chat.update with the context line, within a second of the run end", async () => {
    const r = await rig(); r.waits.push(async request => { request.onProgress?.("Plan A costs less than plan B"); await sleep(3_000); return { output: "Plan C is the cheapest." }; });
    await r.post(r.make()); await advance(5_000);
    const tail = r.log.filter(entry => entry.method === "chat.stopStream" || entry.method === "chat.update");
    expect(tail.map(entry => entry.method)).toEqual(["chat.stopStream", "chat.update"]);
    expect(tail[0]!.body).not.toHaveProperty("markdown_text");
    expect(JSON.stringify(tail[1]!.body)).toContain("Updated with the final answer.");
    expect(tail[1]!.t - 3_000).toBeLessThanOrEqual(1_000);
    expect(r.methods()).not.toContain("chat.postMessage");
  });
});

describe("Slack refused previews", () => {
  it("keeps the draft and the cue after a refused update, posts and deletes nothing while working, then posts one final and deletes the draft after it", async () => {
    const r = await rig({ assistant: true }); r.rules.set("chat.startStream", refuse("missing_scope")); r.rules.set("chat.update", refuse("message_not_found"));
    r.waits.push(async request => { await typeWords(request.onProgress, 500, 6_000); return { output: `${words(14).join(" ")}.` }; });
    await r.post(r.make()); await advance(7_000);
    const working = r.log.filter(entry => entry.t < 6_000 && entry.method !== STATUS);
    expect(working.map(entry => entry.method)).toEqual(["chat.startStream", "chat.postMessage", "chat.update"]);
    expect(worstGap(r.log, 0, 6_000)).toBeLessThanOrEqual(2_600);
    const after = r.log.filter(entry => entry.t >= 6_000 && entry.method !== STATUS).map(entry => entry.method);
    expect(after).toEqual(["chat.update", "chat.postMessage", "chat.delete"]);
    expect(r.of("chat.postMessage")).toHaveLength(2); // the draft and the final: the documented two alerts
  });

  it("continues a stream whose appends are refused on the same message by chat.update, with nothing posted or deleted while working", async () => {
    const r = await rig({ assistant: true }); r.rules.set("chat.appendStream", refuse("message_not_in_streaming_state"));
    r.waits.push(async request => { await typeWords(request.onProgress, 500, 7_000); return { output: `${words(16).join(" ")}.` }; });
    await r.post(r.make()); await advance(8_000);
    expect(r.methods()).not.toContain("chat.postMessage"); expect(r.methods()).not.toContain("chat.delete");
    expect(r.of("chat.stopStream").length).toBeGreaterThanOrEqual(1);
    expect(r.of("chat.update").length).toBeGreaterThanOrEqual(3);
    expect(worstGap(r.log, 0, 7_000)).toBeLessThanOrEqual(2_600);
  });

  it("shows the working cue every 2.5 s while no preview can be shown at all (stream and post refused)", async () => {
    const r = await rig({ assistant: true }); r.rules.set("chat.startStream", refuse("missing_scope")); r.rules.set("chat.postMessage", (nth) => nth === 1 ? { error: "channel_not_found" } : undefined);
    r.waits.push(async request => { await typeWords(request.onProgress, 500, 7_000); return { output: "Done." }; });
    await r.post(r.make()); await advance(8_000);
    expect(r.of(STATUS).filter(entry => entry.body.status !== "").length).toBeGreaterThanOrEqual(3);
    expect(worstGap(r.log, 0, 7_000)).toBeLessThanOrEqual(2_600);
  });
});

describe("Slack replies that stop early", () => {
  for (const [name, answer, line] of [
    ["fails", { status: "failed", output: null }, `\n\nStopped: ${CHANNEL_RUN_TEXT.failed}`],
    ["is empty", { output: "" }, "\n\n— This answer stopped before it was finished. Send your message again to retry."]
  ] as const) {
    it(`keeps the shown text and ends it in place with the closing line when the run ${name}, cue living until the end and cleared after`, async () => {
      const r = await rig(); r.waits.push(async request => { request.onProgress?.("Plan A costs less than "); await sleep(7_000); return answer as Partial<SlackChannelRunResult>; });
      await r.post(r.make()); await advance(9_000);
      expect(r.methods()).not.toContain("chat.postMessage");
      const stop = r.of("chat.stopStream").at(-1)!;
      expect(String(stop.body.markdown_text)).toContain(line);
      expect(stop.t - 7_000).toBeLessThanOrEqual(1_000);
      expect(worstGap(r.log, 0, 7_000)).toBeLessThanOrEqual(2_600);
      expect(r.log.at(-1)).toMatchObject({ method: "reactions.remove" });
    });
  }
});
