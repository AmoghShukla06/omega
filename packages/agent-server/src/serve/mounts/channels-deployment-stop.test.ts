import { createHash, createHmac, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { decodeWhatsAppMessages } from "@omega/gateway";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startAgentServer, type AgentServerOptions } from "../agent-server.js";
import { startFrontServer } from "../front-server.js";
import { ServeOriginPolicy } from "../origin-policy.js";
import { ChannelInbox, type ChannelInboxItem } from "./channel-inbox.js";
import { CHANNEL_STOP_RECHECK_MS } from "./channel-stop-hold.js";
import { createTelegramChannelMount } from "./channels-telegram.js";
import { createWhatsAppChannelMount } from "./channels-whatsapp.js";
import { SERVE_MOUNTS } from "./index.js";
import type { ServeMount } from "./types.js";

// `omega serve` wires Studio's deployment stop into the Slack, Teams and Gmail ingress gates, as it does for Telegram
// and WhatsApp. Teams and Gmail verify their bearer against Microsoft's and Google's signing keys, which this file
// serves from fixture keys through the global fetch; every other request goes through unchanged.
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); vi.restoreAllMocks(); });
const secret = () => randomBytes(32).toString("hex");
const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
const TEAMS_METADATA = "https://login.botframework.com/v1/.well-known/openidconfiguration";
const TEAMS_KEYS = "https://login.botframework.com/v1/.well-known/keys";
const GOOGLE_KEYS = "https://www.googleapis.com/oauth2/v3/certs";
const SERVICE = "https://smba.trafficmanager.net/teams/";
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
function jwt(kid: string, claims: Record<string, unknown>) {
  const value = `${encode({ alg: "RS256", kid })}.${encode(claims)}`;
  return `Bearer ${value}.${sign("RSA-SHA256", Buffer.from(value), pair.privateKey).toString("base64url")}`;
}
function signed(raw: string, key: string) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  return { "content-type": "application/json", "x-slack-request-timestamp": timestamp,
    "x-slack-signature": `v0=${createHmac("sha256", key).update(`v0:${timestamp}:${raw}`).digest("hex")}` };
}

