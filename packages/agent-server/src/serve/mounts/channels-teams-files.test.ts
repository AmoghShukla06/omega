import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startFrontServer } from "../front-server.js";
import { ServeOriginPolicy } from "../origin-policy.js";
import { SERVE_MOUNTS } from "./index.js";
import { ChannelInbox } from "./channel-inbox.js";
import { createTeamsChannelMount, type TeamsChannelConfig } from "./channels-teams.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});
const REFUSAL = "I can't read that file";
const MIB = 1024 * 1024;
const SERVICE = "https://smba.trafficmanager.net/teams/";
const IMAGE_URL = "https://smba.trafficmanager.net/teams/v3/attachments/a1/views/original";
const DOWNLOAD_URL = "https://tenant.sharepoint.com/personal/x/report.pdf?tempauth=fixture-grant";
const secret = () => randomBytes(32).toString("hex");
const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const png = Buffer.concat([PNG_MAGIC, Buffer.from("fixture-png-bytes")]), pdf = Buffer.from("%PDF-fixture");
const config = (extra: Partial<TeamsChannelConfig> = {}): TeamsChannelConfig => ({ deploymentId: "fixture-deployment", entryId: "greet", appId: "fixture-app",
  tenantId: "tenant-fixture", allowedTenants: ["tenant-fixture"], allowedUsers: ["aad-one"], appPasswordRef: { env: "FIXTURE_TEAMS_APP_PASSWORD" },
  allowedServiceHosts: ["smba.trafficmanager.net", "*.sharepoint.com"], indicators: false, ...extra });
function bearer() {
  const head = Buffer.from(JSON.stringify({ alg: "RS256", kid: "fixture-key" })).toString("base64url");
  const body = Buffer.from(JSON.stringify({ iss: "https://api.botframework.com", aud: "fixture-app",
    exp: Math.floor(Date.now() / 1000) + 3600, nbf: Math.floor(Date.now() / 1000) - 10 })).toString("base64url");
  return `Bearer ${head}.${body}.${sign("RSA-SHA256", Buffer.from(`${head}.${body}`), pair.privateKey).toString("base64url")}`;
}
let counter = 0;
const activity = (attachments: unknown[], text = "<at>bot</at> look") => {
  counter += 1;
  return { type: "message", id: `activity-${counter}`, channelId: "msteams", serviceUrl: SERVICE,
    conversation: { id: "conversation-one", conversationType: "personal", tenantId: "tenant-fixture" }, channelData: { tenant: { id: "tenant-fixture" } },
    from: { id: "teams-one", aadObjectId: "aad-one" }, recipient: { id: "28:fixture-app" }, text, attachments };
};
const image = (url = IMAGE_URL, extra: Record<string, unknown> = {}) => ({ contentType: "image/png", contentUrl: url, name: "pasted.png", ...extra });
const download = (url = DOWNLOAD_URL, fileType = "pdf") => ({ contentType: "application/vnd.microsoft.teams.file.download.info", name: "report.pdf",
  content: { downloadUrl: url, fileType, uniqueId: "u1" } });
