import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { agentStepRecord, joinedRecords } from "../../../fixtures/agent-step-record.js";
import { channelRefusal, channelRefusalReplies } from "../../../fixtures/channel-refusal.js";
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
import { createGmailChannelMount, resolveGmailChannel, type GmailChannelConfig } from "./channels-gmail.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });
const WATCH_TOPIC = "projects/mail-agent-123/topics/gmail-inbox";
const watchCalls = (calls: Array<{ url: URL; init?: RequestInit }>) => calls.filter(call => call.url.pathname === "/gmail/v1/users/me/watch");
const stopCalls = (calls: Array<{ url: URL; init?: RequestInit }>) => calls.filter(call => call.url.pathname === "/gmail/v1/users/me/stop");
const secret = () => randomBytes(32).toString("hex");
const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "gmail-fixture", alg: "RS256", use: "sig" };
const encode = (value: unknown) => Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64url");
const config = (): GmailChannelConfig => ({ deploymentId: "fixture-deployment", entryId: "greet", address: "agent@example.test",
  pushAudience: "https://deployment.example/channels/gmail/greet", pushServiceAccount: "push@fixture.iam.gserviceaccount.com",
  allowedSenders: ["ada@example.test", "@trusted.example"], clientIdRef: { env: "FIXTURE_GMAIL_CLIENT_ID" },
  clientSecretRef: { env: "FIXTURE_GMAIL_CLIENT_SECRET" }, refreshTokenRef: { env: "FIXTURE_GMAIL_REFRESH_TOKEN" } });
function authorization(claims: Record<string, unknown> = {}) {
  const c = config(), value = `${encode({ alg: "RS256", kid: "gmail-fixture" })}.${encode({ iss: "https://accounts.google.com", aud: c.pushAudience,
    email: c.pushServiceAccount, email_verified: true, exp: Math.floor(Date.now() / 1000) + 3600, ...claims })}`;
  return `Bearer ${value}.${sign("RSA-SHA256", Buffer.from(value), privateKey).toString("base64url")}`;
}
function push(historyId = "101", messageId = `push-${historyId}`) {
  return { message: { messageId, data: Buffer.from(JSON.stringify({ emailAddress: config().address, historyId })).toString("base64") } };
}
async function listen(server: Server) {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
type Thread = { id: string; entryId: string; metadata: Record<string, unknown> };
type Run = { id: string; entryId: string; threadId: string; status: string; output: unknown };
async function serve(auth: ServeAuthHandlers = {}, overrides: Partial<GmailChannelConfig> = {}, watchStatus = 200) {
  const token = secret(), upstreamToken = secret(), clientId = secret(), clientSecret = secret(), refreshToken = secret(), accessToken = secret();
  const threads: Thread[] = [], runs: Run[] = [];
  const seen: Array<{ method: string; path: string; authorization?: string; key?: string; body: Record<string, unknown>; stamp?: string | string[]; scope?: string | string[] }> = [];
  const google: Array<{ url: URL; init?: RequestInit }> = [], replies: Array<{ threadId: string; raw: string }> = [];
  // A reply with attachments goes through the upload URI as a multipart body, kept here as sent.
  const uploads: string[] = [];
  const state = { coreFailure: undefined as Awaited<ReturnType<typeof channelRefusal>> | undefined, draining: false, stopped: false, hold: "", mismatch: "", gmailStatus: 200, watchStatus, historyId: "100", output: "Hello, Ada" as unknown,
    accessToken, tokenDelayMs: 0, tokenHeld: false, status: "succeeded", failSend: false, steps: undefined as unknown };
  const releases: Array<() => void> = [];
  const release = () => { state.hold = ""; for (const resolve of releases.splice(0)) resolve(); };
  const wait = (signal?: AbortSignal | null) => new Promise<void>((resolve, reject) => {
    signal?.throwIfAborted();
    const onAbort = () => reject(new Error("Fixture request aborted"));
    releases.push(() => { signal?.removeEventListener("abort", onAbort); resolve(); });
    signal?.addEventListener("abort", onAbort, { once: true });
  });
  const boundAuth = bindThreadResourceAuth(auth, { records: { threads: { get: (id: string) => threads.find(thread => thread.id === id),
    linkOf: (id: string) => runs.find(run => run.id === id) } } } as unknown as StudioDevStore)!;
  const upstream = createServer((req, res) => {
    void (async () => {
      let raw = ""; for await (const chunk of req) raw += String(chunk);
      const url = new URL(req.url ?? "/", "http://fixture.invalid"), method = req.method ?? "GET", body = raw ? JSON.parse(raw) as Record<string, unknown> : {};
      seen.push({ method, path: req.url ?? "/", authorization: req.headers.authorization,
        key: typeof req.headers["idempotency-key"] === "string" ? req.headers["idempotency-key"] : undefined, body,
        stamp: req.headers["x-omega-thread-stamp"], scope: req.headers["x-omega-thread-scope"] });
      const reply = (value: unknown, status = 200) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
      if (url.pathname === "/studio/v1/threads" && method === "GET") {
        if (state.hold === "list") await wait();
        const metadata = JSON.parse(url.searchParams.get("metadata") ?? "{}");
        const matches = threads.filter(thread => thread.entryId === url.searchParams.get("entry") && Object.entries(metadata).every(([key, value]) => thread.metadata[key] === value));
        return reply({ threads: state.mismatch === "list-entry" && threads[0] ? [{ ...threads[0], entryId: "other" }] : matches, total: matches.length, nextOffset: null });
      }
      if (url.pathname === "/studio/v1/threads" && method === "POST") {
        const thread = { id: `thread-${threads.length + 1}`, entryId: String(body.entryId), metadata: body.metadata as Record<string, unknown> };
        threads.push(thread); return reply({ ...thread, ...(state.mismatch === "thread-entry" ? { entryId: "other" } : {}),
          ...(state.mismatch === "thread-key" ? { metadata: { channelKey: "other" } } : {}) }, 201);
      }
      const start = /^\/studio\/v1\/threads\/([^/]+)\/runs$/.exec(url.pathname);
      if (start && method === "POST") {
        const run = { id: `run-${runs.length + 1}`, entryId: threads.find(thread => thread.id === start[1])?.entryId ?? "missing", threadId: start[1]!, status: "running", output: null };
        runs.push(run); return reply({ ...run, ...(state.mismatch === "run-entry" ? { entryId: "other" } : {}), ...(state.mismatch === "run-thread" ? { threadId: "other" } : {}) }, 202);
      }
      const join = /^\/studio\/v1\/runs\/([^/]+)\/join$/.exec(url.pathname);
      if (join) {
        if (state.hold === "join") await wait();
        const run = runs.find(run => run.id === join[1]);
        return reply({ ...run, status: state.status, output: state.output, ...(state.steps === undefined ? {} : { steps: state.steps }),
          ...state.coreFailure, ...(state.mismatch === "join-id" ? { id: "other" } : {}),
          ...(state.mismatch === "join-entry" ? { entryId: "other" } : {}), ...(state.mismatch === "join-thread" ? { threadId: "other" } : {}) });
      }
      // No approval is pending or resolved for these runs.
      if (url.pathname === "/studio/v1/interrupts" && method === "GET") return reply({ interrupts: [], pending: 0, lastEventId: null });
      if (url.pathname === "/studio/v1/info") return reply({ mode: "serve" });
      reply({ error: { code: "not_found", message: "Fixture route not found" } }, 404);
    })().catch(() => { res.writeHead(500); res.end(); });
  });
  const base = await listen(upstream), installation = { ...config(), ...overrides };
  const records: Array<{ historyId: string; id: string }> = [], messages: Record<string, unknown> = {};
  function add(id = "m1", from = "Ada <ada@example.test>", threadId = "gmail-thread", historyId = "101") {
    records.push({ historyId, id }); state.historyId = historyId;
    messages[id] = { id, threadId, labelIds: ["INBOX"], payload: { mimeType: "text/plain", body: { data: encode(`Question ${id}`) }, headers: [
      { name: "From", value: from }, { name: "Subject", value: "A question" }, { name: "Message-ID", value: `<${id}@example.test>` } ] } };
  }
  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input)); google.push({ url, ...(init === undefined ? {} : { init }) });
    if (url.pathname === "/oauth2/v3/certs") return Response.json({ keys: [jwk] }, { headers: { "cache-control": "max-age=3600" } });
    if (url.hostname === "oauth2.googleapis.com") {
      if (state.tokenHeld) await wait(init?.signal);
      if (state.tokenDelayMs > 0) await new Promise<void>((resolve, reject) => {
        const signal = init?.signal; signal?.throwIfAborted();
        const onAbort = () => { clearTimeout(timer); reject(new Error("Fixture request aborted")); };
        const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, state.tokenDelayMs);
        signal?.addEventListener("abort", onAbort, { once: true });
      });
      return Response.json({ access_token: state.accessToken, expires_in: 3600 });
    }
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${state.accessToken}`);
    if (url.pathname.endsWith("/watch")) return Response.json(state.watchStatus === 200
      ? { historyId: "100", expiration: String(Date.now() + 7 * 24 * 60 * 60_000) }
      : { error: `echo:${clientSecret}:${refreshToken}:${accessToken}:${installation.watchTopic}` }, { status: state.watchStatus });
    if (url.pathname.endsWith("/stop")) return new Response(null, { status: 204 });
    if (state.gmailStatus !== 200) return Response.json({ error: `echo:${clientSecret}:${refreshToken}:${accessToken}` }, { status: state.gmailStatus });
    if (url.pathname.endsWith("/history")) {
      if (state.hold === "history") await wait(init?.signal);
      const cursor = BigInt(url.searchParams.get("startHistoryId")!);
      return Response.json({ historyId: state.historyId, history: records.filter(record => BigInt(record.historyId) > cursor)
        .map(record => ({ messagesAdded: [{ message: { id: record.id } }] })) });
    }
    if (url.pathname.endsWith("/messages/send")) {
      const sent = String(init?.body);
      let parsed: { threadId: string; raw: string } | undefined;
      try { parsed = JSON.parse(sent) as { threadId: string; raw: string }; } catch { uploads.push(sent); }
      if (parsed !== undefined) replies.push(parsed);
      return state.failSend ? Response.json({ error: "refused" }, { status: 400 }) : Response.json({ id: "sent" });
    }
    const id = decodeURIComponent(url.pathname.split("/").at(-1)!);
    if (messages[id]) return Response.json(messages[id]);
    throw new Error("Unexpected fixture Google URL");
  };
  // One inbox for the fixture's life, so a restart recovers what the closed mount left admitted.
  const inbox = new ChannelInbox();
  const make = () => createGmailChannelMount(installation, { env: { FIXTURE_GMAIL_CLIENT_ID: clientId, FIXTURE_GMAIL_CLIENT_SECRET: clientSecret, FIXTURE_GMAIL_REFRESH_TOKEN: refreshToken },
    fetch: transport, auth: boundAuth, upstream: { host: "127.0.0.1", port: Number(new URL(base).port), token: upstreamToken }, draining: () => state.draining,
    stopped: () => state.stopped, inbox });
  const first = make();
  let mount = first;
  const front = await startFrontServer({ host: "127.0.0.1", port: 0, tokenDigest: `sha256:${createHash("sha256").update(token).digest("hex")}`,
    upstream: { host: "127.0.0.1", port: Number(new URL(base).port), token: upstreamToken }, auth: boundAuth, studioPage: false,
    origins: new ServeOriginPolicy(["https://allowed.example"]), draining: () => state.draining, mounts: [first, ...SERVE_MOUNTS],
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }) });
  const url = `http://127.0.0.1:${front.port}`;
  cleanups.push(async () => { release(); await mount.close(100); await front.close(100); });
  const post = (value: unknown = push(), extra: Record<string, string> = {}, entry = "greet") => fetch(`${url}/channels/gmail/${entry}`, {
    method: "POST", headers: { "content-type": "application/json", authorization: authorization(), ...extra }, body: typeof value === "string" ? value : JSON.stringify(value) });
  const settle = () => mount.settled(), seed = async () => { expect((await post(push("100"))).status).toBe(200); await settle(); };
  return { url, token, upstreamToken, clientId, clientSecret, refreshToken, accessToken, threads, runs, seen, replies, uploads, google, state, add, post, settle, seed, release,
    close: (graceMs = 100) => mount.close(graceMs), gmailCalls: () => google.filter(call => call.url.hostname === "gmail.googleapis.com"),
    // The front keeps routing to the first mount; a restarted mount only recovers the admitted items.
    restart: async () => { await mount.close(0); mount = make(); } };
}