describe("deployment stop on the Slack, Teams and Gmail serve mounts", () => {
  it("OMEGA_DEPLOYMENT_STOPPED=1 holds Slack and Teams messages (200 and one held reply each) and refuses Gmail ingress with 503 Deployment stopped", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-channels-stopped-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const realFetch = globalThis.fetch;
    // The held replies go to Slack and Teams: both are answered here, and recorded.
    const replies: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.startsWith("https://slack.com/api/")) { replies.push({ url, body: JSON.parse(String(init?.body)) as Record<string, unknown> }); return Response.json({ ok: true, ts: "1700000000.900" }); }
      if (url.startsWith("https://login.microsoftonline.com/")) return Response.json({ access_token: "fixture-teams-access-token", expires_in: 3600, token_type: "Bearer" });
      if (url.startsWith(SERVICE)) { replies.push({ url, body: JSON.parse(String(init?.body)) as Record<string, unknown> }); return Response.json({ id: "activity-held" }, { status: 201 }); }
      if (url === TEAMS_METADATA) return Response.json({ jwks_uri: TEAMS_KEYS });
      if (url === TEAMS_KEYS) return Response.json({ keys: [{ ...pair.publicKey.export({ format: "jwk" }), kid: "teams-fixture" }] });
      if (url === GOOGLE_KEYS) return Response.json({ keys: [{ ...pair.publicKey.export({ format: "jwk" }), kid: "gmail-fixture", alg: "RS256", use: "sig" }] },
        { headers: { "cache-control": "max-age=3600" } });
      return realFetch(input, init);
    });
    const signingSecret = secret(), now = Math.floor(Date.now() / 1000);
    const gmail = { deploymentId: "fixture-deployment", entryId: "greet", address: "agent@example.test",
      pushAudience: "https://deployment.example/channels/gmail/greet", pushServiceAccount: "push@fixture.iam.gserviceaccount.com",
      allowedSenders: ["ada@example.test"], clientIdRef: { env: "FIXTURE_GMAIL_CLIENT_ID" },
      clientSecretRef: { env: "FIXTURE_GMAIL_CLIENT_SECRET" }, refreshTokenRef: { env: "FIXTURE_GMAIL_REFRESH_TOKEN" } };
    const server = await startAgentServer({
      projectPath: fileURLToPath(new URL("../../../fixtures/serve-fixture", import.meta.url)),
      token: secret(), port: 0, storePath: path.join(dir, "server.sqlite"),
      env: { ...process.env, OMEGA_DEPLOYMENT_STOPPED: "1", FIXTURE_SLACK_SIGNING_SECRET: signingSecret, FIXTURE_SLACK_BOT_TOKEN: secret(),
        FIXTURE_TEAMS_APP_PASSWORD: secret(), FIXTURE_GMAIL_CLIENT_ID: secret(), FIXTURE_GMAIL_CLIENT_SECRET: secret(), FIXTURE_GMAIL_REFRESH_TOKEN: secret() },
      slack: { deploymentId: "fixture-deployment", entryId: "greet", teamId: "T-fixture", appId: "A-fixture", botUserId: "U-bot", requireMention: false,
        allowedChannels: ["C-fixture"], allowedUsers: ["U-one"], indicators: false,
        signingSecretRef: { env: "FIXTURE_SLACK_SIGNING_SECRET" }, botTokenRef: { env: "FIXTURE_SLACK_BOT_TOKEN" } },
      teams: { deploymentId: "fixture-deployment", entryId: "greet", appId: "fixture-app", tenantId: "tenant-fixture", indicators: false,
        allowedTenants: ["tenant-fixture"], allowedUsers: ["aad-one"], appPasswordRef: { env: "FIXTURE_TEAMS_APP_PASSWORD" } },
      gmail
    } as AgentServerOptions);
    cleanups.push(() => server.close().then(() => undefined));

    const slackEvent = JSON.stringify({ type: "event_callback", team_id: "T-fixture", api_app_id: "A-fixture", event_id: "Ev-stopped",
      event: { type: "message", user: "U-one", channel: "C-fixture", channel_type: "channel", text: "Ada", ts: "1700000000.001" } });
    // The boot-time stop names its actor through the stop state: the message is admitted and held, and told once why it waits.
    const slack = await fetch(`${server.url}/channels/slack/greet`, { method: "POST", headers: signed(slackEvent, signingSecret), body: slackEvent });
    expect(slack.status).toBe(200);
    expect(await slack.json()).toEqual({ ok: true });
    await vi.waitFor(() => expect(replies.filter(reply => reply.url.endsWith("/chat.postMessage")).map(reply => reply.body.text)).toEqual([expect.stringMatching(/^This agent is stopped by .+\. It will answer after it is resumed\.$/)]));

    const activity = { type: "message", id: "activity-stopped", channelId: "msteams", serviceUrl: SERVICE,
      conversation: { id: "conversation-one", conversationType: "channel", tenantId: "tenant-fixture" }, replyToId: "root-one",
      channelData: { tenant: { id: "tenant-fixture" } }, from: { id: "teams-one", aadObjectId: "aad-one" }, recipient: { id: "28:fixture-app" },
      text: "<at>bot</at> Ada" };
    const teams = await fetch(`${server.url}/channels/teams/greet`, { method: "POST", body: JSON.stringify(activity), headers: { "content-type": "application/json",
      authorization: jwt("teams-fixture", { iss: "https://api.botframework.com", aud: "fixture-app", exp: now + 3600, nbf: now - 10 }) } });
    expect(teams.status).toBe(200);
    expect(await teams.json()).toEqual({ ok: true });
    await vi.waitFor(() => expect(replies.filter(reply => reply.url.startsWith(SERVICE)).map(reply => reply.body.text)).toEqual([expect.stringMatching(/^This agent is stopped by .+\. It will answer after it is resumed\.$/)]));

    const push = { message: { messageId: "push-stopped", data: Buffer.from(JSON.stringify({ emailAddress: gmail.address, historyId: "100" })).toString("base64") } };
    const mail = await fetch(`${server.url}/channels/gmail/greet`, { method: "POST", body: JSON.stringify(push), headers: { "content-type": "application/json",
      authorization: jwt("gmail-fixture", { iss: "https://accounts.google.com", aud: gmail.pushAudience, email: gmail.pushServiceAccount, email_verified: true, exp: now + 3600 }) } });
    expect(mail.status).toBe(503);
    expect(await mail.json()).toEqual({ error: "Deployment stopped" });
  }, 60_000);
});

