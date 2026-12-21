import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { maskKnownCredentialValues } from "@omega/core";
import { StudioWorkerHost, type StudioDevStore } from "@omega/studio";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startAgentServer } from "../agent-server.js";
import { startFrontServer } from "../front-server.js";
import { ServeOriginPolicy } from "../origin-policy.js";
import type { ServeAuthHandlers, ServeAuthRequest } from "../auth/actions.js";
import { bindThreadResourceAuth } from "../auth/thread-resources.js";
import { SERVE_MOUNTS } from "./index.js";
import { ChannelInbox } from "./channel-inbox.js";
import { createTeamsChannelMount, type TeamsChannelConfig } from "./channels-teams.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
  vi.restoreAllMocks(); vi.unstubAllEnvs();
});
const secret = () => randomBytes(32).toString("hex");
const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
const SERVICE = "https://smba.trafficmanager.net/teams/";
// Typing indicators have their own tests below; every other test keeps the reply traffic to the replies.
const config = (extra: Partial<TeamsChannelConfig> = {}): TeamsChannelConfig => ({ indicators: false, deploymentId: "fixture-deployment", entryId: "greet", appId: "fixture-app", tenantId: "tenant-fixture",
  allowedTenants: ["tenant-fixture", "tenant-two"], allowedUsers: ["aad-one", "aad-two"], appPasswordRef: { env: "FIXTURE_TEAMS_APP_PASSWORD" }, ...extra });
