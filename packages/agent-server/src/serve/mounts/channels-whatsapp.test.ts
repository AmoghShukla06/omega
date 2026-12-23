import { createHash, createHmac, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { agentStepRecord, joinedRecords } from "../../../fixtures/agent-step-record.js";
import { channelRefusal, channelRefusalReplies } from "../../../fixtures/channel-refusal.js";
import { maskKnownCredentialValues } from "@omega/core";
import { WHATSAPP_GRAPH_API_VERSION } from "@omega/gateway";
import { StudioDevStore, StudioWorkerHost } from "@omega/studio";
import { StudioClientError } from "@omega/studio-protocol/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startAgentServer, type AgentServerOptions } from "../agent-server.js";
import { startFrontServer } from "../front-server.js";
import { ServeOriginPolicy } from "../origin-policy.js";
import type { ServeAuthHandlers, ServeAuthRequest } from "../auth/actions.js";
import { bindThreadResourceAuth } from "../auth/thread-resources.js";
import { ChannelInbox } from "./channel-inbox.js";
import { SERVE_MOUNTS } from "./index.js";
import type { ServeMount } from "./types.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  try { for (const close of cleanups.splice(0).reverse()) await close(); }
  finally { vi.restoreAllMocks(); vi.unstubAllEnvs(); }
});
const secret = () => randomBytes(32).toString("hex");
// Read-and-typing indicators have their own tests at the end; the other tests keep the outbound traffic to the replies.
const config = () => ({ indicators: false as boolean | undefined, deploymentId: "fixture-deployment", entryId: "greet", phoneNumberId: "123456789", allowedNumbers: ["15550001111", "15550002222"],
  verifyTokenRef: { env: "FIXTURE_WA_VERIFY" }, appSecretRef: { env: "FIXTURE_WA_SECRET" }, accessTokenRef: { env: "FIXTURE_WA_ACCESS" } });
const message = (id = "message-1", from = "15550001111") => ({ id, from, type: "text", text: { body: "Ada" } });
const change = (messages: unknown[] = [message()], phone = "123456789") => ({ field: "messages", value: { metadata: { phone_number_id: phone }, messages } });
const webhook = (messages: unknown[] = [message()], phone = "123456789") => ({ object: "whatsapp_business_account", entry: [{ changes: [change(messages, phone)] }] });
const header = "x-hub-signature-256";
type Mount = ServeMount & { settled(): Promise<void>; close(graceMs: number): Promise<void> };
type Config = ReturnType<typeof config>;
type Factory = (config: Config, options: { env: NodeJS.ProcessEnv; upstream: { host: string; port: number; token: string };
  auth: ServeAuthHandlers; draining: () => boolean; stopped?: () => boolean; fetch: typeof fetch; inbox: ChannelInbox }) => Mount;
async function moduleUnderTest() {
  const modulePath = "./channels-whatsapp.ts";
  const module = await import(modulePath).catch(() => undefined);
  expect(module?.createWhatsAppChannelMount, "WhatsApp channel mount must be implemented").toBeTypeOf("function");
  return module!;
}
async function scratch() {
  const root = fileURLToPath(new URL("../../../../../.omega/task-2730/", import.meta.url));
  await mkdir(root, { recursive: true }); const dir = await mkdtemp(path.join(root, "fixture-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true })); return dir;
}
async function listen(server: Server) {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  return (server.address() as AddressInfo).port;
}
type Thread = { id: string; entryId: string; metadata: Record<string, unknown> };
type Run = { id: string; entryId: string; threadId: string; status: string; output: unknown };
async function serve(auth: ServeAuthHandlers = {}, channel: Partial<Config> = {}, durable = false) {
  const createMount: Factory = (await moduleUnderTest()).createWhatsAppChannelMount;
  const token = secret(), upstreamToken = secret(), verifyToken = secret(), appSecret = secret(), accessToken = secret();
  const seen: Array<{ method: string; path: string; authorization?: string; body: Record<string, unknown>; stamp?: string | string[]; scope?: string | string[]; runBody?: string | string[] }> = [];
  const posts: Array<{ url: string; authorization: string | null; body: Record<string, unknown> }> = [];
  const threads: Thread[] = [], runs: Run[] = [], held: Array<() => void> = [];
  const threadCreates = new Map<string, Thread>();
  let threadSequence = 0;
  const state = { coreFailure: undefined as Awaited<ReturnType<typeof channelRefusal>> | undefined, draining: false, stopped: false, hold: false, sendStatus: 200, sendScript: [] as number[], readStatus: 200, readBody: undefined as unknown, throwRead: false, readHold: undefined as Promise<void> | undefined, malformedSend: false, throwSend: false, output: "Hello, Ada", mismatch: false, status: "succeeded",
    lookupStatus: 200, disconnectLookup: false, foreignNotFound: false, inboxMaxItems: undefined as number | undefined, createFailures: 0 };
  const boundAuth = bindThreadResourceAuth(auth, { records: { threads: {
    get: (id: string) => threads.find(thread => thread.id === id), linkOf: (id: string) => runs.find(run => run.id === id)
  } } } as unknown as StudioDevStore)!;
  const port = await listen(createServer((req, res) => {
    void (async () => {
      let raw = ""; for await (const chunk of req) raw += String(chunk);
      const url = new URL(req.url ?? "/", "http://fixture.invalid"), method = req.method ?? "GET", body = raw ? JSON.parse(raw) : {};
      seen.push({ method, path: req.url ?? "/", authorization: req.headers.authorization, body,
        stamp: req.headers["x-omega-thread-stamp"], scope: req.headers["x-omega-thread-scope"], runBody: req.headers["x-omega-run-body-limit"] });
      const reply = (value: unknown, status = 200) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
      if (url.pathname === "/studio/v1/threads" && method === "GET") {
        const metadata = JSON.parse(url.searchParams.get("metadata") ?? "{}");
        const matches = threads.filter(thread => thread.entryId === url.searchParams.get("entry") && thread.metadata.channelKey === metadata.channelKey);
        return reply({ threads: matches, total: matches.length, nextOffset: null });
      }
      if (url.pathname === "/studio/v1/threads" && method === "POST") {
        if (state.createFailures > 0) { state.createFailures -= 1; return reply({ error: { code: "unavailable", message: "Fixture Studio unavailable" } }, 503); }
        const key = req.headers["idempotency-key"];
        const existing = typeof key === "string" ? threadCreates.get(key) : undefined;
        if (existing) return reply(existing);
        const thread = { id: `thread-${++threadSequence}`, entryId: body.entryId, metadata: body.metadata };
        if (typeof key === "string") threadCreates.set(key, thread);
        threads.push(thread); return reply(thread, 201);
      }
      const getThread = /^\/studio\/v1\/threads\/([^/]+)$/.exec(url.pathname);
      if (getThread && method === "GET") {
        if (state.disconnectLookup) { req.socket.destroy(); return; }
        if (state.lookupStatus !== 200) return reply({ error: { code: "invalid_request", message: "Fixture lookup refused" } }, state.lookupStatus);
        const thread = threads.find(candidate => candidate.id === getThread[1]);
        return reply(thread ?? { error: { code: "thread_not_found", message: "Fixture thread not found", details: { threadId: state.foreignNotFound ? "thread-unrelated" : getThread[1] } } }, thread ? 200 : 404);
      }
      const start = /^\/studio\/v1\/threads\/([^/]+)\/runs$/.exec(url.pathname);
      if (start && method === "POST") {
        const run = { id: `run-${runs.length + 1}`, entryId: threads.find(t => t.id === start[1])!.entryId,
          threadId: start[1]!, status: "running", output: null };
        runs.push(run); return reply(run, 202);
      }
      const getRun = /^\/studio\/v1\/runs\/([^/]+)$/.exec(url.pathname);
      if (getRun) return reply(runs.find(run => run.id === getRun[1]));
      const join = /^\/studio\/v1\/runs\/([^/]+)\/join$/.exec(url.pathname);
      if (join) {
        const run = runs.find(r => r.id === join[1]);
        const answer = () => reply({ ...run, status: state.status, output: state.output, ...state.coreFailure, ...(state.mismatch ? { threadId: "foreign" } : {}) });
        if (state.hold) held.push(answer); else answer(); return;
      }
      // No approval is pending or resolved for these runs.
      if (url.pathname === "/studio/v1/interrupts" && method === "GET") return reply({ interrupts: [], pending: 0, lastEventId: null });
      reply({ error: { code: "not_found", message: "Fixture route not found" } }, 404);
    })().catch(() => { res.writeHead(500); res.end(); });
  }));
  const store = durable ? await StudioDevStore.open({ location: path.join(await scratch(), "inbox.sqlite") }) : undefined;
  if (store) cleanups.push(async () => { store.close(); });
  const installation = { ...config(), ...channel };
  const readSignals: AbortSignal[] = [];
  const transport: typeof fetch = async (url, init) => {
    // A media upload is multipart: its fields are recorded, a file as its name and type, and Meta answers with the media id.
    if (init?.body instanceof FormData) {
      posts.push({ url: String(url), authorization: new Headers(init.headers).get("authorization"), body: Object.fromEntries([...init.body.entries()]
        .map(([name, value]) => [name, typeof value === "string" ? value : `file:${value.name}:${value.type}`])) });
      return Response.json({ id: "media-1", messaging_product: "whatsapp" });
    }
    posts.push({ url: String(url), authorization: new Headers(init?.headers).get("authorization"), body: JSON.parse(String(init?.body)) });
    if (posts.at(-1)!.body.status === "read") {
      if (init?.signal) readSignals.push(init.signal);
      // A held read answers when released or when its signal aborts.
      if (state.readHold) await Promise.race([state.readHold, new Promise<never>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true }))]);
      if (state.throwRead) throw new Error(`transport:${accessToken}:${appSecret}`);
      if (state.readBody !== undefined) return Response.json(state.readBody);
    }
    if (posts.at(-1)!.body.status === "read") return Response.json(state.readStatus === 200 ? { success: true } : { error: { message: `${accessToken}:${appSecret}` } }, { status: state.readStatus });
    if (state.throwSend) throw new Error(`transport:${accessToken}:${appSecret}:${verifyToken}`);
    return Response.json(state.malformedSend ? {} : { messages: [{ id: "outbound-1" }] }, { status: state.sendScript.shift() ?? state.sendStatus });
  };
  let inbox: ChannelInbox;
  const make = () => createMount(installation, { env: { FIXTURE_WA_VERIFY: verifyToken, FIXTURE_WA_SECRET: appSecret, FIXTURE_WA_ACCESS: accessToken },
    upstream: { host: "127.0.0.1", port, token: upstreamToken }, auth: boundAuth, draining: () => state.draining, stopped: () => state.stopped,
    fetch: transport, inbox: inbox = new ChannelInbox({ ...(store ? { store } : {}), ...(state.inboxMaxItems === undefined ? {} : { maxItems: state.inboxMaxItems }) }) });
  let mount = make();
  const front = await startFrontServer({ host: "127.0.0.1", port: 0,
    tokenDigest: `sha256:${createHash("sha256").update(token).digest("hex")}`, upstream: { host: "127.0.0.1", port, token: upstreamToken },
    studioPage: false, origins: new ServeOriginPolicy([]), draining: () => state.draining, auth: boundAuth,
    mounts: [{ name: "whatsapp-fixture", matches: c => mount.matches(c), access: c => mount.access(c), handle: c => mount.handle(c) }, ...SERVE_MOUNTS],
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }) });
  const url = `http://127.0.0.1:${front.port}`, route = `/channels/whatsapp/${installation.entryId}`;
  const release = () => { state.hold = false; for (const answer of held.splice(0)) answer(); };
  cleanups.push(async () => { release(); await front.close(100); await mount.close(100); });
  const post = (value: unknown = webhook(), headers?: Record<string, string>, target = route) => {
    const raw = typeof value === "string" ? value : JSON.stringify(value);
    return fetch(url + target, { method: "POST", headers: headers ?? { [header]: `sha256=${createHmac("sha256", appSecret).update(raw).digest("hex")}` }, body: raw });
  };
  return { url, route, token, verifyToken, appSecret, accessToken, upstreamToken, seen, posts, threads, runs, state, installation, post, release,
    inbox: () => inbox, store, readSignals,
    settle: () => mount.settled(), close: (grace = 0) => mount.close(grace), restart: async () => { await mount.close(0); mount = make(); } };
}

