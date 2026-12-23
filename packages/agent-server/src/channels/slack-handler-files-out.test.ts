// The Slack channel sends a run's files after its text, through the handler's own Slack transport.
import { createHmac, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { formatChunks, toSlackMrkdwn } from "@omega/gateway";
import { StudioDevStore } from "@omega/studio";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChannelInbox, slackReplyPlanKey } from "../serve/mounts/channel-inbox.js";
import type { SlackChannelHandlerOptions, SlackChannelRunResult, SlackChannelUpstream } from "./slack-handler.js";

const modulePath = "./slack-handler.js";
const load = () => import(modulePath) as Promise<typeof import("./slack-handler.js")>;
const closers: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of closers.splice(0).reverse()) await close(); vi.restoreAllMocks(); });

const secret = () => randomBytes(32).toString("hex");
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...Buffer.from("chart")]);
function eventBody() {
  return JSON.stringify({ type: "event_callback", team_id: "T-fixture", api_app_id: "A-fixture", event_id: "Ev-one",
    event: { type: "message", user: "U-one", channel: "C-fixture", channel_type: "channel", text: "Chart please", ts: "1700000000.001" } });
}
function signedRequest(raw: string, key: string) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  return new Request("http://host.invalid/slack/events", { method: "POST", body: raw, headers: { "content-type": "application/json",
    "x-slack-request-timestamp": timestamp, "x-slack-signature": `v0=${createHmac("sha256", key).update(`v0:${timestamp}:${raw}`).digest("hex")}` } });
}
function upstream(output: unknown): SlackChannelUpstream {
  return {
    async findOrCreateThread() { return { threadId: "thread-1" }; },
    async startRun() { return { runId: "run-1" }; },
    async waitForRun(request) {
      return { runId: request.runId, threadId: "thread-1", entryId: "agent-1", status: "succeeded", output } as SlackChannelRunResult;
    },
    async listApprovals() { return []; },
    async getApproval() { return null; },
    async resolveApproval() { throw new Error("no approvals in this fixture"); }
  } as unknown as SlackChannelUpstream;
}

describe("Slack channel files", () => {
  it("slack: an image part and the text go as one post in the reply thread, the text as the file's comment", async () => {
    const { createSlackChannelHandler } = await load();
    const keys = { signing: secret(), bot: secret() };
    const calls: Array<{ url: string; authorization: string | null; body: string }> = [];
    const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      calls.push({ url, authorization: new Headers(init?.headers).get("authorization"),
        body: init?.body instanceof Uint8Array ? `bytes:${Buffer.from(init.body).toString("base64")}` : String(init?.body) });
      if (url.endsWith("files.getUploadURLExternal")) return Response.json({ ok: true, upload_url: "https://files.slack.com/upload/v1/ABC", file_id: "F1" });
      if (url.startsWith("https://files.slack.com/")) return new Response("OK", { status: 200 });
      return Response.json({ ok: true, ts: "1700000000.900" });
    });
    const options: SlackChannelHandlerOptions = {
      config: { deploymentId: "scope-1", entryId: "agent-1", teamId: "T-fixture", appId: "A-fixture", botUserId: "U-bot", requireMention: false,
        allowedChannels: ["C-fixture"], allowedUsers: ["U-one"], indicators: false },
      secrets: { signingSecret: () => keys.signing, botToken: () => keys.bot },
      upstream: upstream([{ type: "text", text: "Here is the chart" }, { type: "image", data: PNG.toString("base64"), mimeType: "image/png", filename: "chart.png" }]),
      fetch: fetch as unknown as typeof globalThis.fetch, draining: () => false, stopped: () => false
    };
    const handler = createSlackChannelHandler(options);
    closers.push(() => handler.close(50));
    expect((await handler.events(signedRequest(eventBody(), keys.signing))).status).toBe(200);
    await handler.settled();
    expect(calls.map(call => call.url.replace(/^https:\/\/slack\.com\/api\//, ""))).toEqual(["files.getUploadURLExternal",
      "https://files.slack.com/upload/v1/ABC", "files.completeUploadExternal"]);
    expect(Object.fromEntries(new URLSearchParams(calls[0]!.body))).toEqual({ filename: "chart.png", length: String(PNG.byteLength) });
    expect(calls[0]!.authorization).toBe(`Bearer ${keys.bot}`);
    expect(calls[1]!.authorization).toBeNull(); // the bot token does not go to the upload URL
    expect(calls[1]!.body).toBe(`bytes:${PNG.toString("base64")}`);
    expect(JSON.parse(calls[2]!.body)).toEqual({ files: [{ id: "F1", title: "chart.png" }], channel_id: "C-fixture", thread_ts: "1700000000.001", initial_comment: "Here is the chart" });
  });
});

