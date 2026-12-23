import { createHmac, randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SlackChannelHandler, SlackChannelRunResult, SlackChannelUpstream, SlackChannelUpstreamRequest } from "./slack-handler.js";

// Deterministic fixtures: a stand-in Slack Web API (429 with Retry-After on chosen calls) and a scripted upstream, on a faked clock.
// Decision D2: a throttled text call is repeated with the newest text at Retry-After plus at most 150 ms, not at the next cadence slot.
const modulePath = "./slack-handler.js";
const load = () => import(modulePath) as Promise<typeof import("./slack-handler.js")>;

beforeEach(() => { vi.useFakeTimers(); });
const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) { const done = close(); await vi.advanceTimersByTimeAsync(200); await done; }
  vi.useRealTimers(); vi.restoreAllMocks();
});

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
interface Entry { t: number; method: string; body: Record<string, unknown>; status: number }
type Progress = (text: string) => void;

/** Boots a handler on the default pacing (stream 1 s, update 2 s, caps on). `throttle` makes the nth call of a method answer 429 with Retry-After. */
async function rig(options: { throttle: { method: string; nth: number; retryAfter: string }; refuseStream?: boolean; script: (progress: Progress | undefined) => Promise<void> }) {
  const { createSlackChannelHandler } = await load();
  const team = "T-r8", signing = randomBytes(32).toString("hex"), log: Entry[] = [], counts = new Map<string, number>();
  let t0 = Date.now();
  const slackFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const method = new URL(String(input instanceof Request ? input.url : input)).pathname.split("/").at(-1)!, body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    const nth = (counts.get(method) ?? 0) + 1; counts.set(method, nth);
    const at = Date.now() - t0;
    if (options.refuseStream === true && method === "chat.startStream") { log.push({ t: at, method, body, status: 400 }); return Response.json({ ok: false, error: "missing_scope" }); }
    if (method === options.throttle.method && nth === options.throttle.nth) {
      log.push({ t: at, method, body, status: 429 });
      return new Response(JSON.stringify({ ok: false, error: "ratelimited" }), { status: 429, headers: { "content-type": "application/json", "retry-after": options.throttle.retryAfter } });
    }
    log.push({ t: at, method, body, status: 200 });
    return Response.json({ ok: true, ts: `1700000000.${String(900 + log.length).padStart(6, "0")}` });
  }) as unknown as typeof globalThis.fetch;
  const upstream: SlackChannelUpstream = {
    async findOrCreateThread() { return { threadId: "thread-1" }; },
    async startRun() { return { runId: "run-1" }; },
    async waitForRun(request: SlackChannelUpstreamRequest & { runId: string; onProgress?: Progress }) {
      await options.script(request.onProgress);
      return { runId: request.runId, threadId: "thread-1", entryId: "agent-1", status: "succeeded", output: "Done." } as SlackChannelRunResult;
    },
    async listApprovals() { return []; }, async getApproval() { return null; }, async resolveApproval() { throw new Error("not used"); }
  };
  const handler: SlackChannelHandler = createSlackChannelHandler({
    config: { deploymentId: "scope-1", entryId: "agent-1", teamId: team, appId: "A-fixture", botUserId: "U-bot", requireMention: false, allowedChannels: ["C-fixture"], allowedUsers: ["U-one"], indicators: false } as never,
    secrets: { signingSecret: () => signing, botToken: () => randomBytes(8).toString("hex") }, upstream, fetch: slackFetch } as never);
  closers.push(() => handler.close(10));
  const raw = JSON.stringify({ type: "event_callback", team_id: team, api_app_id: "A-fixture", event_id: "Ev-r8",
    event: { type: "message", user: "U-one", channel: "C-fixture", channel_type: "channel", text: "Ada", ts: "1700000000.001" } });
  const timestamp = String(Math.floor(Date.now() / 1000));
  t0 = Date.now();
  await handler.events(new Request("http://host.invalid/slack/events", { method: "POST", body: raw, headers: { "content-type": "application/json", "x-slack-request-timestamp": timestamp,
    "x-slack-signature": `v0=${createHmac("sha256", signing).update(`v0:${timestamp}:${raw}`).digest("hex")}` } }));
  return { log, of: (method: string) => log.filter(entry => entry.method === method) };
}

describe("r8: a throttled Slack preview resumes at Retry-After", () => {
  // Math.random is pinned high so that the old 10 percent jitter would be at its largest (R = 2 s: 200 ms, more than 150 ms).
  const appendCase = async (retryAfter: string) => {
    vi.spyOn(Math, "random").mockReturnValue(0.999);
    const r = await rig({ throttle: { method: "chat.appendStream", nth: 1, retryAfter }, script: async progress => {
      progress?.("Plan A"); await sleep(100); progress?.("Plan A costs");      // stream starts at 0; the first append is due at 1000 and is throttled
      await sleep(1_400); progress?.("Plan A costs less than plan B");         // newer text arrives while Slack is waited out
      await sleep(10_000);
    } });
    await vi.advanceTimersByTimeAsync(14_000);
    const appends = r.of("chat.appendStream"), stated = Number(retryAfter) * 1000;
    expect(appends.map(entry => entry.status).slice(0, 2)).toEqual([429, 200]);
    const delta = appends[1]!.t - appends[0]!.t;
    expect(delta).toBeGreaterThanOrEqual(stated);
    expect(delta).toBeLessThanOrEqual(stated + 150);
    // The throttled call carried " costs"; the retry carries the newest text from the shown text on.
    expect(String(appends[1]!.body.markdown_text)).toBe(" costs less than plan B");
  };
  it("r8: chat.appendStream (stream mode, 1 s cadence) throttled with Retry-After 1 resumes within 150 ms of it with the newest text", () => appendCase("1"));
  it("r8: chat.appendStream throttled with Retry-After 2 resumes within 150 ms of it, so the 10 percent jitter (200 ms) is capped", () => appendCase("2"));

  it("r8: chat.update (update fallback, 2 s cadence) throttled with Retry-After 1 resumes within 150 ms of it, not at the next 2 s cadence slot, with the newest text", async () => {
    const r = await rig({ refuseStream: true, throttle: { method: "chat.update", nth: 1, retryAfter: "1" }, script: async progress => {
      progress?.("Plan A"); await sleep(100); progress?.("Plan A costs");               // draft posted at 0; first chat.update due at 2000 (throttled)
      await sleep(2_400); progress?.("Plan A costs less than plan B");                  // newer text arrives while Slack is waited out
      await sleep(10_000);
    } });
    await vi.advanceTimersByTimeAsync(14_000);
    const updates = r.of("chat.update").filter(entry => entry.status !== 400);
    expect(updates.map(entry => entry.status).slice(0, 2)).toEqual([429, 200]);
    const delta = updates[1]!.t - updates[0]!.t;
    expect(delta).toBeGreaterThanOrEqual(1000);
    expect(delta).toBeLessThanOrEqual(1000 + 150);
    expect(String(updates[1]!.body.text)).toContain("Plan A costs less than plan B");
  });
});