describe("deployed WhatsApp channel", () => {
  it("answers only a matching verify-token GET challenge as plain text", async () => {
    const f = await serve();
    for (const token of ["wrong", f.verifyToken]) {
      const response = await fetch(`${f.url}${f.route}?hub.mode=subscribe&hub.verify_token=${token}&hub.challenge=12345`);
      expect(response.status).toBe(token === f.verifyToken ? 200 : 403);
      if (token === f.verifyToken) { expect(await response.text()).toBe("12345"); expect(response.headers.get("content-type")).toContain("text/plain"); }
    }
    expect((await fetch(f.url + f.route)).status).toBe(403); expect(f.seen).toEqual([]);
  });
  it("rejects signatures before JSON parsing even with the deployment bearer", async () => {
    const f = await serve();
    for (const headers of [{}, { [header]: "sha256=deadbeef" }]) expect((await f.post("{bad", { ...headers, authorization: `Bearer ${f.token}` })).status).toBe(401);
    expect((await f.post("{bad")).status).toBe(400); expect(f.seen).toEqual([]);
  });
  it("P2: authenticates original webhook bytes before rejecting non-UTF-8 input", async () => {
    const f = await serve(), body = Uint8Array.of(0xff);
    const signature = `sha256=${createHmac("sha256", f.appSecret).update(body).digest("hex")}`;
    const response = await fetch(f.url + f.route, { method: "POST", headers: { [header]: signature }, body });
    expect(response.status).toBe(400); // Authenticated, but not valid JSON.
    expect(f.seen).toEqual([]); expect(f.posts).toEqual([]);
  });
  // review #3506 (P2): a strictly decoded body; permissive decoding would turn 0xff into U+FFFD and parse.
  it("authenticates first, then refuses an otherwise valid JSON batch with invalid UTF-8 inside a string", async () => {
    const f = await serve();
    const text = JSON.stringify(webhook([message("strict")])), marker = text.indexOf("strict");
    const body = Buffer.concat([Buffer.from(text.slice(0, marker)), Uint8Array.of(0xff), Buffer.from(text.slice(marker))]);
    const signature = `sha256=${createHmac("sha256", f.appSecret).update(body).digest("hex")}`;
    expect((await fetch(f.url + f.route, { method: "POST", headers: { [header]: "sha256=deadbeef" }, body })).status).toBe(401);
    expect((await fetch(f.url + f.route, { method: "POST", headers: { [header]: signature }, body })).status).toBe(400);
    await f.settle(); expect(f.seen).toEqual([]); expect(f.runs).toEqual([]);
  });
  // review #3506/#3646 (P2): a real capacity refusal admits nothing (live and durable) and starts no turn; the mount
  // never admits message by message; the provider's redelivery runs each message exactly once.
  it("refuses a whole batch the inbox cannot take with 503, persisting no admission and starting no turn", async () => {
    const f = await serve({}, {}, true);
    f.state.inboxMaxItems = 1; await f.restart();
    const single = vi.spyOn(ChannelInbox.prototype, "admit");
    const live = () => (f.inbox() as unknown as { readonly items: ReadonlyMap<string, unknown> }).items.size;
    const durable = () => (f.store!.sqlite.prepare("SELECT count(*) AS n FROM serve_channel_inbox").get() as { n: number }).n;
    expect((await f.post(webhook([message("first"), message("second")]))).status).toBe(503);
    await f.settle();
    expect(single).not.toHaveBeenCalled();
    expect(live()).toBe(0); expect(durable()).toBe(0);
    expect(f.seen).toEqual([]); expect(f.runs).toEqual([]);
    f.state.inboxMaxItems = 2; await f.restart();
    expect((await f.post(webhook([message("first"), message("second")]))).status).toBe(200); await f.settle();
    expect(f.runs).toHaveLength(2); expect(durable()).toBe(2);
  });
  it("processes every allowed text in batched entries and ignores foreign phone installations", async () => {
    const f = await serve();
    const body = { entry: [{ changes: [change([message("a"), message("blocked", "15559999999"), message("b", "15550002222")]), change([message("foreign")], "98765")] },
      { changes: [change([message("c")])] }] };
    expect((await f.post(body)).status).toBe(200); await f.settle();
    expect(f.runs).toHaveLength(3); expect(f.posts.map(p => p.body.to).sort()).toEqual(["15550001111", "15550001111", "15550002222"]);
    expect((await f.post(webhook([message("denied", "15559999999")]))).status).toBe(403);
    const denied = await serve({}, { allowedNumbers: [] }); expect((await denied.post()).status).toBe(403);
    expect((await f.post(webhook([message("alien")], "98765"))).status).toBe(200); await f.settle(); expect(f.runs).toHaveLength(3);
  });
  it("keys stable threads by deployment entry and sender, not message or credential", async () => {
    const f = await serve();
    for (const msg of [message(), message("two"), message("three", "15550002222")]) { await f.post(webhook([msg])); await f.settle(); }
    expect(f.runs.map(run => run.threadId)).toEqual(["thread-1", "thread-1", "thread-2"]);
    for (const override of [{ deploymentId: "other" }, { entryId: "other" }]) {
      const other = await serve({}, override); await other.post(); await other.settle();
      expect(other.threads[0]?.metadata.channelKey).not.toBe(f.threads[0]?.metadata.channelKey);
    }
  });
  it("replies through the gateway Cloud API adapter with the host-held bearer", async () => {
    const f = await serve(); await f.post(); await f.settle();
    expect(f.posts).toEqual([{ url: `https://graph.facebook.com/${WHATSAPP_GRAPH_API_VERSION}/123456789/messages`, authorization: `Bearer ${f.accessToken}`,
      body: { messaging_product: "whatsapp", recipient_type: "individual", to: "15550001111", type: "text", text: { body: "Hello, Ada" } } }]);
    expect(f.seen.find(c => c.path.endsWith("/runs"))?.body).toMatchObject({ entry: "greet", input: "Ada" });
    expect(f.seen.every(c => c.authorization === `Bearer ${f.upstreamToken}`)).toBe(true);
  });
  it("sends the trusted run-body header on the run it creates, and on no other request", async () => {
    const f = await serve(); await f.post(); await f.settle();
    const creates = f.seen.filter(c => c.method === "POST" && /\/runs(\/stream)?$/.test(c.path));
    expect(creates.length).toBeGreaterThan(0);
    expect(creates.map(c => c.runBody)).toEqual(creates.map(() => "1"));
    expect(f.seen.filter(c => !creates.includes(c)).map(c => c.runBody)).toEqual(f.seen.filter(c => !creates.includes(c)).map(() => undefined));
  });
  it("deduplicates message ids while pending and delivered", async () => {
    const f = await serve(); f.state.hold = true;
    expect((await Promise.all([f.post(), f.post(), f.post()])).map(r => r.status)).toEqual([200, 200, 200]);
    await vi.waitFor(() => expect(f.runs).toHaveLength(1)); f.release(); await f.settle();
    await f.post(); await f.settle(); expect(f.posts).toHaveLength(1); expect(f.runs).toHaveLength(1);
  });
  it.each([500, 200])("retains durable output on non-2xx or malformed success (status=%s)", async status => {
    const f = await serve({}, {}, true); f.state.sendStatus = status; f.state.malformedSend = status === 200;
    // A 500 is transient and is sent 3 times; a success without the acknowledgement is not retried (it may be on its way).
    const attempts = status === 500 ? 3 : 1;
    await f.post(); await f.settle(); expect(f.posts).toHaveLength(attempts); const calls = f.seen.length;
    f.state.sendStatus = 200; f.state.malformedSend = false; await f.restart(); await f.settle();
    expect(f.posts).toHaveLength(attempts + 1); expect(f.seen).toHaveLength(calls); expect(f.runs).toHaveLength(1);
    await f.restart(); await f.post(); await f.settle(); expect(f.posts).toHaveLength(attempts + 1);
  });
  it("retains exact durable thread binding despite copied metadata", async () => {
    const f = await serve({}, {}, true); await f.post(); await f.settle();
    f.threads.unshift({ ...f.threads[0]!, id: "copied-thread" });
    await f.restart(); await f.post(webhook([message("next")])); await f.settle();
    expect(f.runs.map(r => r.threadId)).toEqual(["thread-1", "thread-1"]);
  });
  it("recreates an authoritatively deleted thread for new messages and persists the replacement cursor", async () => {
    const f = await serve({}, {}, true); await f.post(); await f.settle();
    const old = f.threads.shift()!, binding = `thread:${old.metadata.channelKey}`;
    await f.restart(); await f.post(webhook([message("after-delete")])); await f.settle();
    expect(f.runs.map(run => run.threadId)).toEqual(["thread-1", "thread-2"]);
    expect(f.inbox().getCursor("whatsapp", binding)).toBe("thread-2");
    f.threads.unshift({ ...old, id: "copied-thread" });
    await f.restart(); await f.post(webhook([message("after-restart")])); await f.settle();
    expect(f.runs.map(run => run.threadId)).toEqual(["thread-1", "thread-2", "thread-2"]);
    expect(f.posts).toHaveLength(3);
  });
  it("P1: recovers only the replacement creation identity after deletion and a failed cursor commit", async () => {
    const f = await serve({}, {}, true); await f.post(); await f.settle();
    const old = f.threads.shift()!, binding = `thread:${old.metadata.channelKey}`;
    f.threads.push({ ...old, id: "unbound-copy" });
    const calls = f.seen.length;
    vi.spyOn(f.inbox(), "setCursor").mockImplementationOnce(() => { throw new Error("fixture cursor commit failed"); });
    await f.post(webhook([message("next")])); await f.settle();
    expect(f.threads.map(t => t.id)).toEqual(["unbound-copy", "thread-2"]);
    expect(f.inbox().getCursor("whatsapp", binding)).toBe(old.id);
    expect(f.runs).toHaveLength(1);
    await f.restart(); await f.settle();
    expect(f.inbox().getCursor("whatsapp", binding)).toBe("thread-2");
    expect(f.runs.map(r => r.threadId)).toEqual([old.id, "thread-2"]);
    expect(f.threads).toHaveLength(2);
    const recovery = f.seen.slice(calls);
    expect(recovery.filter(c => c.method === "POST" && c.path === "/studio/v1/threads")).toHaveLength(2);
    expect(recovery.some(c => c.path.startsWith("/studio/v1/threads?"))).toBe(false);
  });
  it.each([false, true])("P2: dead-letters an attempted admission only on authoritative deletion (stored run=%s)", async storedRun => {
    let denyStart = !storedRun;
    const f = await serve({ "threads:create_run": () => denyStart ? { allow: false, status: 403, reason: "Fixture denied" } : { allow: true } }, {}, true);
    const attempt = vi.spyOn(f.inbox(), "recordRunAttempt");
    f.state.hold = storedRun; await f.post();
    if (storedRun) {
      await vi.waitFor(() => expect(f.seen.some(call => call.path.endsWith("/join"))).toBe(true));
      await f.close(); f.release();
    } else await f.settle();
    const admission = attempt.mock.calls[0]![0], before = f.inbox().get(admission)!;
    expect(before.runAttempted).toBe(true); expect(before.threadId).toBe("thread-1");
    expect(before.runId !== undefined).toBe(storedRun);
    const old = f.threads.shift()!, binding = `thread:${old.metadata.channelKey}`;
    denyStart = false; f.state.lookupStatus = 404; await f.restart(); await f.settle();
    expect(f.inbox().get(admission)).toEqual(before); // A generic upstream 404 is not evidence of deletion.
    f.state.lookupStatus = 200; await f.restart(); await f.settle();
    const terminal = f.inbox().get(admission);
    expect(terminal).toMatchObject({ ...before, state: "dead-lettered", failure: "run_identity_missing", updatedAt: expect.any(Number) });
    expect(f.threads).toEqual([]); expect(f.inbox().pending("whatsapp", admission.installation)).toEqual([]);
    expect(f.inbox().getCursor("whatsapp", binding)).toBe("thread-1");
    await f.post(webhook([message("new-admission")])); await f.settle();
    expect(f.threads.map(thread => thread.id)).toEqual(["thread-2"]);
    expect(f.inbox().get(admission)).toEqual(terminal);
    await f.restart(); await f.settle();
    expect(f.inbox().get(admission)).toEqual(terminal);
    expect(f.runs).toHaveLength(storedRun ? 2 : 1);
  });
  // review #3506 (P2): deletion evidence that names another thread is not evidence for this admission's thread.
  it("keeps an attempted admission pending and bound when the not-found reply names a different thread", async () => {
    let denyStart = true;
    const f = await serve({ "threads:create_run": () => denyStart ? { allow: false, status: 403, reason: "Fixture denied" } : { allow: true } }, {}, true);
    const attempt = vi.spyOn(f.inbox(), "recordRunAttempt");
    await f.post(); await f.settle();
    const admission = attempt.mock.calls[0]![0], before = f.inbox().get(admission)!;
    expect(before).toMatchObject({ runAttempted: true, threadId: "thread-1", state: "admitted" });
    f.threads.shift(); denyStart = false; f.state.foreignNotFound = true;
    await f.restart(); await f.settle();
    expect(f.inbox().get(admission)).toEqual(before);
    expect(f.threads).toEqual([]);
  });
  it.each([403, 404, "throw"] as const)("does not rebind on local authorization %s, even for a missing backing thread", async refusal => {
    let refuse = false;
    const f = await serve({ "threads:read": request => {
      if (!refuse) return { allow: true };
      expect(request.resourceContext).toMatchObject({ kind: "thread", state: "missing", threadId: "thread-1" });
      if (refusal === "throw") throw new StudioClientError(404, "thread_not_found", "Fixture masked", { threadId: "thread-1" });
      return { allow: false, status: refusal, reason: "Fixture masked" };
    } }, {}, true);
    await f.post(); await f.settle(); const old = f.threads.shift()!, calls = f.seen.length;
    refuse = true; await f.post(webhook([message("refused")])); await f.settle();
    expect(f.seen).toHaveLength(calls); expect(f.threads).toEqual([]); expect(f.runs).toHaveLength(1);
    expect(f.inbox().getCursor("whatsapp", `thread:${old.metadata.channelKey}`)).toBe("thread-1");
    refuse = false; await f.restart(); await f.settle();
    expect(f.runs.map(run => run.threadId)).toEqual(["thread-1", "thread-2"]);
  });
  it.each([403, 404, 500, "disconnect"] as const)("does not rebind on upstream lookup failure %s", async failure => {
    const f = await serve({}, {}, true); await f.post(); await f.settle();
    const old = f.threads[0]!, calls = f.seen.length;
    if (failure === "disconnect") f.state.disconnectLookup = true; else f.state.lookupStatus = failure;
    await f.post(webhook([message("lookup-failed")])); await f.settle();
    expect(f.seen.slice(calls).every(call => call.method === "GET" && call.path === "/studio/v1/threads/thread-1")).toBe(true);
    expect(f.threads).toEqual([old]); expect(f.runs).toHaveLength(1);
    expect(f.inbox().getCursor("whatsapp", `thread:${old.metadata.channelKey}`)).toBe("thread-1");
    f.state.disconnectLookup = false; f.state.lookupStatus = 200; await f.restart(); await f.settle();
    expect(f.runs.map(run => run.threadId)).toEqual(["thread-1", "thread-1"]);
  });
  it("recovers a stored run by its exact thread without consulting ambiguous metadata", async () => {
    const f = await serve({}, {}, true); f.state.hold = true; await f.post();
    await vi.waitFor(() => expect(f.seen.some(c => c.path.endsWith("/join"))).toBe(true));
    await f.close(); f.release(); f.threads.unshift({ ...f.threads[0]!, id: "copied-thread" });
    await f.restart(); await f.settle(); expect(f.runs).toHaveLength(1); expect(f.posts).toHaveLength(1);
  });
  it("namespaces admissions by stable phone-number installation, not rotated secrets", async () => {
    const f = await serve({}, {}, true); await f.post(); await f.settle();
    f.installation.phoneNumberId = "98765"; await f.restart(); await f.post(webhook([message()], "98765")); await f.settle();
    expect(f.runs).toHaveLength(2); expect(f.posts[1]?.url).toContain("/98765/messages");
  });
  it("marks empty successful output delivered without an invalid platform send", async () => {
    const f = await serve({}, {}, true); f.state.output = ""; await f.post(); await f.settle();
    const calls = f.seen.length; await f.restart(); await f.post(); await f.settle(); expect(f.posts).toEqual([]); expect(f.seen).toHaveLength(calls);
  });
  it("sends the answer of an agent step's record, and nothing when it has no text", async () => {
    const f = await serve({}, {}, true); (f.state as { output: unknown }).output = agentStepRecord("Hello, Ada"); await f.post(); await f.settle();
    expect(f.posts).toHaveLength(1); expect(JSON.stringify(f.posts[0])).toContain("Hello, Ada"); expect(JSON.stringify(f.posts[0])).not.toContain("_internal");
    const empty = await serve({}, {}, true); (empty.state as { output: unknown }).output = agentStepRecord(""); await empty.post(); await empty.settle();
    expect(empty.runs).toHaveLength(1); expect(empty.posts).toEqual([]);
  });
  it("sends joined agent answers in one message, each under its agent", async () => {
    const f = await serve({}, {}, true); (f.state as { output: unknown }).output = joinedRecords(); await f.post(); await f.settle();
    expect(f.posts).toHaveLength(1);
    expect(JSON.stringify(f.posts[0])).toContain(JSON.stringify("*price_check*\n\nPlan A costs\n\nCut at the model's output limit.\n\n*legal*\n\nBoth are legal.").slice(1, -1));
  });
  it("rejects new draining ingress but finishes admitted jobs during close grace", async () => {
    let entered!: () => void, release!: () => void;
    const enteredPromise = new Promise<void>(resolve => { entered = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
    const f = await serve({ "threads:create_run": async () => { entered(); await gate; return { allow: true }; } });
    await f.post(); await enteredPromise; f.state.draining = true;
    expect((await f.post(webhook([message("new")]))).status).toBe(503);
    const close = f.close(1000); release(); await close; expect(f.runs).toHaveLength(1); expect(f.posts).toHaveLength(1);
  });
  it("bounds shutdown of a held join and refuses ingress after close", async () => {
    const f = await serve(); f.state.hold = true; await f.post();
    await vi.waitFor(() => expect(f.seen.some(c => c.path.endsWith("/join"))).toBe(true));
    await f.close(); await f.settle(); expect(f.posts).toEqual([]); expect((await f.post(webhook([message("new")]))).status).toBe(503);
  });
  it("never leaks credential values through provider errors logs or redacted errors", async () => {
    const lines: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => { lines.push(String(chunk)); return true; }) as typeof process.stderr.write);
    const f = await serve(); f.state.throwSend = true; const response = await f.post(); await f.settle();
    expect(lines.join("\n")).toContain("WhatsApp delivery failed");
    const rendered = await response.text() + lines.join("\n") + maskKnownCredentialValues(`${f.verifyToken}:${f.appSecret}:${f.accessToken}`) + JSON.stringify(f.seen);
    for (const value of [f.verifyToken, f.appSecret, f.accessToken]) expect(rendered).not.toContain(value);
  });
  it.each(["threads:search", "threads:create", "threads:create_run", "runs:read"] as const)("preserves bound %s denial", async action => {
    const asked: ServeAuthRequest[] = [];
    const f = await serve({ [action]: request => { asked.push(request); return { allow: false, status: 403, reason: "Denied" }; } });
    await f.post(); await f.settle(); expect(asked).toHaveLength(1);
    expect(asked[0]?.principal).toEqual({ kind: "channel", id: "channel:whatsapp:123456789:15550001111" }); expect(f.posts).toEqual([]);
  });
  it("forwards auth thread stamps and scopes and refuses malformed stamps", async () => {
    const f = await serve({ "*": request => request.operationId === "createThread" ? { allow: true, metadata: { owner: request.principal.id } }
      : request.operationId === "listThreads" ? { allow: true, filter: { owner: request.principal.id } } : { allow: true } });
    await f.post(); await f.settle();
    expect(JSON.parse(String(f.seen.find(c => c.method === "GET")?.scope))).toEqual({ owner: "channel:whatsapp:123456789:15550001111" });
    expect(JSON.parse(String(f.seen.find(c => c.method === "POST")?.stamp))).toEqual({ owner: "channel:whatsapp:123456789:15550001111" });
    const bad = await serve({ "threads:create": () => ({ allow: true, metadata: { "omega:owner": "reserved" } }) });
    await bad.post(); await bad.settle(); expect(bad.posts).toEqual([]);
  });
  it("refuses mismatched run associations without disclosure", async () => {
    const f = await serve(); f.state.mismatch = true; await f.post(); await f.settle(); expect(f.posts).toEqual([]);
  });
  it("ignores non-text and foreign-number metadata but rejects malformed text identity and oversized bodies", async () => {
    const f = await serve();
    for (const body of [webhook([{ type: "image" }]), { entry: [{ changes: [{ value: { messages: [message()] } }] }] }]) expect((await f.post(body)).status).toBe(200);
    for (const body of [webhook([{ ...message(), id: null }]), { entry: "bad" }, webhook([{ ...message(), from: 123 }])]) expect((await f.post(body)).status).toBe(400);
    expect((await f.post("x".repeat(200_001))).status).toBe(413); expect(f.seen).toEqual([]);
  });
  it("does not trust inherited configuration or invoke own credential/config getters", async () => {
    const module = await moduleUnderTest(), env = { FIXTURE_WA_VERIFY: secret(), FIXTURE_WA_SECRET: secret(), FIXTURE_WA_ACCESS: secret() };
    const getter = vi.fn(() => { throw new Error("must not invoke"); });
    for (const candidate of [Object.create(config()), Object.defineProperty(config(), "appSecretRef", { get: getter })])
      expect(() => module.resolveWhatsAppChannel(candidate, env)).toThrow("WhatsApp channel operation failed");
    const accessorEnv = Object.defineProperty({ ...env }, "FIXTURE_WA_SECRET", { get: getter });
    expect(() => module.resolveWhatsAppChannel(config(), accessorEnv)).toThrow("WhatsApp channel operation failed"); expect(getter).not.toHaveBeenCalled();
  });
  it("does not inherit missing gateway decoder fields from Object.prototype", async () => {
    const f = await serve(); Object.defineProperty(Object.prototype, "messages", { configurable: true, value: [message("polluted")] });
    try { expect((await f.post({ entry: [{ changes: [{ value: { metadata: { phone_number_id: "123456789" } } }] }] })).status).toBe(200); await f.settle(); expect(f.runs).toEqual([]); }
    finally { Reflect.deleteProperty(Object.prototype, "messages"); }
  });
  it("keeps Origin and deployment bearer checks outside exact configured routes", async () => {
    const f = await serve(); expect((await f.post(webhook(), { origin: "https://untrusted.invalid" })).status).toBe(403);
    expect((await fetch(f.url + "/studio/v1/threads")).status).toBe(401);
    expect((await f.post(webhook(), undefined, "/channels/whatsapp/other")).status).not.toBe(200);
  });
  it("registers and strips credentials before worker startup for single and array configurations", async () => {
    await moduleUnderTest();
    const projectPath = fileURLToPath(new URL("../../../fixtures/serve-fixture/", import.meta.url));
    for (const array of [false, true]) {
      const configs = [config(), { ...config(), entryId: "other", verifyTokenRef: { env: "Other_Verify" }, appSecretRef: { env: "Other_Secret" }, accessTokenRef: { env: "Other_Access" } }];
      const names = configs.flatMap(c => [c.verifyTokenRef.env, c.appSecretRef.env, c.accessTokenRef.env]);
      const env = Object.fromEntries(names.flatMap(name => [[name, secret()], [name.toLowerCase(), secret()]]));
      const sentinel = new Error("fixture worker stopped");
      const start = vi.spyOn(StudioWorkerHost, "start").mockImplementation(async options => {
        for (const name of names.slice(0, array ? 6 : 3)) {
          expect(options.env).not.toHaveProperty(name); expect(options.env).not.toHaveProperty(name.toLowerCase());
          expect(maskKnownCredentialValues(env[name]!)).not.toContain(env[name]);
        }
        throw sentinel;
      });
      const options = { projectPath, token: secret(), storePath: path.join(await scratch(), "store.sqlite"), env, whatsapp: array ? configs : configs[0] } as AgentServerOptions;
      await expect(startAgentServer(options)).rejects.toBe(sentinel); expect(start).toHaveBeenCalledOnce(); start.mockRestore();
    }
  });
  // review #4052 (follow-up of Telegram's #2915 P2): a stopped Studio deployment refuses fresh webhooks before admission
  // (Meta redelivers a non-2xx webhook), and the same webhook is admitted once the deployment is resumed.
  it("refuses webhooks while the deployment is stopped, before admission, and admits the redelivery after resume", async () => {
    const f = await serve(); f.state.stopped = true;
    const admitAll = vi.spyOn(ChannelInbox.prototype, "admitAll");
    const refused = await f.post();
    expect(refused.status).toBe(503);
    expect(await refused.json()).toEqual({ error: "Deployment stopped" });
    expect(admitAll).not.toHaveBeenCalled();
    await f.settle(); expect(f.seen).toEqual([]); expect(f.threads).toEqual([]);
    f.state.stopped = false;
    expect((await f.post()).status).toBe(200);
    expect(admitAll).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(f.posts).toHaveLength(1));
    expect(f.runs).toHaveLength(1);
  });
  it("wires Studio's deployment stop state into the WhatsApp ingress gate", async () => {
    await moduleUnderTest();
    const appSecret = secret(), raw = JSON.stringify(webhook());
    const server = await startAgentServer({ projectPath: fileURLToPath(new URL("../../../fixtures/serve-fixture/", import.meta.url)),
      token: secret(), port: 0, storePath: path.join(await scratch(), "server.sqlite"),
      env: { ...process.env, OMEGA_DEPLOYMENT_STOPPED: "1", FIXTURE_WA_VERIFY: secret(), FIXTURE_WA_SECRET: appSecret, FIXTURE_WA_ACCESS: secret() },
      whatsapp: [config()] } as AgentServerOptions);
    cleanups.push(() => server.close().then(() => undefined));
    const response = await fetch(`${server.url}/channels/whatsapp/greet`, { method: "POST",
      headers: { [header]: `sha256=${createHmac("sha256", appSecret).update(raw).digest("hex")}` }, body: raw });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "Deployment stopped" });
  }, 30_000);
  it("rejects duplicate WhatsApp entry routes before starting a worker", async () => {
    await moduleUnderTest(); const start = vi.spyOn(StudioWorkerHost, "start");
    const options = { projectPath: fileURLToPath(new URL("../../../fixtures/serve-fixture/", import.meta.url)), token: secret(), storePath: path.join(await scratch(), "store.sqlite"), whatsapp: [config(), config()] } as AgentServerOptions;
    await expect(startAgentServer(options)).rejects.toThrow("Duplicate channel entryId"); expect(start).not.toHaveBeenCalled();
  });

  describe("final reply survives a throttle and transient failures", () => {
    it("retries a 429 and a 5xx and delivers the reply once; the refusal is sent again, nothing is sent twice", async () => {
      const f = await serve(); f.state.sendScript = [429, 500];
      await f.post(); await f.settle();
      expect(f.posts).toHaveLength(3); expect(new Set(f.posts.map(post => JSON.stringify(post.body))).size).toBe(1);
    }, 20_000);
    it("does not retry a refusal that cannot succeed (400) or a success without the acknowledgement", async () => {
      vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      const f = await serve(); f.state.sendScript = [400]; await f.post(); await f.settle(); expect(f.posts).toHaveLength(1);
      const g = await serve(); g.state.malformedSend = true; await g.post(); await g.settle(); expect(g.posts).toHaveLength(1);
    });
    it("a chunk already delivered is not sent again when a later chunk is throttled", async () => {
      const f = await serve(); f.state.output = `${"a".repeat(4096)}\n\n${"b".repeat(100)}`; f.state.sendScript = [200, 429];
      await f.post(); await f.settle();
      expect(f.posts.map(post => String((post.body.text as { body: string }).body)[0])).toEqual(["a", "b", "b"]);
    }, 20_000);
  });
});

