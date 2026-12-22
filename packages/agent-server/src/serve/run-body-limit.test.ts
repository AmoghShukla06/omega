// A run created by a channel mount (Slack, Gmail, Teams) reaches Studio on its private port with the trusted run-body
// header, which lets the serve's Studio read an inline-media run request up to the channel caps. The front strips that
// header from every outside request, so a request from outside keeps Studio's 200,000-byte limit.
import { createHash, createHmac, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startAgentServer, type AgentServerOptions } from "./agent-server.js";
import { startFrontServer } from "./front-server.js";
import { ServeOriginPolicy } from "./origin-policy.js";
import type * as gmailChannels from "./mounts/channels-gmail.js";
import type * as slackChannels from "./mounts/channels-slack.js";
import type * as teamsChannels from "./mounts/channels-teams.js";

const HEADER = "x-omega-run-body-limit";
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  try { for (const close of cleanups.splice(0).reverse()) await close(); }
  finally { vi.restoreAllMocks(); vi.unstubAllEnvs(); }
});
const secret = () => randomBytes(32).toString("hex");
const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...pair.publicKey.export({ format: "jwk" }), kid: "run-body-key", alg: "RS256", use: "sig" };
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const SERVICE = "https://smba.trafficmanager.net/teams/";
const slackConfig: slackChannels.SlackChannelConfig = {
  deploymentId: "run-body-fixture", entryId: "greet", teamId: "T-fixture", appId: "A-greet", botUserId: "U-bot", requireMention: false,
  allowedChannels: ["C-fixture"], allowedUsers: ["U-one"], indicators: false, signingSecretRef: { env: "RunBody_Slack_Signing" }, botTokenRef: { env: "RunBody_Slack_Token" }
};
const gmailConfig: gmailChannels.GmailChannelConfig = {
  deploymentId: "run-body-fixture", entryId: "greet", address: "greet@example.test", pushAudience: "https://deployment.example/channels/gmail/greet",
  pushServiceAccount: "push@fixture.iam.gserviceaccount.com", allowedSenders: ["ada@example.test"],
  clientIdRef: { env: "RunBody_Gmail_Client" }, clientSecretRef: { env: "RunBody_Gmail_Secret" }, refreshTokenRef: { env: "RunBody_Gmail_Refresh" }
};
const teamsConfig: teamsChannels.TeamsChannelConfig = {
  deploymentId: "run-body-fixture", entryId: "greet", appId: "bot-greet", tenantId: "tenant-fixture", allowedTenants: ["tenant-fixture"],
  allowedUsers: ["aad-one"], indicators: false, appPasswordRef: { env: "RunBody_Teams_Password" }
};
const env = Object.fromEntries(["RunBody_Slack_Signing", "RunBody_Slack_Token", "RunBody_Gmail_Client", "RunBody_Gmail_Secret", "RunBody_Gmail_Refresh",
  "RunBody_Teams_Password"].map((name) => [name, secret()]));

