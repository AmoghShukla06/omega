import { createHmac, randomBytes } from "node:crypto";
import { maskKnownCredentialValues } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChannelInbox } from "../serve/mounts/channel-inbox.js";
import type {
  SlackChannelActor, SlackChannelApproval, SlackChannelHandlerOptions, SlackChannelRunResult, SlackChannelUpstream
} from "./slack-handler.js";

// Dynamic import keeps the tests-only RED commit at named failures, not a collection failure.
const modulePath = "./slack-handler.js";
const load = () => import(modulePath) as Promise<typeof import("./slack-handler.js")>;

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  vi.restoreAllMocks();
});

const secret = () => randomBytes(32).toString("hex");
const config = (extra: Partial<SlackChannelHandlerOptions["config"]> = {}): SlackChannelHandlerOptions["config"] => ({
  deploymentId: "scope-1", entryId: "agent-1", teamId: "T-fixture", appId: "A-fixture", botUserId: "U-bot", requireMention: false,
  allowedChannels: ["C-fixture"], allowedUsers: ["U-one", "U-two"],
  // Working indicators have their own tests at the end; every other test keeps the Slack traffic to the replies.
  indicators: false, ...extra
});
function eventBody(id = "Ev-one", extra: Record<string, unknown> = {}, envelope: Record<string, unknown> = {}) {
  return JSON.stringify({ type: "event_callback", team_id: "T-fixture", api_app_id: "A-fixture", event_id: id,
    event: { type: "message", user: "U-one", channel: "C-fixture", channel_type: "channel", text: "Ada", ts: "1700000000.001", ...extra },
    ...envelope });
}
function signedRequest(raw: string, key: string, path = "/slack/events", contentType = "application/json") {
  const timestamp = String(Math.floor(Date.now() / 1000));
  return new Request(`http://host.invalid${path}`, { method: "POST", body: raw, headers: {
    "content-type": contentType, "x-slack-request-timestamp": timestamp,
    "x-slack-signature": `v0=${createHmac("sha256", key).update(`v0:${timestamp}:${raw}`).digest("hex")}` } });
}

const nap = (ms = 30) => new Promise<void>(resolve => setTimeout(resolve, ms));
type Call = { method: string; request: Record<string, unknown> & { actor: SlackChannelActor; signal: AbortSignal } };
function fakeUpstream() {
  const calls: Call[] = [];
  const threads = new Map<string, string>(), runs = new Map<string, string>();
  const approvals: SlackChannelApproval[] = [];
  const state = {
    results: [] as Array<Partial<SlackChannelRunResult>>, output: "Hello, Ada" as unknown,
    failWith: undefined as Error | undefined, holdWait: false,
    resolveOverride: {} as Record<string, unknown>, getMode: "normal" as "normal" | "foreign" | "null" | "throw",
    holdFind: undefined as Promise<void> | undefined, holdGet: undefined as Promise<void> | undefined
  };
  const record = (method: string, request: unknown) => {
    calls.push({ method, request: request as Call["request"] });
    if (state.failWith) throw state.failWith;
  };
  const upstream: SlackChannelUpstream = {
    async findOrCreateThread(request) {
      record("findOrCreateThread", request);
      if (state.holdFind) await state.holdFind;
      let threadId = threads.get(request.channelKey);
      if (threadId === undefined) { threadId = `thread-${threads.size + 1}`; threads.set(request.channelKey, threadId); }
      return { threadId };
    },
    async startRun(request) {
      record("startRun", request);
      let runId = runs.get(request.idempotencyKey);
      if (runId === undefined) { runId = `run-${runs.size + 1}`; runs.set(request.idempotencyKey, runId); }
      return { runId };
    },
    async waitForRun(request) {
      record("waitForRun", request);
      if (state.holdWait) {
        await new Promise<never>((_resolve, reject) => request.signal.addEventListener("abort", () => reject(request.signal.reason), { once: true }));
      }
      const threadId = [...threads.values()].at(-1)!;
      const next = state.results.shift() ?? {};
      return { runId: request.runId, threadId, entryId: "agent-1", status: "succeeded", output: state.output, ...next } as SlackChannelRunResult;
    },
    async listApprovals(request) {
      record("listApprovals", request);
      return approvals.filter(item => item.runId === request.runId && item.status === request.status);
    },
    async getApproval(request) {
      record("getApproval", request);
      if (state.holdGet) await state.holdGet;
      if (state.getMode === "throw") throw new Error("upstream unavailable");
      if (state.getMode === "null") return null;
      const item = approvals.find(entry => entry.id === request.approvalId) ?? null;
      return item && state.getMode === "foreign" ? { ...item, entryId: "agent-2" } : item;
    },
    async resolveApproval(request) {
      record("resolveApproval", request);
      const item = approvals.find(entry => entry.id === request.approvalId)!;
      const index = approvals.indexOf(item); approvals[index] = { ...item, status: "resolved" };
      return { runId: item.runId, threadId: item.threadId, entryId: item.entryId, approvalId: item.id, status: "resolved", ...state.resolveOverride } as Awaited<ReturnType<SlackChannelUpstream["resolveApproval"]>>;
    }
  };
  return { upstream, calls, approvals, state, threads };
}

