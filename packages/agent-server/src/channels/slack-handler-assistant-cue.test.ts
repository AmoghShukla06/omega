import { createHmac, randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChannelInbox } from "../serve/mounts/channel-inbox.js";
import { bucketFor } from "../serve/mounts/channel-cue.js";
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
  const team = `T-assistant-cue-${++teams}`, keys = { signing: secret(), bot: secret() }, log: Entry[] = [], rules = new Map<string, Rule>(), counts = new Map<string, number>();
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
  return { team, log, rules, waits, make, post, inbox, state, methods: () => log.map(entry => entry.method), of: (method: string) => log.filter(entry => entry.method === method) };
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
/** Reports a growing reply, one more word every `everyMs`, for `spanMs` ms after the call. */
async function typeWords(onProgress: ((text: string) => void) | undefined, everyMs: number, spanMs: number) {
  for (let i = 1; i * everyMs <= spanMs; i += 1) { await sleep(everyMs); onProgress?.(words(i).join(" ")); }
}


/**
 * Spans in [from, to] with no live assistant thread status, read off the call log. An accepted status set with text shows it, the
 * empty status clears it, and Slack clears it when the app posts a message: an accepted chat.startStream or chat.postMessage.
 */
function statusHoles(log: Entry[], from: number, to: number): Array<{ start: number; end: number }> {
  const holes: Array<{ start: number; end: number }> = [];
  let live = false, since = -Infinity;
  const close = (t: number) => { const start = Math.max(since, from), end = Math.min(t, to); if (end > start) holes.push({ start, end }); };
  for (const entry of log) {
    if (entry.status !== 200) continue;
    const shows = entry.method === STATUS && entry.body.status !== "";
    const clears = (entry.method === STATUS && entry.body.status === "") || entry.method === "chat.startStream" || entry.method === "chat.postMessage";
    if (shows && !live) { close(entry.t); live = true; }
    else if (clears && live) { live = false; since = entry.t; }
  }
  if (!live) close(to);
  return holes;
}
const longest = (holes: Array<{ start: number; end: number }>) => Math.max(0, ...holes.map(hole => hole.end - hole.start));
/** The first live status set logged after `index`, as the time from the entry at `index`. */
function statusAfter(log: Entry[], index: number): number | undefined {
  const next = log.slice(index + 1).find(entry => entry.method === STATUS && entry.status === 200 && entry.body.status !== "");
  return next === undefined ? undefined : next.t - log[index]!.t;
}
/** The gaps between live status sets in [from, to] that have no accepted text call between them. */
function quietStatusGaps(log: Entry[], from: number, to: number): number[] {
  const gaps: number[] = [];
  let last: number | undefined;
  for (const entry of log) {
    if (entry.status !== 200 || entry.t < from || entry.t > to) continue;
    if (TEXT_METHODS.includes(entry.method)) { last = undefined; continue; }
    if (entry.method !== STATUS || entry.body.status === "") continue;
    if (last !== undefined) gaps.push(entry.t - last);
    last = entry.t;
  }
  return gaps;
}
const indexOf = (log: Entry[], match: (entry: Entry) => boolean) => log.findIndex(match);
const lastIndexOf = (log: Entry[], match: (entry: Entry) => boolean) => { for (let i = log.length - 1; i >= 0; i -= 1) if (match(log[i]!)) return i; return -1; };