describe("deployed Gmail channel", () => {
  it("registers watchTopic and INBOX at mount creation using the adapter's held refresh-grant token", async () => {
    const f = await serve({}, { watchTopic: WATCH_TOPIC });
    await vi.waitFor(() => expect(watchCalls(f.google)).toHaveLength(1));
    const call = watchCalls(f.google)[0]!;
    expect(call.url.href).toBe("https://gmail.googleapis.com/gmail/v1/users/me/watch");
    expect(call.init?.method).toBe("POST"); expect(call.init?.redirect).toBe("error");
    expect(new Headers(call.init?.headers).get("authorization")).toBe(`Bearer ${f.accessToken}`);
    expect(JSON.parse(String(call.init?.body))).toEqual({ topicName: WATCH_TOPIC, labelIds: ["INBOX"], labelFilterBehavior: "include" });
    const tokenCalls = () => f.google.filter(call => call.url.hostname === "oauth2.googleapis.com");
    expect(Object.fromEntries(new URLSearchParams(String(tokenCalls()[0]?.init?.body)))).toEqual({
      grant_type: "refresh_token", client_id: f.clientId, client_secret: f.clientSecret, refresh_token: f.refreshToken
    });
    expect(maskKnownCredentialValues(f.accessToken)).not.toContain(f.accessToken);
    await f.seed(); f.add(); await f.post(); await f.settle();
    expect(f.replies).toHaveLength(1); expect(tokenCalls()).toHaveLength(1);
  });

  it("awaits one stop POST across concurrent and repeated mount closes", async () => {
    const f = await serve({}, { watchTopic: WATCH_TOPIC });
    await vi.waitFor(() => expect(watchCalls(f.google)).toHaveLength(1));
    await Promise.all([f.close(), f.close()]); await f.close();
    expect(stopCalls(f.google)).toHaveLength(1);
    expect(stopCalls(f.google)[0]?.init?.method).toBe("POST");
    expect(new Headers(stopCalls(f.google)[0]?.init?.headers).get("authorization")).toBe(`Bearer ${f.accessToken}`);
  });

  it("refreshes an expired token past delivery grace and stops the watch with the fresh held bearer", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const f = await serve({}, { watchTopic: WATCH_TOPIC });
    await vi.waitFor(() => expect(watchCalls(f.google)).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(3_601_000);
    const freshToken = secret(); f.state.accessToken = freshToken; f.state.tokenDelayMs = 250;
    let closed = false; const started = Date.now(), closing = f.close(100).then(() => { closed = true; });
    await vi.advanceTimersByTimeAsync(100);
    const refresh = f.google.filter(call => call.url.hostname === "oauth2.googleapis.com");
    expect(refresh).toHaveLength(2); expect(refresh[1]?.init?.signal?.aborted).toBe(false);
    expect(closed).toBe(false); expect(stopCalls(f.google)).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(150); await closing;
    expect(closed).toBe(true); expect(Date.now() - started).toBeLessThanOrEqual(10_000);
    expect(stopCalls(f.google)).toHaveLength(1); expect(stopCalls(f.google)[0]?.init?.method).toBe("POST");
    expect(new Headers(stopCalls(f.google)[0]?.init?.headers).get("authorization")).toBe(`Bearer ${freshToken}`);
    expect(maskKnownCredentialValues(freshToken)).not.toContain(freshToken);
  });

  it("keeps an in-flight renewal token refresh independent of delivery close", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const f = await serve({}, { watchTopic: WATCH_TOPIC });
    await vi.waitFor(() => expect(watchCalls(f.google)).toHaveLength(1));
    const freshToken = secret(); f.state.accessToken = freshToken; f.state.tokenDelayMs = 250;
    await vi.advanceTimersByTimeAsync(6 * 24 * 60 * 60_000);
    const refresh = f.google.filter(call => call.url.hostname === "oauth2.googleapis.com");
    expect(refresh).toHaveLength(2);
    const closing = f.close(100);
    await vi.advanceTimersByTimeAsync(100); expect(refresh[1]?.init?.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(150); await closing;
    expect(watchCalls(f.google)).toHaveLength(1); expect(stopCalls(f.google)).toHaveLength(1);
    expect(new Headers(stopCalls(f.google)[0]?.init?.headers).get("authorization")).toBe(`Bearer ${freshToken}`);
    expect(f.google.filter(call => call.url.hostname === "oauth2.googleapis.com")).toHaveLength(2);
  });

  it("retries a delivery-owned refresh aborted during watch stop within the same stop bound", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const f = await serve({}, { watchTopic: WATCH_TOPIC });
    await vi.waitFor(() => expect(watchCalls(f.google)).toHaveLength(1));
    await f.seed(); await vi.advanceTimersByTimeAsync(3_601_000);
    const freshToken = secret(); f.state.accessToken = freshToken; f.state.tokenDelayMs = 250;
    f.add(); expect((await f.post()).status).toBe(200);
    const refreshes = () => f.google.filter(call => call.url.hostname === "oauth2.googleapis.com");
    await vi.waitFor(() => expect(refreshes()).toHaveLength(2));
    const started = Date.now(), closing = f.close(100);
    await vi.advanceTimersByTimeAsync(100);
    expect(refreshes()[1]?.init?.signal?.aborted).toBe(true); expect(refreshes()).toHaveLength(3);
    expect(refreshes()[2]?.init?.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(250); await closing;
    expect(Date.now() - started).toBeLessThanOrEqual(10_000); expect(f.replies).toHaveLength(0);
    expect(stopCalls(f.google)).toHaveLength(1);
    expect(new Headers(stopCalls(f.google)[0]?.init?.headers).get("authorization")).toBe(`Bearer ${freshToken}`);
  });

  it("settles close within the watch stop bound when token refresh never completes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const f = await serve({}, { watchTopic: WATCH_TOPIC });
    await vi.waitFor(() => expect(watchCalls(f.google)).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(3_601_000); f.state.tokenHeld = true;
    let closed = false; const closing = f.close(100).then(() => { closed = true; });
    await vi.advanceTimersByTimeAsync(9_999); expect(closed).toBe(false);
    await vi.advanceTimersByTimeAsync(1); await closing;
    expect(closed).toBe(true); expect(stopCalls(f.google)).toHaveLength(0);
    f.release(); await vi.advanceTimersByTimeAsync(0); expect(stopCalls(f.google)).toHaveLength(0);
  });

  it.each(["token", "history"])("still aborts message-delivery %s fetches at delivery grace", async held => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const f = await serve(); await f.seed(); f.add();
    if (held === "token") f.state.tokenHeld = true; else f.state.hold = "history";
    expect((await f.post()).status).toBe(200);
    const pending = () => f.google.find(call => held === "token" ? call.url.hostname === "oauth2.googleapis.com" : call.url.pathname.endsWith("/history"));
    await vi.waitFor(() => expect(pending()).toBeDefined());
    expect(pending()?.init?.signal?.aborted).toBe(false);
    const closing = f.close(100); await vi.advanceTimersByTimeAsync(100); await closing;
    expect(pending()?.init?.signal?.aborted).toBe(true); expect(f.replies).toHaveLength(0);
  });

  it("does not register or stop a mailbox watch without watchTopic", async () => {
    const f = await serve(); await f.close();
    expect(watchCalls(f.google)).toEqual([]); expect(stopCalls(f.google)).toEqual([]); expect(f.google).toEqual([]);
  });

  it.each([
    "", "projects/short/topics/inbox", "projects/Uppercase/topics/inbox", "projects/1mailxx/topics/inbox",
    "projects/mail-agent-/topics/inbox", "projects/mail-agent-123/topics/ab", "projects/mail-agent-123/topics/1abc",
    "projects/mail-agent-123/topics/inbox/extra", "projects/mail-agent-123/topics/in box",
    `projects/a${"b".repeat(30)}/topics/inbox`, `projects/mail-agent-123/topics/A${"b".repeat(255)}`,
    `${WATCH_TOPIC}?query=1`, `${WATCH_TOPIC}\n`
  ])("rejects invalid watchTopic with the fixed channel fault: %j", watchTopic => {
    expect(() => resolveGmailChannel({ ...config(), watchTopic }, { FIXTURE_GMAIL_CLIENT_ID: secret(),
      FIXTURE_GMAIL_CLIENT_SECRET: secret(), FIXTURE_GMAIL_REFRESH_TOKEN: secret() })).toThrow(/^Gmail channel operation failed$/);
  });

  it.each([
    "projects/a1234b/topics/Abc", `projects/a${"b".repeat(28)}c/topics/A${"b".repeat(254)}`,
    "projects/mail-agent-123/topics/A._~%+-"
  ])("accepts watchTopic at the manager's syntax and length boundaries: %s", watchTopic => {
    expect(() => resolveGmailChannel({ ...config(), watchTopic }, { FIXTURE_GMAIL_CLIENT_ID: secret(),
      FIXTURE_GMAIL_CLIENT_SECRET: secret(), FIXTURE_GMAIL_REFRESH_TOKEN: secret() })).not.toThrow();
  });

  it("takes a displayName of one line, 1 to 64 characters, and refuses any other with the fixed channel fault", () => {
    const env = () => ({ FIXTURE_GMAIL_CLIENT_ID: secret(), FIXTURE_GMAIL_CLIENT_SECRET: secret(), FIXTURE_GMAIL_REFRESH_TOKEN: secret() });
    for (const displayName of ["Lakeside Helper", "A", "x".repeat(64), "Ops Desk (Lakeside)"]) {
      expect(() => resolveGmailChannel({ ...config(), displayName }, env())).not.toThrow();
    }
    for (const displayName of ["", " ", " Lakeside", "Lakeside ", "x".repeat(65), "Lakeside\nHelper", "Lake\u202eside", "Lake\u200bside", "Lake\u2028side", 42]) {
      expect(() => resolveGmailChannel({ ...config(), displayName: displayName as string }, env())).toThrow(/^Gmail channel operation failed$/);
    }
  });

  it("keeps mount creation alive on watch HTTP 500, logs only a fixed error, and retries every thirty minutes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const lines: string[] = []; vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => { lines.push(String(chunk)); return true; }) as typeof process.stderr.write);
    const f = await serve({}, { watchTopic: WATCH_TOPIC }, 500);
    await vi.waitFor(() => expect(lines).toEqual(["omega serve: Gmail watch failed\n"]));
    expect(watchCalls(f.google)).toHaveLength(1); expect(f.seen).toEqual([]);
    await vi.advanceTimersByTimeAsync(29 * 60_000); expect(watchCalls(f.google)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(60_000); expect(watchCalls(f.google)).toHaveLength(2);
    expect(lines).toEqual(Array(2).fill("omega serve: Gmail watch failed\n"));
    f.state.watchStatus = 200;
    await vi.advanceTimersByTimeAsync(30 * 60_000); expect(watchCalls(f.google)).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(6 * 24 * 60 * 60_000); expect(watchCalls(f.google)).toHaveLength(4);
    const rendered = lines.join("") + maskKnownCredentialValues(f.accessToken);
    for (const value of [f.clientId, f.clientSecret, f.refreshToken, f.accessToken, WATCH_TOPIC, "mail-agent-123", "echo:"]) expect(rendered).not.toContain(value);
    await f.close(); await vi.advanceTimersByTimeAsync(7 * 24 * 60 * 60_000);
    expect(watchCalls(f.google)).toHaveLength(4); expect(stopCalls(f.google)).toHaveLength(1);
  });

  it("cancels a failed initial watch's retry when the mount closes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const log = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const f = await serve({}, { watchTopic: WATCH_TOPIC }, 500);
    await vi.waitFor(() => expect(log).toHaveBeenCalledWith("omega serve: Gmail watch failed\n"));
    await f.close(); await vi.advanceTimersByTimeAsync(31 * 60_000);
    expect(watchCalls(f.google)).toHaveLength(1); expect(stopCalls(f.google)).toHaveLength(1); expect(log).toHaveBeenCalledTimes(1);
  });

  it("unauthenticated wrong-audience and bad-signature pushes fail before Gmail OAuth or Studio", async () => {
    const f = await serve();
    for (const auth of ["", `Bearer ${f.token}`, authorization({ aud: "wrong" }), authorization().slice(0, -8) + "badbytes"]) {
      expect((await f.post(push(), { authorization: auth })).status).toBe(401);
    }
    await f.settle(); expect(f.seen).toEqual([]); expect(f.gmailCalls()).toEqual([]);
    expect(f.google.some(call => call.url.hostname === "oauth2.googleapis.com")).toBe(false);
  });

  it("the first verified notification seeds history without replaying the mailbox", async () => {
    const f = await serve(); await f.seed(); expect(f.gmailCalls()).toEqual([]); expect(f.seen).toEqual([]);
  });

  it("an allowed sender creates one entry-bound Studio thread run and RFC reply in the Gmail thread", async () => {
    const asked: ServeAuthRequest[] = [], f = await serve({ "*": request => { asked.push(request); return { allow: true }; } });
    await f.seed(); f.add(); expect((await f.post()).status).toBe(200); await f.settle();
    expect(f.threads).toHaveLength(1); expect(f.runs).toHaveLength(1); expect(f.replies).toHaveLength(1);
    const key = createHash("sha256").update(JSON.stringify([config().deploymentId, "gmail", config().address, "greet", "gmail-thread"])).digest("hex");
    expect(f.threads[0]).toMatchObject({ entryId: "greet", metadata: { channelKey: key } });
    expect(f.seen.find(call => call.path.endsWith("/runs"))).toMatchObject({ body: { entry: "greet", input: "Question m1" } });
    expect(f.seen.find(call => call.method === "POST" && call.path === "/studio/v1/threads")?.key).toBe(key);
    expect(f.seen.find(call => call.path.endsWith("/runs"))?.key).toMatch(/^[a-f0-9]{64}$/);
    expect(asked.map(request => request.operationId)).toEqual(["listThreads", "createThread", "createThreadRun", "joinRun"]);
    expect(asked.every(request => request.principal.kind === "channel" && request.principal.id === "channel:gmail:agent@example.test:ada@example.test")).toBe(true);
    expect(f.seen.every(call => call.authorization === `Bearer ${f.upstreamToken}`)).toBe(true);
    expect(f.replies[0]?.threadId).toBe("gmail-thread");
    const raw = Buffer.from(f.replies[0]!.raw, "base64url").toString("utf8");
    expect(raw).toContain("In-Reply-To: <m1@example.test>\r\n");
    expect(Buffer.from(raw.split("\r\n\r\n")[1]!, "base64").toString("utf8")).toBe("Hello, Ada");
  });

  it("a second sender in the same Gmail thread continues the Studio thread and history cursor", async () => {
    const f = await serve(); await f.seed(); f.add(); await f.post(); await f.settle();
    f.add("m2", "Bob <BOB@trusted.example>", "gmail-thread", "102"); await f.post(push("102")); await f.settle();
    expect(f.threads).toHaveLength(1); expect(f.runs.map(run => run.threadId)).toEqual(["thread-1", "thread-1"]);
    expect(f.replies.map(reply => reply.threadId)).toEqual(["gmail-thread", "gmail-thread"]);
    expect(f.gmailCalls().filter(call => call.url.pathname.endsWith("/history")).map(call => call.url.searchParams.get("startHistoryId"))).toEqual(["100", "101"]);
    f.add("m3", "ada@example.test", "other-gmail-thread", "103"); await f.post(push("103")); await f.settle();
    expect(f.threads).toHaveLength(2); expect(f.runs[2]?.threadId).toBe("thread-2");
  });

  it("denies unlisted senders and domain suffix lookalikes without starting a run", async () => {
    const f = await serve(); await f.seed(); f.add("m1", "outsider@example.test");
    f.add("m2", "bob@nottrusted.example", "gmail-thread", "102"); f.add("m3", "bob@trusted.example.evil", "gmail-thread", "103");
    expect((await f.post(push("103"))).status).toBe(200); await f.settle(); expect(f.seen).toEqual([]); expect(f.replies).toEqual([]);
  });

  it("deduplicates Gmail message ids rather than Pub/Sub transport ids", async () => {
    const f = await serve(); await f.seed(); f.add(); f.state.hold = "join";
    expect((await f.post()).status).toBe(200); await vi.waitFor(() => expect(f.runs).toHaveLength(1));
    expect((await f.post(push("101", "different-push"))).status).toBe(200);
    f.release(); await f.settle();
    f.add("m1", "ada@example.test", "gmail-thread", "102"); await f.post(push("102", "third-push")); await f.settle();
    expect(f.runs).toHaveLength(1); expect(f.replies).toHaveLength(1);
  });

  it.each(["history", "list", "join"])("acknowledges before a held %s call completes", async hold => {
    const f = await serve(); await f.seed(); f.add(); f.state.hold = hold;
    const response = await Promise.race([f.post(), new Promise<never>((_resolve, reject) => { const timer = setTimeout(() => reject(new Error("Gmail ack exceeded 3 seconds")), 2900); timer.unref(); })]);
    expect(response.status).toBe(200);
    await vi.waitFor(() => expect(hold === "history" ? f.gmailCalls().some(call => call.url.pathname.endsWith("/history"))
      : f.seen.some(call => hold === "join" ? call.path.endsWith("/join") : call.path.startsWith("/studio/v1/threads"))).toBe(true));
    expect(f.replies).toEqual([]); f.release(); await f.settle(); expect(f.replies).toHaveLength(1);
  });

  it("draining refuses admission with 503 and the same push can run after retry", async () => {
    const f = await serve(); await f.seed(); f.add(); f.state.draining = true;
    expect((await f.post()).status).toBe(503); await f.settle(); expect(f.gmailCalls()).toEqual([]); expect(f.runs).toEqual([]);
    f.state.draining = false; expect((await f.post()).status).toBe(200); await f.settle(); expect(f.runs).toHaveLength(1);
  });

  it("refuses a Gmail push while the deployment is stopped, before admission", async () => {
    const f = await serve(); await f.seed(); f.add(); f.state.stopped = true;
    const admit = vi.spyOn(ChannelInbox.prototype, "admit");
    const refused = await f.post();
    expect(refused.status).toBe(503);
    expect(await refused.json()).toEqual({ error: "Deployment stopped" });
    expect(admit).not.toHaveBeenCalled();
    await f.settle(); expect(f.gmailCalls()).toEqual([]); expect(f.seen).toEqual([]); expect(f.replies).toEqual([]);
    // Push authentication and the mailbox check still come first.
    expect((await f.post(push(), { authorization: "Bearer wrong" })).status).toBe(401);
    // Pub/Sub delivers the refused push again; after resume it is admitted and the message runs.
    f.state.stopped = false;
    expect((await f.post()).status).toBe(200); await f.settle();
    expect(f.runs).toHaveLength(1); expect(f.replies).toHaveLength(1);
  });

  it("a Gmail message queued before a stop is not attempted while stopped and runs once after resume", async () => {
    const f = await serve(); await f.seed(); f.add(); f.state.hold = "list";
    expect((await f.post()).status).toBe(200);
    await vi.waitFor(() => expect(f.seen.some(call => call.path.startsWith("/studio/v1/threads"))).toBe(true));
    f.add("m2", "ada@example.test", "other-gmail-thread", "102");
    expect((await f.post(push("102"))).status).toBe(200); // queued behind the first message's run
    f.state.stopped = true;
    f.release(); await f.settle();
    expect(f.runs).toHaveLength(1); expect(f.replies).toHaveLength(1);
    f.state.stopped = false;
    await vi.waitFor(() => expect(f.replies).toHaveLength(2), { timeout: 15_000, interval: 100 });
    await f.settle();
    expect(f.runs).toHaveLength(2);
    expect(f.seen.filter(call => call.method === "GET" && /\/runs$/.test(new URL(call.path, "http://fixture.invalid").pathname))).toEqual([]);
  }, 40_000);

  it.each(["threads:search", "threads:create", "threads:create_run", "runs:read"] as const)("checks bound %s policy before its Studio operation", async action => {
    const asked: ServeAuthRequest[] = [], f = await serve({ [action]: request => { asked.push(request); return { allow: false, status: 403, reason: "fixture denial" }; } });
    await f.seed(); f.add(); await f.post(); await f.settle(); expect(asked).toHaveLength(1);
    expect(asked[0]?.principal).toEqual({ kind: "channel", id: "channel:gmail:agent@example.test:ada@example.test" });
    expect(f.seen.some(call => call.method === asked[0]?.method && new URL(call.path, f.url).pathname === asked[0]?.pathname)).toBe(false);
    expect(f.replies).toEqual([]);
  });

  it.each(["thread-entry", "thread-key", "run-entry", "run-thread", "join-id", "join-entry", "join-thread"])("does not reply after upstream %s mismatch", async mismatch => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const f = await serve(); await f.seed(); f.add(); f.state.mismatch = mismatch; await f.post(); await f.settle(); expect(f.replies).toEqual([]);
  });

  it("cannot reuse a listed Studio thread belonging to another entry", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const f = await serve(); await f.seed(); f.add(); await f.post(); await f.settle(); f.state.mismatch = "list-entry";
    f.add("m2", "ada@example.test", "gmail-thread", "102"); await f.post(push("102")); await f.settle(); expect(f.runs).toHaveLength(1); expect(f.replies).toHaveLength(1);
  });

  it("only the exact Gmail POST is bearer-exempt and Origin admission is unchanged", async () => {
    const f = await serve();
    for (const route of ["/studio/v1/info", "/mcp", "/a2a/greet", "/channels/gmail/other", "/channels/gmail/greet/extra"]) {
      expect((await fetch(f.url + route, { method: "POST" })).status).toBe(401);
    }
    expect((await fetch(`${f.url}/channels/gmail/greet`)).status).toBe(401);
    expect((await f.post(push(), { origin: "https://blocked.example" })).status).toBe(403);
    expect((await f.post(push(), {}, "other")).status).toBe(401);
    expect(f.seen).toEqual([]); expect(f.google).toEqual([]);
  });

  it("rejects malformed oversized and wrong-mailbox push bodies before Gmail work", async () => {
    const f = await serve();
    expect((await f.post("{" )).status).toBe(400);
    expect((await f.post("x".repeat(200_001))).status).toBe(413);
    const wrong = { message: { messageId: "wrong", data: encode({ emailAddress: "other@example.test", historyId: "101" }) } };
    expect((await f.post(wrong)).status).toBe(403); await f.settle(); expect(f.gmailCalls()).toEqual([]); expect(f.seen).toEqual([]);
  });

  it("never logs provider credential echoes and registers refreshed access tokens for masking", async () => {
    const lines: string[] = []; vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => { lines.push(String(chunk)); return true; }) as typeof process.stderr.write);
    const f = await serve(); await f.seed(); f.add(); f.state.gmailStatus = 401;
    const response = await f.post(); expect(response.status).toBe(200); const body = await response.text(); await f.settle();
    expect(lines.join("\n")).toContain("Gmail delivery failed");
    const rendered = body + lines.join("\n") + maskKnownCredentialValues([f.clientId, f.clientSecret, f.refreshToken, f.accessToken].join(":"));
    for (const value of [f.clientId, f.clientSecret, f.refreshToken, f.accessToken]) expect(rendered).not.toContain(value);
  });

  it("startup excludes all credential names from explicit and inherited worker environments case-insensitively", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-gmail-env-")); cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const clientId = secret(), clientSecret = secret(), refreshToken = secret();
    vi.stubEnv("FIXTURE_GMAIL_CLIENT_ID", clientId); vi.stubEnv("FIXTURE_GMAIL_CLIENT_SECRET", clientSecret); vi.stubEnv("FIXTURE_GMAIL_REFRESH_TOKEN", refreshToken);
    const start = vi.spyOn(StudioWorkerHost, "start");
    for (const explicit of [false, true]) {
      const base: NodeJS.ProcessEnv = { ...process.env };
      const windowsLike = new Proxy(base, { get: (target, name) => typeof name !== "string" ? undefined
        : target[Object.keys(target).find(key => key.toUpperCase() === name.toUpperCase()) ?? name] });
      const server = await startAgentServer({ projectPath: fileURLToPath(new URL("../../../fixtures/serve-fixture", import.meta.url)), token: secret(), port: 0,
        storePath: path.join(dir, `${explicit}.sqlite`), gmail: explicit ? { ...config(), clientIdRef: { env: "fixture_gmail_client_id" },
          clientSecretRef: { env: "Fixture_Gmail_Client_Secret" }, refreshTokenRef: { env: "fixture_gmail_refresh_token" } } : config(),
        ...(explicit ? { env: windowsLike } : {}) });
      cleanups.push(() => server.close().then(() => undefined));
      const env = start.mock.calls.at(-1)?.[0]?.env;
      expect(env).toBeDefined(); expect(Object.keys(env ?? {}).filter(key => /^fixture_gmail_(client_id|client_secret|refresh_token)$/i.test(key))).toEqual([]);
      for (const value of [clientId, clientSecret, refreshToken]) expect(Object.values(env ?? {})).not.toContain(value);
      expect((await fetch(`${server.url}/channels/gmail/greet`, { method: "POST", body: JSON.stringify(push()) })).status).toBe(401);
    }
  }, 30_000);

  it("bound authorization stamps and list scopes reach Studio on the gmail channel's calls; malformed ones fail closed", async () => {
    const owner = (request: ServeAuthRequest) => ({ owner: request.principal.id });
    const f = await serve({ "*": request => request.operationId === "createThread" ? { allow: true, metadata: owner(request) }
      : request.operationId === "listThreads" ? { allow: true, filter: owner(request) } : { allow: true } });
    await f.seed(); f.add(); expect((await f.post()).status).toBe(200); await f.settle();
    const list = f.seen.find(call => call.method === "GET" && call.path.startsWith("/studio/v1/threads"));
    const create = f.seen.find(call => call.method === "POST" && call.path === "/studio/v1/threads");
    expect(JSON.parse(String(list?.scope))).toEqual({ owner: "channel:gmail:agent@example.test:ada@example.test" });
    expect(JSON.parse(String(create?.stamp))).toEqual({ owner: "channel:gmail:agent@example.test:ada@example.test" });
    expect(f.seen.filter(call => call !== list && call !== create).every(call => call.stamp === undefined && call.scope === undefined)).toBe(true);
    const bad = await serve({ "*": request => request.operationId === "createThread"
      ? { allow: true, metadata: { "omega:owner": "reserved" } } : { allow: true } });
    await bad.seed(); bad.add(); expect((await bad.post()).status).toBe(200); await bad.settle();
    expect(bad.seen.some(call => call.method === "POST")).toBe(false); expect(bad.replies).toEqual([]);
  });
});

