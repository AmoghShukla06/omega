import { createHmac, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { maskKnownCredentialValues } from "@omega/core";
import { StudioWorkerHost } from "@omega/studio";
import { StudioClient } from "@omega/studio-protocol/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startAgentServer, type AgentServerOptions } from "./agent-server.js";
import { ChannelInbox } from "./mounts/channel-inbox.js";
import * as slackChannels from "./mounts/channels-slack.js";
import * as gmailChannels from "./mounts/channels-gmail.js";
import * as teamsChannels from "./mounts/channels-teams.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  try { for (const close of cleanups.splice(0).reverse()) await close(); }
  finally { vi.restoreAllMocks(); vi.unstubAllEnvs(); }
});
const secret = () => randomBytes(32).toString("hex");
const entries = ["greet", "other"] as const;
const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...pair.publicKey.export({ format: "jwk" }), kid: "multi-entry-key", alg: "RS256", use: "sig" };
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const SERVICE = "https://smba.trafficmanager.net/teams/";
const slackConfig = (entryId: string): slackChannels.SlackChannelConfig => ({
  deploymentId: "multi-entry-fixture", entryId, teamId: "T-fixture", appId: `A-${entryId}`, botUserId: `U-bot-${entryId}`, requireMention: false,
  allowedChannels: ["C-fixture"], allowedUsers: ["U-one"],
  signingSecretRef: { env: `Multi_Slack_${entryId}_Signing` }, botTokenRef: { env: `Multi_Slack_${entryId}_Token` }
});
const gmailConfig = (entryId: string): gmailChannels.GmailChannelConfig => ({
  deploymentId: "multi-entry-fixture", entryId, address: `${entryId}@example.test`,
  pushAudience: `https://deployment.example/channels/gmail/${entryId}`, pushServiceAccount: "push@fixture.iam.gserviceaccount.com",
  allowedSenders: ["ada@example.test"], clientIdRef: { env: `Multi_Gmail_${entryId}_Client` },
  clientSecretRef: { env: `Multi_Gmail_${entryId}_Secret` }, refreshTokenRef: { env: `Multi_Gmail_${entryId}_Refresh` }
});
const teamsConfig = (entryId: string): teamsChannels.TeamsChannelConfig => ({
  deploymentId: "multi-entry-fixture", entryId, appId: `bot-${entryId}`, tenantId: "tenant-fixture",
  allowedTenants: ["tenant-fixture"], allowedUsers: ["aad-one"], appPasswordRef: { env: `Multi_Teams_${entryId}_Password` }
});
function credentials() {
  const slack = entries.map(slackConfig), gmail = entries.map(gmailConfig), teams = entries.map(teamsConfig);
  const names = [
    ...slack.flatMap(c => [c.signingSecretRef.env, c.botTokenRef.env]),
    ...gmail.flatMap(c => [c.clientIdRef.env, c.clientSecretRef.env, c.refreshTokenRef.env]),
    ...teams.map(c => c.appPasswordRef.env)
  ];
  return { slack, gmail, teams, names, env: Object.fromEntries(names.map(name => [name, secret()])) };
}
// A workflow whose author returns an object on purpose, built from the agent's answer.
const CARD = `import { agentStep, defineWorkflow, inputStep, outputStep } from "@omega/core";
import { app, greeter } from "./greet.ts";
export { app };
export const workflow = defineWorkflow({ id: "card", name: "Card", steps: [inputStep("input"), agentStep("greeter", greeter),
  outputStep("final", { input: { answer: "{{nodes.greeter.content}}" } })] });
`;
// Two agents that run at the same time, joined into one output.
const PAIR = `import { agent, agentStep, createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, workflowEdge } from "@omega/core";
import { functionModel } from "@omega/core/testing";
const asked = request => [...request.messages].reverse().find(message => message.role === "user").content;
const member = id => agent({ id, name: id, model: "pair", instructions: "Answer.", memory: false });
export const app = createOmega({ trace: new InMemoryTraceSink(), providers: [functionModel({ id: "pair", respond: request => request.agent.id + " read " + asked(request) })] });
export const workflow = defineWorkflow({ id: "pair", name: "Pair", steps: [inputStep("input"), agentStep("pricing", member("pricing")), agentStep("legal", member("legal")), outputStep("final")],
  edges: ["pricing", "legal"].flatMap(id => [workflowEdge("input", id), workflowEdge(id, "final")]) });
`;
/** Both entries run the greeter workflow; with `other` that entry runs the given module instead. */
async function fixture(other?: string) {
  const scratch = fileURLToPath(new URL("../../.omega/", import.meta.url));
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(path.join(scratch, "channels-multi-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  // Admission requires a contained module; package-local scratch also preserves workspace imports.
  await copyFile(new URL("../../fixtures/serve-fixture/entries/greet.ts", import.meta.url), path.join(dir, "greet.ts"));
  if (other !== undefined) await writeFile(path.join(dir, "other.ts"), other);
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({ name: "channels-multi-fixture",
    entries: entries.map(id => ({ id, kind: "workflow", module: id === "other" && other !== undefined ? "./other.ts" : "./greet.ts", export: "workflow" })) }));
  const token = secret(), storePath = path.join(dir, "studio.sqlite");
  const start = async (options: Partial<AgentServerOptions> = {}) => {
    const server = await startAgentServer({ projectPath: dir, token, port: 0, storePath, graceMs: 500, ...options });
    cleanups.push(() => server.close().then(() => undefined));
    return { server, client: new StudioClient({ baseUrl: server.url, token }) };
  };
  return { start };
}
function signed(raw: string, key: string) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  return { "content-type": "application/json", "x-slack-request-timestamp": timestamp,
    "x-slack-signature": `v0=${createHmac("sha256", key).update(`v0:${timestamp}:${raw}`).digest("hex")}` };
}
function slackEvent(c: slackChannels.SlackChannelConfig, text = `Slack ${c.entryId}`) {
  return { type: "event_callback", team_id: c.teamId, api_app_id: c.appId, event_id: "same-event-id",
    event: { type: "message", user: "U-one", channel: "C-fixture", channel_type: "channel", text, ts: "1700000000.001" } };
}
function jwt(claims: Record<string, unknown>) {
  const value = `${encode({ alg: "RS256", kid: jwk.kid })}.${encode({ exp: Math.floor(Date.now() / 1000) + 3600,
    nbf: Math.floor(Date.now() / 1000) - 10, ...claims })}`;
  return `Bearer ${value}.${sign("RSA-SHA256", Buffer.from(value), pair.privateKey).toString("base64url")}`;
}
const gmailAuth = (c: gmailChannels.GmailChannelConfig) => jwt({ iss: "https://accounts.google.com", aud: c.pushAudience,
  email: c.pushServiceAccount, email_verified: true });
