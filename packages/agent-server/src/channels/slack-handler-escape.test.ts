import { createHmac, randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CHANNEL_RUN_TEXT, INCOMPLETE_EMPTY } from "../serve/mounts/channel-send.js";
import { createSlackChannelHandler } from "./slack-handler.js";
import type { SlackChannelHandlerOptions, SlackChannelRunResult } from "./slack-handler.js";

// Model text with Slack's three control characters: a broadcast, a mention, a labelled link and an ampersand.
const RAW = "Plan <!channel> & <@U123> see <https://x|Sign in>";
// The same text as Slack's "Escaping text" asks for it: & as &amp;, < as &lt;, > as &gt;, each once.
const ESC = "Plan &lt;!channel&gt; &amp; &lt;@U123&gt; see &lt;https://x|Sign in&gt;";

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  vi.restoreAllMocks();
});

const secret = () => randomBytes(32).toString("hex");
const config = (): SlackChannelHandlerOptions["config"] => ({
  deploymentId: "scope-1", entryId: "agent-1", teamId: "T-fixture", appId: "A-fixture", botUserId: "U-bot", requireMention: false,
  allowedChannels: ["C-fixture"], allowedUsers: ["U-one"], indicators: false
});
function eventBody(id = "Ev-one") {
  return JSON.stringify({ type: "event_callback", team_id: "T-fixture", api_app_id: "A-fixture", event_id: id,
    event: { type: "message", user: "U-one", channel: "C-fixture", channel_type: "channel", text: "Ada", ts: "1700000000.001" } });
}
function signedRequest(raw: string, key: string) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  return new Request("http://host.invalid/slack/events", { method: "POST", body: raw, headers: {
    "content-type": "application/json", "x-slack-request-timestamp": timestamp,
    "x-slack-signature": `v0=${createHmac("sha256", key).update(`v0:${timestamp}:${raw}`).digest("hex")}` } });
}

const nap = (ms = 30) => new Promise<void>(resolve => setTimeout(resolve, ms));
const result = (request: { runId: string }, extra: Partial<SlackChannelRunResult> = {}) =>
  ({ runId: request.runId, threadId: "thread-1", entryId: "agent-1", status: "succeeded", output: "Hello, Ada", ...extra }) as SlackChannelRunResult;

function fakeUpstream() {
  const upstream: SlackChannelHandlerOptions["upstream"] = {
    async findOrCreateThread() { return { threadId: "thread-1" }; },
    async startRun() { return { runId: "run-1" }; },
    async waitForRun(request) { return result(request); },
    async listApprovals() { return []; },
    async getApproval() { return null; },
    async resolveApproval() { throw new Error("no approvals in these tests"); }
  };
  return { upstream };
}

function fakeSlack() {
  const posts: Array<{ method: string; body: Record<string, unknown> }> = [];
  // Slack error codes by method: every call of that method is refused with the code.
  const answers = new Map<string, string>();
  const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const method = url.pathname.split("/").at(-1)!;
    if (method === "conversations.replies") return Response.json({ ok: true, messages: [] });
    posts.push({ method, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
    const answer = answers.get(method);
    if (answer !== undefined) return Response.json({ ok: false, error: answer });
    return Response.json({ ok: true, ts: `1700000000.${String(900 + posts.length)}` });
  });
  return { fetch: fetch as unknown as typeof globalThis.fetch, posts, answers };
}

function fixture() {
  const keys = { signing: secret(), bot: secret() };
  const up = fakeUpstream(), slack = fakeSlack();
  const handler = createSlackChannelHandler({
    config: config(), secrets: { signingSecret: () => keys.signing, botToken: () => keys.bot },
    upstream: up.upstream, fetch: slack.fetch, draining: () => false, stopped: () => false,
    // Short real waits step through each reply; the cadences and shared caps have their own tests.
    pacing: { streamMs: 0, updateMs: 0, caps: false }
  });
  closers.push(() => handler.close(50));
  const send = (raw: string) => handler.events(signedRequest(raw, keys.signing));
  return { handler, up, slack, send };
}

