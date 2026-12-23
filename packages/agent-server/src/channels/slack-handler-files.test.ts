import { createHash, createHmac, randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChannelInbox } from "../serve/mounts/channel-inbox.js";
import { createSlackChannelHandler, type SlackChannelHandlerConfig, type SlackChannelUpstream } from "./slack-handler.js";

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

const REFUSAL = "I can't read that file";
const MIB = 1024 * 1024;
const FILES = "https://files.slack.com/files-pri/T-F/download/";
const secret = () => randomBytes(32).toString("hex");
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const png = Buffer.concat([PNG_MAGIC, Buffer.from("fixture-png-bytes")]), pdf = Buffer.from("%PDF-fixture");
const baseConfig: SlackChannelHandlerConfig = { deploymentId: "scope-1", entryId: "agent-1", teamId: "T-fixture", appId: "A-fixture", botUserId: "U-bot", requireMention: false,
  allowedChannels: ["C-fixture"], allowedUsers: ["U-one"], indicators: false };
const file = (name: string, mimetype: string, extra: Record<string, unknown> = {}) =>
  ({ id: `F-${name}`, name, mimetype, size: 10, url_private_download: `${FILES}${name}`, ...extra });
let counter = 0;
function eventBody(files: unknown[], text = "look", extra: Record<string, unknown> = {}) {
  counter += 1;
  return JSON.stringify({ type: "event_callback", team_id: "T-fixture", api_app_id: "A-fixture", event_id: `Ev-${counter}`,
    event: { type: "message", subtype: "file_share", user: "U-one", channel: "C-fixture", channel_type: "channel", text, ts: `1700000000.${String(counter).padStart(3, "0")}`, files, ...extra } });
}
const signed = (raw: string, key: string) => {
  const timestamp = String(Math.floor(Date.now() / 1000));
  return new Request("http://host.invalid/slack/events", { method: "POST", body: raw, headers: { "content-type": "application/json",
    "x-slack-request-timestamp": timestamp, "x-slack-signature": `v0=${createHmac("sha256", key).update(`v0:${timestamp}:${raw}`).digest("hex")}` } });
};

async function fixture(configExtra: Record<string, unknown> = {}, sharedInbox?: ChannelInbox, behaviour: { failStart?: boolean } = {}) {
  const keys = { signing: secret(), bot: secret() };
  const runs: Array<Record<string, unknown>> = [], methods: string[] = [];
  const upstream: SlackChannelUpstream = {
    async findOrCreateThread() { methods.push("findOrCreateThread"); return { threadId: "thread-1" }; },
    async startRun(request) {
      methods.push("startRun"); runs.push(request as unknown as Record<string, unknown>);
      if (behaviour.failStart) throw new Error("fixture: the process stopped here");
      return { runId: "run-1" };
    },
    async waitForRun(request) { return { runId: request.runId, threadId: "thread-1", entryId: "agent-1", status: "succeeded", output: "Done" }; },
    async listApprovals() { return []; }, async getApproval() { return null; },
    async resolveApproval() { throw new Error("unused"); }
  };
  const downloads: Array<{ url: string; authorization: string | null; redirect: unknown }> = [];
  const posts: Array<{ authorization: string | null; body: Record<string, unknown> }> = [];
  const served = new Map<string, () => Response | Promise<Response>>();
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input), headers = new Headers(init?.headers);
    if (url.endsWith("/chat.postMessage")) {
      posts.push({ authorization: headers.get("authorization"), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
      return Response.json({ ok: true, ts: "1700000000.900" });
    }
    downloads.push({ url, authorization: headers.get("authorization"), redirect: init?.redirect });
    const reply = served.get(url);
    return reply ? reply() : new Response("missing", { status: 404 });
  }) as typeof fetch;
  const handler = createSlackChannelHandler({ config: { ...baseConfig, ...configExtra } as SlackChannelHandlerConfig,
    secrets: { signingSecret: () => keys.signing, botToken: () => keys.bot }, upstream, fetch: fetcher, ...(sharedInbox === undefined ? {} : { inbox: sharedInbox }) });
  closers.push(() => handler.close(20));
  const serve = (name: string, body: Buffer, type = "application/octet-stream", size?: number) => {
    served.set(`${FILES}${name}`, () => new Response(new Uint8Array(body), { headers: { "content-type": type, ...(size === undefined ? {} : { "content-length": String(size) }) } }));
  };
  const send = async (raw: string) => { const response = await handler.events(signed(raw, keys.signing)); await handler.settled(); return response; };
  return { handler, keys, runs, methods, downloads, posts, served, serve, send, installation: createHash("sha256").update(JSON.stringify([baseConfig.deploymentId, baseConfig.teamId, baseConfig.appId, baseConfig.entryId])).digest("hex") };
}
const refused = (f: Awaited<ReturnType<typeof fixture>>) => {
  expect(f.posts).toHaveLength(1);
  expect(f.posts[0]!.body).toMatchObject({ channel: "C-fixture", text: REFUSAL });
  expect(f.runs).toEqual([]); expect(f.methods).toEqual([]);
  expect(JSON.stringify(f.posts.map(post => post.body))).not.toContain("files.slack.com");
  expect(JSON.stringify(f.posts.map(post => post.body))).not.toContain(f.keys.bot);
};