describe("file names go through one sanitizer", () => {
  afterEach(() => { vi.unstubAllEnvs(); });
  const key = "fixtureCredentialValueABCDEFGHIJKLMNOP0123456789";
  const splitKeyName = `${key.slice(0, 20)}\u200b${key.slice(20)}.png`;
  const stripCf = (value: string) => value.replace(/[\p{Cf}]/gu, "");
  async function send(parts: unknown[], uploadUrlAnswer: Record<string, unknown> = { ok: true, upload_url: "https://files.slack.com/upload/v1/ABC", file_id: "F1" }) {
    const { createSlackChannelHandler } = await load();
    const keys = { signing: secret(), bot: secret() };
    const calls: Array<{ url: string; body: string }> = [];
    const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      calls.push({ url: url.replace(/^https:\/\/slack\.com\/api\//, ""),
        body: init?.body instanceof Uint8Array ? `bytes:${Buffer.from(init.body).toString("base64")}` : String(init?.body) });
      if (url.endsWith("files.getUploadURLExternal")) return Response.json(uploadUrlAnswer);
      if (url.startsWith("https://files.slack.com/")) return new Response("OK", { status: 200 });
      return Response.json({ ok: true, ts: "1700000000.900" });
    });
    const handler = createSlackChannelHandler({
      config: { deploymentId: "scope-1", entryId: "agent-1", teamId: "T-fixture", appId: "A-fixture", botUserId: "U-bot", requireMention: false,
        allowedChannels: ["C-fixture"], allowedUsers: ["U-one"], indicators: false },
      secrets: { signingSecret: () => keys.signing, botToken: () => keys.bot },
      upstream: upstream(parts), fetch: fetch as unknown as typeof globalThis.fetch, draining: () => false, stopped: () => false
    });
    closers.push(() => handler.close(50));
    expect((await handler.events(signedRequest(eventBody(), keys.signing))).status).toBe(200);
    await handler.settled();
    const uploadName = () => new URLSearchParams(calls.find(call => call.url === "files.getUploadURLExternal")!.body).get("filename")!;
    const title = () => (JSON.parse(calls.find(call => call.url === "files.completeUploadExternal")!.body) as { files: Array<{ title: string }> }).files[0]!.title;
    const posted = () => calls.filter(call => call.url === "chat.postMessage" || call.url === "chat.update")
      .map(call => { const body = JSON.parse(call.body) as { text?: string; blocks?: unknown }; return `${body.text ?? ""}\n${JSON.stringify(body.blocks ?? "")}`; }).join("\n");
    return { calls, uploadName, title, posted };
  }

  it("slack: a right-to-left override in a file name is dropped from the upload name and title", async () => {
    const run = await send([{ type: "text", text: "Here is the file" }, { type: "image", data: PNG.toString("base64"), mimeType: "image/png", filename: "invoice\u202efdp.exe" }]);
    expect(run.uploadName()).not.toContain("\u202e");
    expect(run.title()).not.toContain("\u202e");
    expect(run.uploadName()).toBe("invoicefdp.exe");
    expect(run.title()).toBe("invoicefdp.exe");
  });

  it("slack: a known key split by a zero-width space is masked in the upload name and title", async () => {
    vi.stubEnv("FIXTURE_SERVICE_API_KEY", key);
    const run = await send([{ type: "text", text: "Here is the chart" }, { type: "image", data: PNG.toString("base64"), mimeType: "image/png", filename: splitKeyName }]);
    expect(stripCf(run.uploadName())).not.toContain(key);
    expect(stripCf(run.title())).not.toContain(key);
    expect(run.uploadName()).toContain("redacted");
    expect(run.title()).toContain("redacted");
  });

  it("slack: the Not attached notice for a damaged part does not show a split known key", async () => {
    vi.stubEnv("FIXTURE_SERVICE_API_KEY", key);
    const run = await send([{ type: "text", text: "Here is the chart" }, { type: "image", data: "!!!!", mimeType: "image/png", filename: splitKeyName }]);
    const text = run.posted();
    expect(text).toContain("Not attached");
    expect(stripCf(text)).not.toContain(key);
    expect(text).toContain("redacted");
  });

  it("slack: the Not attached notice for an upload permission refusal does not show a split known key", async () => {
    vi.stubEnv("FIXTURE_SERVICE_API_KEY", key);
    const run = await send([{ type: "text", text: "Here is the chart" }, { type: "image", data: PNG.toString("base64"), mimeType: "image/png", filename: splitKeyName }],
      { ok: false, error: "missing_scope" });
    const text = run.posted();
    expect(text).toContain("Not attached");
    expect(stripCf(text)).not.toContain(key);
    expect(text).toContain("redacted");
  });
});