// Telegram and WhatsApp hold an admission queued before the stop the way Slack, Teams and Gmail do: it stays admitted
// and unattempted while the deployment is stopped, so Studio never refuses a run that the next start would dead-letter.
// A fake Studio records every call; its run replies `Re: <input>`, and a held join answers on release.
type ChannelMount = ServeMount & { settled(): Promise<void>; close(graceMs: number): Promise<void> };
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function listen(server: Server) {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  return (server.address() as AddressInfo).port;
}
async function fakeStudio() {
  const seen: Array<{ method: string; path: string; body: Record<string, unknown> }> = [];
  const threads: Array<{ id: string; entryId: string; metadata: Record<string, unknown> }> = [];
  const runs: Array<{ id: string; entryId: string; threadId: string; input: string }> = [];
  const held: Array<() => void> = [], state = { hold: false }, token = secret();
  const port = await listen(createServer((req, res) => {
    void (async () => {
      let raw = ""; for await (const chunk of req) raw += String(chunk);
      const url = new URL(req.url ?? "/", "http://fixture.invalid"), method = req.method ?? "GET", body = raw ? JSON.parse(raw) : {};
      seen.push({ method, path: url.pathname, body });
      const reply = (value: unknown, status = 200) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
      if (url.pathname === "/studio/v1/threads" && method === "GET") {
        const metadata = JSON.parse(url.searchParams.get("metadata") ?? "{}");
        const matches = threads.filter(thread => thread.entryId === url.searchParams.get("entry") && thread.metadata.channelKey === metadata.channelKey);
        return reply({ threads: matches, total: matches.length, nextOffset: null });
      }
      if (url.pathname === "/studio/v1/threads" && method === "POST") {
        const thread = { id: `thread-${threads.length + 1}`, entryId: body.entryId, metadata: body.metadata };
        threads.push(thread); return reply(thread, 201);
      }
      const getThread = /^\/studio\/v1\/threads\/([^/]+)$/.exec(url.pathname);
      if (getThread && method === "GET") {
        const thread = threads.find(candidate => candidate.id === getThread[1]);
        return reply(thread ?? { error: { code: "thread_not_found", message: "Fixture thread not found", details: { threadId: getThread[1] } } }, thread ? 200 : 404);
      }
      const start = /^\/studio\/v1\/threads\/([^/]+)\/runs$/.exec(url.pathname);
      if (start && method === "POST") {
        const run = { id: `run-${runs.length + 1}`, entryId: threads.find(thread => thread.id === start[1])!.entryId, threadId: start[1]!, input: String(body.input) };
        runs.push(run); return reply({ id: run.id, entryId: run.entryId, threadId: run.threadId, status: "running", output: null }, 202);
      }
      const join = /^\/studio\/v1\/runs\/([^/]+)\/join$/.exec(url.pathname);
      if (join) {
        const run = runs.find(candidate => candidate.id === join[1])!;
        const answer = () => reply({ id: run.id, entryId: run.entryId, threadId: run.threadId, status: "succeeded", output: `Re: ${run.input}` });
        if (state.hold) held.push(answer); else answer(); return;
      }
      reply({ error: { code: "not_found", message: "Fixture route not found" } }, 404);
    })().catch(() => { res.writeHead(500); res.end(); });
  }));
  const release = () => { state.hold = false; for (const answer of held.splice(0)) answer(); };
  cleanups.push(async () => { release(); });
  // The inputs of the runs Studio started, in order: one per run start (Studio's runOnThread).
  const started = () => runs.map(run => run.input);
  const joins = () => seen.filter(call => /^\/studio\/v1\/runs\/[^/]+\/join$/.test(call.path));
  return { port, token, seen, state, release, started, joins };
}