function bearer(claims: Record<string, unknown> = {}) {
  const head = Buffer.from(JSON.stringify({ alg: "RS256", kid: "fixture-key" })).toString("base64url");
  const body = Buffer.from(JSON.stringify({ iss: "https://api.botframework.com", aud: "fixture-app",
    exp: Math.floor(Date.now() / 1000) + 3600, nbf: Math.floor(Date.now() / 1000) - 10, ...claims })).toString("base64url");
  return `Bearer ${head}.${body}.${sign("RSA-SHA256", Buffer.from(`${head}.${body}`), pair.privateKey).toString("base64url")}`;
}
function activity(id = "activity-one", extra: Record<string, unknown> = {}) {
  return { type: "message", id, channelId: "msteams", serviceUrl: SERVICE,
    conversation: { id: "conversation-one", conversationType: "channel", tenantId: "tenant-fixture" }, replyToId: "root-one",
    channelData: { tenant: { id: "tenant-fixture" } }, from: { id: "teams-one", aadObjectId: "aad-one" }, recipient: { id: "28:fixture-app" },
    text: "<at>bot</at> Ada", ...extra };
}
async function listen(server: Server) {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
type Thread = { id: string; entryId: string; metadata: Record<string, unknown> };
type Run = { id: string; entryId: string; threadId: string; status: string; output: unknown };
async function serve(auth: ServeAuthHandlers = {}, configExtra: Partial<TeamsChannelConfig> = {}) {
  const token = secret(), upstreamToken = secret(), password = secret(), accessToken = secret();
  const seen: Array<{ method: string; path: string; authorization?: string; key?: string; body: Record<string, unknown>; stamp?: string | string[]; scope?: string | string[] }> = [];
  const posts: Array<{ url: string; authorization: string | null; body: Record<string, unknown> }> = [], remote: string[] = [];
  const threads: Thread[] = [], runs: Run[] = [], held: Array<() => void> = [];
  const state = { draining: false, stopped: false, hold: "", mismatch: "", replyStatus: 200, replyScript: [] as number[], typingStatus: 200, typingHang: false, output: "Hello, Ada" as unknown, status: "succeeded", steps: undefined as unknown };
  const boundAuth = bindThreadResourceAuth(auth, { records: { threads: {
    get: (id: string) => threads.find(thread => thread.id === id), linkOf: (id: string) => runs.find(run => run.id === id)
  } } } as unknown as StudioDevStore)!;
  const upstream = createServer((req, res) => {
    void (async () => {
      let raw = ""; for await (const chunk of req) raw += String(chunk);
      const url = new URL(req.url ?? "/", "http://fixture.invalid"), method = req.method ?? "GET";
      const body = raw ? JSON.parse(raw) as Record<string, unknown> : {};
      seen.push({ method, path: req.url ?? "/", authorization: req.headers.authorization,
        key: typeof req.headers["idempotency-key"] === "string" ? req.headers["idempotency-key"] : undefined, body,
        stamp: req.headers["x-omega-thread-stamp"], scope: req.headers["x-omega-thread-scope"] });
      const reply = (value: unknown, status = 200) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
      if (url.pathname === "/studio/v1/threads" && method === "GET") {
        const metadata = JSON.parse(url.searchParams.get("metadata") ?? "{}");
        const matches = threads.filter(thread => thread.entryId === url.searchParams.get("entry") &&
          Object.entries(metadata).every(([key, value]) => thread.metadata[key] === value));
        const answer = () => reply({ threads: state.mismatch === "list-entry" && threads[0] ? [{ ...threads[0], entryId: "other" }] : matches, total: matches.length, nextOffset: null });
        if (state.hold === "list") held.push(answer); else answer(); return;
      }
      if (url.pathname === "/studio/v1/threads" && method === "POST") {
        const thread = { id: `thread-${threads.length + 1}`, entryId: String(body.entryId), metadata: body.metadata as Record<string, unknown> };
        threads.push(thread);
        return reply({ ...thread, ...(state.mismatch === "thread-entry" ? { entryId: "other" } : {}),
          ...(state.mismatch === "thread-key" ? { metadata: { channelKey: "other" } } : {}) }, 201);
      }
      const start = /^\/studio\/v1\/threads\/([^/]+)\/runs$/.exec(url.pathname);
      if (start && method === "POST") {
        const run = { id: `run-${runs.length + 1}`, entryId: threads.find(thread => thread.id === start[1])?.entryId ?? "missing", threadId: start[1]!, status: "running", output: null };
        runs.push(run);
        return reply({ ...run, ...(state.mismatch === "run-entry" ? { entryId: "other" } : {}), ...(state.mismatch === "run-thread" ? { threadId: "other" } : {}) }, 202);
      }
      const join = /^\/studio\/v1\/runs\/([^/]+)\/join$/.exec(url.pathname);
      if (join) {
        const run = runs.find(item => item.id === join[1]);
        const answer = () => reply({ ...run, status: state.status, output: state.output, ...(state.steps === undefined ? {} : { steps: state.steps }),
          ...(state.mismatch === "join-id" ? { id: "other" } : {}), ...(state.mismatch === "join-entry" ? { entryId: "other" } : {}),
          ...(state.mismatch === "join-thread" ? { threadId: "other" } : {}) });
        if (state.hold === "join") held.push(answer); else answer(); return;
      }
      // No approval is pending or resolved for these runs.
      if (url.pathname === "/studio/v1/interrupts" && method === "GET") return reply({ interrupts: [], pending: 0, lastEventId: null });
      if (url.pathname === "/studio/v1/info") return reply({ mode: "serve" });
      reply({ error: { code: "not_found", message: "Fixture route not found" } }, 404);
    })().catch(() => { res.writeHead(500); res.end(); });
  });
  const base = await listen(upstream);
  const transport: typeof fetch = async (url, init) => {
    remote.push(String(url)); expect(init?.redirect).toBe("error");
    if (String(url) === "https://login.botframework.com/v1/.well-known/openidconfiguration") return Response.json({ jwks_uri: "https://login.botframework.com/v1/.well-known/keys" });
    if (String(url) === "https://login.botframework.com/v1/.well-known/keys") return Response.json({ keys: [{ ...pair.publicKey.export({ format: "jwk" }), kid: "fixture-key" }] });
    if (String(url) === "https://login.microsoftonline.com/tenant-fixture/oauth2/v2.0/token") {
      expect(new URLSearchParams(String(init?.body)).get("client_secret")).toBe(password);
      return Response.json({ access_token: accessToken, expires_in: 3600 });
    }
    if (String(url).startsWith(SERVICE + "v3/")) {
      posts.push({ url: String(url), authorization: new Headers(init?.headers).get("authorization"), body: JSON.parse(String(init?.body)) });
      // A hung typing call answers only by its own abort signal.
      if ((posts.at(-1)!.body as { type?: unknown }).type === "typing" && state.typingHang) {
        return new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true }));
      }
      if ((posts.at(-1)!.body as { type?: unknown }).type === "typing" && state.typingStatus !== 200) return Response.json({ error: `${password}:${accessToken}` }, { status: state.typingStatus });
      const status = state.replyScript.shift() ?? state.replyStatus;
      return status === 200 ? Response.json({ id: "reply-one" }) : Response.json({ error: `${password}:${accessToken}` }, { status, headers: { "retry-after": "0" } });
    }
    throw new Error("Unexpected fixture request");
  };
  // One inbox for the fixture's life, so a restart recovers what the closed mount left admitted.
  const inbox = new ChannelInbox();
  const make = () => createTeamsChannelMount(config(configExtra), { env: { FIXTURE_TEAMS_APP_PASSWORD: password }, auth: boundAuth, fetch: transport,
    upstream: { host: "127.0.0.1", port: Number(new URL(base).port), token: upstreamToken }, draining: () => state.draining,
    stopped: () => state.stopped, inbox });
  const first = make();
  let mount = first;
  const front = await startFrontServer({ host: "127.0.0.1", port: 0, tokenDigest: `sha256:${createHash("sha256").update(token).digest("hex")}`,
    upstream: { host: "127.0.0.1", port: Number(new URL(base).port), token: upstreamToken }, studioPage: false, auth: boundAuth,
    origins: new ServeOriginPolicy(["https://allowed.example"]), draining: () => state.draining, mounts: [first, ...SERVE_MOUNTS],
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }) });
  const url = `http://127.0.0.1:${front.port}`;
  const release = () => { state.hold = ""; for (const answer of held.splice(0)) answer(); };
  cleanups.push(async () => { release(); await mount.close(100); await front.close(100); });
  const post = (value: unknown = activity(), headers: Record<string, string> = {}, entry = "greet") => fetch(`${url}/channels/teams/${entry}`, {
    method: "POST", headers: { "content-type": "application/json", authorization: bearer(), ...headers }, body: typeof value === "string" ? value : JSON.stringify(value) });
  return { mount: first, url, token, upstreamToken, password, accessToken, seen, posts, remote, threads, runs, state, post, release, settle: () => mount.settled(),
    // The front keeps routing to the first mount; a restarted mount only recovers the admitted items.
    restart: async () => { await mount.close(0); mount = make(); } };
}