async function fixture() {
  const scratch = fileURLToPath(new URL("../../.omega/", import.meta.url));
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(path.join(scratch, "run-body-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await copyFile(new URL("../../fixtures/serve-fixture/entries/greet.ts", import.meta.url), path.join(dir, "greet.ts"));
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({ name: "run-body-fixture", entries: [{ id: "greet", kind: "workflow", module: "./greet.ts", export: "workflow" }] }));
  const token = secret();
  return async (options: Partial<AgentServerOptions> = {}) => {
    const server = await startAgentServer({ projectPath: dir, token, port: 0, storePath: path.join(dir, "studio.sqlite"), graceMs: 500, env: { ...process.env, ...env }, ...options });
    cleanups.push(() => server.close().then(() => undefined));
    return { server, token };
  };
}
function jwt(claims: Record<string, unknown>) {
  const value = `${encode({ alg: "RS256", kid: jwk.kid })}.${encode({ exp: Math.floor(Date.now() / 1000) + 3600, nbf: Math.floor(Date.now() / 1000) - 10, ...claims })}`;
  return `Bearer ${value}.${sign("RSA-SHA256", Buffer.from(value), pair.privateKey).toString("base64url")}`;
}

/** Records each request the serve makes to its own Studio (loopback); provider traffic is faked and unknown destinations fail closed. */
function transport() {
  const original = globalThis.fetch;
  const studio: Array<{ method: string; path: string; header: string | null; origin: string; authorization: string | null }> = [];
  const replies = { slack: 0, gmail: 0, teams: 0 };
  const accessToken = secret(), teamsToken = secret();
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === "127.0.0.1") {
      const sent = new Headers(init?.headers);
      studio.push({ method: init?.method ?? "GET", path: url.pathname, header: sent.get(HEADER), origin: url.origin, authorization: sent.get("authorization") });
      return original(input, init);
    }
    if (url.hostname === "slack.com" && url.pathname === "/api/chat.postMessage") { replies.slack += 1; return Response.json({ ok: true, ts: "1700000000.999" }); }
    if (url.href === "https://www.googleapis.com/oauth2/v3/certs" || url.href === "https://login.botframework.com/v1/.well-known/keys") return Response.json({ keys: [jwk] });
    if (url.href === "https://login.botframework.com/v1/.well-known/openidconfiguration") return Response.json({ jwks_uri: "https://login.botframework.com/v1/.well-known/keys" });
    if (url.hostname === "oauth2.googleapis.com") return Response.json({ access_token: accessToken, expires_in: 3600 });
    if (url.hostname === "gmail.googleapis.com") {
      if (url.pathname.endsWith("/history")) return Response.json({ historyId: "101", history: [{ messagesAdded: [{ message: { id: "same-message-id" } }] }] });
      if (url.pathname.endsWith("/messages/send")) { replies.gmail += 1; return Response.json({ id: "sent" }); }
      if (url.pathname.endsWith("/messages/same-message-id")) return Response.json({ id: "same-message-id", threadId: "same-gmail-thread", labelIds: ["INBOX"],
        payload: { mimeType: "text/plain", body: { data: Buffer.from("Gmail greet").toString("base64url") }, headers: [
          { name: "From", value: "ada@example.test" }, { name: "Subject", value: "Question" }, { name: "Message-ID", value: "<same@example.test>" }] } });
    }
    if (url.hostname === "login.microsoftonline.com") return Response.json({ access_token: teamsToken, expires_in: 3600 });
    if (url.href.startsWith(SERVICE + "v3/")) { replies.teams += 1; return Response.json({ id: "reply-one" }); }
    throw new Error("Unexpected fixture provider URL");
  });
  return { studio, replies };
}
const runCreates = (calls: Array<{ method: string; path: string; header: string | null }>) =>
  calls.filter((call) => call.method === "POST" && /^\/studio\/v1\/(threads\/[^/]+\/)?runs(\/stream)?$/.test(call.path));