describe("WhatsApp read receipt with typing indicator", () => {
  const reads = (f: Awaited<ReturnType<typeof serve>>) => f.posts.filter(post => post.body.status === "read");
  const replies = (f: Awaited<ReturnType<typeof serve>>) => f.posts.filter(post => post.body.type === "text");
  const defaults = { indicators: undefined };

  it("marks the inbound message read with the typing indicator once at run start, before the reply", async () => {
    const f = await serve({}, defaults); f.state.hold = true;
    expect((await f.post()).status).toBe(200);
    await vi.waitFor(() => expect(reads(f)).toHaveLength(1));
    expect(reads(f)[0]).toMatchObject({ authorization: `Bearer ${f.accessToken}`,
      body: { messaging_product: "whatsapp", status: "read", message_id: "message-1", typing_indicator: { type: "text" } } });
    expect(reads(f)[0]!.url).toMatch(/\/123456789\/messages$/);
    expect(replies(f)).toEqual([]);
    f.release(); await f.settle();
    expect(reads(f)).toHaveLength(1); expect(replies(f)).toHaveLength(1);
    expect(f.posts.findIndex(post => post.body.status === "read")).toBeLessThan(f.posts.findIndex(post => post.body.type === "text"));
  });

  it("marks each message of a batch read once and never repeats while a run works", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] }); cleanups.push(async () => { vi.useRealTimers(); });
    const f = await serve({}, defaults); f.state.hold = true;
    await f.post(webhook([message("message-1"), message("message-2", "15550002222")]));
    await vi.waitFor(() => expect(reads(f)).toHaveLength(2));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(reads(f).map(post => post.body.message_id).sort()).toEqual(["message-1", "message-2"]);
    f.release(); await f.settle();
    expect(replies(f)).toHaveLength(2);
  });

  it("a failing indicator call leaves the run and reply unchanged and is logged as one fixed line", async () => {
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const f = await serve({}, defaults); f.state.readStatus = 500;
    await f.post(); await f.settle();
    expect(reads(f)).toHaveLength(1);
    expect(f.runs).toHaveLength(1);
    expect(replies(f).map(post => post.body)).toEqual([{ messaging_product: "whatsapp", recipient_type: "individual", to: "15550001111", type: "text", text: { body: "Hello, Ada" } }]);
    expect(write.mock.calls.map(call => String(call[0])).filter(line => line.includes("typing"))).toEqual(["omega serve: WhatsApp typing indicator failed\n"]);
    expect(JSON.stringify(write.mock.calls)).not.toContain(f.accessToken); expect(JSON.stringify(write.mock.calls)).not.toContain(f.appSecret);
  });

  it("a log write that throws never becomes an unhandled rejection and leaves the run and reply untouched", async () => {
    const seen: unknown[] = []; const onRejection = (reason: unknown) => { seen.push(reason); };
    process.on("unhandledRejection", onRejection);
    vi.spyOn(process.stderr, "write").mockImplementation(() => { throw new Error("stderr closed"); });
    try {
      const f = await serve({}, defaults); f.state.readStatus = 500;
      await f.post(); await f.settle();
      await new Promise(resolve => setImmediate(resolve));
      expect(seen).toEqual([]);
      expect(f.runs).toHaveLength(1); expect(replies(f)).toHaveLength(1);
    } finally { process.off("unhandledRejection", onRejection); }
  });

  it("gives the read receipt a short timeout and the replies the long one; both share the mount's abort signal", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const f = await serve({}, defaults);
    await f.post(); await f.settle();
    expect(reads(f)).toHaveLength(1); expect(replies(f)).toHaveLength(1);
    const ms = timeout.mock.calls.map(call => call[0]);
    expect(ms).toContain(5_000); expect(ms).toContain(60_000);
    expect(ms.filter(value => value === 5_000)).toHaveLength(1);
  });

  it("indicators: false sends nothing", async () => {
    const f = await serve({}, { indicators: false });
    await f.post(); await f.settle();
    expect(reads(f)).toEqual([]); expect(replies(f)).toHaveLength(1);
  });

  it("with indicators on, a sender outside allowedNumbers and a message for another phone number id get no read receipt (lens #8512)", async () => {
    const f = await serve({}, defaults);
    await f.post(webhook([message("blocked", "15559999999")]));
    await f.post(webhook([message("foreign")], "98765"));
    await f.settle();
    expect(reads(f)).toEqual([]); expect(f.runs).toEqual([]); expect(f.posts).toEqual([]);
  });

  it("a recovered admission whose number was removed from allowedNumbers gets no read receipt (lens #8512)", async () => {
    const f = await serve({}, defaults, true); f.state.hold = true; await f.post();
    await vi.waitFor(() => expect(f.seen.some(c => c.path.endsWith("/join"))).toBe(true));
    expect(reads(f)).toHaveLength(1);
    await f.close(); f.release();
    f.installation.allowedNumbers = ["15550002222"];
    await f.restart(); await f.settle();
    expect(reads(f)).toHaveLength(1); expect(replies(f)).toEqual([]);
  });

  it("a read receipt that has not answered holds neither the run nor its reply (lens #8512)", async () => {
    const f = await serve({}, defaults);
    let release!: () => void; f.state.readHold = new Promise<void>(resolve => { release = resolve; });
    await f.post(); await f.settle();
    expect(f.runs).toHaveLength(1); expect(replies(f)).toHaveLength(1); expect(reads(f)).toHaveLength(1);
    release(); await new Promise(resolve => setImmediate(resolve));
    expect(reads(f)).toHaveLength(1);
  });

  it("closing while the read receipt hangs returns at once and aborts the receipt with the mount's signal (lens #8512)", async () => {
    const f = await serve({}, defaults); f.state.hold = true; f.state.readHold = new Promise<void>(() => undefined);
    await f.post(); await vi.waitFor(() => expect(reads(f)).toHaveLength(1));
    expect(f.readSignals).toHaveLength(1); expect(f.readSignals[0]!.aborted).toBe(false);
    await expect(Promise.race([f.close(0).then(() => "closed"), new Promise(resolve => setTimeout(() => resolve("hung"), 2_000))])).resolves.toBe("closed");
    expect(f.readSignals[0]!.aborted).toBe(true);
  });

  it.each([
    ["an HTTP 200 error body", { readBody: { error: { message: "fixture-detail" } } }],
    ["an HTTP 200 success:false body", { readBody: { success: false } }],
    ["a transport throw", { throwRead: true }]
  ] as const)("a read receipt answered with %s is one fixed line and leaves the reply unchanged (lens #8512)", async (_label, switches) => {
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const f = await serve({}, defaults); Object.assign(f.state, switches);
    await f.post(); await f.settle();
    expect(reads(f)).toHaveLength(1); expect(f.runs).toHaveLength(1);
    expect(replies(f).map(post => post.body)).toEqual([{ messaging_product: "whatsapp", recipient_type: "individual", to: "15550001111", type: "text", text: { body: "Hello, Ada" } }]);
    expect(write.mock.calls.map(call => String(call[0])).filter(line => line.includes("typing"))).toEqual(["omega serve: WhatsApp typing indicator failed\n"]);
    expect(JSON.stringify(write.mock.calls)).not.toContain(f.accessToken); expect(JSON.stringify(write.mock.calls)).not.toContain("fixture-detail");
  });
});