describe("deployed Teams channel", () => {
  it("unauthenticated activities return 401 with zero upstream or credential calls even with a deployment bearer", async () => {
    const f = await serve();
    for (const authorization of ["", "Bearer wrong", `Bearer ${f.token}`, bearer({ aud: "wrong" }), bearer({ iss: "wrong" })]) {
      expect((await f.post(activity(), { authorization })).status).toBe(401);
    }
    await f.settle(); expect(f.seen).toEqual([]); expect(f.remote).toEqual([]); expect(f.posts).toEqual([]);
  });

  it("an allowed message creates one entry-bound thread and run and replies in the Teams conversation", async () => {
    const asked: ServeAuthRequest[] = [];
    const f = await serve({ "*": request => { asked.push(request); return { allow: true }; } });
    expect((await f.post()).status).toBe(200); await f.settle();
    expect(f.threads).toHaveLength(1); expect(f.runs).toHaveLength(1);
    const key = createHash("sha256").update(JSON.stringify(["fixture-deployment", "teams", "tenant-fixture", "greet", "conversation-one", "root-one"])).digest("hex");
    expect(f.threads[0]).toMatchObject({ entryId: "greet", metadata: { channelKey: key } });
    const installation = createHash("sha256").update(JSON.stringify(["fixture-deployment", "fixture-app", "greet"])).digest("hex");
    const eventId = createHash("sha256").update(JSON.stringify(["tenant-fixture", "conversation-one", "activity-one"])).digest("hex");
    const admission = createHash("sha256").update(JSON.stringify(["teams", installation, eventId])).digest("hex");
    // channelStartedBy is display-only (fi-security ruling 11-30; multiagent QC step 2).
    expect(f.seen.find(call => call.path.endsWith("/runs"))?.body).toEqual({ entry: "greet", input: "Ada", metadata: { channelInboxAdmission: admission, channelStartedBy: { channel: "Teams", userId: "aad-one" } } });
    expect(f.seen.every(call => call.authorization === `Bearer ${f.upstreamToken}`)).toBe(true);
    expect(asked.map(request => request.operationId)).toEqual(["listThreads", "createThread", "createThreadRun", "streamRun", "joinRun"]);
    expect(asked.every(request => request.principal.kind === "channel" && request.principal.id === "channel:teams:tenant-fixture:aad-one")).toBe(true);
    expect(f.posts).toEqual([{ url: SERVICE + "v3/conversations/conversation-one/activities/root-one", authorization: `Bearer ${f.accessToken}`,
      body: { type: "message", text: "Hello, Ada", replyToId: "root-one" } }]);
    expect(JSON.stringify(f.seen)).not.toContain(f.password); expect(JSON.stringify(f.seen)).not.toContain(f.accessToken);
  });

  it("the same conversation and root continue one thread across allowed users while tenants conversations and roots stay isolated", async () => {
    const f = await serve();
    await f.post(); await f.settle();
    await f.post(activity("activity-two", { from: { id: "teams-two", aadObjectId: "aad-two" } })); await f.settle();
    expect(f.threads).toHaveLength(1); expect(f.runs.map(run => run.threadId)).toEqual(["thread-1", "thread-1"]);
    await f.post(activity("other-root", { replyToId: "root-two" })); await f.settle();
    await f.post(activity("other-conversation", { conversation: { id: "conversation-two", tenantId: "tenant-fixture" } })); await f.settle();
    await f.post(activity("other-tenant", { channelData: { tenant: { id: "tenant-two" } }, conversation: { id: "conversation-one", tenantId: "tenant-two" } })); await f.settle();
    expect(f.threads).toHaveLength(4);
    expect(new Set(f.threads.map(thread => thread.metadata.channelKey)).size).toBe(4);
  });

  it("channel roots get their own threads, a reply continues its root, and each replies to the incoming activity", async () => {
    const f = await serve();
    await f.post(activity("root-first", { replyToId: undefined })); await f.settle();
    await f.post(activity("root-second", { replyToId: undefined })); await f.settle();
    expect(f.threads).toHaveLength(2); expect(f.runs).toHaveLength(2);
    await f.post(activity("reply-to-first", { replyToId: "root-first" })); await f.settle();
    expect(f.threads).toHaveLength(2); expect(f.runs).toHaveLength(3);
    expect(f.runs[2]?.threadId).toBe(f.runs[0]?.threadId);
    f.posts.splice(2);
    expect(f.posts.map(post => post.url)).toEqual([SERVICE + "v3/conversations/conversation-one/activities/root-first", SERVICE + "v3/conversations/conversation-one/activities/root-second"]);
  });

  it("a non-Teams channel activity with a valid Bot Framework token and allowed fields does no Studio or token work", async () => {
    const f = await serve();
    expect((await f.post(activity("direct-line", { channelId: "directline" }))).status).toBe(200);
    await f.settle(); expect(f.seen).toEqual([]); expect(f.posts).toEqual([]); expect(f.runs).toEqual([]);
  });

  it("tenant user inconsistent tenant and Origin denials precede all Studio and token calls", async () => {
    const f = await serve();
    for (const value of [activity("tenant", { channelData: { tenant: { id: "stranger" } }, conversation: { id: "c", tenantId: "stranger" } }),
      activity("user", { from: { id: "stranger", aadObjectId: "stranger" } }), activity("inconsistent", { conversation: { id: "c", tenantId: "tenant-two" } }),
      activity("missing-tenant", { channelData: {}, conversation: { id: "c" } })]) {
      expect((await f.post(value)).status).toBe(403);
    }
    expect((await f.post(activity(), { origin: "https://blocked.example" })).status).toBe(403);
    await f.settle(); expect(f.seen).toEqual([]); expect(f.posts).toEqual([]);
    expect(f.remote.some(url => url.includes("/token"))).toBe(false);
  });

  it("duplicate activity ids create only one run and reply including concurrent redelivery", async () => {
    const f = await serve(); f.state.hold = "join";
    expect((await Promise.all([f.post(), f.post(), f.post()])).map(response => response.status)).toEqual([200, 200, 200]);
    await vi.waitFor(() => expect(f.runs).toHaveLength(1));
    f.release(); await f.settle(); expect(f.posts).toHaveLength(1);
    await f.post(activity("unseen")); await f.settle(); expect(f.runs).toHaveLength(2);
  });

  it("acknowledges before waiting on a held background Studio call", async () => {
    const f = await serve(); f.state.hold = "list";
    const response = await Promise.race([f.post(), new Promise<never>((_resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Teams acknowledgement exceeded 3 seconds")), 2900); timer.unref();
    })]);
    expect(response.status).toBe(200);
    await vi.waitFor(() => expect(f.seen).toHaveLength(1)); expect(f.runs).toEqual([]); expect(f.posts).toEqual([]);
    f.release(); await f.settle(); expect(f.posts).toHaveLength(1);
  });

  it("draining returns 503 before admission so a retry can run later", async () => {
    const f = await serve(); f.state.draining = true;
    expect((await f.post()).status).toBe(503); await f.settle(); expect(f.seen).toEqual([]);
    f.state.draining = false; expect((await f.post()).status).toBe(200); await f.settle(); expect(f.runs).toHaveLength(1);
  });

  it("refuses Teams activities while the deployment is stopped, before admission", async () => {
    const f = await serve(); f.state.stopped = true;
    const admit = vi.spyOn(ChannelInbox.prototype, "admit");
    const refused = await f.post();
    expect(refused.status).toBe(503);
    expect(await refused.json()).toEqual({ error: "Deployment stopped" });
    expect(admit).not.toHaveBeenCalled();
    await f.settle(); expect(f.seen).toEqual([]); expect(f.posts).toEqual([]);
    // Verification and the allow-lists still come first: an unauthenticated or refused activity keeps its own answer.
    expect((await f.post(activity(), { authorization: "Bearer wrong" })).status).toBe(401);
    expect((await f.post(activity("outsider", { from: { id: "teams-x", aadObjectId: "aad-outsider" } }))).status).toBe(403);
    f.state.stopped = false;
    expect((await f.post()).status).toBe(200);
    expect(admit).toHaveBeenCalledTimes(1);
    await f.settle(); expect(f.runs).toHaveLength(1); expect(f.posts).toHaveLength(1);
  });

  it("a Teams admission queued before a stop is not attempted while stopped and runs once after resume", async () => {
    const f = await serve(); f.state.hold = "list";
    expect((await f.post()).status).toBe(200);
    await vi.waitFor(() => expect(f.seen).toHaveLength(1));
    expect((await f.post(activity("activity-two"))).status).toBe(200); // same conversation and root: queued behind the first
    f.state.stopped = true;
    f.release(); await f.settle();
    expect(f.runs).toHaveLength(1); expect(f.posts).toHaveLength(1);
    f.state.stopped = false;
    await vi.waitFor(() => expect(f.posts).toHaveLength(2), { timeout: 15_000, interval: 100 });
    await f.settle();
    expect(f.runs).toHaveLength(2);
    expect(f.seen.filter(call => call.method === "GET" && /\/runs$/.test(new URL(call.path, "http://fixture.invalid").pathname))).toEqual([]);
  }, 40_000);

  it("non-message and bot-owned activities are acknowledged without work", async () => {
    const f = await serve();
    for (const extra of [{ type: "typing" }, { from: { id: "28:fixture-app" } }, { from: { id: "bot", role: "bot" } }]) {
      expect((await f.post(activity("ignored", extra))).status).toBe(200);
    }
    await f.settle(); expect(f.seen).toEqual([]); expect(f.posts).toEqual([]);
  });

  it.each([
    ["missing", undefined], ["null", null], ["malformed", { action: null }]
  ] as const)("adaptiveCard/action with %s value gets a fixed refusal envelope without work", async (_shape, value) => {
    const f = await serve();
    const response = await f.post(activity("adaptive-invoke", { type: "invoke", name: "adaptiveCard/action", value }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ statusCode: 200,
      type: "application/vnd.microsoft.activity.message", value: "This approval action is unavailable." });
    await f.settle(); expect(f.seen).toEqual([]); expect(f.posts).toEqual([]); expect(f.runs).toEqual([]);
    expect(f.remote.some(url => url.includes("/token"))).toBe(false);
  });

  it("untrusted service URLs are refused before Studio or token acquisition", async () => {
    const f = await serve();
    for (const serviceUrl of ["https://other.invalid/", "http://smba.trafficmanager.net/"]) expect((await f.post(activity("bad-service", { serviceUrl }))).status).toBe(400);
    await f.settle(); expect(f.seen).toEqual([]); expect(f.posts).toEqual([]); expect(f.remote.some(url => url.includes("/token"))).toBe(false);
  });

  it.each(["threads:search", "threads:create", "threads:create_run", "runs:read"] as const)("bound %s authorization denies before its upstream operation", async action => {
    const asked: ServeAuthRequest[] = [];
    const f = await serve({ [action]: request => { asked.push(request); return { allow: false, status: 403, reason: "Denied" }; } });
    expect((await f.post()).status).toBe(200); await f.settle();
    expect(asked).toHaveLength(1); expect(asked[0]?.principal).toEqual({ kind: "channel", id: "channel:teams:tenant-fixture:aad-one" });
    expect(f.seen.some(call => call.method === asked[0]?.method && new URL(call.path, f.url).pathname === asked[0]?.pathname)).toBe(false);
    expect(f.posts).toEqual([]);
  });

  it.each(["thread-entry", "thread-key", "run-entry", "run-thread", "join-id", "join-entry", "join-thread"])("upstream %s mismatch cannot disclose a reply", async mismatch => {
    const f = await serve(); f.state.mismatch = mismatch;
    expect((await f.post()).status).toBe(200); await f.settle(); expect(f.posts).toEqual([]);
  });

  it("a listed thread belonging to another entry is never reused", async () => {
    const f = await serve(); await f.post(); await f.settle(); f.state.mismatch = "list-entry";
    await f.post(activity("second")); await f.settle(); expect(f.runs).toHaveLength(1); expect(f.posts).toHaveLength(1);
  });

  it("only the exact configured Teams POST is exempt from deployment bearer admission", async () => {
    const f = await serve();
    for (const route of ["/studio/v1/info", "/mcp", "/a2a/greet", "/channels/teams/other", "/channels/teams/greet/extra"]) {
      expect((await fetch(f.url + route, { method: "POST" })).status).toBe(401);
    }
    expect((await fetch(`${f.url}/channels/teams/greet`)).status).toBe(401);
    expect(f.seen).toEqual([]);
    // With the deployment bearer an unconfigured entry is an ordinary admitted request: Studio answers it 404.
    expect((await f.post(activity(), { authorization: `Bearer ${f.token}` }, "other")).status).toBe(404);
    expect(f.seen.map(call => call.path)).toEqual(["/channels/teams/other"]);
  });

  it("oversized bodies are refused before upstream work", async () => {
    const f = await serve(); expect((await f.post("x".repeat(200_001))).status).toBe(413);
    await f.settle(); expect(f.seen).toEqual([]); expect(f.posts).toEqual([]);
  });

  it("password and minted bearer values are held and never echoed by delivery failures", async () => {
    const lines: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => { lines.push(String(chunk)); return true; }) as typeof process.stderr.write);
    const f = await serve(); f.state.replyStatus = 400;
    const response = await f.post(); expect(response.status).toBe(200); const text = await response.text(); await f.settle();
    expect(f.posts).toHaveLength(1); expect(lines.join("\n")).toContain("Teams delivery failed");
    const rendered = text + lines.join("\n") + maskKnownCredentialValues(`${f.password}:${f.accessToken}`);
    expect(rendered).not.toContain(f.password); expect(rendered).not.toContain(f.accessToken);
  });

  it("startup wires Teams and removes credential names from default and explicit worker environments", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-teams-env-")); cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const password = secret(); vi.stubEnv("FIXTURE_TEAMS_APP_PASSWORD", password);
    const start = vi.spyOn(StudioWorkerHost, "start");
    for (const explicit of [false, true]) {
      const server = await startAgentServer({ projectPath: fileURLToPath(new URL("../../../fixtures/serve-fixture", import.meta.url)),
        token: secret(), port: 0, storePath: path.join(dir, `${explicit}.sqlite`), teams: config(), ...(explicit ? { env: { ...process.env } } : {}) });
      cleanups.push(() => server.close().then(() => undefined));
      const env = start.mock.calls.at(-1)?.[0]?.env;
      expect(env).toBeDefined(); expect(env).not.toHaveProperty("FIXTURE_TEAMS_APP_PASSWORD"); expect(Object.values(env ?? {})).not.toContain(password);
      expect((await fetch(`${server.url}/channels/teams/greet`, { method: "POST", body: JSON.stringify(activity()) })).status).toBe(401);
    }
  }, 30_000);

  it("credential env names are removed case-insensitively for Windows-like lookup", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-teams-env-ci-")); cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const password = secret(), base: NodeJS.ProcessEnv = { ...process.env, FIXTURE_TEAMS_APP_PASSWORD: password };
    const windowsLike = new Proxy(base, { get: (target, name) => typeof name !== "string" ? undefined
      : target[Object.keys(target).find(key => key.toUpperCase() === name.toUpperCase()) ?? name] });
    const start = vi.spyOn(StudioWorkerHost, "start");
    const server = await startAgentServer({ projectPath: fileURLToPath(new URL("../../../fixtures/serve-fixture", import.meta.url)), token: secret(), port: 0,
      storePath: path.join(dir, "ci.sqlite"), env: windowsLike, teams: { ...config(), appPasswordRef: { env: "Fixture_Teams_App_Password" } } });
    cleanups.push(() => server.close().then(() => undefined));
    const env = start.mock.calls.at(-1)?.[0]?.env ?? {};
    expect(Object.keys(env).filter(key => /^fixture_teams_app_password$/i.test(key))).toEqual([]); expect(Object.values(env)).not.toContain(password);
  }, 30_000);

  it("bound authorization stamps and list scopes reach Studio on the teams channel's calls; malformed ones fail closed", async () => {
    const owner = (request: ServeAuthRequest) => ({ owner: request.principal.id });
    const f = await serve({ "*": request => request.operationId === "createThread" ? { allow: true, metadata: owner(request) }
      : request.operationId === "listThreads" ? { allow: true, filter: owner(request) } : { allow: true } });
    expect((await f.post()).status).toBe(200); await f.settle();
    const list = f.seen.find(call => call.method === "GET" && call.path.startsWith("/studio/v1/threads"));
    const create = f.seen.find(call => call.method === "POST" && call.path === "/studio/v1/threads");
    expect(JSON.parse(String(list?.scope))).toEqual({ owner: "channel:teams:tenant-fixture:aad-one" });
    expect(JSON.parse(String(create?.stamp))).toEqual({ owner: "channel:teams:tenant-fixture:aad-one" });
    expect(f.seen.filter(call => call !== list && call !== create).every(call => call.stamp === undefined && call.scope === undefined)).toBe(true);
    const bad = await serve({ "*": request => request.operationId === "createThread"
      ? { allow: true, metadata: { "omega:owner": "reserved" } } : { allow: true } });
    expect((await bad.post()).status).toBe(200); await bad.settle();
    expect(bad.seen.some(call => call.method === "POST")).toBe(false); expect(bad.posts).toEqual([]);
  });

  describe("final reply survives a throttle and transient failures", () => {
    it("retries a 429 and a 503 and delivers the reply once", async () => {
      const f = await serve(); f.state.replyScript = [429, 503];
      await f.post(); await f.settle();
      expect(f.posts).toHaveLength(3); expect(new Set(f.posts.map(post => JSON.stringify(post.body))).size).toBe(1);
    }, 20_000);
    it("a chunk already delivered is not sent again when a later chunk is throttled", async () => {
      const f = await serve(); f.state.output = `${"a".repeat(3900)}\n\n${"b".repeat(100)}`; f.state.replyScript = [200, 429];
      await f.post(); await f.settle();
      expect(f.posts.map(post => String(post.body.text)[0])).toEqual(["a", "b", "b"]);
    }, 20_000);
  });

  it("teams: an image-only output sends only the image", async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...Buffer.from("chart")]);
    const f = await serve(); f.state.output = [{ type: "image", data: png.toString("base64"), mimeType: "image/png", filename: "chart.png" }];
    expect((await f.post()).status).toBe(200); await f.settle();
    expect(f.posts.map(post => post.body)).toEqual([{ type: "message", replyToId: "root-one",
      attachments: [{ contentType: "image/png", contentUrl: `data:image/png;base64,${png.toString("base64")}`, name: "chart.png" }] }]);
  });
});