describe("polish", () => {
  const S4_NOTICE = "Not attached: lakeside-export-archive\u200b.zip (ZIP archive, 21.0 MB). It is over this app's 20 MB limit for one file. Ask me for a smaller or split copy.";
  const zip = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(21 * 1024 * 1024 - 4, 7)]).toString("base64");
  async function run(parts: unknown[], uploadUrlAnswer: Record<string, unknown> = { ok: true, upload_url: "https://files.slack.com/upload/v1/ABC", file_id: "F1" }, preview?: string, deleteAnswer?: Response) {
    const { createSlackChannelHandler } = await load();
    const keys = { signing: secret(), bot: secret() };
    const calls: Array<{ method: string; body: string }> = [];
    let show: (() => void) | undefined;
    const shown = new Promise<void>(resolve => { show = resolve; });
    const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      calls.push({ method: url.replace(/^https:\/\/slack\.com\/api\//, ""), body: init?.body instanceof Uint8Array ? "bytes" : String(init?.body) });
      if (url.endsWith("chat.startStream")) show?.();
      if (url.endsWith("chat.delete") && deleteAnswer !== undefined) {
        const answer = deleteAnswer;
        deleteAnswer = undefined;
        return answer;
      }
      if (url.endsWith("files.getUploadURLExternal")) return Response.json(uploadUrlAnswer);
      if (url.startsWith("https://files.slack.com/")) return new Response("OK", { status: 200 });
      return Response.json({ ok: true, ts: "1700000000.900" });
    });
    const base = upstream(parts), inbox = new ChannelInbox();
    const deliver = vi.spyOn(inbox, "deliver");
    const handler = createSlackChannelHandler({
      config: { deploymentId: "scope-1", entryId: "agent-1", teamId: "T-fixture", appId: "A-fixture", botUserId: "U-bot", requireMention: false,
        allowedChannels: ["C-fixture"], allowedUsers: ["U-one"], indicators: false },
      secrets: { signingSecret: () => keys.signing, botToken: () => keys.bot },
      upstream: preview === undefined ? base : { ...base, async waitForRun(request) {
        request.onProgress?.(preview);
        await shown;
        return base.waitForRun(request);
      } }, inbox, pacing: { caps: false }, fetch: fetch as unknown as typeof globalThis.fetch, draining: () => false, stopped: () => false
    });
    closers.push(() => handler.close(50));
    expect((await handler.events(signedRequest(eventBody(), keys.signing))).status).toBe(200);
    await handler.settled();
    const texts = calls.filter(call => call.method === "chat.postMessage" || (call.method === "files.completeUploadExternal" && call.body.includes("initial_comment")))
      .map(call => { const body = JSON.parse(call.body) as { text?: string; initial_comment?: string }; return body.text ?? body.initial_comment!; });
    return { calls, methods: calls.map(call => call.method), texts, deliver };
  }

  it("polish: slack leads with one note on what arrived and the Not attached notice, and the chart goes with it (s4)", async () => {
    const r = await run([{ type: "text", text: "Here is the export and its chart." },
      { type: "file", data: zip, mimeType: "application/zip", filename: "lakeside-export-archive.zip" },
      { type: "image", data: PNG.toString("base64"), mimeType: "image/png", filename: "chart.png" }]);
    expect(r.texts).toEqual([`Attached: chart\u200b.png. ${S4_NOTICE}`]);
    expect(r.methods).toEqual(["files.getUploadURLExternal", "https://files.slack.com/upload/v1/ABC", "files.completeUploadExternal"]);
  });

  it("polish: with the notice first, a sentence that says the held-back file is attached is dropped from the text after it", async () => {
    const r = await run([{ type: "text", text: "I have attached lakeside-export-archive.zip. It holds last night's rows." },
      { type: "file", data: zip, mimeType: "application/zip", filename: "lakeside-export-archive.zip" },
      { type: "image", data: PNG.toString("base64"), mimeType: "image/png", filename: "chart.png" }]);
    expect(r.texts).toEqual([`Attached: chart\u200b.png. ${S4_NOTICE}\n\nIt holds last night's rows.`]);
  });

  it.each(["I attached chart.png.", "Here is the chart."])("slack: an upload refusal drops the claim %s from the one-post answer", async claim => {
    const r = await run([{ type: "text", text: `${claim} The export has 4,210 rows.` },
      { type: "image", data: PNG.toString("base64"), mimeType: "image/png", filename: "chart.png" }],
      { ok: false, error: "missing_scope" });
    expect(r.texts).toEqual(["Not attached: chart\u200b.png (PNG image). This Slack app is not allowed to upload files. Ask an admin to allow file uploads, or ask me to put the content here as text.\n\nThe export has 4,210 rows."]);
    expect(r.methods).toEqual(["files.getUploadURLExternal", "chat.postMessage"]);
  });

  it("slack: an upload permission refusal does not list the refused image as attached", async () => {
    const r = await run([{ type: "text", text: "The export has 4,210 rows." },
      { type: "file", data: zip, mimeType: "application/zip", filename: "lakeside-export-archive.zip" },
      { type: "image", data: PNG.toString("base64"), mimeType: "image/png", filename: "chart.png" }],
      { ok: false, error: "missing_scope" });
    expect(r.texts).toHaveLength(1);
    const reply = r.texts[0]!.replace(/\u200b/g, "");
    expect(reply).toMatch(/Not attached:[^\n]*chart\.png/);
    expect(reply).toContain("lakeside-export-archive.zip");
    expect(reply).toContain("The export has 4,210 rows.");
    expect(reply).not.toMatch(/(?:^|[.!?]\s+|\n)Attached:[^\n]*chart\.png/);
  });

  it("slack: a live preview gives way to one post with the image, answer and refusal notice", async () => {
    const preview = "Checking the export.";
    const r = await run([{ type: "text", text: "The export has 4,210 rows." },
      { type: "file", data: zip, mimeType: "application/zip", filename: "lakeside-export-archive.zip" },
      { type: "image", data: PNG.toString("base64"), mimeType: "image/png", filename: "chart.png" }], undefined, preview);
    expect(r.calls.filter(call => call.method === "chat.startStream").map(call => JSON.parse(call.body).markdown_text)).toEqual([preview]);
    expect(r.calls.filter(call => call.method === "files.completeUploadExternal").map(call => JSON.parse(call.body))).toEqual([
      { files: [{ id: "F1", title: "chart.png" }], channel_id: "C-fixture", thread_ts: "1700000000.001",
        initial_comment: `Attached: chart\u200b.png. ${S4_NOTICE}\n\nThe export has 4,210 rows.` }
    ]);
    expect(r.calls.filter(call => call.method === "chat.delete").map(call => JSON.parse(call.body).ts)).toEqual(["1700000000.900"]);
    expect(r.methods.filter(method => method === "chat.postMessage")).toEqual([]);
  });

  it.each([
    { reason: "a transient server error", response: new Response(null, { status: 503 }), attempts: 2 },
    { reason: "a definitive refusal", response: Response.json({ ok: false, error: "cant_delete_message" }), attempts: 1 }
  ])("slack: preview removal handles $reason after a file reply", async ({ response, attempts }) => {
    const r = await run([{ type: "text", text: "The export has 4,210 rows." },
      { type: "image", data: PNG.toString("base64"), mimeType: "image/png", filename: "chart.png" }], undefined, "Checking the export.", response);
    expect(r.methods.slice(r.methods.indexOf("files.completeUploadExternal"))).toEqual(["files.completeUploadExternal", ...Array(attempts).fill("chat.delete")]);
    expect(r.calls.filter(call => call.method === "chat.delete").map(call => JSON.parse(call.body).ts)).toEqual(Array(attempts).fill("1700000000.900"));
    expect(r.deliver).toHaveBeenCalledTimes(1);
  });
});