async function listen(server: Server) {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function serve(configExtra: Partial<TeamsChannelConfig> = {}, extra: { inbox?: ChannelInbox; failRun?: boolean; stored?: Array<Record<string, unknown>>; output?: unknown } = {}) {
  const token = secret(), upstreamToken = secret(), password = secret(), accessToken = secret();
  const runs: Array<{ input: unknown }> = [], threads: Array<{ id: string; entryId: string; metadata: unknown }> = [];
  const upstream = createServer((req, res) => {
    void (async () => {
      let raw = ""; for await (const chunk of req) raw += String(chunk);
      const url = new URL(req.url ?? "/", "http://fixture.invalid"), method = req.method ?? "GET", body = raw ? JSON.parse(raw) as Record<string, unknown> : {};
      const reply = (value: unknown, status = 200) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
      if (url.pathname === "/studio/v1/threads" && method === "GET") return reply({ threads: threads.filter(item => item.entryId === url.searchParams.get("entry") &&
        JSON.stringify(item.metadata) === url.searchParams.get("metadata")), total: threads.length, nextOffset: null });
      if (url.pathname === "/studio/v1/threads" && method === "POST") {
        const thread = { id: `thread-${threads.length + 1}`, entryId: String(body.entryId), metadata: body.metadata }; threads.push(thread); return reply(thread, 201);
      }
      const start = /^\/studio\/v1\/threads\/([^/]+)\/runs$/.exec(url.pathname);
      const listing = /^\/studio\/v1\/threads\/([^/]+)\/runs$/.exec(url.pathname);
      if (listing && method === "GET") return reply({ runs: (extra.stored ?? []).filter(item => item.threadId === listing[1]) });
      const one = /^\/studio\/v1\/runs\/([^/]+)$/.exec(url.pathname);
      if (one && method === "GET") { const found = (extra.stored ?? []).find(item => item.id === one[1]); return found ? reply(found) : reply({ error: { code: "not_found", message: "none" } }, 404); }
      if (start && method === "POST") { runs.push({ input: body.input }); (extra.stored ??= []).push({ id: `stored-${extra.stored?.length ?? 0}`, entryId: "greet", threadId: start[1], status: "succeeded", output: "Done", metadata: body.metadata });
        if (extra.failRun) return reply({ error: { code: "internal", message: "fixture outage" } }, 500); return reply({ id: `run-${runs.length}`, entryId: "greet", threadId: start[1], status: "running", output: null }, 202); }
      const join = /^\/studio\/v1\/runs\/([^/]+)\/join$/.exec(url.pathname);
      if (join) return reply({ id: join[1], entryId: "greet", threadId: "thread-1", status: "succeeded", output: extra.output ?? "Done" });
      reply({ error: { code: "not_found", message: "Fixture route not found" } }, 404);
    })().catch(() => { res.writeHead(500); res.end(); });
  });
  const base = await listen(upstream);
  const posts: Array<{ url: string; authorization: string | null; body: Record<string, unknown> }> = [];
  const downloads: Array<{ url: string; authorization: string | null; redirect: unknown }> = [];
  const served = new Map<string, () => Response | Promise<Response>>();
  const transport: typeof fetch = async (input, init) => {
    const url = String(input), headers = new Headers(init?.headers);
    if (url === "https://login.botframework.com/v1/.well-known/openidconfiguration") return Response.json({ jwks_uri: "https://login.botframework.com/v1/.well-known/keys" });
    if (url === "https://login.botframework.com/v1/.well-known/keys") return Response.json({ keys: [{ ...pair.publicKey.export({ format: "jwk" }), kid: "fixture-key" }] });
    if (url === "https://login.microsoftonline.com/tenant-fixture/oauth2/v2.0/token") return Response.json({ access_token: accessToken, expires_in: 3600 });
    if (url.startsWith(`${SERVICE}v3/conversations/`)) {
      posts.push({ url, authorization: headers.get("authorization"), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
      return Response.json({ id: "reply-one" });
    }
    downloads.push({ url, authorization: headers.get("authorization"), redirect: init?.redirect });
    const reply = served.get(url);
    return reply ? reply() : new Response("missing", { status: 404 });
  };
  const mount = createTeamsChannelMount(config(configExtra), { env: { FIXTURE_TEAMS_APP_PASSWORD: password }, fetch: transport,
    upstream: { host: "127.0.0.1", port: Number(new URL(base).port), token: upstreamToken }, draining: () => false,
    ...(extra.inbox === undefined ? {} : { inbox: extra.inbox }) });
  const front = await startFrontServer({ host: "127.0.0.1", port: 0, tokenDigest: `sha256:${createHash("sha256").update(token).digest("hex")}`,
    upstream: { host: "127.0.0.1", port: Number(new URL(base).port), token: upstreamToken }, studioPage: false, auth: {},
    origins: new ServeOriginPolicy(["https://allowed.example"]), draining: () => false, mounts: [mount, ...SERVE_MOUNTS],
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }) });
  cleanups.push(async () => { await mount.close(20); await front.close(20); });
  const reply = (body: Buffer, type: string, extra: Record<string, string> = {}) => () => new Response(new Uint8Array(body), { headers: { "content-type": type, ...extra } });
  const postOnly = (value: unknown) => fetch(`http://127.0.0.1:${front.port}/channels/teams/greet`, { method: "POST",
    headers: { "content-type": "application/json", authorization: bearer() }, body: JSON.stringify(value) });
  const post = async (value: unknown) => { const response = await postOnly(value); await mount.settled(); return response; };
  return { post, postOnly, posts, runs, downloads, served, reply, password, accessToken, upstreamToken, mount };
}
type Fixture = Awaited<ReturnType<typeof serve>>;
const installation = createHash("sha256").update(JSON.stringify(["fixture-deployment", "fixture-app", "greet"])).digest("hex");
const refused = (f: Fixture, downloaded?: number) => {
  if (downloaded !== undefined) expect(f.downloads).toHaveLength(downloaded);
  expect(f.posts).toHaveLength(1);
  expect(f.posts[0]!.body).toMatchObject({ type: "message", text: REFUSAL });
  expect(f.runs).toEqual([]);
  const echoed = JSON.stringify(f.posts.map(post => post.body));
  for (const value of ["smba.trafficmanager.net/teams/v3/attachments", "sharepoint", "tempauth", f.accessToken, f.password]) expect(echoed).not.toContain(value);
};
const imagePart = { type: "image", data: png.toString("base64"), mimeType: "image/png" };

describe("Teams inbound files", () => {
  it("passes a pasted image as an inline image part after the text, fetched with the bot access token", async () => {
    const f = await serve(); f.served.set(IMAGE_URL, f.reply(png, "image/png"));
    expect((await f.post(activity([image()]))).status).toBe(200);
    expect(f.runs[0]!.input).toEqual([{ type: "text", text: "look" }, imagePart]);
    expect(f.downloads).toEqual([{ url: IMAGE_URL, authorization: `Bearer ${f.accessToken}`, redirect: "manual" }]);
    expect(f.posts).toHaveLength(1); expect(f.posts[0]!.body.text).toBe("Done");
  });

  it("passes an uploaded pdf (file download info) as a file part, fetched without the bot token", async () => {
    const f = await serve(); f.served.set(DOWNLOAD_URL, f.reply(pdf, "application/pdf"));
    await f.post(activity([download()]));
    expect(f.runs[0]!.input).toEqual([{ type: "text", text: "look" }, { type: "file", data: pdf.toString("base64"), mimeType: "application/pdf", filename: "report.pdf" }]);
    expect(f.downloads).toEqual([{ url: DOWNLOAD_URL, authorization: null, redirect: "manual" }]);
  });

  it("a file-only message starts a run with no text part and ignores the html copy of the message", async () => {
    const f = await serve(); f.served.set(IMAGE_URL, f.reply(png, "image/png"));
    await f.post(activity([image(), { contentType: "text/html", content: "<p>x</p>" }], ""));
    expect(f.runs[0]!.input).toEqual([imagePart]);
  });

  it("text-only messages keep a plain string input and download nothing", async () => {
    const f = await serve();
    await f.post(activity([], "<at>bot</at> Ada"));
    expect(f.runs[0]!.input).toBe("Ada"); expect(f.downloads).toEqual([]);
  });

  it("neither the access token nor the file url reaches the run input or the Studio calls", async () => {
    const f = await serve(); f.served.set(IMAGE_URL, f.reply(png, "image/png"));
    await f.post(activity([image()]));
    expect(JSON.stringify(f.runs)).not.toContain(f.accessToken); expect(JSON.stringify(f.runs)).not.toContain("trafficmanager");
  });

  it("follows a redirect inside the same host but not one to another host", async () => {
    const f = await serve(); f.served.set(IMAGE_URL, () => new Response(null, { status: 302, headers: { location: `${SERVICE}v3/attachments/a1/final` } }));
    f.served.set(`${SERVICE}v3/attachments/a1/final`, f.reply(png, "image/png"));
    await f.post(activity([image()]));
    expect(f.runs[0]!.input).toEqual([{ type: "text", text: "look" }, imagePart]);
    const g = await serve(); g.served.set(IMAGE_URL, () => new Response(null, { status: 302, headers: { location: "https://evil.example/x.png" } }));
    await g.post(activity([image()])); refused(g);
    expect(g.downloads.map(item => item.url)).toEqual([IMAGE_URL]);
  });

  const cases: Array<[string, (f: Fixture) => unknown[]]> = [
    ["an image over 10 MiB found while reading", f => { f.served.set(IMAGE_URL, f.reply(Buffer.alloc(10 * MIB + 1), "image/png")); return [image()]; }],
    ["an image whose content-length is over 10 MiB", f => { f.served.set(IMAGE_URL, f.reply(png, "image/png", { "content-length": String(10 * MIB + 1) })); return [image()]; }],
    ["five attachments", f => Array.from({ length: 5 }, (_unused, index) => { const url = `${SERVICE}v3/attachments/${index}`; f.served.set(url, f.reply(png, "image/png")); return image(url); })],
    ["a download of a type outside the allowlist", f => [download(DOWNLOAD_URL, "exe")]],
    ["an svg attachment", f => { f.served.set(IMAGE_URL, f.reply(png, "image/svg+xml")); return [image(IMAGE_URL, { contentType: "image/svg+xml" })]; }],
    ["a url on a host outside allowedServiceHosts", f => { f.served.set("https://evil.example/a.png", f.reply(png, "image/png")); return [image("https://evil.example/a.png")]; }],
    ["a download url on a host outside allowedServiceHosts", f => [download("https://files.evil.example/report.pdf")]],
    ["a plain http url", f => [image("http://smba.trafficmanager.net/teams/v3/attachments/a1")]],
    ["a url with a port", f => [image("https://smba.trafficmanager.net:8443/teams/v3/attachments/a1")]],
    ["a failed download", f => { f.served.set(IMAGE_URL, () => new Response("boom", { status: 500 })); return [image()]; }],
    ["a thrown download", f => { f.served.set(IMAGE_URL, () => { throw new Error(`socket ${f.accessToken}`); }); return [image()]; }],
    ["a sign-in page served with status 200", f => { f.served.set(IMAGE_URL, f.reply(Buffer.from("<html/>"), "text/html")); return [image()]; }],
    ["svg bytes pasted as a png", f => { f.served.set(IMAGE_URL, f.reply(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), "image/png")); return [image()]; }],
    ["html bytes pasted as a png under a generic type", f => { f.served.set(IMAGE_URL, f.reply(Buffer.from("<html><script>1</script></html>"), "application/octet-stream")); return [image()]; }],
    ["png bytes whose response says pdf", f => { f.served.set(IMAGE_URL, f.reply(png, "application/pdf")); return [image()]; }],
    ["an uploaded .pdf whose bytes are a png", f => { f.served.set(DOWNLOAD_URL, f.reply(png, "application/pdf")); return [download()]; }],
    ["one bad attachment among good ones", f => { f.served.set(IMAGE_URL, f.reply(png, "image/png")); return [image(), download(DOWNLOAD_URL, "exe")]; }]
  ];
  for (const [name, make] of cases) {
    it(`answers one fixed refusal and starts no run for ${name}`, async () => {
      const f = await serve(); const attachments = make(f);
      expect((await f.post(activity(attachments))).status).toBe(200);
      refused(f);
    });
  }

  it("sends the bot token only to the activity's own service host, even when another host is allowed", async () => {
    const f = await serve({ allowedServiceHosts: ["smba.trafficmanager.net", "*.sharepoint.com"] });
    const other = "https://attacker.sharepoint.com/x.png";
    f.served.set(other, f.reply(png, "image/png"));
    await f.post(activity([image(other)])); refused(f);
    expect(f.downloads).toEqual([]);
  });

  it("accepts a pasted image declared as image/* by the type the service answers with, and refuses a non-image answer", async () => {
    const f = await serve(); f.served.set(IMAGE_URL, f.reply(png, "image/png"));
    await f.post(activity([image(IMAGE_URL, { contentType: "image/*" })]));
    expect(f.runs[0]!.input).toEqual([{ type: "text", text: "look" }, imagePart]);
    const g = await serve(); g.served.set(IMAGE_URL, g.reply(pdf, "application/pdf"));
    await g.post(activity([image(IMAGE_URL, { contentType: "image/*" })])); refused(g);
  });

  it("a download that never finishes is refused when the time limit passes", async () => {
    const f = await serve({ inboundFiles: { timeoutMs: 50 } } as Partial<TeamsChannelConfig>);
    f.served.set(IMAGE_URL, () => new Promise<Response>(() => undefined));
    expect((await f.post(activity([image()]))).status).toBe(200);
    refused(f);
  });

  it("closing the mount during a download posts no refusal and starts no run", async () => {
    const f = await serve(); f.served.set(IMAGE_URL, () => new Promise<Response>(() => undefined));
    expect((await f.postOnly(activity([image()]))).status).toBe(200);
    await vi.waitFor(() => expect(f.downloads).toHaveLength(1));
    await f.mount.close(10);
    expect(f.posts).toEqual([]); expect(f.runs).toEqual([]);
  });

  it("limits can be set lower than the defaults and never higher", async () => {
    const f = await serve({ inboundFiles: { maxFiles: 1 } } as Partial<TeamsChannelConfig>);
    f.served.set(IMAGE_URL, f.reply(png, "image/png"));
    await f.post(activity([image(), image()])); refused(f);
    const g = await serve({ inboundFiles: { maxFileBytes: 8 } } as Partial<TeamsChannelConfig>);
    g.served.set(IMAGE_URL, g.reply(png, "image/png"));
    await g.post(activity([image()])); refused(g);
    for (const inboundFiles of [{ maxFiles: 5 }, { maxFiles: 0 }, { maxFileBytes: 10 * MIB + 1 }, { maxFileBytes: 0 }, { timeoutMs: 30_001 }, { timeoutMs: 0 }, "yes"]) {
      await expect(serve({ inboundFiles } as unknown as Partial<TeamsChannelConfig>)).rejects.toThrow();
    }
  });

  it("reads an uploaded file from the default file hosts (*.sharepoint.com) even when allowedServiceHosts does not list them", async () => {
    const f = await serve({ allowedServiceHosts: ["smba.trafficmanager.net"] }); f.served.set(DOWNLOAD_URL, f.reply(pdf, "application/pdf"));
    await f.post(activity([download()]));
    expect(f.runs[0]!.input).toEqual([{ type: "text", text: "look" }, { type: "file", data: pdf.toString("base64"), mimeType: "application/pdf", filename: "report.pdf" }]);
    expect(f.downloads).toEqual([{ url: DOWNLOAD_URL, authorization: null, redirect: "manual" }]);
  });

  it("a host in allowedServiceHosts is not a file host: an uploaded file from it is refused unless allowedFileHosts names it", async () => {
    const url = "https://files.corp.example/report.pdf?grant=fixture";
    const f = await serve({ allowedServiceHosts: ["smba.trafficmanager.net", "files.corp.example"] }); f.served.set(url, f.reply(pdf, "application/pdf"));
    await f.post(activity([download(url)])); refused(f); expect(f.downloads).toEqual([]);
    const g = await serve({ allowedServiceHosts: ["smba.trafficmanager.net"], allowedFileHosts: ["files.corp.example"] }); g.served.set(url, g.reply(pdf, "application/pdf"));
    await g.post(activity([download(url)]));
    expect(g.runs).toHaveLength(1); expect(g.downloads).toEqual([{ url, authorization: null, redirect: "manual" }]);
  });

  it("allowedFileHosts replaces the default list, and a host outside it is refused", async () => {
    const f = await serve({ allowedFileHosts: ["files.corp.example"] }); f.served.set(DOWNLOAD_URL, f.reply(pdf, "application/pdf"));
    await f.post(activity([download()])); refused(f); expect(f.downloads).toEqual([]);
  });

  it("the bot token never goes to a file host, and a file host is not a reply destination", async () => {
    const f = await serve({ allowedFileHosts: ["*.sharepoint.com", "smba.example.test"] });
    const other = "https://tenant.sharepoint.com/x.png"; f.served.set(other, f.reply(png, "image/png"));
    await f.post(activity([image(other)])); refused(f); expect(f.downloads).toEqual([]);
    const g = await serve({ allowedServiceHosts: ["smba.trafficmanager.net"], allowedFileHosts: ["*.sharepoint.com"] });
    const post = await g.postOnly({ ...activity([]), serviceUrl: "https://tenant.sharepoint.com/" });
    expect(post.status).toBe(400);
  });

  it("refuses an allowedFileHosts entry that is not a plain hostname", async () => {
    for (const allowedFileHosts of [["https://files.example.test"], ["files.example.test:8443"], ["files.example.test/path"], ["*"], ["*."], ["user@files.example.test"], [""], "files.example.test", [1]]) {
      await expect(serve({ allowedFileHosts } as unknown as Partial<TeamsChannelConfig>)).rejects.toThrow();
    }
  });

  it("a 200 KB image, past Studio's default body limit once encoded, reaches the run under the channel run-body limit", async () => {
    const big = Buffer.concat([PNG_MAGIC, Buffer.alloc(200_000, 1)]);
    const f = await serve(); f.served.set(IMAGE_URL, f.reply(big, "image/png"));
    expect((await f.post(activity([image()]))).status).toBe(200);
    expect(f.runs[0]!.input).toEqual([{ type: "text", text: "look" }, { type: "image", data: big.toString("base64"), mimeType: "image/png" }]);
  });

  it("a message with files from a tenant or user that is not allowed makes no download and no reply", async () => {
    const f = await serve(); f.served.set(IMAGE_URL, f.reply(png, "image/png"));
    const other = { ...activity([image()]), from: { id: "teams-two", aadObjectId: "aad-two" } };
    expect((await f.post(other)).status).toBe(403);
    const tenant = { ...activity([image()]), channelData: { tenant: { id: "tenant-other" } }, conversation: { id: "c2", conversationType: "personal", tenantId: "tenant-other" } };
    expect((await f.post(tenant)).status).toBe(403);
    expect(f.downloads).toEqual([]); expect(f.posts).toEqual([]); expect(f.runs).toEqual([]);
  });

  describe("restart recovery", () => {
    async function restarted(serveAgain: (f: Fixture) => void) {
      const inbox = new ChannelInbox(), stored: Array<Record<string, unknown>> = [];
      const first = await serve({}, { inbox, failRun: true, stored }); first.served.set(IMAGE_URL, first.reply(png, "image/png"));
      await first.post(activity([image()]));
      expect(first.runs).toHaveLength(1);
      expect(inbox.pending("teams", installation)[0]).toMatchObject({ runAttempted: true });
      await first.mount.close(20);
      const second = await serve({}, { inbox, stored }); serveAgain(second);
      await second.mount.settled();
      return { second, inbox };
    }

    it("adopts the run an attempted admission already started and delivers its reply, without downloading the files again", async () => {
      const { second } = await restarted(f => f.served.set(IMAGE_URL, () => new Response("gone", { status: 404 })));
      expect(second.downloads).toEqual([]); expect(second.runs).toEqual([]);
      expect(second.posts).toHaveLength(1); expect(second.posts[0]!.body.text).toBe("Done");
    });

    it("a file that can no longer be downloaded does not block an attempted admission, and starts no text-only run", async () => {
      const { second, inbox } = await restarted(() => undefined);
      expect(second.downloads).toEqual([]); expect(second.runs).toEqual([]);
      expect(second.posts.map(post => post.body.text)).toEqual(["Done"]);
      expect(inbox.pending("teams", installation)).toEqual([]);
    });
  });
});