describe("Gmail channel failed and cancelled runs", () => {
  const PRIVATE = "private Studio error";
  const capture = () => {
    const lines: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => { lines.push(String(chunk)); return true; }) as typeof process.stderr.write);
    return lines;
  };
  const bodies = (f: Awaited<ReturnType<typeof serve>>) => f.replies.map(reply => {
    const raw = Buffer.from(reply.raw, "base64url").toString("utf8");
    return Buffer.from(raw.split("\r\n\r\n")[1]!, "base64").toString("utf8");
  });
  const joins = (f: Awaited<ReturnType<typeof serve>>) => f.seen.filter(call => call.path.endsWith("/join")).length;
  it('a failed run answers the failed-run notice once and marks the item delivered', async () => {
    const lines = capture();
    const f = await serve(); await f.seed(); f.add(); f.state.status = "failed"; f.state.output = PRIVATE;
    await f.post(); await f.settle();
    expect(bodies(f)).toEqual(["Hello,\n\nI could not finish this request because something failed partway through. Send your message again to retry.\n\nBest regards"]);
    expect(f.replies[0]?.threadId).toBe("gmail-thread");
    const calls = f.seen.length;
    await f.restart(); await f.settle();
    expect(f.seen).toHaveLength(calls); expect(f.replies).toHaveLength(1); expect(f.runs).toHaveLength(1);
    expect(bodies(f).join("") + lines.join("")).not.toContain(PRIVATE);
    expect(lines.join("")).not.toContain("Gmail delivery failed");
  });
  it('a cancelled run answers the stopped-run notice', async () => {
    const lines = capture();
    const f = await serve(); await f.seed(); f.add(); f.state.status = "cancelled"; f.state.output = PRIVATE;
    await f.post(); await f.settle();
    expect(bodies(f)).toEqual(["Hello,\n\nThis request was stopped before it finished. Send your message again to run it.\n\nBest regards"]);
    expect(bodies(f).join("") + lines.join("")).not.toContain(PRIVATE);
  });
  it("a restart after the failure reply was recorded re-sends the stored text without joining the run", async () => {
    capture();
    const f = await serve(); await f.seed(); f.add(); f.state.status = "failed"; f.state.output = PRIVATE; f.state.failSend = true;
    await f.post(); await f.settle();
    expect(bodies(f)).toEqual(["Hello,\n\nI could not finish this request because something failed partway through. Send your message again to retry.\n\nBest regards"]);
    const before = joins(f), runs = f.runs.length;
    f.state.failSend = false; await f.restart(); await f.settle();
    expect(bodies(f)).toEqual(["Hello,\n\nI could not finish this request because something failed partway through. Send your message again to retry.\n\nBest regards", "Hello,\n\nI could not finish this request because something failed partway through. Send your message again to retry.\n\nBest regards"]);
    expect(joins(f)).toBe(before); expect(f.runs).toHaveLength(runs);
  });
  it("a waiting run with no approval still stays pending", async () => {
    const lines = capture();
    const f = await serve(); await f.seed(); f.add(); f.state.status = "waiting"; f.state.output = PRIVATE;
    await f.post(); await f.settle();
    expect(f.replies).toEqual([]); expect(lines.join("")).toContain("Gmail delivery failed");
    const before = joins(f);
    await f.restart(); await f.settle();
    expect(joins(f)).toBe(before + 1); expect(f.replies).toEqual([]); expect(f.runs).toHaveLength(1);
  });
});