const gmailPush = (c: gmailChannels.GmailChannelConfig, historyId: string) => ({ message: { messageId: `push-${historyId}`,
  data: Buffer.from(JSON.stringify({ emailAddress: c.address, historyId })).toString("base64") } });
const teamsAuth = (c: teamsChannels.TeamsChannelConfig) => jwt({ iss: "https://api.botframework.com", aud: c.appId });
const teamsActivity = (c: teamsChannels.TeamsChannelConfig) => ({ type: "message", id: "same-activity-id", channelId: "msteams", serviceUrl: SERVICE,
  conversation: { id: "conversation-one", conversationType: "channel", tenantId: "tenant-fixture" }, replyToId: "root-one",
  channelData: { tenant: { id: "tenant-fixture" } }, from: { id: "teams-one", aadObjectId: "aad-one" },
  recipient: { id: `28:${c.appId}` }, text: `Teams ${c.entryId}` });
function post(url: string, kind: string, entry: string, body: unknown, authorization: string) {
  return fetch(`${url}/channels/${kind}/${entry}`, { method: "POST", headers: { "content-type": "application/json", authorization }, body: JSON.stringify(body) });
}

/** Only loopback is real; all provider traffic is intercepted and unknown destinations fail closed. */
function providerTransport(c: ReturnType<typeof credentials>) {
  const original = globalThis.fetch;
  const slackPosts: Array<{ authorization: string | null; body: Record<string, unknown> }> = [];
  const gmailReplies: Array<{ entry: string; body: Record<string, unknown> }> = [], teamsReplies: string[] = [], teamsTexts: unknown[] = [];
  const state = { slackRefuses: false };
  const accessTokens = new Map(c.gmail.map(config => [config.entryId, secret()]));
  const teamsTokens = new Map(c.teams.map(config => [config.entryId, secret()]));
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === "127.0.0.1") return original(input, init);
    if (url.hostname === "slack.com" && url.pathname === "/api/chat.postMessage") {
      if (state.slackRefuses) return Response.json({ ok: false, error: "channel_not_found" });
      slackPosts.push({ authorization: new Headers(init?.headers).get("authorization"), body: JSON.parse(String(init?.body)) });
      return Response.json({ ok: true, ts: "1700000000.999" });
    }
    // A slow run shows a draft first; the final reply then replaces the text of that one message.
    if (url.hostname === "slack.com" && url.pathname === "/api/chat.update") {
      const authorization = new Headers(init?.headers).get("authorization"), draft = slackPosts.find(post => post.authorization === authorization);
      if (!draft) throw new Error("Unknown fixture Slack message");
      draft.body = { ...draft.body, text: (JSON.parse(String(init?.body)) as { text?: unknown }).text };
      return Response.json({ ok: true, ts: "1700000000.999" });
    }
    if (url.href === "https://www.googleapis.com/oauth2/v3/certs" || url.href === "https://login.botframework.com/v1/.well-known/keys") {
      return Response.json({ keys: [jwk] });
    }
    if (url.href === "https://login.botframework.com/v1/.well-known/openidconfiguration") {
      return Response.json({ jwks_uri: "https://login.botframework.com/v1/.well-known/keys" });
    }
    if (url.hostname === "oauth2.googleapis.com") {
      const body = new URLSearchParams(String(init?.body));
      const config = c.gmail.find(config => c.env[config.clientIdRef.env] === body.get("client_id"));
      if (!config) throw new Error("Unknown fixture OAuth client");
      expect(body.get("client_secret")).toBe(c.env[config.clientSecretRef.env]);
      expect(body.get("refresh_token")).toBe(c.env[config.refreshTokenRef.env]);
      return Response.json({ access_token: accessTokens.get(config.entryId), expires_in: 3600 });
    }
    if (url.hostname === "gmail.googleapis.com") {
      const auth = new Headers(init?.headers).get("authorization");
      const entry = c.gmail.find(config => auth === `Bearer ${accessTokens.get(config.entryId)}`)?.entryId;
      if (!entry) throw new Error("Unknown fixture mailbox");
      if (url.pathname.endsWith("/history")) return Response.json({ historyId: "101", history: [{ messagesAdded: [{ message: { id: "same-message-id" } }] }] });
      if (url.pathname.endsWith("/messages/send")) {
        gmailReplies.push({ entry, body: JSON.parse(String(init?.body)) }); return Response.json({ id: "sent" });
      }
      if (url.pathname.endsWith("/messages/same-message-id")) return Response.json({ id: "same-message-id", threadId: "same-gmail-thread", labelIds: ["INBOX"],
        payload: { mimeType: "text/plain", body: { data: Buffer.from(`Gmail ${entry}`).toString("base64url") }, headers: [
          { name: "From", value: "ada@example.test" }, { name: "Subject", value: "Question" }, { name: "Message-ID", value: "<same@example.test>" }
        ] } });
    }
    if (url.hostname === "login.microsoftonline.com") {
      const body = new URLSearchParams(String(init?.body)), config = c.teams.find(config => config.appId === body.get("client_id"));
      if (!config) throw new Error("Unknown fixture Teams app");
      expect(body.get("client_secret")).toBe(c.env[config.appPasswordRef.env]);
      return Response.json({ access_token: teamsTokens.get(config.entryId), expires_in: 3600 });
    }
    if (url.href.startsWith(SERVICE + "v3/")) {
      const auth = new Headers(init?.headers).get("authorization"), entry = c.teams.find(config => auth === `Bearer ${teamsTokens.get(config.entryId)}`)?.entryId;
      if (!entry) throw new Error("Unknown fixture Teams connector");
      // A typing activity is the working indicator, not a reply.
      const activity = JSON.parse(String(init?.body)) as { type?: unknown; text?: unknown };
      if (activity.type !== "typing") { teamsReplies.push(entry); teamsTexts.push(activity.text); }
      return Response.json({ id: "reply-one" });
    }
    throw new Error("Unexpected fixture provider URL");
  });
  return { slackPosts, gmailReplies, teamsReplies, teamsTexts, state };
}