const telegramUpdate = (id: number, text: string) => ({ update_id: id,
  message: { message_id: id + 100, from: { id: 7 }, chat: { id: -1001, type: "supergroup" }, text } });
async function telegramFixture() {
  const studio = await fakeStudio(), inbox = new ChannelInbox(), state = { stopped: false };
  const botToken = `123456789:${secret()}`, secretToken = secret(), serveToken = secret();
  const posts: Array<{ url: string; body: Record<string, unknown> }> = [];
  const transport: typeof fetch = async (url, init) => {
    posts.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    return Response.json(String(url).endsWith("/sendChatAction") ? { ok: true, result: true } : { ok: true, result: { message_id: 900 } });
  };
  const mount: ChannelMount = createTelegramChannelMount({ indicators: false, deploymentId: "fixture-deployment", entryId: "greet", allowedChats: ["-1001"],
    botTokenRef: { env: "FIXTURE_TELEGRAM_BOT_TOKEN" }, secretTokenRef: { env: "FIXTURE_TELEGRAM_SECRET_TOKEN" } },
  { env: { FIXTURE_TELEGRAM_BOT_TOKEN: botToken, FIXTURE_TELEGRAM_SECRET_TOKEN: secretToken }, upstream: { host: "127.0.0.1", port: studio.port, token: studio.token },
    draining: () => false, stopped: () => state.stopped, fetch: transport, inbox });
  const front = await startFrontServer({ host: "127.0.0.1", port: 0,
    tokenDigest: `sha256:${createHash("sha256").update(serveToken).digest("hex")}`, upstream: { host: "127.0.0.1", port: studio.port, token: studio.token },
    studioPage: false, origins: new ServeOriginPolicy([]), draining: () => false,
    mounts: [{ name: "telegram-fixture", matches: c => mount.matches(c), access: c => mount.access(c), handle: c => mount.handle(c) }, ...SERVE_MOUNTS],
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }) });
  cleanups.push(async () => { studio.release(); await front.close(100); await mount.close(100); });
  const post = (id: number, text: string) => fetch(`http://127.0.0.1:${front.port}/channels/telegram/greet`, { method: "POST",
    headers: { "x-telegram-bot-api-secret-token": secretToken }, body: JSON.stringify(telegramUpdate(id, text)) });
  const replies = () => posts.filter(item => item.url.endsWith("/sendMessage")).map(item => item.body.text);
  return { studio, inbox, state, mount, post, replies };
}
/**
 * Two messages of one Telegram chat: the first run is in flight (its join held) when the second is admitted behind it,
 * then the deployment stops and the first run finishes. Returns the second, queued admission as the inbox stored it.
 */
async function queueBehindStop(f: Awaited<ReturnType<typeof telegramFixture>>) {
  const admit = vi.spyOn(f.inbox, "admit");
  f.studio.state.hold = true;
  expect((await f.post(1, "one")).status).toBe(200);
  await vi.waitFor(() => expect(f.studio.joins()).toHaveLength(1), { timeout: 10_000, interval: 20 });
  expect((await f.post(2, "two")).status).toBe(200);
  f.state.stopped = true;
  f.studio.release(); await f.mount.settled();
  expect(f.replies()).toEqual(["Re: one"]);
  return admit.mock.results[1]!.value as ChannelInboxItem;
}