// Blind grade t13: s4 gets a bridge naming what is attached; a failed or cancelled run with no file parts drops the clause about files.
describe("t13-fix", () => {
  const S4_NOTICE = "Not attached: lakeside-export-archive\u200b.zip (ZIP archive, 21.0 MB). It is over this app's 20 MB limit for one file. Ask me for a smaller or split copy.";
  const zip = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(21 * 1024 * 1024 - 4, 7)]).toString("base64");
  async function run(output: unknown, status = "succeeded", failure?: unknown) {
    const { createSlackChannelHandler } = await load();
    const keys = { signing: secret(), bot: secret() };
    const calls: Array<{ method: string; body: string }> = [];
    const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      calls.push({ method: url.replace(/^https:\/\/slack\.com\/api\//, ""), body: init?.body instanceof Uint8Array ? "bytes" : String(init?.body) });
      if (url.endsWith("files.getUploadURLExternal")) return Response.json({ ok: true, upload_url: "https://files.slack.com/upload/v1/ABC", file_id: "F1" });
      if (url.startsWith("https://files.slack.com/")) return new Response("OK", { status: 200 });
      return Response.json({ ok: true, ts: "1700000000.900" });
    });
    const base = upstream(output);
    const handler = createSlackChannelHandler({
      config: { deploymentId: "scope-1", entryId: "agent-1", teamId: "T-fixture", appId: "A-fixture", botUserId: "U-bot", requireMention: false,
        allowedChannels: ["C-fixture"], allowedUsers: ["U-one"], indicators: false },
      secrets: { signingSecret: () => keys.signing, botToken: () => keys.bot },
      upstream: { ...base, async waitForRun(request: { runId: string }) {
        return { runId: request.runId, threadId: "thread-1", entryId: "agent-1", status, output, ...(failure === undefined ? {} : { failure }) } as SlackChannelRunResult;
      } } as unknown as SlackChannelUpstream,
      fetch: fetch as unknown as typeof globalThis.fetch, draining: () => false, stopped: () => false
    });
    closers.push(() => handler.close(50));
    expect((await handler.events(signedRequest(eventBody(), keys.signing))).status).toBe(200);
    await handler.settled();
    const texts = calls.filter(call => call.method === "chat.postMessage" || call.method === "chat.update" || (call.method === "files.completeUploadExternal" && call.body.includes("initial_comment")))
      .map(call => { const body = JSON.parse(call.body) as { text?: string; initial_comment?: string }; return body.text ?? body.initial_comment!; });
    return { methods: calls.map(call => call.method), texts };
  }

  describe("round 4 RED", () => {
    it("r4 s8: the failed Slack reply has no rewording advice", async () => {
      const files = [{ type: "text", text: "Partial analysis before the error." }, { type: "image", data: PNG.toString("base64"), mimeType: "image/png", filename: "half-done-chart.png" }];
      const r = await run(files, "failed", { kind: "step" });
      expect(r.texts).toEqual(["I could not finish this request because something failed partway through, so half-done-chart​.png was not sent. Send your message again the same way to retry.\n\nStudio shows the failed step and its error in run run-1."]);
    });
  });

  it("grade r1 fix c: s8 slack: a failed run names the cause class its failure records and the chart that was not sent", async () => {
    const files = [{ type: "text", text: "Partial analysis before the error." }, { type: "image", data: PNG.toString("base64"), mimeType: "image/png", filename: "half-done-chart.png" }];
    const tool = await run(files, "failed", { kind: "tool" });
    expect(tool.texts).toEqual(["I could not finish this request because one of my tools failed, so half-done-chart\u200b.png was not sent. Send your message again the same way to retry.\n\nStudio shows the failed step and its error in run run-1."]);
    const limit = await run(files, "failed", { kind: "step_limit", stepLimit: 25 });
    expect(limit.texts).toEqual(["I could not finish this request: the task needed more than the 25 steps I can take for one request, so half-done-chart\u200b.png was not sent. Ask for a smaller part of the task, or send your message again the same way to retry."]);
    const refused = await run(files, "failed", { kind: "step", refused: true, opaque: true, stoppedBy: "policy" });
    expect(refused.texts).toEqual(["I could not finish this request because a safety or policy check stopped it, so the file was not sent.\n\nIf you think the check is wrong, ask your admin to review it."]);
    for (const r of [tool, limit, refused]) {
      expect(r.methods.filter(method => method.startsWith("files.")), "no file goes out").toEqual([]);
      expect(r.texts.join("")).not.toMatch(/Partial analysis|attached/);
    }
  });

  it("grade r1 fix b: s4 slack: one post leads with what arrived, folds in the Not attached notice, drops the agent's claim, and carries the image", async () => {
    const r = await run([{ type: "text", text: "Here is the export and its chart." },
      { type: "file", data: zip, mimeType: "application/zip", filename: "lakeside-export-archive.zip" },
      { type: "image", data: PNG.toString("base64"), mimeType: "image/png", filename: "export-volume.png" }]);
    expect(r.texts).toEqual([`Attached: export-volume\u200b.png. ${S4_NOTICE}`]);
    expect(r.texts[0]!.replace(/\u200b/g, "").startsWith("Attached: export-volume.png."), "what arrived comes first").toBe(true);
    expect(r.texts[0]).not.toMatch(/Here is the export|\n/);
    // One Slack post: no chat.postMessage, the note rides on the image upload as its comment, in the thread.
    expect(r.methods).toEqual(["files.getUploadURLExternal", "https://files.slack.com/upload/v1/ABC", "files.completeUploadExternal"]);
  });

  it("grade r1 fix b: s4 slack: agent text that does not claim the held file follows the note in the same post", async () => {
    const r = await run([{ type: "text", text: "Last night's export had 4,210 rows." },
      { type: "file", data: zip, mimeType: "application/zip", filename: "lakeside-export-archive.zip" },
      { type: "image", data: PNG.toString("base64"), mimeType: "image/png", filename: "export-volume.png" }]);
    expect(r.texts).toEqual([`Attached: export-volume\u200b.png. ${S4_NOTICE}\n\nLast night's export had 4,210 rows.`]);
    expect(r.methods.filter(method => method === "chat.postMessage")).toEqual([]);
  });

  it("t13-fix B: a failed or cancelled slack run with no file parts gives its sentence with no clause about files", async () => {
    for (const [status, output] of [["failed", { error: "private Studio error" }], ["failed", null], ["cancelled", "partial private text"]] as const) {
      const r = await run(output, status);
      expect(r.texts, `${status} ${JSON.stringify(output)}`).toHaveLength(1);
      const reply = r.texts[0]!;
      expect.soft(reply, status).not.toMatch(/nothing was attached|no files? (was|were) (attached|sent)/i);
      expect(reply, status).toMatch(status === "failed" ? /^I could not finish this request\b/ : /^This request was stopped before it finished\b/);
      expect(reply, status).toContain("Send your message again the same way");
      expect(reply).not.toContain("private");
    }
  });

  it("t13-fix B: a failed or cancelled slack run that returned files names the file that was not sent and sends no file (s8, guard)", async () => {
    const files = [{ type: "text", text: "private draft" }, { type: "image", data: PNG.toString("base64"), mimeType: "image/png", filename: "queue-chart.png" }];
    for (const [status, expected] of [
      ["failed", "I could not finish this request because something failed partway through, so queue-chart\u200b.png was not sent. Send your message again the same way to retry."],
      ["cancelled", "This request was stopped before it finished, so queue-chart\u200b.png was not sent. Send your message again the same way to run it."]
    ] as const) {
      const r = await run(files, status);
      expect(r.texts, status).toEqual([expected]);
      expect(r.methods.filter(method => method.startsWith("files.")), "no file goes out").toEqual([]);
      expect(r.texts.join("")).not.toMatch(/private|attached/);
    }
  });
});