describe("run creation by a channel mount", () => {
  it("Slack sends the trusted run-body header on every run it creates, and on nothing else", async () => {
    const remote = transport(), start = await fixture();
    const { server } = await start({ slack: slackConfig });
    const raw = JSON.stringify({ type: "event_callback", team_id: "T-fixture", api_app_id: "A-greet", event_id: "e1",
      event: { type: "message", user: "U-one", channel: "C-fixture", channel_type: "channel", text: "Slack greet", ts: "1700000000.001" } });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const response = await globalThis.fetch(`${server.url}/channels/slack/greet`, { method: "POST", body: raw, headers: { "content-type": "application/json", "x-slack-request-timestamp": timestamp,
      "x-slack-signature": `v0=${createHmac("sha256", env.RunBody_Slack_Signing!).update(`v0:${timestamp}:${raw}`).digest("hex")}` } });
    expect(response.status).toBe(200);
    await vi.waitFor(() => expect(remote.replies.slack).toBe(1), { timeout: 15_000 });
    const creates = runCreates(remote.studio);
    expect(creates.length).toBeGreaterThan(0);
    expect(creates.map((call) => call.header)).toEqual(creates.map(() => "1"));
    expect(remote.studio.filter((call) => !creates.includes(call)).map((call) => call.header)).toEqual(remote.studio.filter((call) => !creates.includes(call)).map(() => null));
  });

  it("Gmail sends the trusted run-body header on every run it creates", async () => {
    const remote = transport(), start = await fixture();
    const { server } = await start({ gmail: gmailConfig });
    const auth = jwt({ iss: "https://accounts.google.com", aud: gmailConfig.pushAudience, email: gmailConfig.pushServiceAccount, email_verified: true });
    const push = (historyId: string) => globalThis.fetch(`${server.url}/channels/gmail/greet`, { method: "POST", headers: { "content-type": "application/json", authorization: auth },
      body: JSON.stringify({ message: { messageId: `push-${historyId}`, data: Buffer.from(JSON.stringify({ emailAddress: gmailConfig.address, historyId })).toString("base64") } }) });
    expect((await push("100")).status).toBe(200);
    expect((await push("101")).status).toBe(200);
    await vi.waitFor(() => expect(remote.replies.gmail).toBe(1), { timeout: 15_000 });
    const creates = runCreates(remote.studio);
    expect(creates.length).toBeGreaterThan(0);
    expect(creates.map((call) => call.header)).toEqual(creates.map(() => "1"));
  });

  it("Teams sends the trusted run-body header on every run it creates", async () => {
    const remote = transport(), start = await fixture();
    const { server } = await start({ teams: teamsConfig });
    const activity = { type: "message", id: "activity-one", channelId: "msteams", serviceUrl: SERVICE,
      conversation: { id: "conversation-one", conversationType: "channel", tenantId: "tenant-fixture" }, replyToId: "root-one",
      channelData: { tenant: { id: "tenant-fixture" } }, from: { id: "teams-one", aadObjectId: "aad-one" }, recipient: { id: `28:${teamsConfig.appId}` }, text: "Teams greet" };
    const response = await globalThis.fetch(`${server.url}/channels/teams/greet`, { method: "POST", headers: { "content-type": "application/json",
      authorization: jwt({ iss: "https://api.botframework.com", aud: teamsConfig.appId }) }, body: JSON.stringify(activity) });
    expect(response.status).toBe(200);
    await vi.waitFor(() => expect(remote.replies.teams).toBe(1), { timeout: 15_000 });
    const creates = runCreates(remote.studio);
    expect(creates.length).toBeGreaterThan(0);
    expect(creates.map((call) => call.header)).toEqual(creates.map(() => "1"));
  });
});

describe("a channel run with a photo, end to end", () => {
  const MiB = 1024 * 1024;
  /** A run request whose input is one inline PNG photo part of about `bytes` bytes of base64. */
  const photoRun = (bytes: number) => JSON.stringify({ input: { parts: [{ type: "image", mimeType: "image/png",
    data: Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), randomBytes(Math.floor(bytes * 3 / 4))]).toString("base64") }] } });

  it("the serve's Studio starts a 1 MiB photo run sent the way a channel mount sends it, and keeps 16 MiB as the ceiling", async () => {
    const remote = transport(), start = await fixture();
    const { server } = await start({ slack: slackConfig });
    const raw = JSON.stringify({ type: "event_callback", team_id: "T-fixture", api_app_id: "A-greet", event_id: "e-photo",
      event: { type: "message", user: "U-one", channel: "C-fixture", channel_type: "channel", text: "Slack greet", ts: "1700000000.002" } });
    const timestamp = String(Math.floor(Date.now() / 1000));
    expect((await globalThis.fetch(`${server.url}/channels/slack/greet`, { method: "POST", body: raw, headers: { "content-type": "application/json", "x-slack-request-timestamp": timestamp,
      "x-slack-signature": `v0=${createHmac("sha256", env.RunBody_Slack_Signing!).update(`v0:${timestamp}:${raw}`).digest("hex")}` } })).status).toBe(200);
    await vi.waitFor(() => expect(remote.replies.slack).toBe(1), { timeout: 15_000 });
    // The private Studio address and token the Slack mount's own client used for its run.
    const channel = runCreates(remote.studio)[0]!;
    expect(channel.authorization).toEqual(expect.any(String));
    const send = (body: string, trusted: boolean) => globalThis.fetch(`${channel.origin}/studio/v1/runs`, { method: "POST", body,
      headers: { "content-type": "application/json", authorization: channel.authorization!, prefer: "respond-async", "x-omega-preset-decision": JSON.stringify([{ id: null, readable: true }]), ...(trusted ? { [HEADER]: "1" } : {}) } });
    const photo = await send(photoRun(1 * MiB), true);
    expect(photo.status).toBe(202);
    const untrusted = await send(photoRun(1 * MiB), false);
    expect([untrusted.status, await untrusted.json()]).toEqual([413, { error: { code: "body_too_large", message: "request body exceeds 200000 bytes" } }]);
    const over = await send(photoRun(17 * MiB), true);
    expect([over.status, (await over.json() as { error?: { code?: string } }).error?.code]).toEqual([413, "body_too_large"]);
  }, 120_000);
});