describe("Gmail re-drive after a transient failure", () => {
  const bodies = (f: Awaited<ReturnType<typeof serve>>) => f.replies.map(reply => {
    const raw = Buffer.from(reply.raw, "base64url").toString("utf8");
    return Buffer.from(raw.split("\r\n\r\n")[1]!, "base64").toString("utf8");
  });
  it("mails the answer of an agent step's record, and a line in place of an empty mail when it has no text, also after a restart", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const f = await serve(); await f.seed(); f.add(); f.state.output = agentStepRecord("Hello, Ada");
    await f.post(); await f.settle(); expect(bodies(f)).toEqual(["Hello, Ada"]);
    const empty = await serve(); await empty.seed(); empty.add(); empty.state.output = agentStepRecord(""); empty.state.failSend = true;
    await empty.post(); await empty.settle(); empty.state.failSend = false; await empty.restart(); await empty.settle();
    const line = "No answer was written this time. Send your message again to retry.";
    expect(bodies(empty)).toEqual([line, line]); expect(empty.runs).toHaveLength(1); // the refused mail, then the same one after the restart
  });
  it("mails joined agent answers in one reply, each under its agent", async () => {
    const f = await serve(); await f.seed(); f.add(); f.state.output = joinedRecords(); await f.post(); await f.settle();
    expect(f.replies).toHaveLength(1);
    const parts = Buffer.from(f.replies[0]!.raw, "base64url").toString("utf8").split("\r\n\r\n").map(part => Buffer.from(part.split("\r\n--")[0]!, "base64").toString("utf8"));
    expect(parts).toContain("**price_check**\n\nPlan A costs\n\nCut at the model's output limit.\n\n**legal**\n\nBoth are legal.");
    expect(parts.join("\n")).toContain("<strong>price_check</strong>"); expect(parts.join("\n")).not.toContain("_internal");
  });
  it("a reply send that failed is re-driven after 30 s and delivered without a restart or a second run", async () => {
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    // Only the re-drive's timeouts are driven by hand; every other clock stays real.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const f = await serve(); cleanups.push(async () => { vi.useRealTimers(); });
    await f.seed(); f.add(); f.state.failSend = true;
    await f.post(); await f.settle();
    expect(bodies(f)).toEqual(["Hello, Ada"]);
    expect(write).toHaveBeenCalledWith("omega serve: Gmail delivery failed\n");
    f.state.failSend = false;
    await vi.advanceTimersByTimeAsync(29_999); await f.settle();
    expect(bodies(f)).toEqual(["Hello, Ada"]);
    await vi.advanceTimersByTimeAsync(1); vi.useRealTimers();
    await vi.waitFor(() => expect(bodies(f)).toEqual(["Hello, Ada", "Hello, Ada"]));
    await f.settle();
    expect(f.runs).toHaveLength(1); expect(f.seen.filter(call => call.path.endsWith("/join"))).toHaveLength(1);
  });
});