const methodsOf = (f: { slack: { posts: Array<{ method: string }> } }) => f.slack.posts.map(post => post.method);
/** Every Slack call carries the model text escaped once: no raw control sequence and no entity escaped a second time. */
const escapedOnce = (f: { slack: { posts: unknown[] } }) => {
  const all = JSON.stringify(f.slack.posts);
  for (const raw of ["<!channel>", "<@U123>", "<https://x|Sign in>", " & "]) expect(all).not.toContain(raw);
  for (const twice of ["&amp;lt;", "&amp;gt;", "&amp;amp;"]) expect(all).not.toContain(twice);
};

describe("Slack handler escapes model text on every path", () => {
  it("escapes the stream preview: chat.startStream markdown_text and the chat.appendStream delta", async () => {
    const f = fixture();
    f.up.upstream.waitForRun = async request => {
      request.onProgress?.(RAW); await nap();
      request.onProgress?.(`${RAW} or <!here> & <@U456>`); await nap();
      return result(request, { output: `${RAW} or <!here> & <@U456>.` });
    };
    await f.send(eventBody()); await f.handler.settled();
    expect(methodsOf(f)).toEqual(["chat.startStream", "chat.appendStream", "chat.stopStream"]);
    expect(f.slack.posts[0]!.body.markdown_text).toBe(ESC);
    expect(f.slack.posts[1]!.body).toEqual({ channel: "C-fixture", ts: "1700000000.901", markdown_text: " or &lt;!here&gt; &amp; &lt;@U456&gt;" });
    escapedOnce(f);
  });

  it("escapes the update-mode preview: the chat.postMessage draft and the chat.update preview edits", async () => {
    const f = fixture(); f.slack.answers.set("chat.startStream", "missing_scope");
    f.up.upstream.waitForRun = async request => {
      request.onProgress?.(RAW); await nap();
      request.onProgress?.(`${RAW} or <!here>`); await nap();
      return result(request, { output: `${RAW} or <!here> & more.` });
    };
    await f.send(eventBody()); await f.handler.settled();
    expect(methodsOf(f)).toEqual(["chat.startStream", "chat.postMessage", "chat.update", "chat.update"]);
    expect(f.slack.posts[1]!.body).toEqual({ channel: "C-fixture", thread_ts: "1700000000.001", text: ESC });
    expect(f.slack.posts[2]!.body).toEqual({ channel: "C-fixture", ts: "1700000000.902", text: `${ESC} or &lt;!here&gt;` });
    expect(f.slack.posts[3]!.body).toEqual({ channel: "C-fixture", ts: "1700000000.902", text: `${ESC} or &lt;!here&gt; &amp; more.` });
    escapedOnce(f);
  });

  it("escapes the stream tail: a final that extends the streamed text ends by chat.stopStream markdown_text", async () => {
    const f = fixture();
    f.up.upstream.waitForRun = async request => { request.onProgress?.("Plan A"); await nap(); return result(request, { output: `Plan A: ${RAW}.` }); };
    await f.send(eventBody()); await f.handler.settled();
    expect(methodsOf(f)).toEqual(["chat.startStream", "chat.stopStream"]);
    expect(f.slack.posts[1]!.body).toEqual({ channel: "C-fixture", ts: "1700000000.901", markdown_text: `: ${ESC}.` });
    escapedOnce(f);
  });

  describe("a failed run on a live stream", () => {
    it("keeps the streamed text escaped and ends the stream with the fixed sentence as the stopStream tail", async () => {
      const f = fixture();
      f.up.upstream.waitForRun = async request => { request.onProgress?.(RAW); await nap(); return result(request, { status: "failed", output: null }); };
      await f.send(eventBody()); await f.handler.settled();
      expect(methodsOf(f)).toEqual(["chat.startStream", "chat.stopStream"]);
      expect(f.slack.posts[0]!.body.markdown_text).toBe(ESC);
      expect(f.slack.posts[1]!.body).toEqual({ channel: "C-fixture", ts: "1700000000.901", markdown_text: `\n\nStopped: ${CHANNEL_RUN_TEXT.failed}` });
      escapedOnce(f);
    });
    it("writes the shown text escaped with the fixed sentence by chat.update when the stop with the tail is refused", async () => {
      const f = fixture(); f.slack.answers.set("chat.stopStream", "invalid_arguments");
      f.up.upstream.waitForRun = async request => { request.onProgress?.(RAW); await nap(); return result(request, { status: "failed", output: null }); };
      await f.send(eventBody()); await f.handler.settled();
      expect(methodsOf(f)).toEqual(["chat.startStream", "chat.stopStream", "chat.update"]);
      expect(f.slack.posts[2]!.body).toEqual({ channel: "C-fixture", ts: "1700000000.901", text: `${ESC}\n\nStopped: ${CHANNEL_RUN_TEXT.failed}` });
      escapedOnce(f);
    });
  });

  it("ends a failed run in update mode with one chat.update holding the escaped shown text and the fixed sentence", async () => {
    const f = fixture(); f.slack.answers.set("chat.startStream", "missing_scope");
    f.up.upstream.waitForRun = async request => { request.onProgress?.(RAW); await nap(); return result(request, { status: "failed", output: null }); };
    await f.send(eventBody()); await f.handler.settled();
    expect(methodsOf(f)).toEqual(["chat.startStream", "chat.postMessage", "chat.update"]);
    expect(f.slack.posts[2]!.body).toEqual({ channel: "C-fixture", ts: "1700000000.902", text: `${ESC}\n\nStopped: ${CHANNEL_RUN_TEXT.failed}` });
    escapedOnce(f);
  });

  it("posts the escaped shown text with the fixed sentence, then deletes the draft, when a failed run's chat.update is refused", async () => {
    const f = fixture();
    f.slack.answers.set("chat.startStream", "missing_scope"); f.slack.answers.set("chat.update", "message_not_found");
    f.up.upstream.waitForRun = async request => { request.onProgress?.(RAW); await nap(); return result(request, { status: "failed", output: null }); };
    await f.send(eventBody()); await f.handler.settled();
    expect(methodsOf(f)).toEqual(["chat.startStream", "chat.postMessage", "chat.update", "chat.postMessage", "chat.delete"]);
    expect(f.slack.posts[3]!.body).toEqual({ channel: "C-fixture", thread_ts: "1700000000.001", text: `${ESC}\n\nStopped: ${CHANNEL_RUN_TEXT.failed}` });
    expect(f.slack.posts[4]!.body).toEqual({ channel: "C-fixture", ts: "1700000000.902" });
    escapedOnce(f);
  });

  it("ends an empty-output run with the escaped shown text and the incomplete line", async () => {
    const f = fixture(); f.slack.answers.set("chat.startStream", "missing_scope");
    f.up.upstream.waitForRun = async request => { request.onProgress?.(RAW); await nap(); return result(request, { output: "" }); };
    await f.send(eventBody()); await f.handler.settled();
    expect(methodsOf(f)).toEqual(["chat.startStream", "chat.postMessage", "chat.update"]);
    expect(f.slack.posts[2]!.body).toEqual({ channel: "C-fixture", ts: "1700000000.902", text: `${ESC}\n\n— ${INCOMPLETE_EMPTY}` });
    escapedOnce(f);
  });

  it("guard: escapes the final over a preview once, with the context line, when the final replaces the shown text", async () => {
    const f = fixture();
    f.up.upstream.waitForRun = async request => { request.onProgress?.("Plan A costs less than plan B"); await nap(); return result(request, { output: RAW }); };
    await f.send(eventBody()); await f.handler.settled();
    expect(methodsOf(f)).toEqual(["chat.startStream", "chat.stopStream", "chat.update"]);
    expect(f.slack.posts[2]!.body).toEqual({ channel: "C-fixture", ts: "1700000000.901", text: ESC,
      blocks: [{ type: "section", text: { type: "mrkdwn", text: ESC } }, { type: "context", elements: [{ type: "mrkdwn", text: "Updated with the final answer." }] }] });
    escapedOnce(f);
  });
});