describe("Teams graded fixes", () => {
  it("F4: a URL-only part is sent as one described markdown link Teams shows as a hyperlink, with no textFormat", async () => {
    const output = [{ type: "text", text: "The live dashboard chart is here:" },
      { type: "image", url: "https://dashboards.example.test/lakeside/visits.png", mimeType: "image/png" }];
    const f = await serve({}, { output });
    expect((await f.post(activity([], "<at>bot</at> show me the lakeside visits chart"))).status).toBe(200);
    expect(f.posts).toHaveLength(1);
    const body = f.posts[0]!.body;
    expect(body.type).toBe("message");
    expect(body.text).toBe("The live dashboard chart is here:\n\n[Open the visits image](https://dashboards.example.test/lakeside/visits.png)");
    expect(String(body.text)).not.toContain("[visits.png](");
    expect(body.textFormat).toBeUndefined();
    expect(body.attachments ?? []).toEqual([]);
    expect(f.downloads.filter(item => item.url.includes("dashboards.example.test"))).toEqual([]);
  });

  it("F4: the link label stays sanitised", async () => {
    const output = [{ type: "file", url: "https://example.test/files/a(1).pdf", filename: "a[b](c)*.pdf" }];
    const f = await serve({}, { output });
    expect((await f.post(activity([], "<at>bot</at> send the report"))).status).toBe(200);
    expect(f.posts).toHaveLength(1);
    expect(f.posts[0]!.body.text).toBe("[Open the abc PDF](https://example.test/files/a%281%29.pdf)");
    expect(f.posts[0]!.body.attachments ?? []).toEqual([]);
    expect(f.downloads.filter(item => item.url.includes("example.test/files"))).toEqual([]);
  });
});