it.each([false, true])("slack: a restart with Markdown does not repeat a file post accepted in plain format (preview: %s)", async withPreview => {
  const { createSlackChannelHandler } = await load();
  const root = fileURLToPath(new URL("../../../../.omega/", import.meta.url)); await mkdir(root, { recursive: true });
  const dir = await mkdtemp(path.join(root, "slack-caption-")); closers.push(() => rm(dir, { recursive: true, force: true }));
  const store = await StudioDevStore.open({ location: path.join(dir, "inbox.sqlite") }); closers.push(async () => { store.close(); });
  const first = new ChannelInbox({ store }), keys = { signing: secret(), bot: secret() };
  const answer = `Totals: ${"A & B; ".repeat(420).trimEnd()}`;
  const calls: Array<{ method: string; body: string }> = [];
  let deletes = 0;
  const { promise: shown, resolve: show } = Promise.withResolvers<void>();
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    calls.push({ method: url.replace(/^https:\/\/slack\.com\/api\//, ""), body: init?.body instanceof Uint8Array ? "bytes" : String(init?.body) });
    if (url.endsWith("chat.startStream")) show();
    if (url.endsWith("chat.delete") && ++deletes <= 2) {
      return new Response(null, { status: 429, headers: { "retry-after": deletes === 1 ? "31" : "0.01" } });
    }
    if (url.endsWith("files.getUploadURLExternal")) return Response.json({ ok: true, upload_url: "https://files.slack.com/upload/v1/ABC", file_id: "F1" });
    if (url.startsWith("https://files.slack.com/")) return new Response("OK");
    return Response.json({ ok: true, ts: "1700000000.900" });
  };
  const base = upstream([{ type: "text", text: answer }, { type: "image", data: PNG.toString("base64"), mimeType: "image/png", filename: "chart.png" }]);
  const upstreamWithPreview: SlackChannelUpstream = { ...base, async waitForRun(request) {
    request.onProgress?.("Checking the export.");
    await shown;
    return base.waitForRun(request);
  } };
  const waitForRun = vi.spyOn(base, "waitForRun");
  const make = (format: "plain" | "markdown", inbox: ChannelInbox) => createSlackChannelHandler({
    config: { deploymentId: "scope-1", entryId: "agent-1", teamId: "T-fixture", appId: "A-fixture", botUserId: "U-bot", requireMention: false,
      allowedChannels: ["C-fixture"], allowedUsers: ["U-one"], indicators: false, streaming: withPreview, format },
    secrets: { signingSecret: () => keys.signing, botToken: () => keys.bot }, upstream: withPreview ? upstreamWithPreview : base,
    inbox, fetch, pacing: { caps: false }
  });
  const commit = vi.spyOn(first, "deliver");
  if (!withPreview) commit.mockImplementationOnce(() => { throw new Error("interrupt after Slack accepted the post"); });
  const plain = make("plain", first); closers.push(() => plain.close(50));
  expect((await plain.events(signedRequest(eventBody(), keys.signing))).status).toBe(200);
  await plain.settled();
  expect(commit).toHaveBeenCalledTimes(withPreview ? 0 : 1);
  expect(deletes).toBe(withPreview ? 1 : 0);
  expect(calls.filter(call => call.method === "files.completeUploadExternal").map(call => JSON.parse(call.body).initial_comment)).toEqual([answer]);
  await plain.close(50);
  const before = calls.length, recovered = new ChannelInbox({ store });
  const replayCommit = vi.spyOn(recovered, "deliver");
  const markdown = make("markdown", recovered); closers.push(() => markdown.close(50));
  await markdown.settled();
  expect(waitForRun).toHaveBeenCalledTimes(1);
  expect(replayCommit).toHaveBeenCalledTimes(1);
  expect(calls.slice(before).map(call => call.method)).toEqual(withPreview ? ["chat.delete", "chat.delete"] : []);
  expect(calls.slice(before).map(call => JSON.parse(call.body).ts)).toEqual(withPreview ? ["1700000000.900", "1700000000.900"] : []);
});

describe("round 4 RED", () => {
  type Format = "plain" | "markdown";
  type WireCall = { method: string; body: Record<string, unknown> };
  const image = (filename: string) => ({ type: "image", data: PNG.toString("base64"), mimeType: "image/png", filename });
  const intro = (text: string) => ({ type: "text", text });
  const chartPermissionNotice = "Not attached: chart​.png (PNG image). This Slack app is not allowed to upload files. Ask an admin to allow file uploads, or ask me to put the content here as text.";
  const zipNotice = "Not attached: lakeside-export-archive​.zip (ZIP archive, 21.0 MB). It is over this app's 20 MB limit for one file. Ask me for a smaller or split copy.";
  const draftId = "1700000000.900", thread = "1700000000.001";
  const deleteDraft = { method: "chat.delete", body: { channel: "C-fixture", ts: draftId } };
  const byMethod = (calls: WireCall[], method: string) => calls.filter(call => call.method === method).map(call => call.body);
  const completions = (calls: WireCall[]) => byMethod(calls, "files.completeUploadExternal");
  const completedFile = (filename: string) => ({ files: [{ id: filename, title: filename }], channel_id: "C-fixture", thread_ts: thread });

  async function fixture(output: unknown, options: { durable?: boolean; preview?: string; answer?: (call: WireCall) => Response | undefined } = {}) {
    const { createSlackChannelHandler } = await load();
    const keys = { signing: secret(), bot: secret() };
    const calls: WireCall[] = [];
    const { promise: shown, resolve: show } = Promise.withResolvers<void>();
    let store: StudioDevStore | undefined;
    if (options.durable) {
      const root = fileURLToPath(new URL("../../../../.omega/", import.meta.url)); await mkdir(root, { recursive: true });
      const dir = await mkdtemp(path.join(root, "slack-round4-")); closers.push(() => rm(dir, { recursive: true, force: true }));
      store = await StudioDevStore.open({ location: path.join(dir, "inbox.sqlite") });
      const openStore = store; closers.push(async () => { openStore.close(); });
    }
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith("https://files.slack.com/")) { calls.push({ method: url, body: {} }); return new Response("OK"); }
      const method = url.replace(/^https:\/\/slack\.com\/api\//, "");
      const raw = String(init?.body);
      const body = method === "files.getUploadURLExternal" ? Object.fromEntries(new URLSearchParams(raw)) : JSON.parse(raw) as Record<string, unknown>;
      const call = { method, body }; calls.push(call);
      if (method === "chat.startStream") show();
      const answer = options.answer?.(call);
      if (answer !== undefined) return answer;
      if (method === "files.getUploadURLExternal") {
        return Response.json({ ok: true, upload_url: "https://files.slack.com/upload/v1/ABC", file_id: body.filename });
      }
      return Response.json({ ok: true, ts: draftId });
    };
    const base = upstream(output);
    const waitForRun = vi.spyOn(base, "waitForRun");
    const source: SlackChannelUpstream = options.preview === undefined ? base : { ...base, async waitForRun(request) {
      request.onProgress?.(options.preview!);
      await shown;
      return base.waitForRun(request);
    } };
    const make = (format: Format) => {
      const inbox = store === undefined ? new ChannelInbox() : new ChannelInbox({ store });
      const commit = vi.spyOn(inbox, "deliver"), cursors = vi.spyOn(inbox, "setCursor");
      const handler = createSlackChannelHandler({
        config: { deploymentId: "scope-1", entryId: "agent-1", teamId: "T-fixture", appId: "A-fixture", botUserId: "U-bot", requireMention: false,
          allowedChannels: ["C-fixture"], allowedUsers: ["U-one"], indicators: false, streaming: options.preview !== undefined, format },
        secrets: { signingSecret: () => keys.signing, botToken: () => keys.bot }, upstream: source,
        inbox, fetch, pacing: { caps: false },
      });
      closers.push(() => handler.close(50));
      const post = async () => {
        expect((await handler.events(signedRequest(eventBody(), keys.signing))).status).toBe(200);
        await handler.settled();
      };
      return { handler, post, commit, inbox, cursors };
    };
    return { make, calls, waitForRun };
  }

  it("slack: resumes an owed draft deletion after separate text and files", async () => {
    const text = "The export has 4,210 rows.";
    let deletions = 0;
    const f = await fixture([intro(text), image("chart-a.png"), image("chart-b.png")], {
      durable: true, preview: "Checking the export.", answer: ({ method }) => {
        if (method === "chat.update") return Response.json({ ok: false, error: "cant_update_message" });
        if (method === "chat.delete" && ++deletions <= 2) {
          return new Response(null, { status: 429, headers: { "retry-after": deletions === 1 ? "31" : "0.01" } });
        }
      },
    });
    const live = f.make("plain"); await live.post();
    expect(byMethod(f.calls, "chat.postMessage").map(body => body.text)).toEqual([text]);
    expect(completions(f.calls)).toEqual([completedFile("chart-a.png"), completedFile("chart-b.png")]);
    expect(f.calls.filter(call => call.method === "chat.delete")).toEqual([deleteDraft]);
    expect(live.commit).not.toHaveBeenCalled();
    await live.handler.close(50);

    const before = f.calls.length, replay = f.make("plain"); await replay.handler.settled();
    expect(f.calls.slice(before), "recovery retries only the owed draft delete").toEqual([deleteDraft, deleteDraft]);
    expect(replay.commit).toHaveBeenCalledTimes(1);
    expect(f.waitForRun).toHaveBeenCalledTimes(1);
  });

  it.each(["cold", "preview"] as const)("slack: a separate file reply does not claim an upload Slack refused (%s)", async mode => {
    const text = "The export has 4,210 rows.";
    const f = await fixture([intro(`I attached chart.png. ${text}`), image("chart.png"), image("data.png")], {
      ...(mode === "preview" ? { preview: "Checking the export." } : {}),
      answer: ({ method, body }) => method === "files.getUploadURLExternal" && body.filename === "chart.png"
        ? Response.json({ ok: false, error: "missing_scope" }) : undefined,
    });
    const live = f.make("markdown"); await live.post();
    expect(completions(f.calls)).toEqual([completedFile("data.png")]);
    const posts = byMethod(f.calls, "chat.postMessage");
    if (mode === "preview") {
      const edits = byMethod(f.calls, "chat.update");
      expect(edits.map(edit => edit.text), "the rewritten preview makes no pending file claim").toEqual([text]);
      expect((edits[0]!.blocks as Array<{ type: string }>).filter(block => block.type === "section"))
        .toEqual([{ type: "section", text: { type: "mrkdwn", text } }]);
      expect(posts.map(body => body.text)).toEqual([chartPermissionNotice]);
    } else {
      expect(posts.map(body => body.text), "the answer makes no pending file claim").toEqual([text, chartPermissionNotice]);
    }
    expect(live.commit).toHaveBeenCalledTimes(1);
  });

  it("slack: a long separate reply keeps the preflight notice without an attachment lead", async () => {
    const zip = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(21 * 1024 * 1024 - 4, 7)]).toString("base64");
    const text = "The export has 4,210 rows.";
    const f = await fixture([intro(`${text}\n\n${"x".repeat(3901)}`),
      { type: "file", data: zip, mimeType: "application/zip", filename: "lakeside-export-archive.zip" }, image("chart.png")], {
      answer: ({ method }) => method === "files.getUploadURLExternal" ? Response.json({ ok: false, error: "missing_scope" }) : undefined,
    });
    await f.make("markdown").post();
    const posts = byMethod(f.calls, "chat.postMessage");
    expect(completions(f.calls)).toEqual([]);
    const expected = formatChunks(`${zipNotice}\n\n${text}\n\n${"x".repeat(3901)}`, 3900, toSlackMrkdwn);
    expect(posts.map(body => body.text), "the preflight notice is kept without the candidate attachment lead")
      .toEqual([...expected, chartPermissionNotice]);
    expect(JSON.stringify(posts)).not.toMatch(/"text":"Attached:/);
  });

  it.each([
    { from: "plain", to: "markdown", accepted: 1 },
    { from: "markdown", to: "plain", accepted: 2 },
  ] as const)("slack: resumes separate chunks in their original format after restart ($from to $to)", async ({ from, to, accepted }) => {
    const text = `${"P".repeat(3900)}\n${"A & B; ".repeat(420).trimEnd()}\nTAIL`;
    const plain = formatChunks(text, 3900, undefined), markdown = formatChunks(text, 3900, toSlackMrkdwn);
    expect(plain).toHaveLength(2);
    expect(markdown.length).toBeGreaterThan(2);
    const expected = from === "plain" ? plain : markdown;
    let phaseOne = true, attempts = 0;
    const f = await fixture([intro(text), image("chart.png")], {
      durable: true, answer: ({ method }) => method === "chat.postMessage" && phaseOne && ++attempts > accepted
        ? Response.json({ ok: false, error: "invalid_arguments" }) : undefined,
    });
    const live = f.make(from); await live.post();
    const firstPosts = byMethod(f.calls, "chat.postMessage");
    expect(firstPosts).toHaveLength(accepted + 1);
    expect(firstPosts.slice(0, accepted).map(body => body.text)).toEqual(expected.slice(0, accepted));
    expect(completions(f.calls)).toEqual([]);
    expect(live.commit).not.toHaveBeenCalled();
    await live.handler.close(50);

    const before = f.calls.length;
    phaseOne = false;
    const replay = f.make(to); await replay.handler.settled();
    const recovered = f.calls.slice(before);
    expect(byMethod(recovered, "chat.postMessage").map(body => body.text), "recovery sends only the unsent chunks in the original format")
      .toEqual(expected.slice(accepted));
    expect(recovered.map(call => call.method)).toEqual([
      ...expected.slice(accepted).map(() => "chat.postMessage"),
      "files.getUploadURLExternal", "https://files.slack.com/upload/v1/ABC", "files.completeUploadExternal",
    ]);
    expect(completions(recovered)).toEqual([completedFile("chart.png")]);
    expect(replay.commit).toHaveBeenCalledTimes(1);
    expect(f.waitForRun).toHaveBeenCalledTimes(1);
  });

  it("slack: recovery does not delete a preview that became the first final chunk", async () => {
    const text = "The export has 4,210 rows.";
    const f = await fixture([intro(text), image("chart.png"), image("data.png")], { durable: true, preview: "Checking the export." });
    const live = f.make("plain");
    live.commit.mockImplementationOnce(() => { throw new Error("interrupt before settling the reply"); });
    await live.post();
    expect(byMethod(f.calls, "chat.update").map(body => body.text)).toEqual([text]);
    expect(completions(f.calls)).toEqual([completedFile("chart.png"), completedFile("data.png")]);
    expect(live.commit).toHaveBeenCalledTimes(1);
    await live.handler.close(50);

    const before = f.calls.length, replay = f.make("markdown"); await replay.handler.settled();
    expect(f.calls.slice(before)).toEqual([]);
    const item = replay.commit.mock.calls[0]![0];
    expect(replay.inbox.getCursor("slack", slackReplyPlanKey(item))).toBeUndefined();
    expect(f.waitForRun).toHaveBeenCalledTimes(1);
  });

  it("slack: a legacy bare count uses the original reply text and current format", async () => {
    const prefix = "P".repeat(3900), tail = "I attached chart.png. A & B.";
    let rejectTail = true;
    const f = await fixture([intro(`${prefix}\n${tail}`), image("chart.png"), image("data.png")], {
      durable: true, answer: ({ method, body }) => method === "chat.postMessage" && body.text !== prefix && rejectTail
        ? Response.json({ ok: false, error: "invalid_arguments" }) : undefined,
    });
    const live = f.make("plain"); await live.post();
    const cursor = live.cursors.mock.calls.find(([, key]) => key.startsWith("slack-plan:"))!;
    live.inbox.deleteCursor("slack", cursor[1]); // Model a row with progress from before the plan was recorded.
    await live.handler.close(50);

    rejectTail = false;
    const before = f.calls.length, replay = f.make("markdown"); await replay.handler.settled();
    const recovered = f.calls.slice(before);
    expect(byMethod(recovered, "chat.postMessage").map(body => body.text)).toEqual([toSlackMrkdwn(tail)]);
    expect(completions(recovered)).toEqual([completedFile("chart.png"), completedFile("data.png")]);
    expect(replay.cursors.mock.calls.some(([, key]) => key.startsWith("slack-plan:"))).toBe(false);
    expect(replay.commit).toHaveBeenCalledTimes(1);
    expect(f.waitForRun).toHaveBeenCalledTimes(1);
  });

  it("slack: a resumed file index follows the pinned text chunk count", async () => {
    const text = `${"P".repeat(3900)}\n${"A & B; ".repeat(420).trimEnd()}`;
    let rejectData = true;
    const f = await fixture([intro(text), image("chart.png"), image("data.png")], {
      durable: true, answer: ({ method, body }) => method === "files.getUploadURLExternal" && body.filename === "data.png" && rejectData
        ? new Response(null, { status: 429, headers: { "retry-after": "0.01" } }) : undefined,
    });
    const live = f.make("markdown"); await live.post();
    expect(byMethod(f.calls, "chat.postMessage").map(body => body.text)).toEqual(formatChunks(text, 3900, toSlackMrkdwn));
    expect(completions(f.calls)).toEqual([completedFile("chart.png")]);
    expect(live.commit).not.toHaveBeenCalled();
    await live.handler.close(50);

    rejectData = false;
    const before = f.calls.length, replay = f.make("plain"); await replay.handler.settled();
    const recovered = f.calls.slice(before);
    expect(byMethod(recovered, "chat.postMessage")).toEqual([]);
    expect(byMethod(recovered, "files.getUploadURLExternal").map(body => body.filename)).toEqual(["data.png"]);
    expect(completions(recovered)).toEqual([completedFile("data.png")]);
    expect(replay.commit).toHaveBeenCalledTimes(1);
  });

  it.each(["plan", "debt"] as const)("slack: a failed %s checkpoint stops delivery before draft deletion", async checkpoint => {
    const text = "The export has 4,210 rows.";
    const f = await fixture([intro(text), image("chart.png"), image("data.png")], {
      durable: true, preview: "Checking the export.", answer: ({ method }) => method === "chat.update"
        ? Response.json({ ok: false, error: "cant_update_message" }) : undefined,
    });
    const live = f.make("plain");
    live.cursors.mockImplementation((channel, key, value) => {
      if (checkpoint === "plan" ? key.startsWith("slack-plan:") : key.startsWith("preview:") && JSON.parse(value).deleteOwed === true) {
        throw new Error("cannot commit checkpoint");
      }
      ChannelInbox.prototype.setCursor.call(live.inbox, channel, key, value);
    });
    await live.post();
    expect(byMethod(f.calls, "chat.update")).toHaveLength(checkpoint === "debt" ? 1 : 0);
    expect(byMethod(f.calls, "chat.postMessage").map(body => body.text)).toEqual(checkpoint === "debt" ? [text] : []);
    expect(completions(f.calls)).toEqual([]);
    expect(byMethod(f.calls, "chat.delete")).toEqual([]);
    expect(live.commit).not.toHaveBeenCalled();
    expect(live.cursors.mock.calls.some(([, key]) => key.startsWith("sent:"))).toBe(false);
  });

  it("verifier: SQLite recovery after the Slack replacement debt commit does not repost the accepted replacement", async () => {
    let phaseOne = true;
    const text = "The export has 4,210 rows.";
    const f = await fixture([intro(text), image("chart.png"), image("data.png")], {
      durable: true, preview: "Checking the export.", answer: ({ method }) => {
        if (method === "chat.update") return Response.json({ ok: false, error: "cant_update_message" });
        if (phaseOne && method === "files.getUploadURLExternal") return new Response(null, { status: 429, headers: { "retry-after": "0.01" } });
      },
    });
    const live = f.make("plain");
    live.cursors.mockImplementation((channel, key, value) => {
      if (key.startsWith("sent:") && value === "1") throw new Error("interrupt after committed delete debt, before sent count");
      ChannelInbox.prototype.setCursor.call(live.inbox, channel, key, value);
    });
    await live.post();
    const debt = live.cursors.mock.calls.find(([, key, value]) => key.startsWith("preview:") && JSON.parse(value).deleteOwed === true)!;
    const progress = live.cursors.mock.calls.find(([, key]) => key.startsWith("sent:"))!;
    expect(live.inbox.getCursor("slack", debt[1])).toBe(debt[2]);
    expect(live.inbox.getCursor("slack", progress[1])).toBeUndefined();
    expect(byMethod(f.calls, "chat.postMessage").map(body => body.text)).toEqual([text]);
    expect(live.commit).not.toHaveBeenCalled();
    await live.handler.close(50);
    phaseOne = false;
    const before = f.calls.length, replay = f.make("markdown"); await replay.handler.settled();
    expect(completions(f.calls.slice(before))).toEqual([completedFile("chart.png"), completedFile("data.png")]);
    expect(byMethod(f.calls.slice(before), "chat.postMessage").map(body => body.text)).toEqual([]);
    expect(f.calls.slice(before).filter(call => call.method === "chat.delete")).toEqual([deleteDraft]);
  });

  it("slack: files-only recovery does not skip an upload based on draft delete debt", async () => {
    let refuse = true;
    const f = await fixture([image("chart.png"), image("data.png")], {
      durable: true, preview: "Checking the export.", answer: ({ method }) => refuse && method === "files.getUploadURLExternal"
        ? Response.json({ ok: false, error: "missing_scope" }) : undefined,
    });
    const live = f.make("plain");
    live.cursors.mockImplementation((channel, key, value) => {
      if (key.startsWith("sent:")) throw new Error("interrupt file progress");
      ChannelInbox.prototype.setCursor.call(live.inbox, channel, key, value);
    });
    live.commit.mockImplementationOnce(() => { throw new Error("leave admission for recovery"); });
    await live.post();
    const debt = live.cursors.mock.calls.find(([, key, value]) => key.startsWith("preview:") && JSON.parse(value).deleteOwed === true)!;
    expect(live.inbox.getCursor("slack", debt[1])).toBe(debt[2]);
    expect(completions(f.calls)).toEqual([]);
    await live.handler.close(50);

    refuse = false;
    const before = f.calls.length, replay = f.make("plain"); await replay.handler.settled();
    expect(completions(f.calls.slice(before))).toEqual([completedFile("chart.png"), completedFile("data.png")]);
  });

  it("slack: a failed debt write after the first file of a files-only reply uploads that file again on retry", async () => {
    const f = await fixture([image("chart.png"), image("data.png")], { durable: true, preview: "Checking the export." });
    const live = f.make("plain");
    live.cursors.mockImplementation((channel, key, value) => {
      if (key.startsWith("preview:") && JSON.parse(value).deleteOwed === true) throw new Error("cannot commit checkpoint");
      ChannelInbox.prototype.setCursor.call(live.inbox, channel, key, value);
    });
    await live.post();
    expect(completions(f.calls)).toEqual([completedFile("chart.png")]);
    expect(byMethod(f.calls, "chat.delete")).toEqual([]);
    expect(live.commit).not.toHaveBeenCalled();
    expect(live.cursors.mock.calls.some(([, key]) => key.startsWith("sent:"))).toBe(false);
    await live.handler.close(50);

    const before = f.calls.length, replay = f.make("plain"); await replay.handler.settled();
    expect(completions(f.calls.slice(before)), "the first file goes again").toEqual([completedFile("chart.png"), completedFile("data.png")]);
    expect(completions(f.calls)).toEqual([completedFile("chart.png"), completedFile("chart.png"), completedFile("data.png")]);
    expect(f.calls.slice(before).filter(call => call.method === "chat.delete")).toEqual([deleteDraft]);
    expect(replay.commit).toHaveBeenCalledTimes(1);
  });
});