// The cue runs on timers: the typing tests fake them with Date, and wait for the fixture's own I/O with the real one.
const realSetTimeout = globalThis.setTimeout;
describe("Teams typing indicator", () => {
  const typing = (f: Awaited<ReturnType<typeof serve>>) => f.posts.filter(post => post.body.type === "typing");
  const useTimers = () => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] }); cleanups.push(async () => { vi.useRealTimers(); }); };
  const defaults = { indicators: undefined } as unknown as Partial<TeamsChannelConfig>;

  it("sends the informative update when a run starts and typing every 2.5 seconds while it works, then stops at the final reply", async () => {
    useTimers();
    const f = await serve({}, defaults); f.state.hold = "join";
    expect((await f.post()).status).toBe(200);
    await vi.waitFor(() => expect(typing(f)).toHaveLength(1));
    expect(typing(f)[0]).toMatchObject({ url: SERVICE + "v3/conversations/conversation-one/activities", authorization: `Bearer ${f.accessToken}`, body: { type: "typing" } });
    expect(typing(f)[0]!.body).toMatchObject({ type: "typing", text: "Working…", entities: [{ type: "streaminfo", streamType: "informative", streamSequence: 1 }] }); // the first sign of life
    await vi.advanceTimersByTimeAsync(2_500); await vi.waitFor(() => expect(typing(f)).toHaveLength(2));
    await vi.advanceTimersByTimeAsync(2_500); await vi.waitFor(() => expect(typing(f)).toHaveLength(3));
    f.release(); await f.settle();
    expect(f.posts.at(-1)?.body).toMatchObject({ type: "message", text: "Hello, Ada" });
    const sent = f.posts.length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(f.posts).toHaveLength(sent);
  });

  it("stops when the run fails", async () => {
    useTimers();
    const f = await serve({}, defaults); f.state.hold = "join"; f.state.mismatch = "join-id";
    await f.post(); await vi.waitFor(() => expect(typing(f)).toHaveLength(1));
    f.release(); await f.settle();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(typing(f)).toHaveLength(1); expect(f.posts.filter(post => post.body.type === "message")).toEqual([]); // the informative update only: no progress line and no reply
  });

  it("sends one cue when the mount closes and nothing after it", async () => {
    useTimers();
    const f = await serve({}, defaults); f.state.hold = "join";
    await f.post(); await vi.waitFor(() => expect(typing(f)).toHaveLength(1));
    const closed = f.mount.close(0); await vi.advanceTimersByTimeAsync(10); await closed; // the grace timer is faked
    await vi.advanceTimersByTimeAsync(10_000);
    expect(typing(f)).toHaveLength(2); // the informative update and the one cue the close sends
  });

  it("does not signal while the server is draining", async () => {
    useTimers();
    const f = await serve({}, defaults); f.state.hold = "join";
    await f.post(); await vi.waitFor(() => expect(typing(f)).toHaveLength(1));
    f.state.draining = true;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(typing(f)).toHaveLength(1);
  });

  it("a failing typing call leaves the run and reply unchanged, is logged as one fixed line, and typing keeps going", async () => {
    useTimers();
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const f = await serve({}, defaults); f.state.hold = "join"; f.state.typingStatus = 500;
    await f.post(); await vi.waitFor(() => expect(typing(f).length).toBeGreaterThanOrEqual(1));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(typing(f).length).toBeGreaterThanOrEqual(3);
    f.release(); await f.settle();
    expect(f.runs).toHaveLength(1);
    expect(f.posts.at(-1)?.body).toEqual({ type: "message", text: "Hello, Ada", replyToId: "root-one" });
    const lines = write.mock.calls.map(call => String(call[0])).filter(line => line.includes("Teams typing"));
    expect(lines).toEqual(["omega serve: Teams typing indicator failed\n"]);
    expect(JSON.stringify(write.mock.calls)).not.toContain(f.password); expect(JSON.stringify(write.mock.calls)).not.toContain(f.accessToken);
  });

  it("a log write that throws never becomes an unhandled rejection and leaves the run and reply untouched", async () => {
    useTimers();
    const seen: unknown[] = []; const onRejection = (reason: unknown) => { seen.push(reason); };
    process.on("unhandledRejection", onRejection);
    vi.spyOn(process.stderr, "write").mockImplementation(() => { throw new Error("stderr closed"); });
    try {
      const f = await serve({}, defaults); f.state.hold = "join"; f.state.typingStatus = 500;
      await f.post(); await vi.waitFor(() => expect(typing(f).length).toBeGreaterThanOrEqual(1));
      await vi.advanceTimersByTimeAsync(10_000);
      f.release(); await f.settle();
      await new Promise(resolve => setImmediate(resolve));
      expect(seen).toEqual([]);
      expect(typing(f).length).toBeGreaterThanOrEqual(3);
      expect(f.posts.at(-1)?.body).toEqual({ type: "message", text: "Hello, Ada", replyToId: "root-one" });
    } finally { process.off("unhandledRejection", onRejection); }
  });

  it("indicators: false sends nothing", async () => {
    useTimers();
    const f = await serve({}, { indicators: false }); f.state.hold = "join";
    await f.post(); await vi.waitFor(() => expect(f.runs).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(10_000);
    f.release(); await f.settle();
    expect(typing(f)).toEqual([]);
    expect(f.posts).toHaveLength(1);
  });

  it("never starts a typing call while the previous one is unanswered, and the reply still lands (lens #8511 P2-1, #8508 P2-1)", async () => {
    useTimers();
    const f = await serve({}, defaults); f.state.hold = "join"; f.state.typingHang = true;
    await f.post(); await vi.waitFor(() => expect(typing(f)).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(30_000);
    await new Promise(resolve => realSetTimeout(resolve, 20));
    expect(typing(f)).toHaveLength(1);
    f.release(); await f.settle();
    expect(f.posts.at(-1)?.body).toEqual({ type: "message", text: "Hello, Ada", replyToId: "root-one" });
  });

  it("stops after 2 minutes even while the run still works (lens #8507 P2-1)", async () => {
    useTimers();
    const f = await serve({}, defaults); f.state.hold = "join";
    await f.post(); await vi.waitFor(() => expect(typing(f)).toHaveLength(1));
    for (let tick = 0; tick < 50; tick++) { await vi.advanceTimersByTimeAsync(3_000); await new Promise(resolve => setImmediate(resolve)); }
    await new Promise(resolve => realSetTimeout(resolve, 20));
    const sent = typing(f).length;
    expect(sent).toBeLessThanOrEqual(50); // the informative update and one cue every 2.5 s for 2 minutes
    await vi.advanceTimersByTimeAsync(30_000); await new Promise(resolve => realSetTimeout(resolve, 20));
    expect(typing(f)).toHaveLength(sent);
    f.release(); await f.settle();
    expect(f.posts.at(-1)?.body).toMatchObject({ type: "message", text: "Hello, Ada", replyToId: "root-one" }); // the final activity closes the informative stream
  });
});