describe("Slack inbound files", () => {
  it("passes an image as an inline image part after the message text, fetched with the bot token and no redirect to other hosts", async () => {
    const f = await fixture(); f.serve("cat.png", png, "image/png");
    expect((await f.send(eventBody([file("cat.png", "image/png")]))).status).toBe(200);
    expect(f.runs[0]!.input).toEqual([{ type: "text", text: "look" }, { type: "image", data: png.toString("base64"), mimeType: "image/png" }]);
    expect(f.downloads).toEqual([{ url: `${FILES}cat.png`, authorization: `Bearer ${f.keys.bot}`, redirect: "manual" }]);
    expect(f.posts).toHaveLength(1); expect(f.posts[0]!.body.text).toBe("Done");
  });

  it("passes a pdf as a file part with its name and lowercased media type, and keeps the order of several files", async () => {
    const f = await fixture(); f.serve("a.png", png, "image/png"); f.serve("report.pdf", pdf, "application/pdf");
    await f.send(eventBody([file("report.pdf", "Application/PDF"), file("a.png", "IMAGE/PNG; charset=binary")]));
    expect(f.runs[0]!.input).toEqual([{ type: "text", text: "look" },
      { type: "file", data: pdf.toString("base64"), mimeType: "application/pdf", filename: "report.pdf" },
      { type: "image", data: png.toString("base64"), mimeType: "image/png" }]);
  });

  it("maps audio to an audio part and each allowlisted text type to a file part", async () => {
    const f = await fixture();
    const bodies: Record<string, Buffer> = { "a.mp3": Buffer.from("ID3fixture"), "n.txt": Buffer.from("plain notes"), "d.csv": Buffer.from("a,b\n1,2\n"), "j.json": Buffer.from('{"a":1}') };
    for (const [name, type] of [["a.mp3", "audio/mpeg"], ["n.txt", "text/plain"], ["d.csv", "text/csv"], ["j.json", "application/json"]] as const) f.serve(name, bodies[name]!, type);
    await f.send(eventBody([file("a.mp3", "audio/mpeg"), file("n.txt", "text/plain"), file("d.csv", "text/csv"), file("j.json", "application/json")]));
    expect((f.runs[0]!.input as Array<{ type: string }>).map(part => part.type)).toEqual(["text", "audio", "file", "file", "file"]);
  });

  it("a file-only message still starts a run, with no text part", async () => {
    const f = await fixture(); f.serve("cat.png", png, "image/png");
    await f.send(eventBody([file("cat.png", "image/png")], ""));
    expect(f.runs[0]!.input).toEqual([{ type: "image", data: png.toString("base64"), mimeType: "image/png" }]);
  });

  it("text-only messages keep a plain string input and download nothing", async () => {
    const f = await fixture();
    await f.send(JSON.stringify({ type: "event_callback", team_id: "T-fixture", api_app_id: "A-fixture", event_id: "Ev-text",
      event: { type: "message", user: "U-one", channel: "C-fixture", channel_type: "channel", text: "Ada", ts: "1700000000.777" } }));
    expect(f.runs[0]!.input).toBe("Ada"); expect(f.downloads).toEqual([]);
  });

  it("neither the bot token nor the file url reaches the run input", async () => {
    const f = await fixture(); f.serve("cat.png", png, "image/png");
    await f.send(eventBody([file("cat.png", "image/png")]));
    expect(JSON.stringify(f.runs)).not.toContain(f.keys.bot); expect(JSON.stringify(f.runs)).not.toContain("files.slack.com");
  });

  it("a delivery of the same event twice downloads once and starts one run", async () => {
    const f = await fixture(); f.serve("cat.png", png, "image/png");
    const raw = eventBody([file("cat.png", "image/png")]);
    await f.send(raw); await f.send(raw);
    expect(f.downloads).toHaveLength(1); expect(f.runs).toHaveLength(1);
  });

  it("follows a redirect inside the same host but never one to another host", async () => {
    const f = await fixture(); f.serve("final.png", png, "image/png");
    f.served.set(`${FILES}hop.png`, () => new Response(null, { status: 302, headers: { location: `${FILES}final.png` } }));
    await f.send(eventBody([file("hop.png", "image/png")]));
    expect(f.runs[0]!.input).toEqual([{ type: "text", text: "look" }, { type: "image", data: png.toString("base64"), mimeType: "image/png" }]);
    const g = await fixture();
    g.served.set(`${FILES}evil.png`, () => new Response(null, { status: 302, headers: { location: "https://evil.example/steal.png" } }));
    await g.send(eventBody([file("evil.png", "image/png")])); refused(g);
    expect(g.downloads.map(item => item.url)).toEqual([`${FILES}evil.png`]);
  });

  it("a refusal for a url outside the allowed hosts makes no request at all", async () => {
    const f = await fixture();
    for (const url of ["https://files.slack.com.evil.example/a.png", "http://files.slack.com/a.png", "https://u:p@files.slack.com/a.png"]) {
      await f.send(eventBody([file("a.png", "image/png", { url_private_download: url })]));
    }
    expect(f.downloads).toEqual([]); expect(f.posts).toHaveLength(3);
  });

  it("a redirect chain longer than 3 hops is refused, and so is a redirect to an IP literal or a look-alike host", async () => {
    const g = await fixture();
    for (let hop = 0; hop < 5; hop += 1) g.served.set(`${FILES}h${hop}.png`, () => new Response(null, { status: 302, headers: { location: `${FILES}h${hop + 1}.png` } }));
    await g.send(eventBody([file("h0.png", "image/png")])); refused(g);
    for (const target of ["https://203.0.113.9/a.png", "https://[2001:db8::1]/a.png", "https://files.slack.com.evil.test/a.png", "https://files.slack.com:8443/a.png", "https://u:p@files.slack.com/a.png"]) {
      const f = await fixture();
      f.served.set(`${FILES}hop.png`, () => new Response(null, { status: 302, headers: { location: target } }));
      await f.send(eventBody([file("hop.png", "image/png")])); refused(f);
      expect(f.downloads.map(item => item.url)).toEqual([`${FILES}hop.png`]);
    }
  });

  const cases: Array<[string, (f: Awaited<ReturnType<typeof fixture>>) => unknown[]]> = [
    ["a file over 10 MiB by its declared size", f => { f.serve("big.png", png, "image/png"); return [file("big.png", "image/png", { size: 10 * MIB + 1 })]; }],
    ["a file over 10 MiB found while reading", f => { f.serve("big.png", Buffer.alloc(10 * MIB + 1), "image/png"); return [file("big.png", "image/png", { size: 5 })]; }],
    ["a file whose content-length is over 10 MiB", f => { f.serve("big.png", png, "image/png", 10 * MIB + 1); return [file("big.png", "image/png")]; }],
    ["five files", f => ["a", "b", "c", "d", "e"].map(name => { f.serve(`${name}.png`, png, "image/png"); return file(`${name}.png`, "image/png"); })],
    ["a type outside the allowlist", f => { f.serve("x.zip", png, "application/zip"); return [file("x.zip", "application/zip")]; }],
    ["an svg image", f => { f.serve("x.svg", png, "image/svg+xml"); return [file("x.svg", "image/svg+xml")]; }],
    ["a file with no media type", f => { f.serve("x.bin", png); return [file("x.bin", "")]; }],
    ["a url on another host", f => { f.served.set("https://evil.example/a.png", () => new Response(png)); return [file("a.png", "image/png", { url_private_download: "https://evil.example/a.png" })]; }],
    ["a look-alike host", f => [file("a.png", "image/png", { url_private_download: "https://files.slack.com.evil.example/a.png" })]],
    ["a plain http url", f => [file("a.png", "image/png", { url_private_download: "http://files.slack.com/a.png" })]],
    ["a url with credentials", f => [file("a.png", "image/png", { url_private_download: "https://u:p@files.slack.com/a.png" })]],
    ["a file with no download url", f => [{ id: "F1", name: "gone.png", mimetype: "image/png" }]],
    ["a failed download", f => { f.served.set(`${FILES}cat.png`, () => new Response("boom", { status: 500 })); return [file("cat.png", "image/png")]; }],
    ["a thrown download", f => { f.served.set(`${FILES}cat.png`, () => { throw new Error(`socket ${f.keys.bot}`); }); return [file("cat.png", "image/png")]; }],
    ["a sign-in page served with status 200", f => { f.serve("cat.png", Buffer.from("<html>sign in</html>"), "text/html; charset=utf-8"); return [file("cat.png", "image/png")]; }],
    ["an empty file", f => { f.serve("cat.png", Buffer.alloc(0), "image/png"); return [file("cat.png", "image/png")]; }],
    ["svg bytes uploaded as x.png", f => { f.serve("x.png", Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), "image/png"); return [file("x.png", "image/png")]; }],
    ["html bytes uploaded as x.png under a generic type", f => { f.serve("x.png", Buffer.from("<html><script>1</script></html>")); return [file("x.png", "image/png")]; }],
    ["png bytes whose response says pdf", f => { f.serve("x.png", png, "application/pdf"); return [file("x.png", "image/png")]; }],
    ["png bytes declared as a pdf", f => { f.serve("x.pdf", png, "application/pdf"); return [file("x.pdf", "application/pdf")]; }],
    ["one bad file among good ones", f => { f.serve("ok.png", png, "image/png"); f.serve("x.zip", png, "application/zip"); return [file("ok.png", "image/png"), file("x.zip", "application/zip")]; }]
  ];
  for (const [name, make] of cases) {
    it(`answers one fixed refusal and starts no run for ${name}`, async () => {
      const f = await fixture(); const files = make(f);
      expect((await f.send(eventBody(files))).status).toBe(200);
      refused(f);
    });
  }

  it("a download that never finishes is refused when the time limit passes", async () => {
    const f = await fixture({ inboundFiles: { timeoutMs: 50 } });
    f.served.set(`${FILES}slow.png`, () => new Promise<Response>(() => undefined));
    expect((await f.send(eventBody([file("slow.png", "image/png")]))).status).toBe(200);
    refused(f);
  });

  it("closing the handler during a download posts no refusal and starts no run", async () => {
    const f = await fixture();
    f.served.set(`${FILES}slow.png`, () => new Promise<Response>(() => undefined));
    await f.handler.events(signed(eventBody([file("slow.png", "image/png")]), f.keys.signing));
    await f.handler.close(10);
    expect(f.posts).toEqual([]); expect(f.runs).toEqual([]);
  });

  it("a Slack API host set in the config is also an allowed file host, and nothing else is", async () => {
    const f = await fixture({ apiBaseUrl: "http://slack.test/api/" });
    f.served.set("http://slack.test/files/a.png", () => new Response(new Uint8Array(png), { headers: { "content-type": "image/png" } }));
    await f.send(eventBody([file("a.png", "image/png", { url_private_download: "http://slack.test/files/a.png" })]));
    expect(f.runs).toHaveLength(1);
    const g = await fixture({ apiBaseUrl: "http://slack.test/api/" });
    await g.send(eventBody([file("a.png", "image/png", { url_private_download: "http://other.test/files/a.png" })])); refused(g);
  });

  it("limits can be set lower than the defaults and never higher", async () => {
    const f = await fixture({ inboundFiles: { maxFiles: 1, maxFileBytes: 8 } });
    f.serve("a.png", png, "image/png"); f.serve("b.png", Buffer.from("tiny"), "image/png");
    await f.send(eventBody([file("b.png", "image/png"), file("b.png", "image/png")])); refused(f);
    const g = await fixture({ inboundFiles: { maxFileBytes: 8 } });
    g.serve("a.png", png, "image/png");
    await g.send(eventBody([file("a.png", "image/png", { size: undefined })])); refused(g);
    for (const inboundFiles of [{ maxFiles: 5 }, { maxFiles: 0 }, { maxFileBytes: 10 * MIB + 1 }, { maxFileBytes: 0 }, { maxFiles: 1.5 }, { timeoutMs: 30_001 }, { timeoutMs: 0 }, "yes"]) {
      await expect(fixture({ inboundFiles })).rejects.toThrow();
    }
  });

  it("types the part by the bytes: a jpeg declared as image/jpg is sent as image/jpeg", async () => {
    const f = await fixture(); const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 7, 7]);
    f.serve("a.jpg", jpeg, "image/jpeg");
    await f.send(eventBody([file("a.jpg", "image/jpg")]));
    expect(f.runs[0]!.input).toEqual([{ type: "text", text: "look" }, { type: "image", data: jpeg.toString("base64"), mimeType: "image/jpeg" }]);
  });

  it("a 200 KB image, past Studio's default body limit once encoded, reaches the run under the channel run-body limit", async () => {
    const big = Buffer.concat([PNG_MAGIC, Buffer.alloc(200_000, 1)]);
    const f = await fixture(); f.serve("big.png", big, "image/png");
    await f.send(eventBody([file("big.png", "image/png", { size: 200_008 })]));
    expect(f.runs[0]!.input).toEqual([{ type: "text", text: "look" }, { type: "image", data: big.toString("base64"), mimeType: "image/png" }]);
  });

  it("a message with files from a user, a channel or a DM that is not allowed makes no download and no reply", async () => {
    const f = await fixture(); f.serve("cat.png", png, "image/png");
    const base = { user: "U-two" };
    expect((await f.send(eventBody([file("cat.png", "image/png")], "look", base))).status).toBe(403);
    expect((await f.send(eventBody([file("cat.png", "image/png")], "look", { channel: "C-other" }))).status).toBe(403);
    expect((await f.send(eventBody([file("cat.png", "image/png")], "look", { channel: "D-one", channel_type: "im" }))).status).toBe(403);
    expect(f.downloads).toEqual([]); expect(f.posts).toEqual([]); expect(f.runs).toEqual([]);
  });

  describe("restart recovery", () => {
    /** The first handler attempts the run and fails; a second one on the same inbox recovers it. */
    async function restarted(serveFiles: (f: Awaited<ReturnType<typeof fixture>>) => void) {
      const inbox = new ChannelInbox();
      const first = await fixture({}, inbox, { failStart: true });
      first.serve("cat.png", png, "image/png");
      await first.send(eventBody([file("cat.png", "image/png")]));
      expect(first.methods).toContain("startRun");
      expect(inbox.pending("slack", first.installation)[0]).toMatchObject({ runAttempted: true });
      await first.handler.close(20);
      const second = await fixture({}, inbox);
      serveFiles(second);
      await second.handler.settled();
      return second;
    }

    it("joins the run of an attempted admission and delivers its reply without downloading the files again", async () => {
      const second = await restarted(() => undefined);
      expect(second.downloads).toEqual([]);
      expect(second.runs).toHaveLength(1);
      expect(second.runs[0]).toMatchObject({ retry: true, input: "look" });
      expect(second.posts.map(post => post.body.text)).toEqual(["Done"]);
    });

    it("a file that can no longer be downloaded does not block an attempted admission", async () => {
      const second = await restarted(f => f.served.set(`${FILES}cat.png`, () => new Response("gone", { status: 404 })));
      expect(second.downloads).toEqual([]);
      expect(second.posts.map(post => post.body.text)).toEqual(["Done"]);
    });
  });
});