describe("file names go through one sanitizer", () => {
  const KEY = "fixtureCredentialValueABCDEFGHIJKLMNOP0123456789";
  const SPLIT = `${KEY.slice(0, 20)}\u200b${KEY.slice(20)}.png`;
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]).toString("base64");
  const png = (filename: string) => ({ type: "image", data: PNG, mimeType: "image/png", filename });
  const bodies = (f: Awaited<ReturnType<typeof serve>>) => f.replies.map(reply => {
    const raw = Buffer.from(reply.raw, "base64url").toString("utf8");
    return Buffer.from(raw.split("\r\n\r\n")[1]!, "base64").toString("utf8");
  });
  const noCf = (text: string) => text.replace(/[\p{Cf}]/gu, "");
  /** Every name and filename MIME parameter of the uploaded message, decoded. */
  const attachmentNames = (body: string) => [...body.matchAll(/\b(?:file)?name(\*?)=(?:"([^"]*)"|UTF-8''([^\s;]+))/g)]
    .map(match => match[1] === "*" ? decodeURIComponent(match[3]!) : match[2]!);

  it("a cancelled run's reply masks a known key split by a zero-width space in a withheld file name", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    vi.stubEnv("FIXTURE_SERVICE_API_KEY", KEY);
    const f = await serve(); await f.seed(); f.add(); f.state.status = "cancelled"; f.state.output = [png(SPLIT)];
    await f.post(); await f.settle();
    expect(f.replies).toHaveLength(1);
    const text = bodies(f)[0]!;
    expect(text.startsWith("Hello,\n\nThis request was stopped before it finished, so ")).toBe(true);
    expect(text.endsWith(" was not sent. Send your message again to run it.\n\nBest regards")).toBe(true);
    expect(noCf(text)).not.toContain(KEY);
    expect(text).toContain("redacted");
  });

  it("a failed run whose agent step failed counts its withheld files without naming them", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const f = await serve(); await f.seed(); f.add();
    f.state.status = "failed"; f.state.steps = [{ kind: "agent", status: "failed" }];
    f.state.output = [png("a1.png"), png("a2.png"), png("a3.png")];
    await f.post(); await f.settle();
    expect(bodies(f).map(text => text.replace(/\u200b/g, ""))).toEqual([
      "Hello,\n\nNone of the 3 files were sent. I could not finish this request because something failed partway through.\n\nSend your message again to retry.\n\nBest regards"]);
  });

  it("gmail: a beforeNode hook failure on an agent step gets the neutral failure reply", async () => {
    const f = await serve(); await f.seed(); f.add();
    f.state.status = "failed";
    const error = "beforeNode hook failed on answer: The chart cache is offline";
    f.state.steps = [{ nodeId: "answer", kind: "agent", status: "failed", superstep: 0, error,
      metadata: { failure: "step_hook_failed", hook: "beforeNode" } }];
    f.state.output = { error };
    await f.post(); await f.settle();
    const replies = bodies(f);
    expect(replies).toHaveLength(1);
    expect(replies[0]).toContain("I could not finish this request because something failed partway through.");
    expect(replies[0]).not.toContain("a call to my AI model failed");
  });

  it("attachment names sent to Gmail drop bidi controls and mask a split known key", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    vi.stubEnv("FIXTURE_SERVICE_API_KEY", KEY);
    const f = await serve(); await f.seed(); f.add();
    f.state.output = [{ type: "text", text: "Here are the files" },
      { type: "file", data: Buffer.from("MZ fixture bytes").toString("base64"), mimeType: "application/octet-stream", filename: "invoice\u202efdp.exe" },
      png(SPLIT)];
    await f.post(); await f.settle();
    const upload = f.gmailCalls().find(call => call.url.pathname === "/upload/gmail/v1/users/me/messages/send");
    expect(upload?.url.searchParams.get("uploadType")).toBe("multipart");
    expect(f.uploads).toHaveLength(1);
    const body = f.uploads[0]!;
    expect(body).toContain('filename="invoicefdp.exe"');
    expect(body).not.toContain("\u202e");
    expect(body.toUpperCase()).not.toContain("%E2%80%AE");
    const names = attachmentNames(body);
    expect(names.length).toBeGreaterThanOrEqual(4);
    for (const name of names) { expect(name).not.toContain("\u202e"); expect(noCf(name)).not.toContain(KEY); }
    expect(names.some(name => name.includes("redacted"))).toBe(true);
  });
});