describe("the front", () => {
  async function front() {
    const seen: Array<{ url: string; header: string | string[] | undefined; length: number }> = [];
    const upstream = createServer((req, res) => {
      let length = 0;
      req.on("data", (chunk: Buffer) => { length += chunk.length; });
      req.on("end", () => {
        seen.push({ url: req.url ?? "", header: req.headers[HEADER], length });
        res.writeHead(202, { "content-type": "application/json" }); res.end("{}");
      });
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => { upstream.closeAllConnections(); upstream.close(() => resolve()); }));
    const token = Buffer.alloc(32, 31).toString("base64url");
    const server = await startFrontServer({
      host: "127.0.0.1", port: 0, tokenDigest: `sha256:${createHash("sha256").update(token).digest("hex")}`,
      upstream: { host: "127.0.0.1", port: (upstream.address() as AddressInfo).port, token: Buffer.alloc(32, 32).toString("base64url") },
      origins: new ServeOriginPolicy([]), studioPage: false, draining: () => false, env: {},
      health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } })
    });
    cleanups.push(() => server.close(100));
    return { seen, send: (route: string, headers: Record<string, string>) => globalThis.fetch(`http://127.0.0.1:${server.port}${route}`, { method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}`, ...headers }, body: JSON.stringify({ input: "x" }) }) };
  }

  it("does not hand a caller's run-body header on to Studio", async () => {
    const { seen, send } = await front();
    for (const route of ["/studio/v1/runs", "/studio/v1/threads/t1/runs", "/studio/v1/threads/t1/runs/stream"]) await send(route, { [HEADER]: "1" });
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.map((call) => call.header)).toEqual(seen.map(() => undefined));
  });
});

describe("a request from outside", () => {
  const body = (bytes: number) => JSON.stringify({ input: "A".repeat(bytes) });
  it("keeps the 200,000-byte limit on the public run routes, with or without the trusted header, and on the A2A endpoint", async () => {
    transport();
    const { server, token } = await (await fixture())();
    const headers = { "content-type": "application/json", authorization: `Bearer ${token}` };
    const answers: unknown[] = [];
    for (const extra of [{}, { [HEADER]: "1" }]) {
      const response = await globalThis.fetch(`${server.url}/studio/v1/runs`, { method: "POST", headers: { ...headers, ...extra }, body: body(250_000) });
      answers.push([response.status, await response.json()]);
    }
    expect(answers).toEqual(Array(2).fill([413, { error: { code: "body_too_large", message: "request body exceeds 200000 bytes" } }]));
    const a2a = await globalThis.fetch(`${server.url}/a2a/greet`, { method: "POST", headers: { ...headers, "a2a-version": "1.0" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "SendMessage", params: { message: { messageId: "m1", role: "ROLE_USER", parts: [{ text: "A".repeat(250_000) }] } } }) });
    expect([a2a.status, await a2a.json()]).toEqual([413, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Request exceeds 200,000 bytes" } }]);
  });
});