describe("polish", () => {
  const pdfPart = (filename: string) => ({ type: "file", data: pdf.toString("base64"), mimeType: "application/pdf", filename });
  it("polish: s5 a URL-only part is one described markdown link, sent as it is with no textFormat", async () => {
    const output = [{ type: "text", text: "The live dashboard chart is here:" },
      { type: "image", url: "https://dashboards.example.test/lakeside/visits.png", mimeType: "image/png" }];
    const f = await serve({}, { output });
    expect((await f.post(activity([], "<at>bot</at> show me the lakeside visits chart"))).status).toBe(200);
    expect(f.posts.map(post => post.body)).toEqual([{ type: "message", text: "The live dashboard chart is here:\n\n[Open the visits image](https://dashboards.example.test/lakeside/visits.png)", replyToId: expect.any(String) }]);
  });
  it("polish: a link label drops ( ) [ ] and the href's spaces and parentheses are percent-encoded", async () => {
    const output = [{ type: "text", text: "Here:" }, { type: "file", url: "https://example.test/files/q3 (final).pdf", filename: "q3 [final] (v2).pdf" }];
    const f = await serve({}, { output });
    expect((await f.post(activity([], "<at>bot</at> send the report"))).status).toBe(200);
    expect(f.posts[0]!.body.text).toBe("Here:\n\n[Open the q3 final v2 PDF](https://example.test/files/q3%20%28final%29.pdf)");
  });
  it("polish: s6 a one-file type refusal says why it was not attached, then offers to paste the content as text", async () => {
    const f = await serve({}, { output: [{ type: "text", text: "The weekly ops report is attached." }, pdfPart("lakeside-weekly-report.pdf")] });
    expect((await f.post(activity([], "<at>bot</at> send the weekly report"))).status).toBe(200);
    expect(f.posts.map(post => post.body.text)).toEqual([
      "I couldn't attach lakeside-weekly-report\u200b.pdf: this app sends only PNG, JPEG or GIF images (up to 1 MB) in Teams. Want me to paste its content here as text?"]);
    expect(f.posts.some(post => post.body.attachments !== undefined)).toBe(false);
  });
  it("polish: the type refusal notice comes first and the agent's other text follows as it was", async () => {
    const f = await serve({}, { output: [{ type: "text", text: "The report" }, pdfPart("report.pdf")] });
    expect((await f.post(activity([], "<at>bot</at> send the report"))).status).toBe(200);
    expect(f.posts.map(post => post.body.text)).toEqual([
      "I couldn't attach report\u200b.pdf: this app sends only PNG, JPEG or GIF images (up to 1 MB) in Teams. Want me to paste its content here as text?\n\nThe report"]);
  });
  it("polish: a type refusal of several files keeps the Not attached notice", async () => {
    const f = await serve({}, { output: [{ type: "text", text: "The reports" }, pdfPart("a.pdf"), pdfPart("b.pdf")] });
    expect((await f.post(activity([], "<at>bot</at> send the reports"))).status).toBe(200);
    const text = String(f.posts[0]!.body.text);
    expect(text.startsWith("Not attached: 2 files.")).toBe(true);
    expect(text).not.toContain("Want me to paste");
  });
});