const WHATSAPP = { deploymentId: "fixture-deployment", entryId: "greet", phoneNumberId: "123456789", allowedNumbers: ["15550001111"],
  verifyTokenRef: { env: "FIXTURE_WA_VERIFY" }, appSecretRef: { env: "FIXTURE_WA_SECRET" }, accessTokenRef: { env: "FIXTURE_WA_ACCESS" } };
// The mount's length-prefixed identity hash, so a test can place an admission in the inbox before the mount starts.
const waHash = (parts: readonly string[]) => createHash("sha256").update(parts.map(part => `${part.length}:${part}`).join("|")).digest("hex");
const WHATSAPP_INSTALLATION = waHash([WHATSAPP.deploymentId, "whatsapp", WHATSAPP.entryId, WHATSAPP.phoneNumberId]);
/** An admission a previous process stored and never attempted: it is pending when the next mount starts. */
function storedWhatsAppAdmission(inbox: ChannelInbox, id: string, from: string, text: string) {
  const [event] = decodeWhatsAppMessages(JSON.stringify({ entry: [{ changes: [{ value: { contacts: [], messages: [{ from, id, type: "text", text: { body: text } }] } }] }] }));
  return inbox.admit({ channel: "whatsapp", installation: WHATSAPP_INSTALLATION, eventId: id,
    threadKey: waHash([WHATSAPP.deploymentId, "whatsapp", WHATSAPP.entryId, from]), payload: event! });
}
async function whatsappFixture(inbox: ChannelInbox, stopped: boolean) {
  const studio = await fakeStudio(), state = { stopped };
  const posts: Array<{ url: string; body: Record<string, unknown> }> = [];
  const transport: typeof fetch = async (url, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    posts.push({ url: String(url), body });
    return Response.json(body.status === "read" ? { success: true } : { messages: [{ id: `outbound-${posts.length}` }] });
  };
  // The read receipt with the typing indicator stays on (the default), so a held admission is seen to send none.
  const mount: ChannelMount = createWhatsAppChannelMount(WHATSAPP, { env: { FIXTURE_WA_VERIFY: secret(), FIXTURE_WA_SECRET: secret(), FIXTURE_WA_ACCESS: secret() },
    upstream: { host: "127.0.0.1", port: studio.port, token: studio.token }, draining: () => false, stopped: () => state.stopped, fetch: transport, inbox });
  cleanups.push(async () => { studio.release(); await mount.close(100); });
  const receipts = () => posts.filter(item => item.body.status === "read");
  const replies = () => posts.filter(item => item.body.status !== "read").map(item => (item.body.text as { body?: unknown } | undefined)?.body);
  return { studio, state, mount, posts, receipts, replies };
}