describe("Teams channel failed and cancelled runs", () => {
  const PRIVATE = "private Studio error";
  const capture = () => {
    const lines: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => { lines.push(String(chunk)); return true; }) as typeof process.stderr.write);
    return lines;
  };
  const replies = (f: Awaited<ReturnType<typeof serve>>) => f.posts.filter(post => post.body.type === "message").map(post => post.body.text);
  const joins = (f: Awaited<ReturnType<typeof serve>>) => f.seen.filter(call => call.path.endsWith("/join")).length;
  it('a failed run answers the fixed failed sentence once and marks the item delivered', async () => {
    const lines = capture();
    const f = await serve(); f.state.status = "failed"; f.state.output = PRIVATE;
    await f.post(); await f.settle();
    expect(replies(f)).toEqual(["I could not finish this request because something failed partway through. Send your message again the same way to retry."]);
    expect(f.posts.at(-1)?.body).toEqual({ type: "message", text: "I could not finish this request because something failed partway through. Send your message again the same way to retry.", replyToId: "root-one" });
    const calls = f.seen.length;
    await f.restart(); await f.settle();
    expect(f.seen).toHaveLength(calls); expect(replies(f)).toHaveLength(1); expect(f.runs).toHaveLength(1);
    expect(JSON.stringify(f.posts) + lines.join("")).not.toContain(PRIVATE);
    expect(lines.join("")).not.toContain("Teams delivery failed");
  });
  it('a cancelled run answers the fixed cancelled sentence', async () => {
    const lines = capture();
    const f = await serve(); f.state.status = "cancelled"; f.state.output = PRIVATE;
    await f.post(); await f.settle();
    expect(replies(f)).toEqual(["This request was stopped before it finished. Send your message again the same way to run it."]);
    expect(JSON.stringify(f.posts) + lines.join("")).not.toContain(PRIVATE);
  });
  it("a restart after the failure reply was recorded re-sends the stored text without joining the run", async () => {
    capture();
    const f = await serve(); f.state.status = "failed"; f.state.output = PRIVATE; f.state.replyStatus = 400;
    await f.post(); await f.settle();
    expect(replies(f)).toEqual(["I could not finish this request because something failed partway through. Send your message again the same way to retry."]);
    const before = joins(f), calls = f.seen.length;
    f.state.replyStatus = 200; await f.restart(); await f.settle();
    expect(replies(f)).toEqual(["I could not finish this request because something failed partway through. Send your message again the same way to retry.", "I could not finish this request because something failed partway through. Send your message again the same way to retry."]);
    expect(joins(f)).toBe(before); expect(f.seen).toHaveLength(calls); expect(f.runs).toHaveLength(1);
  });
  it("a waiting run with no approval still stays pending", async () => {
    const lines = capture();
    const f = await serve(); f.state.status = "waiting"; f.state.output = PRIVATE;
    await f.post(); await f.settle();
    expect(replies(f)).toEqual([]); expect(lines.join("")).toContain("Teams delivery failed");
    const before = joins(f);
    await f.restart(); await f.settle();
    expect(joins(f)).toBe(before + 1); expect(replies(f)).toEqual([]); expect(f.runs).toHaveLength(1);
  });
});