// Blind grade t13: s6 states the non-delivery and its reason before the offer; s5's link-only part is `name: url`, labelled as a link.
describe("t13-fix", () => {
  const pdfPart = (filename: string) => ({ type: "file", data: pdf.toString("base64"), mimeType: "application/pdf", filename });
  it("t13-fix C: s6 a one-file type refusal says the PDF was not attached and why before the offer to paste it", async () => {
    const f = await serve({}, { output: [{ type: "text", text: "The weekly ops report is attached." }, pdfPart("lakeside-weekly-report.pdf")] });
    expect((await f.post(activity([], "<at>bot</at> send the weekly report"))).status).toBe(200);
    expect(f.posts).toHaveLength(1);
    expect(f.posts.some(post => post.body.attachments !== undefined)).toBe(false);
    const text = String(f.posts[0]!.body.text).replace(/\u200b/g, "");
    const offer = text.search(/paste/i);
    const notDelivered = text.search(/(couldn't|could not|can't|cannot|didn't|did not) attach|(wasn't|was not|isn't|is not|not) (attached|sent)/i);
    const why = text.search(/sends only PNG, JPEG or GIF images \(up to 1 MB\) in Teams/i);
    expect(offer, "the offer to paste the content is kept").toBeGreaterThan(0);
    expect(notDelivered, "the non-delivery is stated").toBeGreaterThanOrEqual(0);
    expect(why, "the reason is stated").toBeGreaterThanOrEqual(0);
    expect(notDelivered, "the non-delivery comes before the offer").toBeLessThan(offer);
    expect(why, "the reason comes before the offer").toBeLessThan(offer);
    expect(text.indexOf("lakeside-weekly-report.pdf"), "the PDF is named before the offer").toBeGreaterThanOrEqual(0);
    expect(text.indexOf("lakeside-weekly-report.pdf")).toBeLessThan(offer);
    expect(text.startsWith("Want me to paste")).toBe(false);
  });
  it("t13-fix E-D1: s5 a link-only part is one markdown link labelled as something to open, with no bare address", async () => {
    const url = "https://dashboards.example.test/lakeside/visits.png";
    const output = [{ type: "text", text: "The live dashboard chart is here:" }, { type: "image", url, mimeType: "image/png" }];
    const f = await serve({}, { output });
    expect((await f.post(activity([], "<at>bot</at> show me the lakeside visits chart"))).status).toBe(200);
    expect(f.posts).toHaveLength(1);
    const body = f.posts[0]!.body, text = String(body.text);
    expect(text).not.toContain("[visits.png](");
    expect(text.startsWith("The live dashboard chart is here:\n\n")).toBe(true);
    const line = text.split("\n").find(row => row.includes(url));
    expect(line, "the URL is in the reply as the link target").toBeDefined();
    expect(line, "the shape is one markdown link, with no bare address beside it").toBe(`[Open the visits image](${url})`);
    expect(line, "the label says it is something to open, so it does not read as an attached file").toMatch(/^\[Open the /);
    expect(body.attachments ?? []).toEqual([]);
    expect(f.downloads.filter(item => item.url.includes("dashboards.example.test"))).toEqual([]);
  });
});

describe("round 4 RED", () => {
  it("r4 s5: a URL-only part is one descriptive markdown hyperlink, with no Link to label and no bare address", async () => {
    const output = [{ type: "text", text: "The live dashboard chart is here:" },
      { type: "image", url: "https://dashboards.example.test/lakeside/visits.png", mimeType: "image/png" }];
    const f = await serve({}, { output });
    expect((await f.post(activity([], "<at>bot</at> show me the lakeside visits chart"))).status).toBe(200);
    expect(f.posts.map(post => post.body)).toEqual([{
      type: "message", text: "The live dashboard chart is here:\n\n[Open the visits image](https://dashboards.example.test/lakeside/visits.png)", replyToId: expect.any(String),
    }]);
    expect(f.posts[0]!.body).not.toHaveProperty("textFormat");
    expect(f.downloads.filter(item => item.url.includes("dashboards.example.test"))).toEqual([]);
  });
});