describe("WhatsApp channel failed and cancelled runs", () => {
  const PRIVATE = "private Studio error";
  const capture = () => {
    const lines: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => { lines.push(String(chunk)); return true; }) as typeof process.stderr.write);
    return lines;
  };
  const texts = (f: Awaited<ReturnType<typeof serve>>) => f.posts.map(post => (post.body.text as { body?: unknown } | undefined)?.body);
  const joins = (f: Awaited<ReturnType<typeof serve>>) => f.seen.filter(call => call.path.endsWith("/join")).length;
  it('a failed run answers the failed-run notice once and marks the item delivered', async () => {
    const lines = capture();
    const f = await serve({}, {}, true); f.state.status = "failed"; f.state.output = PRIVATE;
    await f.post(); await f.settle();
    expect(texts(f)).toEqual(["I could not finish this request because something failed partway through. Send your message again to retry."]);
    expect(f.posts[0]?.body).toMatchObject({ to: "15550001111", type: "text" });
    const calls = f.seen.length;
    await f.restart(); await f.settle(); await f.post(); await f.settle();
    expect(f.seen).toHaveLength(calls); expect(f.posts).toHaveLength(1); expect(f.runs).toHaveLength(1);
    expect(JSON.stringify(f.posts) + lines.join("")).not.toContain(PRIVATE);
    expect(lines.join("")).not.toContain("WhatsApp delivery failed");
  });
  it('a cancelled run answers the stopped-run notice', async () => {
    const lines = capture();
    const f = await serve(); f.state.status = "cancelled"; f.state.output = PRIVATE;
    await f.post(); await f.settle();
    expect(texts(f)).toEqual(["This request was stopped before it finished. Send your message again to run it."]);
    expect(JSON.stringify(f.posts) + lines.join("")).not.toContain(PRIVATE);
  });
  it("a restart after the failure reply was recorded re-sends the stored text without joining the run", async () => {
    capture();
    const f = await serve({}, {}, true); f.state.status = "failed"; f.state.output = PRIVATE; f.state.malformedSend = true;
    await f.post(); await f.settle();
    expect(texts(f)).toEqual(["I could not finish this request because something failed partway through. Send your message again to retry."]);
    const before = joins(f), calls = f.seen.length;
    f.state.malformedSend = false; await f.restart(); await f.settle();
    expect(texts(f)).toEqual(["I could not finish this request because something failed partway through. Send your message again to retry.", "I could not finish this request because something failed partway through. Send your message again to retry."]);
    expect(joins(f)).toBe(before); expect(f.seen).toHaveLength(calls); expect(f.runs).toHaveLength(1);
  });
  it("a waiting run with no approval still stays pending", async () => {
    const lines = capture();
    const f = await serve({}, {}, true); f.state.status = "waiting"; f.state.output = PRIVATE;
    await f.post(); await f.settle();
    expect(f.posts).toEqual([]); expect(lines.join("")).toContain("WhatsApp delivery failed");
    const before = joins(f);
    await f.restart(); await f.settle();
    expect(joins(f)).toBe(before + 1); expect(f.posts).toEqual([]); expect(f.runs).toHaveLength(1);
  });
});