describe("Gmail withheld and refused names", () => {
  const KEY = "fixtureCredentialValueABCDEFGHIJKLMNOP0123456789";
  const SPLIT = `${KEY.slice(0, 20)}\u200b${KEY.slice(20)}.png`;
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]).toString("base64");
  const png = (filename: string) => ({ type: "image", data: PNG, mimeType: "image/png", filename });
  const bodies = (f: Awaited<ReturnType<typeof serve>>) => f.replies.map(reply => {
    const raw = Buffer.from(reply.raw, "base64url").toString("utf8");
    return Buffer.from(raw.split("\r\n\r\n")[1]!, "base64").toString("utf8");
  });
  const noCf = (text: string) => text.replace(/[\p{Cf}]/gu, "");

  it("the Not attached notice for a damaged file masks a known key split by a zero-width space", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    vi.stubEnv("FIXTURE_SERVICE_API_KEY", KEY);
    const f = await serve(); await f.seed(); f.add();
    f.state.output = [{ type: "text", text: "Here is the file" }, { type: "file", data: "!!!!", filename: SPLIT }];
    await f.post(); await f.settle();
    expect(f.replies).toHaveLength(1);
    const text = bodies(f)[0]!;
    expect(text).toContain("Not attached: ");
    expect(noCf(text)).not.toContain(KEY);
    expect(text).toContain("redacted");
  });

  it("a cancelled run with seven held files names five and counts the rest", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const f = await serve(); await f.seed(); f.add(); f.state.status = "cancelled";
    f.state.output = Array.from({ length: 7 }, (_unused, index) => png(`a${index + 1}.png`));
    await f.post(); await f.settle();
    expect(bodies(f).map(text => text.replace(/\u200b/g, ""))).toEqual([
      "Hello,\n\nNo files were sent. This request was stopped before it finished.\n\nNot sent: a1.png, a2.png, a3.png, a4.png, a5.png and 2 more.\n\nSend your message again to run it.\n\nBest regards"]);
  });

  it("a failed run whose tool step failed names a held file with a split known key masked", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    vi.stubEnv("FIXTURE_SERVICE_API_KEY", KEY);
    const f = await serve(); await f.seed(); f.add();
    f.state.status = "failed"; f.state.steps = [{ kind: "tool", status: "failed" }]; f.state.output = [png(SPLIT)];
    await f.post(); await f.settle();
    const text = bodies(f)[0]!;
    expect(text.startsWith("Hello,\n\nI could not finish this request because one of my tools failed, so ")).toBe(true);
    expect(text.endsWith(" was not sent. Send your message again to retry.\n\nBest regards")).toBe(true);
    expect(noCf(text)).not.toContain(KEY);
    expect(text).toContain("redacted");
  });

  it("a failed run whose agent step had a tool denied counts its held files without naming them", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const f = await serve(); await f.seed(); f.add();
    f.state.status = "failed";
    f.state.steps = [{ kind: "agent", status: "succeeded", output: { toolResults: [{ id: "t", name: "x", ok: false, content: [], metadata: { runtimeToolDenied: true } }] } },
      { kind: "tool", status: "failed" }];
    f.state.output = [png("a1.png"), png("a2.png")];
    await f.post(); await f.settle();
    expect(bodies(f).map(text => text.replace(/\u200b/g, ""))).toEqual([
      "Hello,\n\nNone of the 2 files were sent. I could not finish this request because one of my tools failed.\n\nSend your message again to retry.\n\nBest regards"]);
  });
});