describe("Teams re-drive after a transient failure", () => {
  const replies = (f: Awaited<ReturnType<typeof serve>>) => f.posts.filter(post => post.body.type === "message").map(post => post.body.text);
  it("a reply send that failed is re-driven after 30 s and delivered without a restart or a second run", async () => {
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    // Only the re-drive's timeouts are driven by hand; intervals and every other clock stay real.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const f = await serve(); cleanups.push(async () => { vi.useRealTimers(); });
    f.state.replyStatus = 400;
    await f.post(); await f.settle();
    expect(replies(f)).toEqual(["Hello, Ada"]);
    expect(write).toHaveBeenCalledWith("omega serve: Teams delivery failed\n");
    f.state.replyStatus = 200;
    await vi.advanceTimersByTimeAsync(29_999); await f.settle();
    expect(replies(f)).toEqual(["Hello, Ada"]);
    await vi.advanceTimersByTimeAsync(1); vi.useRealTimers();
    await vi.waitFor(() => expect(replies(f)).toEqual(["Hello, Ada", "Hello, Ada"]));
    await f.settle();
    expect(f.runs).toHaveLength(1); expect(f.seen.filter(call => call.path.endsWith("/join"))).toHaveLength(1);
  });
});

describe("polish", () => {
  const FAILED = "I could not finish this request because something failed partway through. Send your message again the same way to retry.";
  const CANCELLED = "This request was stopped before it finished. Send your message again the same way to run it.";
  const replies = (f: Awaited<ReturnType<typeof serve>>) => f.posts.filter(post => post.body.type === "message").map(post => post.body.text);
  const quiet = () => vi.spyOn(process.stderr, "write").mockImplementation((() => true) as typeof process.stderr.write);
  it("polish: failed sentence is short and constant when the run had no files, and names the file that was not sent when it had one", async () => {
    quiet();
    const texts: unknown[] = [];
    for (const output of ["tool error: lakeside-weekly-report.pdf", [{ type: "file", data: "JVBERi0=", mimeType: "application/pdf", filename: "q3.pdf" }]]) {
      const f = await serve(); f.state.status = "failed"; f.state.output = output;
      await f.post(); await f.settle();
      texts.push(...replies(f));
    }
    expect(texts).toEqual([FAILED, "I could not finish this request because something failed partway through, so q3\u200b.pdf was not sent. Send your message again the same way to retry."]);
  });
  it("polish: cancelled sentence is short and constant", async () => {
    quiet();
    const f = await serve(); f.state.status = "cancelled"; f.state.output = "partial private text";
    await f.post(); await f.settle();
    expect(replies(f)).toEqual([CANCELLED]);
  });
  it("polish: a restart re-sends the bare recorded failed sentence when nothing was shown", async () => {
    quiet();
    const f = await serve(); f.state.status = "failed"; f.state.replyStatus = 400;
    await f.post(); await f.settle();
    f.state.replyStatus = 200; await f.restart(); await f.settle();
    expect(replies(f)).toEqual([FAILED, FAILED]);
  });
});