function fakeSlack() {
  const posts: Array<{ method: string; authorization: string | null; body: Record<string, unknown>; at: number }> = [];
  // Retry-After values (seconds) a method answers with `ratelimited` (HTTP 429), one per call, in order.
  const limits = new Map<string, string[]>();
  const failing = new Set<string>();
  // Slack error codes by method, and methods whose answer is held until released.
  const answers = new Map<string, string>(), once = new Map<string, string[]>(), holds = new Map<string, Promise<void>>();
  // Thread history reads (form-encoded, as Slack's read methods take them) are kept apart from the posts.
  const replies: Array<{ authorization: string | null; contentType: string | null; body: Record<string, string> }> = [];
  const history = { answer: { ok: true, messages: [] } as unknown, fail: false, hold: undefined as Promise<void> | undefined };
  const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (url.pathname.split("/").at(-1) === "conversations.replies") {
      const headers = new Headers(init?.headers);
      replies.push({ authorization: headers.get("authorization"), contentType: headers.get("content-type"),
        body: Object.fromEntries(new URLSearchParams(String(init?.body ?? ""))) });
      if (history.hold) await history.hold;
      if (history.fail) throw new TypeError("fetch failed");
      return Response.json(history.answer);
    }
    posts.push({ method: url.pathname.split("/").at(-1)!, authorization: new Headers(init?.headers).get("authorization"),
      body: JSON.parse(String(init?.body)) as Record<string, unknown>, at: Date.now() });
    const held = holds.get(posts.at(-1)!.method);
    if (held) await Promise.race([held, new Promise<never>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true }))]);
    const limit = limits.get(posts.at(-1)!.method)?.shift();
    if (limit !== undefined) return new Response(JSON.stringify({ ok: false, error: "ratelimited" }), { status: 429, headers: { "content-type": "application/json", "retry-after": limit } });
    const refusal = once.get(posts.at(-1)!.method)?.shift();
    if (refusal !== undefined) return Response.json({ ok: false, error: refusal });
    const answer = answers.get(posts.at(-1)!.method);
    if (answer !== undefined) return Response.json({ ok: false, error: answer });
    if (failing.has(posts.at(-1)!.method)) return Response.json({ ok: false, error: "missing_scope" });
    return Response.json({ ok: true, ts: `1700000000.${String(900 + posts.length)}` });
  });
  return { fetch: fetch as unknown as typeof globalThis.fetch, posts, failing, answers, once, limits, holds, replies, history };
}

async function fixture(extra: Partial<SlackChannelHandlerOptions> & { configExtra?: Partial<SlackChannelHandlerOptions["config"]> } = {}) {
  const { createSlackChannelHandler } = await load();
  const keys = { signing: secret(), bot: secret() };
  const up = fakeUpstream(), slack = fakeSlack();
  const draining = { value: false }, stopped = { value: false };
  const { configExtra, ...rest } = extra;
  const handler = createSlackChannelHandler({
    config: config(configExtra), secrets: { signingSecret: () => keys.signing, botToken: () => keys.bot },
    upstream: up.upstream, fetch: slack.fetch, draining: () => draining.value, stopped: () => stopped.value,
    // These tests step through replies with short real waits: the design's 1 s and 2 s cadences and shared caps have their own tests.
    pacing: { streamMs: 0, updateMs: 0, caps: false }, ...rest
  });
  closers.push(() => handler.close(50));
  const send = (raw: string, key = keys.signing) => handler.events(signedRequest(raw, key));
  return { handler, keys, up, slack, draining, stopped, send };
}