describe("WhatsApp re-drive after a transient failure", () => {
  const texts = (f: Awaited<ReturnType<typeof serve>>) => f.posts.map(post => (post.body.text as { body?: unknown } | undefined)?.body);
  it("a reply send that failed is re-driven after 30 s and delivered without a restart or a second run", async () => {
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    // Only the re-drive's timeouts are driven by hand; intervals and every other clock stay real.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const f = await serve(); cleanups.push(async () => { vi.useRealTimers(); });
    f.state.malformedSend = true;
    await f.post(); await f.settle();
    expect(texts(f)).toEqual(["Hello, Ada"]);
    expect(write).toHaveBeenCalledWith("omega serve: WhatsApp delivery failed\n");
    f.state.malformedSend = false;
    await vi.advanceTimersByTimeAsync(29_999); await f.settle();
    expect(texts(f)).toEqual(["Hello, Ada"]);
    await vi.advanceTimersByTimeAsync(1); vi.useRealTimers();
    await vi.waitFor(() => expect(texts(f)).toEqual(["Hello, Ada", "Hello, Ada"]));
    await f.settle();
    expect(f.runs).toHaveLength(1); expect(f.seen.filter(call => call.path.endsWith("/join"))).toHaveLength(1);
  });
  // The re-drive hands an admission that comes due during a deployment stop to the mount's real stop hold (hold: on
  // createChannelRedrive): nothing runs while the stop lasts, and the hold's next check after the resume runs it once.
  it("a re-drive due while the deployment is stopped is held and runs once on resume", async () => {
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const f = await serve(); cleanups.push(async () => { vi.useRealTimers(); });
    f.state.createFailures = 1;
    expect((await f.post()).status).toBe(200); await f.settle();
    expect(write).toHaveBeenCalledWith("omega serve: WhatsApp delivery failed\n");
    expect(f.threads).toEqual([]);
    f.state.stopped = true;
    await vi.advanceTimersByTimeAsync(30_000); vi.useRealTimers(); await f.settle();
    // The hold looks for the end of the stop every 5 s and starts nothing while it lasts.
    await new Promise(resolve => setTimeout(resolve, 5_500)); await f.settle();
    expect(texts(f)).toEqual([]); expect(f.threads).toEqual([]); expect(f.runs).toEqual([]);
    f.state.stopped = false;
    await vi.waitFor(() => expect(texts(f)).toEqual(["Hello, Ada"]), { timeout: 10_000 });
    await f.settle();
    expect(f.threads).toHaveLength(1); expect(f.runs).toHaveLength(1);
    expect(f.seen.filter(call => call.path.endsWith("/join"))).toHaveLength(1);
  }, 30_000);
});