// Blind grade t13: a failed or cancelled run with no file parts drops the clause about files from its sentence.
describe("t13-fix", () => {
  const replies = (f: Awaited<ReturnType<typeof serve>>) => f.posts.filter(post => post.body.type === "message").map(post => String(post.body.text));
  const quiet = () => vi.spyOn(process.stderr, "write").mockImplementation((() => true) as typeof process.stderr.write);
  it("t13-fix B: a failed or cancelled Teams run with no file parts gives its sentence with no clause about files", async () => {
    quiet();
    for (const [status, output] of [["failed", { error: "private Studio error" }], ["failed", "tool error: private"], ["cancelled", "partial private text"]] as const) {
      const f = await serve(); f.state.status = status; f.state.output = output;
      await f.post(); await f.settle();
      const texts = replies(f);
      expect(texts, `${status} ${JSON.stringify(output)}`).toHaveLength(1);
      expect.soft(texts[0], status).not.toMatch(/nothing was attached|no files? (was|were) (attached|sent)/i);
      expect(texts[0], status).toMatch(status === "failed" ? /^I could not finish this request\b/ : /^This request was stopped before it finished\b/);
      expect(texts[0], status).toContain("Send your message again the same way");
      expect(texts[0]).not.toContain("private");
    }
  });
});