const UPDATED_LINE = "Updated with the final answer.";
const result = (request: { runId: string }, extra: Partial<SlackChannelRunResult> = {}) =>
  ({ runId: request.runId, threadId: "thread-1", entryId: "agent-1", status: "succeeded", output: "Hello, Ada", ...extra }) as SlackChannelRunResult;
const inPlace = (final: string, ts = "1700000000.901") => ({ channel: "C-fixture", ts, text: final,
  blocks: [{ type: "section", text: { type: "mrkdwn", text: final } }, { type: "context", elements: [{ type: "mrkdwn", text: UPDATED_LINE }] }] });
const methodsOf = (f: { slack: { posts: Array<{ method: string }> } }) => f.slack.posts.map(post => post.method);

describe("Slack handler streamed replies", () => {
  it("passes onProgress to waitForRun and streams what the upstream reports", async () => {
    const f = await fixture();
    const wait = f.up.upstream.waitForRun.bind(f.up.upstream);
    let offered = false;
    f.up.upstream.waitForRun = async request => {
      offered = typeof request.onProgress === "function";
      request.onProgress?.("Plan A"); await nap();
      request.onProgress?.("Plan A costs less"); await nap();
      return wait(request);
    };
    expect((await f.send(eventBody())).status).toBe(200); await f.handler.settled();
    expect(offered).toBe(true);
    expect(f.slack.posts.map(post => post.method)).toEqual(["chat.startStream", "chat.appendStream", "chat.stopStream", "chat.update"]);
    expect(f.slack.posts[0]!.body).toEqual({ channel: "C-fixture", thread_ts: "1700000000.001", recipient_user_id: "U-one", recipient_team_id: "T-fixture", markdown_text: "Plan A" });
    expect(f.slack.posts[1]!.body).toEqual({ channel: "C-fixture", ts: "1700000000.901", markdown_text: " costs less" });
    // The final is not an extension of the streamed text: the streamed message is replaced in place by one chat.update.
    expect(f.slack.posts[3]!.body).toEqual(inPlace("Hello, Ada"));
  });
  it("keeps a missing_scope answer of a stream call from switching the indicators off", async () => {
    const f = await fixture({ configExtra: { indicators: true } }); f.slack.answers.set("chat.startStream", "missing_scope");
    f.up.upstream.waitForRun = async request => { request.onProgress?.("Plan A"); await nap(); return { runId: request.runId, threadId: "thread-1", entryId: "agent-1", status: "succeeded", output: "Hello, Ada" }; };
    await f.send(eventBody()); await f.handler.settled();
    expect(f.slack.posts.map(post => post.method)).toEqual(["reactions.add", "chat.startStream", "chat.postMessage", "chat.update", "reactions.remove"]);
  });
  it("sends only the final reply when the upstream reports no progress or streaming is off", async () => {
    for (const streaming of [undefined, false]) {
      const f = await fixture(streaming === undefined ? {} : { configExtra: { streaming } });
      if (streaming === false) { const wait = f.up.upstream.waitForRun.bind(f.up.upstream); f.up.upstream.waitForRun = async request => { request.onProgress?.("Plan A"); await nap(); return wait(request); }; }
      await f.send(eventBody()); await f.handler.settled();
      expect(f.slack.posts.map(post => post.method)).toEqual(["chat.postMessage"]);
    }
  });

  it("replaces the streamed message in place with the final and a context line when the final differs", async () => {
    const f = await fixture();
    f.up.upstream.waitForRun = async request => { request.onProgress?.("Plan A costs less than plan B"); await nap(); return result(request, { output: "Plan C is the cheapest." }); };
    await f.send(eventBody()); await f.handler.settled();
    expect(methodsOf(f)).toEqual(["chat.startStream", "chat.stopStream", "chat.update"]);
    expect(f.slack.posts[2]!.body).toEqual(inPlace("Plan C is the cheapest."));
  });
  it("replaces a draft posted by chat.postMessage the same way: one update, no second message", async () => {
    const f = await fixture(); f.slack.answers.set("chat.startStream", "missing_scope");
    f.up.upstream.waitForRun = async request => { request.onProgress?.("Plan A costs less than plan B"); await nap(); return result(request, { output: "Plan C is the cheapest." }); };
    await f.send(eventBody()); await f.handler.settled();
    expect(methodsOf(f)).toEqual(["chat.startStream", "chat.postMessage", "chat.update"]);
    expect(f.slack.posts[2]!.body).toEqual(inPlace("Plan C is the cheapest.", "1700000000.902"));
  });
  it("carries the context line as the last text line when the final is too long for a section block", async () => {
    const f = await fixture(); const long = "Plan C ".repeat(500);
    f.up.upstream.waitForRun = async request => { request.onProgress?.("Plan A costs less than plan B"); await nap(); return result(request, { output: long }); };
    await f.send(eventBody()); await f.handler.settled();
    expect(methodsOf(f)).toEqual(["chat.startStream", "chat.stopStream", "chat.update"]);
    expect(f.slack.posts[2]!.body).toEqual({ channel: "C-fixture", ts: "1700000000.901", text: `${long}\n\n${UPDATED_LINE}` });
  });
  it("posts the final and deletes the draft when the in-place update is refused", async () => {
    const f = await fixture(); f.slack.answers.set("chat.update", "message_not_found");
    f.up.upstream.waitForRun = async request => { request.onProgress?.("Plan A costs less than plan B"); await nap(); return result(request, { output: "Plan C is the cheapest." }); };
    await f.send(eventBody()); await f.handler.settled();
    expect(methodsOf(f)).toEqual(["chat.startStream", "chat.stopStream", "chat.update", "chat.postMessage", "chat.delete"]);
    expect(f.slack.posts[3]!.body).toMatchObject({ text: "Plan C is the cheapest." });
    expect(f.slack.posts[4]!.body).toEqual({ channel: "C-fixture", ts: "1700000000.901" });
  });
  it("adds no updated line and no new message when the final extends the streamed text", async () => {
    const f = await fixture();
    f.up.upstream.waitForRun = async request => { request.onProgress?.("Plan A"); await nap(); return result(request, { output: "Plan A costs less." }); };
    await f.send(eventBody()); await f.handler.settled();
    expect(methodsOf(f)).toEqual(["chat.startStream", "chat.stopStream"]);
    expect(f.slack.posts[1]!.body.markdown_text).toBe(" costs less.");
    expect(JSON.stringify(f.slack.posts)).not.toContain(UPDATED_LINE);
  });

  describe("a rate-limited preview", () => {
    it("waits the stated time and resumes with the newest text", async () => {
      const f = await fixture(); f.slack.limits.set("chat.appendStream", ["0.3"]);
      f.up.upstream.waitForRun = async request => {
        request.onProgress?.("Plan A"); await nap();
        request.onProgress?.("Plan A costs"); await nap();
        request.onProgress?.("Plan A costs less than plan B"); await nap(700);
        return result(request, { output: "Plan A costs less than plan B." });
      };
      await f.send(eventBody()); await f.handler.settled();
      const appends = f.slack.posts.filter(post => post.method === "chat.appendStream");
      expect(appends.map(post => post.body.markdown_text)).toEqual([" costs", " costs less than plan B"]);
      expect(appends[1]!.at - appends[0]!.at).toBeGreaterThanOrEqual(280);
      expect(methodsOf(f)).toEqual(["chat.startStream", "chat.appendStream", "chat.appendStream", "chat.stopStream"]);
    });
    it("sends the same text again after the wait when nothing newer arrived", async () => {
      const f = await fixture(); f.slack.limits.set("chat.appendStream", ["0.2"]);
      f.up.upstream.waitForRun = async request => {
        request.onProgress?.("Plan A"); await nap();
        request.onProgress?.("Plan A costs"); await nap(600);
        return result(request, { output: "Plan A costs less." });
      };
      await f.send(eventBody()); await f.handler.settled();
      expect(f.slack.posts.filter(post => post.method === "chat.appendStream").map(post => post.body.markdown_text)).toEqual([" costs", " costs"]);
    });
    it("keeps waiting through more than three throttles (the waits of one reply total 30 s), then finishes the stream in place", async () => {
      const f = await fixture(); f.slack.limits.set("chat.appendStream", ["0.05", "0.05", "0.05", "0.05"]);
      f.up.upstream.waitForRun = async request => {
        request.onProgress?.("Plan A"); await nap();
        request.onProgress?.("Plan A costs"); await nap(900);
        return result(request, { output: "Plan A costs less than plan B." });
      };
      await f.send(eventBody()); await f.handler.settled();
      expect(methodsOf(f)).toEqual(["chat.startStream", "chat.appendStream", "chat.appendStream", "chat.appendStream", "chat.appendStream",
        "chat.appendStream", "chat.stopStream"]);
      expect(f.slack.posts.at(-1)!.body.markdown_text).toBe(" less than plan B.");
    });
  });

  describe("a refused preview call", () => {
    it("keeps the draft after a refused update: no new message and no delete while working, then the final goes in by one chat.update", async () => {
      const f = await fixture(); f.slack.answers.set("chat.startStream", "missing_scope"); f.slack.once.set("chat.update", ["message_not_found"]);
      let seen: string[] = [];
      f.up.upstream.waitForRun = async request => {
        request.onProgress?.("Plan A costs"); await nap();
        request.onProgress?.("Plan A costs less"); await nap();
        request.onProgress?.("Plan A costs less than plan B"); await nap();
        seen = methodsOf(f);
        return result(request, { output: "Plan A costs less than plan B." });
      };
      await f.send(eventBody()); await f.handler.settled();
      expect(seen).toEqual(["chat.startStream", "chat.postMessage", "chat.update"]);
      expect(methodsOf(f)).toEqual(["chat.startStream", "chat.postMessage", "chat.update", "chat.update"]);
      expect(f.slack.posts[3]!.body).toEqual({ channel: "C-fixture", ts: "1700000000.902", text: "Plan A costs less than plan B." });
    });
    it("continues a stream whose append is refused on the same message by chat.update: the stream is stopped, nothing is posted or deleted", async () => {
      const f = await fixture(); f.slack.once.set("chat.appendStream", ["message_not_found"]);
      f.up.upstream.waitForRun = async request => {
        request.onProgress?.("Plan A costs "); await nap();
        request.onProgress?.("Plan A costs less than plan B "); await nap();
        request.onProgress?.("Plan A costs less than plan B because "); await nap();
        return result(request, { output: "Plan A costs less than plan B because of the fee." });
      };
      await f.send(eventBody()); await f.handler.settled();
      expect(methodsOf(f)).toEqual(["chat.startStream", "chat.appendStream", "chat.stopStream", "chat.update", "chat.update", "chat.update"]);
      expect(f.slack.posts[3]!.body).toEqual({ channel: "C-fixture", ts: "1700000000.901", text: "Plan A costs less than plan B " });
      expect(f.slack.posts[5]!.body).toEqual({ channel: "C-fixture", ts: "1700000000.901", text: "Plan A costs less than plan B because of the fee." });
    });
    it("ends the previews at the first refused update and, when updates stay refused, delivers the final as one new message and deletes the draft after it", async () => {
      const f = await fixture(); f.slack.answers.set("chat.startStream", "missing_scope"); f.slack.answers.set("chat.update", "message_not_found");
      let seen: string[] = [];
      f.up.upstream.waitForRun = async request => {
        for (const text of ["One", "One two", "One two three", "One two three four", "One two three four five", "One two three four five six"]) { request.onProgress?.(text); await nap(); }
        seen = methodsOf(f);
        return result(request, { output: "Something else entirely." });
      };
      await f.send(eventBody()); await f.handler.settled();
      expect(seen).toEqual(["chat.startStream", "chat.postMessage", "chat.update"]); // the draft, one refused update, then nothing
      expect(methodsOf(f).slice(seen.length)).toEqual(["chat.update", "chat.postMessage", "chat.delete"]);
    });
    it("keeps the assistant status cue on after a refused update and clears it once at the end, with no replacement message", async () => {
      const f = await fixture({ configExtra: { indicators: true, assistantThreads: true, allowDirectMessages: true } as never });
      f.slack.answers.set("chat.startStream", "missing_scope"); f.slack.once.set("chat.update", ["message_not_found"]);
      f.up.upstream.waitForRun = async request => {
        request.onProgress?.("Plan A costs "); await nap(); request.onProgress?.("Plan A costs less "); await nap(); await nap();
        return result(request, { output: "Plan A costs less." });
      };
      await f.send(eventBody("Ev-dm", { channel_type: "im", channel: "D-fixture", thread_ts: "1700000000.000" })); await f.handler.settled();
      const m = methodsOf(f);
      expect(m.filter(x => x === "chat.postMessage")).toHaveLength(1);
      expect(m).not.toContain("chat.delete");
      expect(f.slack.posts[0]).toMatchObject({ method: "assistant.threads.setStatus", body: { status: "is writing…" } });
      expect(f.slack.posts.at(-1)).toMatchObject({ method: "assistant.threads.setStatus", body: { status: "" } });
    });
    it("keeps a refused-append stream and a rate-limited wait apart: a rate limit never posts a new message", async () => {
      const f = await fixture(); f.slack.limits.set("chat.appendStream", ["0.05"]);
      f.up.upstream.waitForRun = async request => { request.onProgress?.("Plan A"); await nap(); request.onProgress?.("Plan A costs"); await nap(300); return result(request, { output: "Plan A costs less." }); };
      await f.send(eventBody()); await f.handler.settled();
      expect(methodsOf(f)).not.toContain("chat.postMessage");
      expect(methodsOf(f)).not.toContain("chat.delete");
    });
  });

  describe("the working cue", () => {
    const flows = [
      { name: "a native stream", extra: {}, chat: {} },
      { name: "a chat.update fallback", extra: {}, chat: {}, refuseStart: true }
    ];
    for (const flow of flows) {
      it(`shows the reaction at run start and removes it at the end in ${flow.name}`, async () => {
        const f = await fixture({ configExtra: { indicators: true } });
        if (flow.refuseStart) f.slack.answers.set("chat.startStream", "missing_scope");
        let atRun: string[] = [];
        f.up.upstream.waitForRun = async request => { atRun = methodsOf(f); request.onProgress?.("Plan A costs less "); await nap(); return result(request, { output: "Plan A costs less." }); };
        await f.send(eventBody()); await f.handler.settled();
        expect(atRun).toEqual(["reactions.add"]);
        expect(methodsOf(f).at(-1)).toBe("reactions.remove");
        expect(methodsOf(f).filter(method => method === "reactions.add")).toHaveLength(1);
      });
      it(`sets the assistant status at run start and clears it at the end in ${flow.name}`, async () => {
        const f = await fixture({ configExtra: { indicators: true, assistantThreads: true, allowDirectMessages: true } as never });
        if (flow.refuseStart) f.slack.answers.set("chat.startStream", "missing_scope");
        let atRun: string[] = [];
        f.up.upstream.waitForRun = async request => { atRun = methodsOf(f); request.onProgress?.("Plan A costs less "); await nap(); return result(request, { output: "Plan A costs less." }); };
        await f.send(eventBody("Ev-dm", { channel_type: "im", channel: "D-fixture", thread_ts: "1700000000.000" })); await f.handler.settled();
        expect(atRun).toEqual(["assistant.threads.setStatus"]);
        expect(f.slack.posts[0]!.body.status).not.toBe("");
        expect(f.slack.posts.at(-1)).toMatchObject({ method: "assistant.threads.setStatus", body: { channel_id: "D-fixture", thread_ts: "1700000000.000", status: "" } });
        expect(methodsOf(f)).not.toContain("reactions.add");
      });
    }
  });
});