describe("WhatsApp replies quote the inbound message", () => {
  const WAMID = "wamid.HBgLMTU1NTAwMDExMTEVAgASGBQzRUIwQTk2RjQ1QjM5NzhBNUMA";
  const contexts = (f: Awaited<ReturnType<typeof serve>>) => f.posts.map(post => ownContext(post.body));
  const ownContext = (body: Record<string, unknown>) => Object.hasOwn(body, "context") ? body.context : "none";

  it("the mount quotes the inbound message on the first chunk only", async () => {
    const f = await serve(); f.state.output = `${"a".repeat(4096)}\n\n${"b".repeat(100)}`; f.state.sendScript = [200, 429];
    await f.post(webhook([message(WAMID)])); await f.settle();
    // The throttled second chunk is sent again unquoted, as it was the first time.
    expect(f.posts.map(post => String((post.body.text as { body: string }).body)[0])).toEqual(["a", "b", "b"]);
    expect(contexts(f)).toEqual([{ message_id: WAMID }, "none", "none"]);
    // A message id outside WhatsApp's form is not quoted.
    const g = await serve(); await g.post(); await g.settle();
    expect(contexts(g)).toEqual(["none"]);
  }, 20_000);

  it("a 400 on a quoted reply is sent once more unquoted through the mount", async () => {
    const f = await serve(); f.state.sendScript = [400];
    await f.post(webhook([message(WAMID)])); await f.settle();
    expect(f.posts.map(post => post.body)).toEqual([
      { messaging_product: "whatsapp", recipient_type: "individual", to: "15550001111", type: "text", text: { body: "Hello, Ada" }, context: { message_id: WAMID } },
      { messaging_product: "whatsapp", recipient_type: "individual", to: "15550001111", type: "text", text: { body: "Hello, Ada" } }]);
  });
});

describe("deployed WhatsApp channel files", () => {
  it("whatsapp: media upload then document message", async () => {
    const f = await serve();
    (f.state as { output: unknown }).output = [{ type: "text", text: "The report" },
      { type: "file", data: Buffer.from("%PDF-1.7 report").toString("base64"), mimeType: "application/pdf", filename: "report.pdf" }];
    await f.post(); await f.settle();
    // One file with short text is one captioned document message: no separate text message.
    expect(f.posts.map(post => post.url)).toEqual([`https://graph.facebook.com/${WHATSAPP_GRAPH_API_VERSION}/123456789/media`, `https://graph.facebook.com/${WHATSAPP_GRAPH_API_VERSION}/123456789/messages`]);
    expect(f.posts[0]!.body).toEqual({ messaging_product: "whatsapp", type: "application/pdf", file: "file:report.pdf:application/pdf" });
    expect(f.posts[0]!.authorization).toBe(`Bearer ${f.accessToken}`);
    expect(f.posts[1]!.body).toMatchObject({ messaging_product: "whatsapp", recipient_type: "individual", to: "15550001111", type: "document",
      document: { id: "media-1", filename: "report.pdf", caption: "The report" } });
  });
});

describe("file names go through one sanitizer", () => {
  const cf = (value: string) => value.replace(/[\p{Cf}]/gu, "");
  const pdf = Buffer.from("%PDF-1.7 report").toString("base64");
  const filePart = (filename: string) => ({ type: "file", data: pdf, mimeType: "application/pdf", filename });
  const splitName = (key: string) => `${key.slice(0, 20)}\u200b${key.slice(20)}.pdf`;
  const texts = (f: Awaited<ReturnType<typeof serve>>) => f.posts.map(post => String((post.body.text as { body?: unknown } | undefined)?.body ?? ""));
  const sent = (f: Awaited<ReturnType<typeof serve>>) => {
    const upload = String(f.posts.find(post => post.url.endsWith("/media"))?.body.file ?? "");
    const document = f.posts.find(post => post.body.type === "document")?.body.document as { filename?: unknown } | undefined;
    return { upload, filename: String(document?.filename ?? "") };
  };
  const quiet = () => vi.spyOn(process.stderr, "write").mockImplementation(() => true);

  it("a sent file named with a right-to-left override uploads and documents as the name reads", async () => {
    const f = await serve();
    (f.state as { output: unknown }).output = [{ type: "text", text: "The invoice" }, filePart("invoice\u202efdp.exe")];
    await f.post(); await f.settle();
    const { upload, filename } = sent(f);
    expect(upload).toBe("file:invoicefdp.exe:application/pdf");
    expect(filename).toBe("invoicefdp.exe");
    expect(upload + filename).not.toContain("\u202e");
  });
  it("a sent file named with a known key split by a zero-width space does not carry the key", async () => {
    const f = await serve();
    (f.state as { output: unknown }).output = [{ type: "text", text: "The report" }, filePart(splitName(f.accessToken))];
    await f.post(); await f.settle();
    const { upload, filename } = sent(f);
    expect(filename).not.toBe("");
    expect(cf(upload)).not.toContain(f.accessToken);
    expect(cf(filename)).not.toContain(f.accessToken);
    expect(filename).toContain("redacted");
  });
  it("a cancelled run's reply does not name a held file with a split known key", async () => {
    quiet();
    const f = await serve(); f.state.status = "cancelled";
    (f.state as { output: unknown }).output = [filePart(splitName(f.accessToken))];
    await f.post(); await f.settle();
    const reply = texts(f).join("\n");
    expect(reply).not.toBe("");
    expect(cf(reply)).not.toContain(f.accessToken);
    expect(reply).toContain("redacted");
  });
  it("a run whose agent step failed reports the held files by count only", async () => {
    quiet();
    const f = await serve(); f.state.status = "failed"; f.state.hold = true;
    (f.state as { output: unknown }).output = [filePart("alpha.pdf"), filePart("beta.pdf"), filePart("gamma.pdf")];
    await f.post();
    await vi.waitFor(() => expect(f.seen.some(call => call.path.endsWith("/join"))).toBe(true));
    (f.runs[0] as Run & { steps?: unknown }).steps = [{ kind: "agent", status: "failed" }];
    f.release(); await f.settle();
    expect(texts(f).map(cf)).toEqual(["None of the 3 files were sent. I could not finish this request because something failed partway through.\n\nSend your message again to retry."]);
  });
  it("a cancelled run with seven held files names five and counts the rest", async () => {
    quiet();
    const f = await serve(); f.state.status = "cancelled";
    (f.state as { output: unknown }).output = Array.from({ length: 7 }, (_, index) => filePart(`a${index + 1}.pdf`));
    await f.post(); await f.settle();
    expect(texts(f).map(text => text.replace(/\u2060/gu, ""))).toEqual(["No files were sent. This request was stopped before it finished.\n\nNot sent: `a1.pdf`, `a2.pdf`, `a3.pdf`, `a4.pdf`, `a5.pdf` and 2 more.\n\nSend your message again to run it."]);
  });
});

describe("WhatsApp withheld and refused names", () => {
  const cf = (value: string) => value.replace(/[\p{Cf}]/gu, "");
  const pdf = Buffer.from("%PDF-1.7 report").toString("base64");
  const filePart = (filename: string) => ({ type: "file", data: pdf, mimeType: "application/pdf", filename });
  const splitName = (key: string) => `${key.slice(0, 20)}\u200b${key.slice(20)}.pdf`;
  const texts = (f: Awaited<ReturnType<typeof serve>>) => f.posts.map(post => String((post.body.text as { body?: unknown } | undefined)?.body ?? ""));
  const quiet = () => vi.spyOn(process.stderr, "write").mockImplementation(() => true);

  it("the Not attached notice for a damaged file does not carry a split known key", async () => {
    quiet();
    const f = await serve();
    (f.state as { output: unknown }).output = [{ type: "text", text: "The report" }, { type: "file", data: "!!!!", mimeType: "application/pdf", filename: splitName(f.accessToken) }];
    await f.post(); await f.settle();
    const reply = texts(f).join("\n");
    expect(reply).toContain("Not attached: ");
    expect(cf(reply)).not.toContain(f.accessToken);
    expect(reply).toContain("redacted");
  });

  it("a run whose tool step failed names a held file with a split known key masked", async () => {
    quiet();
    const f = await serve(); f.state.status = "failed"; f.state.hold = true;
    (f.state as { output: unknown }).output = [filePart(splitName(f.accessToken))];
    await f.post();
    await vi.waitFor(() => expect(f.seen.some(call => call.path.endsWith("/join"))).toBe(true));
    (f.runs[0] as Run & { steps?: unknown }).steps = [{ kind: "tool", status: "failed" }];
    f.release(); await f.settle();
    const reply = texts(f).join("\n");
    expect(reply.startsWith("I could not finish this request because one of my tools failed, so ")).toBe(true);
    expect(reply.endsWith(" was not sent. Send your message again to retry.")).toBe(true);
    expect(cf(reply)).not.toContain(f.accessToken);
    expect(reply).toContain("redacted");
  });
});