describe("Gmail refused and native failed runs (graded fix)", () => {
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]).toString("base64");
  const bodies = (f: Awaited<ReturnType<typeof serve>>) => f.replies.map(reply => {
    const raw = Buffer.from(reply.raw, "base64url").toString("utf8");
    return Buffer.from(raw.split("\r\n\r\n")[1]!, "base64").toString("utf8");
  });
  const joins = (f: Awaited<ReturnType<typeof serve>>) => f.seen.filter(call => call.path.endsWith("/join")).length;
  const BLOCKED = 'Guardrail "visitor-records" blocked the answer: Blocked by the "visitor-records" guardrail.';
  const NEUTRAL_MAIL = "Hello,\n\nI could not finish this request because something failed partway through. Send your message again to retry.\n\nBest regards";
  const TOOL_MAIL = "Hello,\n\nI could not finish this request because one of my tools failed. Send your message again to retry.\n\nBest regards";

  // fi-sec P2: the native record keeps only the error's message, which a tool's raised error can match, so it is not read for the reason.
  it("F1 (fi-sec P2): a NATIVE failed record whose output.error and failed agent step error read as a guardrail block gets the neutral reason and the retry as an email", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const f = await serve(); await f.seed(); f.add();
    f.state.status = "failed";
    f.state.steps = [{ nodeId: "lakeside-helper", kind: "agent", status: "failed", superstep: 0, startedAt: "2026-11-20T09:00:00.000Z",
      endedAt: "2026-11-20T09:00:02.000Z", input: "Which visitors signed in at the lakeside gate on Tuesday?", error: BLOCKED }];
    f.state.output = { error: BLOCKED };
    await f.post(); await f.settle();
    expect(bodies(f)).toEqual([NEUTRAL_MAIL]);
    expect(f.uploads).toEqual([]);
    expect(f.gmailCalls().some(call => call.url.pathname.startsWith("/upload/"))).toBe(false);
    expect(bodies(f)[0]).not.toContain("visitor-records");
    expect(bodies(f)[0]).not.toContain("safety or policy");
  });

  it("F1: a failed run whose output carries a blocked guardrail and three files counts them, names none, and reads as an email", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const f = await serve(); await f.seed(); f.add();
    f.state.status = "failed";
    f.state.steps = [{ nodeId: "orchard-planner", kind: "agent", status: "failed", metadata: { refusal: { kind: "policy" } } }];
    f.state.output = { content: [{ type: "text", text: "Draft plan for the orchard picnic" },
      { type: "image", data: PNG, mimeType: "image/png", filename: "orchard-map.png" },
      { type: "image", data: PNG, mimeType: "image/png", filename: "seating-chart.png" },
      { type: "file", data: Buffer.from("picnic menu").toString("base64"), mimeType: "text/plain", filename: "picnic-menu.txt" }],
    guardrails: [{ guardrailId: "g", stage: "output", severity: "block", action: "blocked", reason: "r" }] };
    await f.post(); await f.settle();
    expect(bodies(f)).toEqual(["Hello,\n\nNone of the 3 files were sent. I could not finish this request because a safety or policy check stopped it.\n\nIf you think the check is wrong, ask your admin to review it.\n\nBest regards"]);
    for (const name of ["orchard-map", "seating-chart", "picnic-menu"]) expect(bodies(f)[0]).not.toContain(name);
    expect(f.uploads).toEqual([]);
  });

  it("F1: a failed tool step (not a refusal) keeps its reason and retry advice, wrapped as an email", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const f = await serve(); await f.seed(); f.add();
    f.state.status = "failed"; f.state.steps = [{ kind: "tool", status: "failed" }]; f.state.output = { error: "Tool publish-files failed" };
    await f.post(); await f.settle();
    expect(bodies(f)).toEqual([TOOL_MAIL]);
    expect(bodies(f)[0]).not.toContain("publish-files");
  });

  it("F1: a restart re-sends the same wrapped notice", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const f = await serve(); await f.seed(); f.add();
    f.state.status = "failed"; f.state.steps = [{ kind: "agent", status: "failed", error: BLOCKED }]; f.state.output = { error: BLOCKED };
    f.state.failSend = true;
    await f.post(); await f.settle();
    expect(bodies(f)).toEqual([NEUTRAL_MAIL]);
    const before = joins(f), runs = f.runs.length;
    f.state.failSend = false; await f.restart(); await f.settle();
    expect(bodies(f)).toEqual([NEUTRAL_MAIL, NEUTRAL_MAIL]);
    expect(joins(f)).toBe(before); expect(f.runs).toHaveLength(runs);
  });
});

describe("core's refusal field chooses the refusal reason; error text does not", () => {
  const bodies = (f: Awaited<ReturnType<typeof serve>>) => f.replies.map(reply => {
    const raw = Buffer.from(reply.raw, "base64url").toString("utf8");
    return Buffer.from(raw.split("\r\n\r\n")[1]!, "base64").toString("utf8");
  });
  it.each(channelRefusalReplies)("Gmail reply for a core %s failure (partial files: %s)", async (origin, partialFiles, expected) => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const f = await serve(); await f.seed(); f.add();
    f.state.coreFailure = await channelRefusal(origin, partialFiles);
    await f.post(); await f.settle();
    expect(bodies(f)).toEqual([`Hello,\n\n${expected}\n\nBest regards`]);
    expect(f.uploads).toEqual([]);
  });
});