describe("deployment stop holds queued Telegram and WhatsApp admissions", () => {
  it("a Telegram admission queued before a stop starts no run while stopped and runs once after resume", async () => {
    const f = await telegramFixture();
    const attempts = vi.spyOn(f.inbox, "recordRunAttempt"), deadLetter = vi.spyOn(f.inbox, "deadLetter");
    const queued = await queueBehindStop(f);
    // The first message was already past the gate; the queued one records no run attempt and Studio sees nothing of it.
    expect(f.studio.started()).toEqual(["one"]);
    expect(f.inbox.get(queued)).toMatchObject({ state: "admitted", runAttempted: false });
    const calls = f.studio.seen.length;
    await sleep(CHANNEL_STOP_RECHECK_MS + 500); // one stop check passes while still stopped
    expect(f.studio.seen).toHaveLength(calls);
    expect(f.studio.started()).toEqual(["one"]);
    expect(f.inbox.get(queued)?.runAttempted).toBe(false);
    expect(attempts).toHaveBeenCalledTimes(1);
    f.state.stopped = false;
    await vi.waitFor(() => expect(f.replies()).toEqual(["Re: one", "Re: two"]), { timeout: 15_000, interval: 100 });
    await f.mount.settled();
    expect(f.studio.started()).toEqual(["one", "two"]);
    expect(attempts).toHaveBeenCalledTimes(2);
    expect(deadLetter).not.toHaveBeenCalled();
    expect(f.inbox.get(queued)?.state).toBe("delivered");
  }, 40_000);

  it("a WhatsApp admission recovered at startup while stopped waits, unattempted, and runs after resume", async () => {
    const inbox = new ChannelInbox();
    const stored = storedWhatsAppAdmission(inbox, "wamid.stored-1", "15550001111", "Ada");
    expect(inbox.pending("whatsapp", WHATSAPP_INSTALLATION)).toHaveLength(1);
    const attempts = vi.spyOn(inbox, "recordRunAttempt"), deadLetter = vi.spyOn(inbox, "deadLetter");
    const f = await whatsappFixture(inbox, true);
    await sleep(CHANNEL_STOP_RECHECK_MS + 500); // the restart re-drive and one stop check pass while stopped
    // No Studio call (no thread lookup, no run start), no read receipt and no reply while held.
    expect(f.studio.seen).toEqual([]);
    expect(f.posts).toEqual([]);
    expect(attempts).not.toHaveBeenCalled();
    expect(inbox.get(stored)).toMatchObject({ state: "admitted", runAttempted: false });
    f.state.stopped = false;
    await vi.waitFor(() => expect(f.replies()).toEqual(["Re: Ada"]), { timeout: 15_000, interval: 100 });
    await f.mount.settled();
    expect(f.studio.started()).toEqual(["Ada"]);
    expect(f.receipts()).toHaveLength(1);
    expect(attempts).toHaveBeenCalledTimes(1);
    expect(deadLetter).not.toHaveBeenCalled();
    expect(inbox.get(stored)?.state).toBe("delivered");
  }, 40_000);

  it("a held Telegram conversation keeps message order after resume", async () => {
    const f = await telegramFixture();
    await queueBehindStop(f);
    expect(f.studio.started()).toEqual(["one"]);
    f.state.stopped = false;
    // A new message of the held conversation, admitted after the resume and before the next stop check, waits behind it.
    expect((await f.post(3, "three")).status).toBe(200);
    await vi.waitFor(() => expect(f.replies()).toEqual(["Re: one", "Re: two", "Re: three"]), { timeout: 15_000, interval: 100 });
    await f.mount.settled();
    expect(f.studio.started()).toEqual(["one", "two", "three"]);
  }, 40_000);

  it("close ends the Telegram and WhatsApp hold timers", async () => {
    const intervals = vi.spyOn(globalThis, "setInterval"), clears = vi.spyOn(globalThis, "clearInterval");
    // The stop hold's recheck: its `check` callback on the CHANNEL_STOP_RECHECK_MS interval.
    const holdTimers = () => intervals.mock.calls.flatMap((call, index) =>
      typeof call[0] === "function" && call[0].name === "check" && call[1] === CHANNEL_STOP_RECHECK_MS ? [intervals.mock.results[index]!.value as unknown] : []);
    const telegram = await telegramFixture();
    await queueBehindStop(telegram);
    expect(holdTimers()).toHaveLength(1);
    const inbox = new ChannelInbox();
    storedWhatsAppAdmission(inbox, "wamid.stored-2", "15550001111", "Ada");
    const whatsapp = await whatsappFixture(inbox, true);
    await vi.waitFor(() => expect(holdTimers()).toHaveLength(2), { timeout: 10_000, interval: 20 });
    const timers = holdTimers();
    await telegram.mount.close(0);
    await whatsapp.mount.close(0);
    const cleared = clears.mock.calls.map(call => call[0] as unknown);
    for (const timer of timers) expect(cleared).toContain(timer);
    expect(telegram.studio.started()).toEqual(["one"]);
    expect(whatsapp.studio.seen).toEqual([]);
  }, 40_000);
});