describe("WhatsApp graded fixes", () => {
  const WAMID = "wamid.HBgLMTU1NTAxMjM0NTYVAgASGBRGSVhUVVJFR1JBREVERklYRVMA";
  const GUARD = 'Guardrail "visitor-records" blocked the answer: Blocked by the "visitor-records" guardrail.';
  const NOTICE = "Not attached: lakeside-floor-plan\u200b.pdf (PDF document). WhatsApp could not accept this file. Ask me to send just this file again.";
  const pdf = { type: "file", data: Buffer.from("%PDF-1.7 lakeside floor plan").toString("base64"), mimeType: "application/pdf", filename: "lakeside-floor-plan.pdf" };
  const png = { type: "file", data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]).toString("base64"), mimeType: "image/png", filename: "visits-chart.png" };
  const quiet = () => vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  const messages = (f: Awaited<ReturnType<typeof serve>>) => f.posts.filter(post => post.url.endsWith("/messages") && post.body.status !== "read").map(post => post.body);
  // The stub answers every upload with a media id; the floor plan's upload is answered with a permanent (non-retryable) Meta refusal instead.
  const refuseFloorPlanUpload = (f: Awaited<ReturnType<typeof serve>>) => {
    const original = Response.json.bind(Response);
    vi.spyOn(Response, "json").mockImplementation((data: unknown, init?: ResponseInit) => {
      const last = f.posts.at(-1);
      if ((data as { id?: unknown } | null)?.id === "media-1" && last?.url.endsWith("/media") && String(last.body.file).startsWith("file:lakeside-floor-plan.pdf:"))
        return original({ error: { message: "Fixture media refused", code: 131053 } }, { status: 400 });
      return original(data, init);
    });
  };

  // fi-sec P2: the native record keeps only the error's message, which a tool's raised error can match, so it is not read for the reason.
  it("F1 (fi-sec P2): a NATIVE failed record whose agent step error reads as a guardrail block gets the neutral reason and the retry", async () => {
    quiet();
    const f = await serve(); f.state.status = "failed"; f.state.hold = true;
    (f.state as { output: unknown }).output = { error: GUARD };
    await f.post(webhook([message(WAMID)]));
    await vi.waitFor(() => expect(f.seen.some(call => call.path.endsWith("/join"))).toBe(true));
    (f.runs[0] as Run & { steps?: unknown }).steps = [{ kind: "agent", status: "failed", error: GUARD }];
    f.release(); await f.settle();
    const sent = messages(f);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: "15550001111", type: "text", context: { message_id: WAMID } });
    expect((sent[0]!.text as { body: string }).body).toBe("I could not finish this request because something failed partway through. Send your message again to retry.");
    expect(JSON.stringify(f.posts)).not.toContain("visitor-records");
  });

  it("F3: no text and the first file refused: the not-sent notice goes as its own text quoting the inbound, then the next file with no caption", async () => {
    quiet();
    const f = await serve(); refuseFloorPlanUpload(f);
    (f.state as { output: unknown }).output = [pdf, png];
    await f.post(webhook([message(WAMID)])); await f.settle();
    const sent = messages(f);
    expect(sent.map(body => body.type)).toEqual(["text", "image"]);
    expect(sent[0]).toEqual({ messaging_product: "whatsapp", recipient_type: "individual", to: "15550001111", type: "text", text: { body: NOTICE }, context: { message_id: WAMID } });
    expect(sent[1]!.image).toEqual({ id: "media-1" });
    expect(Object.hasOwn(sent[1]!, "context")).toBe(false);
    expect(sent.some(body => body.type === "document")).toBe(false);
    expect(f.posts.filter(post => post.url.endsWith("/media")).map(post => post.body.file)).toEqual(["file:lakeside-floor-plan.pdf:application/pdf", "file:visits-chart.png:image/png"]);
  });

  it("F3: with reply text and a refused first file, the notice is its own text between the text and the next file", async () => {
    quiet();
    const f = await serve(); refuseFloorPlanUpload(f);
    (f.state as { output: unknown }).output = [{ type: "text", text: "The chart summarizes visits." }, pdf, png];
    await f.post(webhook([message(WAMID)])); await f.settle();
    const sent = messages(f);
    expect(sent.map(body => body.type)).toEqual(["text", "text", "image"]);
    expect(sent[0]).toEqual({ messaging_product: "whatsapp", recipient_type: "individual", to: "15550001111", type: "text", text: { body: "The chart summarizes visits." }, context: { message_id: WAMID } });
    expect(sent[1]).toEqual({ messaging_product: "whatsapp", recipient_type: "individual", to: "15550001111", type: "text", text: { body: NOTICE } });
    expect(sent[2]!.image).toEqual({ id: "media-1" });
    expect(Object.hasOwn(sent[2]!, "context")).toBe(false);
    expect(sent.some(body => body.type === "document")).toBe(false);
  });
});

describe("core's refusal field chooses the refusal reason; error text does not", () => {
  const WAMID = "wamid.HBgLMTU1NTAxMjM0NTYVAgASGBRPUkNIQVJEUkVGVVNBTEZJRUxEAA";
  it.each(channelRefusalReplies)("WhatsApp reply for a core %s failure (partial files: %s)", async (origin, partialFiles, expected) => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const f = await serve();
    f.state.coreFailure = await channelRefusal(origin, partialFiles);
    await f.post(webhook([message(WAMID)])); await f.settle();
    expect(f.posts).toHaveLength(1);
    expect(f.posts[0]?.body).toMatchObject({ to: "15550001111", type: "text", context: { message_id: WAMID }, text: { body: expected } });
  });
});

describe("polish", () => {
  const WAMID = "wamid.HBgLMTU1NTAxMjM0NTYVAgASGBRPTUU3NFBPTElTSEZJWFRVUkUA";
  const pdfData = (text: string) => Buffer.from(`%PDF-1.7 ${text}`).toString("base64");
  const filePart = (filename: string) => ({ type: "file", data: filename.endsWith(".png") ? Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]).toString("base64") : pdfData(filename),
    mimeType: filename.endsWith(".png") ? "image/png" : "application/pdf", filename });
  const pdf = { type: "file", data: pdfData("lakeside floor plan"), mimeType: "application/pdf", filename: "lakeside-floor-plan.pdf" };
  const png = { type: "file", data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]).toString("base64"), mimeType: "image/png", filename: "visits-chart.png" };
  const quiet = () => vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  const texts = (f: Awaited<ReturnType<typeof serve>>) => f.posts.map(post => String((post.body.text as { body?: unknown } | undefined)?.body ?? "")).filter(text => text !== "");
  const messages = (f: Awaited<ReturnType<typeof serve>>) => f.posts.filter(post => post.url.endsWith("/messages") && post.body.status !== "read").map(post => post.body);
  // A failed run whose last step is a failed `kind` step: a tool step names the held files, an opaque agent step counts them.
  async function failedRun(kind: "tool" | "agent", output: unknown) {
    quiet();
    const f = await serve(); f.state.status = "failed"; f.state.hold = true;
    (f.state as { output: unknown }).output = output;
    await f.post();
    await vi.waitFor(() => expect(f.seen.some(call => call.path.endsWith("/join"))).toBe(true));
    (f.runs[0] as Run & { steps?: unknown }).steps = [{ kind, status: "failed" }];
    f.release(); await f.settle();
    return texts(f);
  }
  // The floor plan's media upload is answered with this Meta error (status 400, not transient); every other upload gets its media id.
  const refuseFloorPlanUpload = (f: Awaited<ReturnType<typeof serve>>, error: Record<string, unknown>) => {
    const original = Response.json.bind(Response);
    vi.spyOn(Response, "json").mockImplementation((data: unknown, init?: ResponseInit) => {
      const last = f.posts.at(-1);
      if ((data as { id?: unknown } | null)?.id === "media-1" && last?.url.endsWith("/media") && String(last.body.file).startsWith("file:lakeside-floor-plan.pdf:"))
        return original({ error }, { status: 400 });
      return original(data, init);
    });
  };
  async function refusedFloorPlan(error: Record<string, unknown>) {
    quiet();
    const f = await serve(); refuseFloorPlanUpload(f, error);
    (f.state as { output: unknown }).output = [pdf, png];
    await f.post(webhook([message(WAMID)])); await f.settle();
    const sent = messages(f);
    expect(sent.map(body => body.type)).toEqual(["text", "image"]);
    expect(sent[0]).toMatchObject({ type: "text", context: { message_id: WAMID } });
    return (sent[0]!.text as { body: string }).body;
  }
  describe("round 4 RED", () => {
    it("r4 s10: seven held files lead with No files were sent, list the names on their own line and the retry on its own line", async () => {
      const [reply, ...rest] = await failedRun("tool", [{ type: "text", text: "Building the weekly ops report with a chart." },
        ...["q3-summary.pdf", "chart-a.png", "chart-b.png", "chart-c.png", "chart-d.png", "chart-e.png", "chart-f.png"].map(filePart)]);
      expect(rest).toEqual([]);
      expect(reply).toBe("No files were sent. I could not finish this request because one of my tools failed.\n\nNot sent: `q3-summary⁠.pdf`, `chart-a⁠.png`, `chart-b⁠.png`, `chart-c⁠.png`, `chart-d⁠.png` and 2 more.\n\nSend your message again to retry.");
      expect(reply!.split("\n\n")).toHaveLength(3);
      expect(reply!.split("\n\n").at(-1)).toBe("Send your message again to retry.");
    });

    it("r4 s3b: a refusal that does not say why offers to send just that file again, not another format", async () => {
      const reply = await refusedFloorPlan({ message: "(#131053) Media upload error", type: "OAuthException", code: 131053 });
      expect(reply).toBe("Not attached: lakeside-floor-plan​.pdf (PDF document). WhatsApp could not accept this file. Ask me to send just this file again.");
      expect(reply).not.toContain("another format");
    });

    it("verifier: a refused first file must not be claimed in the intro fallback", async () => {
      quiet();
      const f = await serve(); refuseFloorPlanUpload(f, { message: "Media upload error", code: 131053 });
      (f.state as { output: unknown }).output = [{ type: "text", text: "I attached lakeside-floor-plan.pdf. The chart summarizes visits." }, pdf, png];
      await f.post(webhook([message(WAMID)])); await f.settle();
      const sent = messages(f);
      expect(sent.map(body => body.type)).toEqual(["text", "text", "image"]);
      expect(texts(f).join("\n")).toContain("Not attached:");
      expect(texts(f).join("\n")).not.toContain("I attached lakeside-floor-plan.pdf.");
      expect(sent[0]).toMatchObject({ text: { body: "The chart summarizes visits." }, context: { message_id: WAMID } });
    });

    it("verifier: a bare preflight notice must not become the first WhatsApp media caption", async () => {
      quiet();
      const f = await serve();
      (f.state as { output: unknown }).output = [png, filePart("queue-depth.png"), { ...pdf, data: "not base64" }];
      await f.post(webhook([message(WAMID)])); await f.settle();
      const sent = messages(f);
      expect(sent.map(body => [body.type, (body.image as { caption?: string } | undefined)?.caption ?? (body.text as { body?: string } | undefined)?.body])).toEqual([
        ["text", expect.stringContaining("Not attached:")], ["image", undefined], ["image", undefined]
      ]);
    });

    it("keeps agent text with a preflight notice separate from media after a restart", async () => {
      quiet();
      const f = await serve({}, {}, true);
      const intro = "The chart summarizes visits.";
      (f.state as { output: unknown }).output = [{ type: "text", text: intro }, png, { ...pdf, data: "not base64" }];
      f.state.sendStatus = 400;
      await f.post(webhook([message(WAMID)])); await f.settle();
      const before = messages(f).length;
      f.state.sendStatus = 200;
      await f.restart(); await f.settle();
      const sent = messages(f).slice(before);
      expect(sent.map(body => body.type)).toEqual(["text", "image"]);
      expect(sent[0]).toMatchObject({ text: { body: expect.stringContaining(`${intro}\n\nNot attached:`) }, context: { message_id: WAMID } });
      expect(sent[1]).not.toHaveProperty("image.caption");
      expect(f.runs).toHaveLength(1);
    });

    it("r4 s3: text and three files: the text is the first file's caption, quoting the inbound, with no separate text message", async () => {
      quiet();
      const f = await serve(), intro = "Here are the three files for the Lakeside review.";
      (f.state as { output: unknown }).output = [{ type: "text", text: intro }, filePart("visits-chart.png"), filePart("queue-depth.png"), filePart("lakeside-weekly-report.pdf")];
      await f.post(webhook([message(WAMID)])); await f.settle();
      const sent = messages(f);
      expect(sent.map(body => body.type)).toEqual(["image", "image", "document"]);
      expect(sent[0]).toMatchObject({ image: { id: "media-1", caption: intro }, context: { message_id: WAMID } });
      expect(sent[1]).not.toHaveProperty("context");
      expect(sent[1]).not.toHaveProperty("image.caption");
      expect(sent[2]).not.toHaveProperty("document.caption");
    });
  });

  const OLD = /I stopped partway|the unfinished answer|I did not send/;
  const stoppedOnce = (text: string) => (text.match(/stopped/gi) ?? []).length <= 1;

  it("polish s10: a failed tool step with text and seven files names five, counts the rest, and drops the text from the clause", async () => {
    const [reply, ...rest] = await failedRun("tool", [{ type: "text", text: "Building the weekly ops report and the queue chart now." },
      ...["q3-summary.pdf", "chart-a.png", "chart-b.png", "chart-c.png", "chart-d.png", "chart-e.png", "chart-f.png"].map(filePart)]);
    expect(rest).toEqual([]);
    expect(reply).toBe("No files were sent. I could not finish this request because one of my tools failed.\n\nNot sent: `q3-summary\u2060.pdf`, `chart-a\u2060.png`, `chart-b\u2060.png`, `chart-c\u2060.png`, `chart-d\u2060.png` and 2 more.\n\nSend your message again to retry.");
    expect(reply).not.toMatch(OLD);
  });

  it("polish: one named held file reads '<name> was not sent'", async () => {
    expect(await failedRun("tool", [filePart("report.pdf")])).toEqual(["I could not finish this request because one of my tools failed, so `report\u2060.pdf` was not sent. Send your message again to retry."]);
  });

  it("polish: two named held files read 'No files were sent.' and then 'Not sent: a and b.'", async () => {
    expect(await failedRun("tool", [filePart("report.pdf"), filePart("chart.png")])).toEqual(["No files were sent. I could not finish this request because one of my tools failed.\n\nNot sent: `report\u2060.pdf` and `chart\u2060.png`.\n\nSend your message again to retry."]);
  });

  it("polish: held text only reads 'what I had written was not sent'", async () => {
    expect(await failedRun("tool", [{ type: "text", text: "Half of the answer" }])).toEqual(["I could not finish this request because one of my tools failed, so what I had written was not sent. Send your message again to retry."]);
  });

  it("polish: a counted single file reads 'the file was not sent' and names nothing", async () => {
    const replies = await failedRun("agent", [filePart("alpha.pdf")]);
    expect(replies).toEqual(["I could not finish this request because something failed partway through, so the file was not sent. Send your message again to retry."]);
    expect(replies.join("")).not.toContain("alpha");
  });

  it("polish: a failed run with nothing held back gives no clause about files, and no notice says stopped twice", async () => {
    const failed = await failedRun("tool", "private Studio error");
    expect(failed).toEqual(["I could not finish this request because one of my tools failed. Send your message again to retry."]);
    quiet();
    const f = await serve(); f.state.status = "cancelled";
    (f.state as { output: unknown }).output = [{ type: "text", text: "Half of the answer" }, filePart("report.pdf")];
    await f.post(); await f.settle();
    expect(texts(f)).toEqual(["This request was stopped before it finished, so `report\u2060.pdf` was not sent. Send your message again to run it."]);
    for (const text of [...failed, ...texts(f)]) { expect(stoppedOnce(text)).toBe(true); expect(text).not.toMatch(OLD); }
  });

  it.each([
    ["code 100 'Param file must be a file with one of the following types'", { message: "(#100) Param file must be a file with one of the following types: audio/aac, audio/mp4, audio/mpeg, image/jpeg, image/png, video/mp4. Received file of type 'application/pdf'.", type: "OAuthException", code: 100 }],
    ["131053 whose error_data.details says the type is unsupported", { message: "(#131053) Media upload error", type: "OAuthException", code: 131053, error_data: { messaging_product: "whatsapp", details: "Unsupported file type" } }],
    ["131053 whose error_data.details says the MIME type is invalid", { message: "(#131053) Media upload error", type: "OAuthException", code: 131053, error_data: { messaging_product: "whatsapp", details: "Invalid MIME type for this media" } }]
  ])("polish T6/T8: a type refusal (%s) says WhatsApp rejected the type, then offers to paste it", async (_label, error) => {
    expect(await refusedFloorPlan(error)).toBe("I couldn't attach lakeside-floor-plan\u200b.pdf: WhatsApp rejected it as an unsupported file type. Want me to paste its content here as text?");
  });

  it.each([
    ["131053 whose error_data.details says the file is too large", { message: "(#131053) Media upload error", type: "OAuthException", code: 131053, error_data: { messaging_product: "whatsapp", details: "File is too large" } }],
    ["131053 whose error_data.details says the size exceeds the limit", { message: "(#131053) Media upload error", type: "OAuthException", code: 131053, error_data: { messaging_product: "whatsapp", details: "Uploaded media exceeds the maximum allowed size" } }]
  ])("polish T6: a size refusal (%s) says WhatsApp rejected it as too large and asks for a smaller or split copy", async (_label, error) => {
    expect(await refusedFloorPlan(error)).toBe("Not attached: lakeside-floor-plan\u200b.pdf (PDF document, 28 bytes). WhatsApp rejected it as too large. Ask me for a smaller or split copy.");
  });

  it("polish T6: a bare (#131053) Media upload error, which does not say why, keeps the generic upload wording (s3b)", async () => {
    expect(await refusedFloorPlan({ message: "(#131053) Media upload error", type: "OAuthException", code: 131053 }))
      .toBe("Not attached: lakeside-floor-plan\u200b.pdf (PDF document). WhatsApp could not accept this file. Ask me to send just this file again.");
  });
});