describe("polish", () => {
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]).toString("base64");
  const png = (filename: string) => ({ type: "image", data: PNG, mimeType: "image/png", filename });
  const raws = (f: Awaited<ReturnType<typeof serve>>) => f.replies.map(reply => Buffer.from(reply.raw, "base64url").toString("utf8"));
  const bodies = (f: Awaited<ReturnType<typeof serve>>) => raws(f).map(raw => Buffer.from(raw.split("\r\n\r\n")[1]!, "base64").toString("utf8").replace(/\u200b/g, ""));
  const BLOCKED = 'Guardrail "visitor-records" blocked the answer: Blocked by the "visitor-records" guardrail.';
  const S11B = "Hello,\n\nI could not finish this request because a safety or policy check stopped it. No files were sent.\n\nIf you think the check is wrong, ask your admin to review it.\n\nBest regards";
  const S11 = "Hello,\n\nNone of the 3 files were sent. I could not finish this request because a safety or policy check stopped it.\n\nIf you think the check is wrong, ask your admin to review it.\n\nBest regards";
  type State = Awaited<ReturnType<typeof serve>>["state"];
  const s11 = (state: State) => {
    state.status = "failed"; state.steps = [{ nodeId: "orchard-planner", kind: "agent", status: "failed", metadata: { refusal: { kind: "policy" } } }];
    state.output = { content: [{ type: "text", text: "Draft plan for the orchard picnic" }, png("orchard-map.png"), png("seating-chart.png"),
      { type: "file", data: Buffer.from("picnic menu").toString("base64"), mimeType: "text/plain", filename: "picnic-menu.txt" }],
    guardrails: [{ guardrailId: "g", stage: "output", severity: "block", action: "blocked", reason: "r" }] };
  };
  const s11b = (state: State) => {
    state.status = "failed";
    state.steps = [{ nodeId: "lakeside-helper", kind: "agent", status: "failed", superstep: 0, startedAt: "2026-11-20T09:00:00.000Z",
      endedAt: "2026-11-20T09:00:02.000Z", input: "Which visitors signed in at the lakeside gate on Tuesday?", error: BLOCKED, metadata: { refusal: { kind: "policy" } } }];
    state.output = { error: BLOCKED };
  };
  const mail = async (setup: (state: State) => void) => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const f = await serve(); await f.seed(); f.add(); setup(f.state);
    await f.post(); await f.settle();
    return f;
  };

  describe("round 4 RED", () => {
    it("r4 s11b: a native policy stop says No files were sent and gives the admin route, not Change the request", async () => {
      const f = await mail(s11b);
      expect(bodies(f)).toEqual(["Hello,\n\nI could not finish this request because a safety or policy check stopped it. No files were sent.\n\nIf you think the check is wrong, ask your admin to review it.\n\nBest regards"]);
      expect(bodies(f)[0]).not.toContain("Change the request");
      expect(f.uploads).toEqual([]);
    });

    it("r4 s11: a policy stop with three counted files leads with the count", async () => {
      const f = await mail(s11);
      expect(bodies(f)).toEqual(["Hello,\n\nNone of the 3 files were sent. I could not finish this request because a safety or policy check stopped it.\n\nIf you think the check is wrong, ask your admin to review it.\n\nBest regards"]);
      for (const name of ["orchard-map", "seating-chart", "picnic-menu"]) expect(bodies(f)[0]).not.toContain(name);
      expect(f.uploads).toEqual([]);
    });
  });

  it("polish: s11 a refusal that held text and three files counts the files only and drops the text", async () => {
    const f = await mail(s11);
    expect(bodies(f)).toEqual([S11]);
    for (const name of ["orchard-map", "seating-chart", "picnic-menu"]) expect(bodies(f)[0]).not.toContain(name);
    expect(f.uploads).toEqual([]);
  });

  it("polish: s11b a native refusal that held nothing back gives its reason and next step with no clause about files", async () => {
    const f = await mail(s11b);
    expect(bodies(f)).toEqual([S11B]);
    expect(bodies(f)[0]).not.toContain("attached");
    expect(f.uploads).toEqual([]);
  });

  it("polish: a cancelled run that held only text says what I had written was not sent", async () => {
    const f = await mail(state => { state.status = "cancelled"; state.output = [{ type: "text", text: "Half of the weekly summary" }]; });
    expect(bodies(f)).toEqual(["Hello,\n\nThis request was stopped before it finished, so what I had written was not sent. Send your message again to run it.\n\nBest regards"]);
  });

  it("polish: a failed tool step that held text and one file names the file only", async () => {
    const f = await mail(state => {
      state.status = "failed"; state.steps = [{ kind: "tool", status: "failed" }];
      state.output = [{ type: "text", text: "Here is the chart" }, png("chart.png")];
    });
    expect(bodies(f)).toEqual(["Hello,\n\nI could not finish this request because one of my tools failed, so chart.png was not sent. Send your message again to retry.\n\nBest regards"]);
  });

  it("polish: two named held files are joined with and", async () => {
    const f = await mail(state => { state.status = "cancelled"; state.output = [png("a1.png"), png("a2.png")]; });
    expect(bodies(f)).toEqual(["Hello,\n\nNo files were sent. This request was stopped before it finished.\n\nNot sent: a1.png and a2.png.\n\nSend your message again to run it.\n\nBest regards"]);
  });

  it("polish: a failed tool step that held seven files names five and counts the rest with no comma before and", async () => {
    const f = await mail(state => {
      state.status = "failed"; state.steps = [{ kind: "tool", status: "failed" }];
      state.output = ["q3-summary.png", "chart-a.png", "chart-b.png", "chart-c.png", "chart-d.png", "chart-e.png", "chart-f.png"].map(png);
    });
    expect(bodies(f)).toEqual(["Hello,\n\nNo files were sent. I could not finish this request because one of my tools failed.\n\nNot sent: q3-summary.png, chart-a.png, chart-b.png, chart-c.png, chart-d.png and 2 more.\n\nSend your message again to retry.\n\nBest regards"]);
  });

  it("polish: no failure or cancel mail says the unfinished answer or I stopped partway, and stopped appears at most once", async () => {
    const setups: Array<(state: State) => void> = [s11, s11b,
      state => { state.status = "cancelled"; state.output = [{ type: "text", text: "Draft" }, png("a1.png")]; },
      state => { state.status = "failed"; state.steps = [{ kind: "agent", status: "failed" }]; state.output = [{ type: "text", text: "Draft" }, png("a1.png")]; },
      state => { state.status = "failed"; state.output = "private Studio error"; }];
    for (const setup of setups) {
      const body = bodies(await mail(setup))[0]!;
      expect(body).not.toContain("the unfinished answer");
      expect(body).not.toContain("I stopped partway");
      expect(body.match(/stopped/g)?.length ?? 0).toBeLessThanOrEqual(1);
      expect(body).toMatch(/^Hello,\n\n(No files were sent|None of the \d+ files were sent)\. |(, so .+ (was|were) not sent|because [^,.]+)\.[ \n]/);
      expect(body).not.toMatch(/\b(never|until|yet|always|still|now)\b|no longer/i);
    }
  });

  it("polish: the failure mail signs off Best regards with no invented name, sent from the bare address", async () => {
    const f = await mail(s11b);
    expect(bodies(f)).toEqual([S11B]);
    expect(bodies(f)[0]!.endsWith("\n\nBest regards")).toBe(true);
    expect(bodies(f)[0]).not.toContain("Lakeside Helper");
    const head = raws(f)[0]!.split("\r\n\r\n")[0]!;
    expect(head.split("\r\n")).toContain("From: agent@example.test");
  });
});

// Blind grade t13: s12 (no file parts) drops the clause about files; a failure mail signs off as a successful reply does.
describe("t13-fix", () => {
  const raws = (f: Awaited<ReturnType<typeof serve>>) => f.replies.map(reply => Buffer.from(reply.raw, "base64url").toString("utf8"));
  const bodies = (f: Awaited<ReturnType<typeof serve>>) => raws(f).map(raw => Buffer.from(raw.split("\r\n\r\n")[1]!, "base64").toString("utf8").replace(/\u200b/g, ""));
  const BLOCKED = 'Guardrail "visitor-records" blocked the answer: Blocked by the "visitor-records" guardrail.';
  type State = Awaited<ReturnType<typeof serve>>["state"];
  // s12: the agent's tool raised an error worded as the guardrail block; core recorded no refusal mark.
  const s12 = (state: State) => {
    state.status = "failed";
    state.steps = [{ nodeId: "lakeside-helper", kind: "agent", status: "failed", superstep: 0, error: BLOCKED }];
    state.output = { error: BLOCKED };
  };
  const mail = async (setup: (state: State) => void, overrides: Partial<GmailChannelConfig> = {}) => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const f = await serve({}, overrides); await f.seed(); f.add(); setup(f.state);
    await f.post(); await f.settle();
    return f;
  };
  const lastParagraph = (text: string) => text.split("\n\n").at(-1)!;

  it("t13-fix B: s12 a forged refusal with no file parts gives the neutral reason and the retry advice, with no clause about files", async () => {
    const f = await mail(s12);
    expect(bodies(f)).toHaveLength(1);
    const body = bodies(f)[0]!;
    expect(body.startsWith("Hello,\n\n")).toBe(true);
    expect(body).toContain("I could not finish this request because something failed partway through. Send your message again to retry.");
    expect(body).not.toMatch(/nothing was attached|no files? (was|were) (attached|sent)/i);
    expect(body).not.toContain("safety or policy");
    expect(f.uploads).toEqual([]);
  });

  it("t13-fix B: a cancelled mail with no file parts says it was stopped and how to run it again, with no clause about files", async () => {
    const f = await mail(state => { state.status = "cancelled"; state.output = null; });
    const body = bodies(f)[0]!;
    expect(body).toContain("This request was stopped before it finished. Send your message again to run it.");
    expect(body).not.toMatch(/nothing was attached/i);
  });

  it("t13-fix D-b: with an agent display name configured, a failure mail signs off with it, as the successful reply does", async () => {
    // The configured agent display name; the field is added by the fix (GmailChannelConfig.displayName).
    const named = { displayName: "Lakeside Helper" } as unknown as Partial<GmailChannelConfig>;
    const success = await mail(state => { state.output = "Hello,\n\nThe weekly ops report and this week's rota chart are attached.\n\nLakeside Helper"; }, named);
    const successSignOff = lastParagraph(bodies(success)[0]!);
    expect(successSignOff).toBe("Lakeside Helper");
    for (const setup of [s12, (state: State) => { state.status = "cancelled"; state.output = null; }]) {
      const failed = await mail(setup, named);
      const body = bodies(failed)[0]!;
      expect(body.startsWith("Hello,\n\n")).toBe(true);
      expect(lastParagraph(body), "the failure mail signs off as the successful reply does").toBe(successSignOff);
      expect(body).not.toContain("Best regards");
    }
  });
});

describe("Gmail channelStartedBy metadata", () => {
  it("omits metadata.channelStartedBy on Gmail-started runs", async () => {
    const f = await serve();
    await f.seed();
    f.add("m1", "Ada Lovelace <Ada@Example.Test>", "gmail-thread", "101");
    expect((await f.post(push("101"))).status).toBe(200);
    await f.settle();
    f.add("m2", "Bob <BOB@trusted.example>", "gmail-thread", "102");
    expect((await f.post(push("102"))).status).toBe(200);
    await f.settle();
    const starts = f.seen.filter(call => call.method === "POST" && /^\/studio\/v1\/threads\/[^/]+\/runs$/.test(call.path));
    expect(starts).toHaveLength(2);
    for (const start of starts) {
      expect(start.body.metadata).toEqual({
        channelInboxAdmission: expect.stringMatching(/^[a-f0-9]{64}$/)
      });
      expect(Object.hasOwn(start.body.metadata as Record<string, unknown>, "channelStartedBy")).toBe(false);
    }
  });
});