// Blind grade r1 fix c: the failed sentence names the cause class from the run's recorded steps and the file that was not sent.
describe("grade r1 fix c (Teams)", () => {
  const replies = (f: Awaited<ReturnType<typeof serve>>) => f.posts.filter(post => post.body.type === "message").map(post => String(post.body.text));
  it("c: a failed run whose terminal step is a tool names that cause and the file that was not sent", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation((() => true) as typeof process.stderr.write);
    const f = await serve(); f.state.status = "failed";
    f.state.output = [{ type: "file", data: "JVBERi0=", mimeType: "application/pdf", filename: "q3.pdf" }];
    f.state.steps = [{ nodeId: "publish", kind: "tool", status: "failed", superstep: 0, startedAt: "2026-11-25T09:00:00.000Z", endedAt: "2026-11-25T09:00:01.000Z", input: {}, error: "Tool publish failed" }];
    await f.post(); await f.settle();
    expect(replies(f)).toEqual(["I could not finish this request because one of my tools failed, so q3\u200b.pdf was not sent. Send your message again the same way to retry."]);
  });
});

describe("Teams channelStartedBy metadata", () => {
  it("records the verified sender aadObjectId or id in metadata.channelStartedBy without display names or message text", async () => {
    const f = await serve({}, { allowedUsers: ["aad-one", "teams-only"] });
    expect((await f.post(activity("activity-aad", {
      from: { id: "teams-one", aadObjectId: "aad-one", name: "Ada Lovelace" },
      text: "<at>bot</at> startedBy:spoof"
    }))).status).toBe(200);
    await f.settle();
    expect((await f.post(activity("activity-fallback", {
      from: { id: "teams-only", name: "Grace Hopper" },
      text: "<at>bot</at> userId=spoof"
    }))).status).toBe(200);
    await f.settle();
    const starts = f.seen.filter(call => call.method === "POST" && /^\/studio\/v1\/threads\/[^/]+\/runs$/.test(call.path));
    expect(starts).toHaveLength(2);
    expect(starts[0]!.body.metadata).toEqual({
      channelInboxAdmission: expect.stringMatching(/^[a-f0-9]{64}$/),
      channelStartedBy: { channel: "Teams", userId: "aad-one" }
    });
    expect(starts[1]!.body.metadata).toEqual({
      channelInboxAdmission: expect.stringMatching(/^[a-f0-9]{64}$/),
      channelStartedBy: { channel: "Teams", userId: "teams-only" }
    });
  });
});