// Blind grade t13: s10's file names stay whole on phones (inline code); a failure with no file parts drops the clause about files.
describe("t13-fix", () => {
  const pdfData = (text: string) => Buffer.from(`%PDF-1.7 ${text}`).toString("base64");
  const filePart = (filename: string) => ({ type: "file", data: filename.endsWith(".png") ? Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]).toString("base64") : pdfData(filename),
    mimeType: filename.endsWith(".png") ? "image/png" : "application/pdf", filename });
  const quiet = () => vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  const texts = (f: Awaited<ReturnType<typeof serve>>) => f.posts.map(post => String((post.body.text as { body?: unknown } | undefined)?.body ?? "")).filter(text => text !== "");
  async function failedRun(kind: "tool" | "agent", output: unknown) {
    quiet();
    const f = await serve(); f.state.status = "failed"; f.state.hold = true;
    (f.state as { output: unknown }).output = output;
    await f.post();
    await vi.waitFor(() => expect(f.seen.some(call => call.path.endsWith("/join"))).toBe(true));
    (f.runs[0] as Run & { steps?: unknown }).steps = [{ kind, status: "failed" }];
    f.release(); await f.settle();
    return texts(f);
  }
  /**
   * Each name is WhatsApp inline code (`name`), so a phone does not break it at the dot: inside the backticks only a word joiner
   * (U+2060) may sit between its characters, no zero-width space (a break opportunity) and no other invisible character.
   */
  const wrapped = (reply: string, name: string) => {
    const spans = [...reply.matchAll(/`([^`\n]+)`/g)].map(match => match[1]!);
    const span = spans.find(value => value.replace(/\u2060/g, "") === name);
    expect(span, `${name} is wrapped as inline code in: ${reply}`).toBeDefined();
    expect(span!, `${name} carries no break opportunity`).not.toMatch(/[\u200b\u00ad\s]/);
  };

  it("t13-fix D-a: s10 the seven-file list wraps each of the five names as inline code so it stays whole on a phone", async () => {
    const [reply, ...rest] = await failedRun("tool", [{ type: "text", text: "Building the weekly ops report and the queue chart now." },
      ...["q3-summary.pdf", "chart-a.png", "chart-b.png", "chart-c.png", "chart-d.png", "chart-e.png", "chart-f.png"].map(filePart)]);
    expect(rest).toEqual([]);
    for (const name of ["q3-summary.pdf", "chart-a.png", "chart-b.png", "chart-c.png", "chart-d.png"]) wrapped(reply!, name);
    expect(reply!.startsWith("No files were sent. ")).toBe(true);
    expect(reply).toContain("\n\nNot sent: ");
    expect(reply).toContain("and 2 more");
    expect(reply).not.toContain("chart-e");
    expect(reply!.endsWith("Send your message again to retry.")).toBe(true);
  });

  it("t13-fix D-a: a two-file list wraps both names as inline code", async () => {
    const [reply] = await failedRun("tool", [filePart("report.pdf"), filePart("chart.png")]);
    for (const name of ["report.pdf", "chart.png"]) wrapped(reply!, name);
    expect(reply).toContain("\n\nNot sent: ");
  });

  it("t13-fix B: a failed or cancelled WhatsApp run with no file parts gives the reason and next step with no clause about files", async () => {
    expect.soft(await failedRun("tool", "private Studio error")).toEqual(["I could not finish this request because one of my tools failed. Send your message again to retry."]);
    expect.soft(await failedRun("agent", { error: "private Studio error" })).toEqual(["I could not finish this request because something failed partway through. Send your message again to retry."]);
    quiet();
    const f = await serve(); f.state.status = "cancelled";
    (f.state as { output: unknown }).output = null;
    await f.post(); await f.settle();
    expect(texts(f)).toEqual(["This request was stopped before it finished. Send your message again to run it."]);
  });
});

describe("WhatsApp channelStartedBy metadata", () => {
  it("omits metadata.channelStartedBy on WhatsApp-started runs", async () => {
    const f = await serve();
    const send = (id: string, from: string, name: string, body: string) => f.post({
      object: "whatsapp_business_account",
      entry: [{
        changes: [{
          field: "messages",
          value: {
            metadata: { phone_number_id: "123456789" },
            contacts: [{ wa_id: from, profile: { name } }],
            messages: [{ id, from, type: "text", text: { body } }]
          }
        }]
      }]
    });
    expect((await send("wamid.one", "15550001111", "Ada Lovelace", "Ada")).status).toBe(200);
    await f.settle();
    expect((await send("wamid.two", "15550002222", "Grace Hopper", "Grace")).status).toBe(200);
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