describe("Slack assistant thread cue across the draft post", () => {
  it("sets the status again within 0.2 s of the accepted draft chat.postMessage and keeps one live up to the final while every chat.update is refused", async () => {
    const r = await rig({ assistant: true }); r.rules.set("chat.startStream", refuse("missing_scope")); r.rules.set("chat.update", refuse("message_not_found"));
    r.waits.push(async request => { await typeWords(request.onProgress, 500, 6_000); return { output: `${words(14).join(" ")}.` }; });
    await r.post(r.make()); await advance(7_000);
    const draft = indexOf(r.log, entry => entry.method === "chat.postMessage" && entry.status === 200);
    const final = lastIndexOf(r.log, entry => entry.method === "chat.postMessage" && entry.status === 200);
    expect(draft).toBeGreaterThanOrEqual(0); expect(final).toBeGreaterThan(draft);
    expect(r.of("chat.update").every(entry => entry.status !== 200)).toBe(true);
    const after = statusAfter(r.log, draft);
    expect(after).toBeDefined(); expect(after!).toBeLessThanOrEqual(200);
    const from = r.log[draft]!.t, to = r.log[final]!.t;
    expect(to).toBeGreaterThanOrEqual(6_000);
    expect(longest(statusHoles(r.log, from, to))).toBeLessThanOrEqual(200);
    expect(Math.max(0, ...quietStatusGaps(r.log, from, to))).toBeLessThanOrEqual(2_650);
    expect(worstGap(r.log, from, to)).toBeLessThanOrEqual(2_650);
  });

  it("sets the status again within 0.2 s of the accepted draft chat.postMessage while the workspace's status refresh budget is spent", async () => {
    const r = await rig({ assistant: true }); r.rules.set("chat.startStream", refuse("missing_scope")); r.rules.set("chat.update", refuse("message_not_found"));
    r.waits.push(async request => {
      await sleep(480);
      // Other replies of the workspace took every token of the shared status bucket (480 a minute, a burst of 10) just before the draft goes.
      const shared = bucketFor(`slack:${r.team}:status`, { capacity: 10, refillPerSec: 8 });
      for (let i = 0; i < 10; i += 1) await shared.take();
      await sleep(20); request.onProgress?.(words(1).join(" "));
      await typeWords(request.onProgress, 500, 5_500); return { output: `${words(14).join(" ")}.` };
    });
    await r.post(r.make()); await advance(7_000);
    const draft = indexOf(r.log, entry => entry.method === "chat.postMessage" && entry.status === 200);
    const final = lastIndexOf(r.log, entry => entry.method === "chat.postMessage" && entry.status === 200);
    expect(draft).toBeGreaterThanOrEqual(0); expect(final).toBeGreaterThan(draft);
    const after = statusAfter(r.log, draft);
    expect(after).toBeDefined(); expect(after!).toBeLessThanOrEqual(200);
    expect(longest(statusHoles(r.log, r.log[draft]!.t, r.log[final]!.t))).toBeLessThanOrEqual(200);
  });

  it("sets the status again within 0.2 s of the accepted chat.startStream and keeps one live up to the final while two appends wait out Retry-After 2", async () => {
    const r = await rig({ assistant: true }); r.rules.set("chat.appendStream", throttle("2", 1, 2));
    r.waits.push(async request => { await typeWords(request.onProgress, 400, 7_600); return { output: `${words(40).join(" ")}.` }; });
    await r.post(r.make()); await advance(9_000);
    expect(r.of("chat.appendStream").slice(0, 3).map(entry => entry.status)).toEqual([429, 429, 200]);
    const opened = indexOf(r.log, entry => entry.method === "chat.startStream" && entry.status === 200);
    const final = lastIndexOf(r.log, entry => entry.method === "chat.stopStream" && entry.status === 200);
    expect(opened).toBeGreaterThanOrEqual(0); expect(final).toBeGreaterThan(opened);
    const after = statusAfter(r.log, opened);
    expect(after).toBeDefined(); expect(after!).toBeLessThanOrEqual(200);
    const from = r.log[opened]!.t, to = r.log[final]!.t;
    expect(to).toBeGreaterThanOrEqual(7_600);
    expect(longest(statusHoles(r.log, from, to))).toBeLessThanOrEqual(200);
    expect(Math.max(0, ...quietStatusGaps(r.log, from, to))).toBeLessThanOrEqual(2_650);
    expect(worstGap(r.log, from, to)).toBeLessThanOrEqual(2_650);
  });

  it("sets the status again within 0.2 s of the accepted chat.startStream and keeps one live up to the final while every append waits out Retry-After 1", async () => {
    const r = await rig({ assistant: true }); r.rules.set("chat.appendStream", throttle("1"));
    r.waits.push(async request => {
      request.onProgress?.("Plan A"); await sleep(400); request.onProgress?.("Plan A costs"); await sleep(39_600);
      return { output: "Plan A costs less than plan B." };
    });
    await r.post(r.make()); await advance(41_000);
    expect(r.of("chat.appendStream").every(entry => entry.status === 429)).toBe(true);
    const opened = indexOf(r.log, entry => entry.method === "chat.startStream" && entry.status === 200);
    const final = lastIndexOf(r.log, entry => entry.method === "chat.stopStream" && entry.status === 200);
    expect(opened).toBeGreaterThanOrEqual(0); expect(final).toBeGreaterThan(opened);
    const after = statusAfter(r.log, opened);
    expect(after).toBeDefined(); expect(after!).toBeLessThanOrEqual(200);
    const from = r.log[opened]!.t, to = r.log[final]!.t;
    expect(to).toBeGreaterThanOrEqual(40_000);
    expect(longest(statusHoles(r.log, from, to))).toBeLessThanOrEqual(200);
    expect(Math.max(0, ...quietStatusGaps(r.log, from, to))).toBeLessThanOrEqual(2_650);
    expect(worstGap(r.log, from, to)).toBeLessThanOrEqual(2_650);
  });

  it("adds no reaction at the draft post outside an assistant thread: the reaction cue keeps its call sequence", async () => {
    const r = await rig(); r.rules.set("chat.update", refuse("message_not_found"));
    r.waits.push(async request => { await sleep(500); request.onProgress?.("Plan A"); await sleep(5_500); return { output: "Plan A costs less." }; });
    await r.post(r.make()); await advance(7_000);
    expect(r.methods()).toEqual(["reactions.add", "chat.startStream", "reactions.add", "reactions.remove", "reactions.add", "reactions.remove", "chat.stopStream", "reactions.remove"]);
    const opened = r.of("chat.startStream")[0]!;
    expect(r.log.filter(entry => entry.method.startsWith("reactions.") && entry.t >= opened.t && entry.t <= opened.t + 200)).toHaveLength(0);
    expect(r.methods()).not.toContain(STATUS);
  });

  for (const [name, setup] of [
    ["the final chat.postMessage over a refused draft", (r: Awaited<ReturnType<typeof rig>>) => { r.rules.set("chat.startStream", refuse("missing_scope")); r.rules.set("chat.update", refuse("message_not_found")); }],
    ["the final chat.stopStream", () => undefined]
  ] as const) {
    it(`sets no status after ${name} other than the empty clear, also when the run ends just after the draft post`, async () => {
      for (const endsAfter of [20, 3_000]) {
        const r = await rig({ assistant: true }); setup(r);
        r.waits.push(async request => { await sleep(300); request.onProgress?.("Plan A"); await sleep(endsAfter); return { output: "Plan A costs less than plan B." }; });
        await r.post(r.make()); await advance(endsAfter + 3_000);
        const final = lastIndexOf(r.log, entry => entry.status === 200 && (entry.method === "chat.postMessage" || entry.method === "chat.stopStream"));
        expect(final).toBeGreaterThan(0);
        const later = r.log.slice(final + 1).filter(entry => entry.method === STATUS);
        expect(later.map(entry => entry.body.status)).toEqual([""]);
        expect(r.log.at(-1)).toMatchObject({ method: STATUS, body: { status: "" } });
      }
    });
  }
});