function observeMounts() {
  const mounts: Array<{ close: unknown; inbox: ChannelInbox | undefined }> = [];
  const slack = slackChannels.resolveSlackChannel, gmail = gmailChannels.resolveGmailChannel, teams = teamsChannels.resolveTeamsChannel;
  vi.spyOn(slackChannels, "resolveSlackChannel").mockImplementation((...args) => {
    const factory = slack(...args);
    return options => { const mount = factory(options); mounts.push({ close: vi.spyOn(mount, "close"), inbox: options.inbox }); return mount; };
  });
  vi.spyOn(gmailChannels, "resolveGmailChannel").mockImplementation((...args) => {
    const factory = gmail(...args);
    return options => { const mount = factory(options); mounts.push({ close: vi.spyOn(mount, "close"), inbox: options.inbox }); return mount; };
  });
  vi.spyOn(teamsChannels, "resolveTeamsChannel").mockImplementation((...args) => {
    const factory = teams(...args);
    return options => { const mount = factory(options); mounts.push({ close: vi.spyOn(mount, "close"), inbox: options.inbox }); return mount; };
  });
  return mounts;
}

describe("multi-entry deployment channels", () => {
  it("two Slack apps verify their own secrets, run their own entries and retain independent delivery across restart", async () => {
    const c = credentials(), remote = providerTransport(c), f = await fixture();
    const options = { slack: c.slack, env: { ...process.env, ...c.env } };
    const { server, client } = await f.start(options);
    const send = (url: string, config: slackChannels.SlackChannelConfig, key = c.env[config.signingSecretRef.env]!) => {
      const raw = JSON.stringify(slackEvent(config));
      return fetch(`${url}/channels/slack/${config.entryId}`, { method: "POST", headers: signed(raw, key), body: raw });
    };
    expect((await send(server.url, c.slack[1]!, c.env[c.slack[0]!.signingSecretRef.env]!)).status).toBe(401);
    expect((await send(server.url, c.slack[0]!, c.env[c.slack[1]!.signingSecretRef.env]!)).status).toBe(401);
    for (const config of c.slack) expect((await send(server.url, config)).status).toBe(200);
    const answered = () => {
      expect(remote.slackPosts).toHaveLength(2);
      for (const config of c.slack) expect(remote.slackPosts).toContainEqual({ authorization: `Bearer ${c.env[config.botTokenRef.env]}`,
        body: expect.objectContaining({ text: `Hello, Slack ${config.entryId}` }) });
    };
    await vi.waitFor(answered, { timeout: 15_000 });
    const listed = await client.listRuns();
    expect(listed.runs.map(run => run.entryId).sort()).toEqual([...entries]);
    expect(server.slackState).toEqual(entries.map(entryId => ({ entryId, status: "enabled" })));
    for (const value of Object.values(c.env)) expect(JSON.stringify(server.slackState)).not.toContain(value);
    await server.close();
    const restarted = await f.start(options);
    for (const config of c.slack) expect((await send(restarted.server.url, config)).status).toBe(200);
    await restarted.server.drain();
    answered();
    expect((await restarted.client.listRuns()).runs).toHaveLength(2);
  });

  it("two Gmail mailboxes authenticate, seed separate cursors and route mail to their own entries", async () => {
    const c = credentials(), remote = providerTransport(c), f = await fixture();
    const cursors = vi.spyOn(ChannelInbox.prototype, "setCursor");
    const { server, client } = await f.start({ gmail: c.gmail, env: { ...process.env, ...c.env } });
    expect((await post(server.url, "gmail", "other", gmailPush(c.gmail[1]!, "100"), gmailAuth(c.gmail[0]!))).status).toBe(401);
    for (const config of c.gmail) expect((await post(server.url, "gmail", config.entryId, gmailPush(config, "100"), gmailAuth(config))).status).toBe(200);
    await vi.waitFor(() => expect(cursors).toHaveBeenCalledTimes(2));
    expect(new Set(cursors.mock.calls.map(call => call[1])).size).toBe(2);
    for (const config of c.gmail) expect((await post(server.url, "gmail", config.entryId, gmailPush(config, "101"), gmailAuth(config))).status).toBe(200);
    await vi.waitFor(() => expect(remote.gmailReplies).toHaveLength(2), { timeout: 15_000 });
    expect(remote.gmailReplies.map(reply => reply.entry).sort()).toEqual([...entries]);
    expect((await client.listRuns()).runs.map(run => run.entryId).sort()).toEqual([...entries]);
    for (const reply of remote.gmailReplies) {
      expect(reply.body.threadId).toBe("same-gmail-thread");
      const raw = Buffer.from(String(reply.body.raw), "base64url").toString("utf8");
      expect(Buffer.from(raw.split("\r\n\r\n")[1]!, "base64").toString("utf8")).toBe(`Hello, Gmail ${reply.entry}`);
    }
  });

  it("two Teams bots verify their own audiences and route activities to their own entries", async () => {
    const c = credentials(), remote = providerTransport(c), f = await fixture();
    const { server, client } = await f.start({ teams: c.teams, env: { ...process.env, ...c.env } });
    expect((await post(server.url, "teams", "other", teamsActivity(c.teams[1]!), teamsAuth(c.teams[0]!))).status).toBe(401);
    for (const config of c.teams) expect((await post(server.url, "teams", config.entryId, teamsActivity(config), teamsAuth(config))).status).toBe(200);
    await vi.waitFor(() => expect(remote.teamsReplies).toHaveLength(2), { timeout: 15_000 });
    expect(remote.teamsReplies.sort()).toEqual([...entries]);
    expect(remote.teamsTexts.sort()).toEqual(entries.map(entryId => `Hello, Teams ${entryId}`));
    expect((await client.listRuns()).runs.map(run => run.entryId).sort()).toEqual([...entries]);
    await server.drain();
    for (const config of c.teams) expect((await post(server.url, "teams", config.entryId, teamsActivity(config), teamsAuth(config))).status).toBe(503);
  });

  it("an object a workflow returns on purpose stays JSON on Slack and Teams", async () => {
    const c = credentials(), remote = providerTransport(c), f = await fixture(CARD);
    const { server } = await f.start({ slack: c.slack, teams: c.teams, env: { ...process.env, ...c.env } });
    const raw = JSON.stringify(slackEvent(c.slack[1]!)), key = c.env[c.slack[1]!.signingSecretRef.env]!;
    expect((await fetch(`${server.url}/channels/slack/other`, { method: "POST", headers: signed(raw, key), body: raw })).status).toBe(200);
    expect((await post(server.url, "teams", "other", teamsActivity(c.teams[1]!), teamsAuth(c.teams[1]!))).status).toBe(200);
    await vi.waitFor(() => expect(remote.teamsReplies).toHaveLength(1), { timeout: 15_000 });
    await server.drain();
    expect(remote.slackPosts.map(sent => sent.body.text)).toEqual(['{"answer":"Hello, Slack other"}']);
    expect(remote.teamsTexts).toEqual(['{"answer":"Hello, Teams other"}']);
  });

  it("agents that ran in parallel reply on Slack and Teams with both answers, not the joined records", async () => {
    const c = credentials(), remote = providerTransport(c), f = await fixture(PAIR);
    const { server } = await f.start({ slack: c.slack, teams: c.teams, env: { ...process.env, ...c.env } });
    const raw = JSON.stringify(slackEvent(c.slack[1]!)), key = c.env[c.slack[1]!.signingSecretRef.env]!;
    expect((await fetch(`${server.url}/channels/slack/other`, { method: "POST", headers: signed(raw, key), body: raw })).status).toBe(200);
    expect((await post(server.url, "teams", "other", teamsActivity(c.teams[1]!), teamsAuth(c.teams[1]!))).status).toBe(200);
    await vi.waitFor(() => expect(remote.teamsReplies).toHaveLength(1), { timeout: 15_000 });
    await server.drain();
    expect(remote.slackPosts.map(sent => sent.body.text)).toEqual(["*pricing*\n\npricing read Slack other\n\n*legal*\n\nlegal read Slack other"]);
    expect(remote.teamsTexts).toEqual(["**pricing**\n\npricing read Teams other\n\n**legal**\n\nlegal read Teams other"]);
  });

  it("a long answer Slack refused goes out after a restart as the recorded answer in several posts, with no second run", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const c = credentials(), remote = providerTransport(c), f = await fixture(), recorded = vi.spyOn(ChannelInbox.prototype, "recordOutput");
    const options = { slack: { ...c.slack[0]!, streaming: false }, env: { ...process.env, ...c.env } }, { server } = await f.start(options);
    const question = Array.from({ length: 1_500 }, (_unused, index) => `word${index}`).join(" ");
    const raw = JSON.stringify(slackEvent(c.slack[0]!, question)), key = c.env[c.slack[0]!.signingSecretRef.env]!;
    remote.state.slackRefuses = true;
    expect((await fetch(`${server.url}/channels/slack/greet`, { method: "POST", headers: signed(raw, key), body: raw })).status).toBe(200);
    await vi.waitFor(() => expect(recorded.mock.results.at(-1)?.value).toBe(`Hello, ${question}`), { timeout: 15_000 });
    await server.close();
    expect(remote.slackPosts).toEqual([]);
    remote.state.slackRefuses = false;
    const { client } = await f.start(options);
    // The answer has no line break, so a post can end anywhere; only the words count here.
    await vi.waitFor(() => expect(remote.slackPosts.map(sent => sent.body.text).join("").replaceAll(" ", "")).toBe(`Hello, ${question}`.replaceAll(" ", "")), { timeout: 15_000 });
    expect(remote.slackPosts.length).toBeGreaterThan(1);
    expect((await client.listRuns()).runs).toHaveLength(1);
  });

  it.each(["slack", "gmail", "teams"] as const)("duplicate %s entryIds fail with a fixed error before worker startup", async kind => {
    const c = credentials(), f = await fixture(), start = vi.spyOn(StudioWorkerHost, "start");
    const options = kind === "slack" ? { slack: [c.slack[0]!, { ...c.slack[1]!, entryId: "greet" }] }
      : kind === "gmail" ? { gmail: [c.gmail[0]!, { ...c.gmail[1]!, entryId: "greet" }] }
      : { teams: [c.teams[0]!, { ...c.teams[1]!, entryId: "greet" }] };
    await expect(f.start({ ...options, env: { ...process.env, ...c.env } })).rejects.toThrow(/^Duplicate channel entryId$/);
    expect(start).not.toHaveBeenCalled();
  });

  it.each([false, true])("every array element's credential names leave the worker env case-insensitively (explicit=%s)", async explicit => {
    const c = credentials(), f = await fixture(), start = vi.spyOn(StudioWorkerHost, "start");
    for (const name of c.names) {
      for (const alias of new Set([name, name.toUpperCase(), name.toLowerCase()])) vi.stubEnv(alias, c.env[name]!);
    }
    vi.stubEnv("MULTI_ENTRY_PUBLIC_SETTING", "retained");
    const { server } = await f.start({ slack: c.slack, gmail: c.gmail, teams: c.teams, ...(explicit ? { env: { ...process.env } } : {}) });
    const env = start.mock.calls.at(-1)?.[0]?.env;
    expect(env).toBeDefined();
    const names = new Set(c.names.map(name => name.toUpperCase()));
    expect(Object.keys(env ?? {}).filter(name => names.has(name.toUpperCase()))).toEqual([]);
    expect(env?.MULTI_ENTRY_PUBLIC_SETTING).toBe("retained");
    const masked = maskKnownCredentialValues(Object.values(c.env).join(":"));
    for (const value of Object.values(c.env)) {
      expect(Object.values(env ?? {})).not.toContain(value); expect(masked).not.toContain(value);
      expect(JSON.stringify(server.slackState)).not.toContain(value);
    }
  });

  it("all six mounts share one durable inbox and are closed once by drain and idempotent close", async () => {
    const c = credentials(), mounts = observeMounts(), f = await fixture();
    const { server } = await f.start({ slack: c.slack, gmail: c.gmail, teams: c.teams, env: { ...process.env, ...c.env } });
    expect(mounts).toHaveLength(6);
    expect(mounts[0]?.inbox).toBeInstanceOf(ChannelInbox);
    expect(new Set(mounts.map(mount => mount.inbox)).size).toBe(1);
    await server.drain(); await server.drain(); await server.close(); await server.close();
    for (const mount of mounts) { expect(mount.close).toHaveBeenCalledTimes(1); expect(mount.close).toHaveBeenCalledWith(500); }
  });

  it("startup failure closes every previously constructed mount", async () => {
    const c = credentials(), mounts = observeMounts(), f = await fixture();
    vi.spyOn(teamsChannels, "resolveTeamsChannel").mockImplementation(() => () => { throw new Error("Fixture mount failure"); });
    await expect(f.start({ slack: c.slack, gmail: c.gmail, teams: c.teams, env: { ...process.env, ...c.env } })).rejects.toThrow("Fixture mount failure");
    expect(mounts).toHaveLength(4);
    for (const mount of mounts) expect(mount.close).toHaveBeenCalledWith(0);
  });

  it("single-object configs preserve their routes and the scalar Slack state", async () => {
    const c = credentials(), f = await fixture();
    const { server } = await f.start({ slack: c.slack[0]!, gmail: c.gmail[0]!, teams: c.teams[0]!, env: { ...process.env, ...c.env } });
    const raw = JSON.stringify({ type: "url_verification", challenge: "single-object" });
    const response = await fetch(`${server.url}/channels/slack/greet`, { method: "POST", headers: signed(raw, c.env[c.slack[0]!.signingSecretRef.env]!), body: raw });
    expect(response.status).toBe(200); expect(await response.json()).toEqual({ challenge: "single-object" });
    expect((await post(server.url, "gmail", "greet", gmailPush(c.gmail[0]!, "100"), "")).status).toBe(401);
    expect((await post(server.url, "teams", "greet", teamsActivity(c.teams[0]!), "")).status).toBe(401);
    expect(server.slackState).toEqual({ status: "enabled" });
  });

  it("empty arrays mount no channels and expose an empty Slack state array", async () => {
    const f = await fixture(), { server } = await f.start({ slack: [], gmail: [], teams: [] });
    expect(server.slackState).toEqual([]);
    for (const kind of ["slack", "gmail", "teams"]) expect((await post(server.url, kind, "greet", {}, "")).status).toBe(401);
  });
});
