import { createHash, createHmac, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { maskKnownCredentialValues } from "@omega/core";
import { StudioDevStore, StudioWorkerHost } from "@omega/studio";
import { StudioClientError } from "@omega/studio-protocol/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startAgentServer, type AgentServerOptions } from "../agent-server.js";
import { startFrontServer, type FrontServerOptions } from "../front-server.js";
import { ServeOriginPolicy } from "../origin-policy.js";
import type { ServeAuthenticate, ServeAuthHandlers, ServeAuthRequest } from "../auth/actions.js";
import { bindThreadResourceAuth } from "../auth/thread-resources.js";
import { ChannelInbox } from "./channel-inbox.js";
import { SERVE_MOUNTS } from "./index.js";
import type { ServeMount } from "./types.js";
import { createGmailChannelMount, resolveGmailChannel, type GmailChannelConfig } from "./channels-gmail.js";
import { createSlackChannelMount, type SlackChannelConfig } from "./channels-slack.js";
import { createTeamsChannelMount, type TeamsChannelConfig } from "./channels-teams.js";

// A2A and MCP requests that carry providerFileId on any object are refused with code -32602 and a fixed message before any
// upstream call. The upstream here is a counting fake: any POST to it means a run, resume or answer would have started.
const TOKEN = Buffer.alloc(32, 61).toString("base64url");
const PRIVATE = Buffer.alloc(32, 62).toString("base64url");
const MESSAGE = "Content parts from a request cannot carry providerFileId.";
const FILE_ID = "file_011CNha8iCJcU1wXNR6q4V8w";
const REVISION = "2026-07-28";
const META = { "io.modelcontextprotocol/protocolVersion": REVISION,
  "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } } };
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
  vi.restoreAllMocks();
});

function waiting() {
  return { id: "r1", entryId: "greet", threadId: "t1" as string | null, status: "waiting", output: null as unknown,
    lastCheckpointId: "cp1", updatedAt: "2026-11-16T00:00:00Z",
    checkpoints: [{ id: "cp1", phase: "waiting", superstep: 1, nextNodeIds: ["reply"] }],
    steps: [{ nodeId: "reply", status: "waiting", superstep: 1,
      waiting: { kind: "wait", resumeKey: "answer", input: PRIVATE, reason: PRIVATE } }] };
}
const pendingInterrupt = () => ({ id: "interrupt-1", runId: "r1", threadId: null, entryId: "greet", workflowId: "greet", kind: "wait",
  nodeId: "question", label: null, key: "question", checkpointId: "cp1", reason: "Where should we deploy?",
  input: PRIVATE, answerSchema: null, breakpoint: null, decisions: ["answer"], status: "pending",
  createdAt: "2026-11-16T00:00:00Z", updatedAt: "2026-11-16T00:00:00Z", expiresAt: null, resolution: null });

async function fixture() {
  const seen: Array<{ method: string; path: string; body: unknown }> = [];
  const state = { run: waiting() as Record<string, unknown>, interrupts: [] as unknown[] };
  const upstream = createServer((req, res) => { void (async () => {
    let text = ""; for await (const chunk of req) text += String(chunk);
    const path = req.url ?? "/", method = req.method ?? "GET";
    seen.push({ method, path, body: text ? JSON.parse(text) : null });
    const reply = (status: number, value: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
    if (path === "/studio/v1/entries") return reply(200, { entries: [{ id: "greet", status: "ready", runnable: true }] });
    if (path === "/studio/v1/entries/greet") return reply(200, { id: "greet", status: "ready", runnable: true });
    if (path === "/studio/v1/entries/greet/schemas") return reply(200, { protocol: "studio-schemas/1", entryId: "greet",
      input: { source: "manifest", schema: { type: "string" } }, output: null, state: null, tools: [] });
    if (path === "/studio/v1/presets/search" && method === "POST") return reply(200, { presets: [], total: 0 });
    if (path === "/studio/v1/threads" && method === "POST") return reply(201, { id: "t9" });
    if (path === "/studio/v1/threads/t1") return reply(200, { id: "t1", entryId: "greet" });
    if (/^\/studio\/v1\/threads\/t[19]\/runs$/.test(path) && method === "POST") return reply(202, { ...state.run, status: "running" });
    if (path === "/studio/v1/runs" && method === "POST") return reply(202, { id: "r1", status: "running" });
    if (path === "/studio/v1/runs/r1") return reply(200, state.run);
    if (path === "/studio/v1/runs/r1/join") return reply(200, state.run);
    if (path === "/studio/v1/runs/r1/resume" && method === "POST") return reply(202, { ...state.run, status: "running" });
    if (path.startsWith("/studio/v1/interrupts?")) return reply(200, { interrupts: state.interrupts, pending: state.interrupts.length, lastEventId: null });
    if (path.endsWith("/resolve") && method === "POST") {
      state.run = { id: "r1", entryId: "greet", status: "succeeded", output: "done" }; state.interrupts = [];
      return reply(202, { run: state.run });
    }
    reply(404, { error: { code: "not_found", message: PRIVATE } });
  })().catch(() => { if (!res.headersSent) res.writeHead(500); res.end(); }); });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => { upstream.closeAllConnections(); upstream.close(() => resolve()); }));
  const front = await startFrontServer({ host: "127.0.0.1", port: 0,
    tokenDigest: `sha256:${createHash("sha256").update(TOKEN).digest("hex")}`,
    upstream: { host: "127.0.0.1", port: (upstream.address() as AddressInfo).port, token: PRIVATE },
    studioPage: false, draining: () => false, health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }),
    origins: { decide: () => ({ kind: "same" }) } as unknown as FrontServerOptions["origins"] });
  cleanups.push(() => front.close(100));
  const base = `http://127.0.0.1:${front.port}`;
  const headers = (extra: Record<string, string> = {}) => ({ authorization: `Bearer ${TOKEN}`, "content-type": "application/json", ...extra });
  const rpc = (method: string, params: unknown) => fetch(`${base}/a2a/greet`, { method: "POST",
    headers: headers(method.includes("tream") ? { accept: "text/event-stream" } : {}),
    body: JSON.stringify({ jsonrpc: "2.0", id: 0, method, params }) });
  const rest = (path: string, body: unknown) => fetch(`${base}/a2a/greet/v1/${path}`, { method: "POST",
    headers: headers(path.endsWith("stream") ? { accept: "text/event-stream" } : {}), body: JSON.stringify(body) });
  const mcp = (params: Record<string, unknown>, modern = false) => fetch(`${base}/mcp/greet`, { method: "POST",
    headers: headers({ accept: "application/json, text/event-stream", ...(modern
      ? { "MCP-Protocol-Version": REVISION, "Mcp-Method": "tools/call", "Mcp-Name": String(params.name) } : {}) }),
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params }) });
  return { state, seen, rpc, rest, mcp, starts: () => seen.filter((item) => item.method === "POST" && item.path.endsWith("/runs")), posts: () => seen.filter((item) => item.method === "POST") };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

const V03 = ["message/send", "message/stream"] as const;
const V1 = ["SendMessage", "SendStreamingMessage"] as const;
const isV1 = (method: string) => method.startsWith("Send");
function message(v1: boolean, parts: unknown[], extra: Record<string, unknown> = {}) {
  return { ...(v1 ? { role: "ROLE_USER" } : { kind: "message", role: "user" }), messageId: "m1", parts, ...extra };
}
const textPart = (v1: boolean, text: string) => v1 ? { text } : { kind: "text", text };
const dataPart = (v1: boolean, data: unknown, extra: Record<string, unknown> = {}) => v1 ? { data, ...extra } : { kind: "data", data, ...extra };
const params = (v1: boolean, parts: unknown[], extra: Record<string, unknown> = {}, top: Record<string, unknown> = {}) =>
  ({ message: message(v1, parts, extra), configuration: v1 ? { returnImmediately: true } : { blocking: false }, ...top });

// Every placement of a provider file id a caller can use inside an A2A message.
const placements: Array<[string, (v1: boolean) => { parts: unknown[]; extra?: Record<string, unknown>; top?: Record<string, unknown> }]> = [
  ["content part in a data part", (v1) => ({ parts: [dataPart(v1, [{ type: "file", providerFileId: FILE_ID, mediaType: "application/pdf" }])] })],
  ["snake_case key in a data part", (v1) => ({ parts: [dataPart(v1, { type: "file", provider_file_id: FILE_ID })] })],
  ["history message in a data part", (v1) => ({ parts: [dataPart(v1, { messages: [
    { role: "user", content: [{ type: "text", text: "earlier" }, { type: "file", providerFileId: FILE_ID }] }] })] })],
  ["tool result in a data part", (v1) => ({ parts: [dataPart(v1, { messages: [{ role: "tool", content: [
    { type: "tool_result", toolCallId: "c1", content: [{ type: "image", nested: { providerFileId: FILE_ID } }] }] }] })] })],
  ["second part after a text part", (v1) => ({ parts: [textPart(v1, "hello"), dataPart(v1, { deep: [[{ a: { providerFileId: FILE_ID } }]] })] })],
  ["part metadata", (v1) => ({ parts: [textPart(v1, "hello")].map((part) => ({ ...part, metadata: { providerFileId: FILE_ID } })) })],
  ["message metadata", (v1) => ({ parts: [textPart(v1, "hello")], extra: { metadata: { providerFileId: FILE_ID } } })],
  ["params metadata", (v1) => ({ parts: [textPart(v1, "hello")], top: { metadata: { nested: { provider_file_id: FILE_ID } } } })],
];

async function refusedRpc(response: Response, f: Fixture) {
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).not.toContain("text/event-stream");
  const text = await response.text();
  expect(JSON.parse(text)).toEqual({ jsonrpc: "2.0", id: 0, error: { code: -32602, message: MESSAGE } });
  expect(text).not.toContain(FILE_ID);
  expect(f.posts()).toEqual([]);
}

describe("A2A JSON-RPC refuses providerFileId before any upstream write", () => {
  describe.each([...V03, ...V1])("%s", (method) => {
    const v1 = isV1(method);
    it.each(placements)("refuses a %s", async (_name, build) => {
      const f = await fixture();
      const { parts, extra, top } = build(v1);
      await refusedRpc(await f.rpc(method, params(v1, parts, extra, top)), f);
    });

    it("CONTROL: base64 data and a URL in a part pass as before", async () => {
      const f = await fixture();
      const image = { type: "image", url: "data:image/png;base64,aGVsbG8=" };
      const link = { type: "link", url: "https://host.example.test/x", note: "providerFile" };
      for (const parts of [[dataPart(v1, [image])], [dataPart(v1, link)], [textPart(v1, "mentions providerFileId in text")]]) {
        const response = await f.rpc(method, params(v1, parts));
        expect(response.status).toBe(200);
        await response.body?.cancel();
      }
      expect(f.starts()).toHaveLength(3);
    });
  });
});

describe("A2A same-task continuation refuses providerFileId", () => {
  describe.each([...V03, ...V1])("%s with a task id", (method) => {
    const v1 = isV1(method);
    it.each([
      ["resume value", (id: string) => dataPart(v1, { answer: { providerFileId: id } })],
      ["resume value as a content part", (id: string) => dataPart(v1, [{ type: "file", provider_file_id: id }])],
    ])("refuses a %s and leaves the wait unanswered", async (_name, part) => {
      const f = await fixture();
      const sent = params(v1, [part(FILE_ID)], { taskId: "r1" });
      await refusedRpc(await f.rpc(method, sent), f);
      // The answer stays retryable: the same task takes a clean answer afterwards.
      const retry = await f.rpc(method, params(v1, [textPart(v1, "Ada")], { taskId: "r1" }));
      expect(retry.status).toBe(200);
      await retry.body?.cancel();
      expect(f.posts()).toEqual([expect.objectContaining({ path: "/studio/v1/runs/r1/resume",
        body: { checkpointId: "cp1", metadata: { workflowResumes: { answer: "Ada" } } } })]);
    });

    it("refuses message metadata on a continuation", async () => {
      const f = await fixture();
      await refusedRpc(await f.rpc(method, params(v1, [textPart(v1, "Ada")], { taskId: "r1", metadata: { providerFileId: FILE_ID } })), f);
    });
  });
});

describe("A2A REST refuses providerFileId before any upstream write", () => {
  describe.each(["message:send", "message:stream"])("POST /v1/%s", (path) => {
    it.each(placements)("refuses a %s", async (_name, build) => {
      const f = await fixture();
      const { parts, extra, top } = build(true);
      const response = await f.rest(path, params(true, parts, extra, top));
      expect(response.status).toBe(400);
      expect(response.headers.get("content-type")).not.toContain("text/event-stream");
      const text = await response.text();
      expect(text).toContain(MESSAGE);
      expect(text).not.toContain(FILE_ID);
      expect(f.posts()).toEqual([]);
    });

    it("refuses a resume value under a task id", async () => {
      const f = await fixture();
      const response = await f.rest(path, params(true, [dataPart(true, { answer: { providerFileId: FILE_ID } })], { taskId: "r1" }));
      expect(response.status).toBe(400);
      expect(await response.text()).toContain(MESSAGE);
      expect(f.posts()).toEqual([]);
    });

    it("CONTROL: a part with base64 data passes", async () => {
      const f = await fixture();
      const response = await f.rest(path, params(true, [dataPart(true, [{ type: "image", url: "data:image/png;base64,aGVsbG8=" }])]));
      expect(response.status).toBe(200);
      await response.body?.cancel();
      expect(f.starts()).toHaveLength(1);
    });
  });
});

async function refusedMcp(response: Response, f: Fixture) {
  expect(response.status).toBe(400);
  const text = await response.text();
  expect(JSON.parse(text)).toEqual({ jsonrpc: "2.0", id: 1, error: { code: -32602, message: MESSAGE } });
  expect(text).not.toContain(FILE_ID);
  expect(f.posts()).toEqual([]);
}

describe("MCP tools/call refuses providerFileId before any upstream write", () => {
  it.each([
    ["input as a content part", { name: "greet", arguments: { input: [{ type: "file", providerFileId: FILE_ID }] } }],
    ["input with the snake_case key", { name: "greet", arguments: { input: { provider_file_id: FILE_ID } } }],
    ["input history message", { name: "greet", arguments: { input: { messages: [{ role: "user", content: [{ type: "file", providerFileId: FILE_ID }] }] } } }],
    ["input tool result", { name: "greet", arguments: { input: { messages: [{ role: "tool", content: [{ type: "tool_result", content: [{ nested: { providerFileId: FILE_ID } }] }] }] } } }],
    ["context", { name: "greet", arguments: { input: "Ada" }, context: { providerFileId: FILE_ID } }],
    ["nested context", { name: "greet", arguments: { input: "Ada" }, context: { thread: { files: [[{ provider_file_id: FILE_ID }]] } } }],
  ])("refuses %s", async (_name, call) => {
    const f = await fixture();
    await refusedMcp(await f.mcp(call), f);
  });

  it("refuses the same request when the client sends the 2026 protocol revision", async () => {
    const f = await fixture();
    await refusedMcp(await f.mcp({ name: "greet", arguments: { input: { providerFileId: FILE_ID } }, _meta: META }, true), f);
  });

  it("CONTROL: a text input that mentions providerFileId and a data URL input run as before", async () => {
    const f = await fixture();
    for (const input of ["use providerFileId in the text", [{ type: "image", url: "data:image/png;base64,aGVsbG8=" }]]) {
      const response = await f.mcp({ name: "greet", arguments: { input }, context: { note: "providerFile" } });
      expect(response.status).toBe(200);
      await response.text();
    }
    expect(f.starts()).toHaveLength(2);
  });
});

describe("MCP inputResponses continuation refuses providerFileId and stays retryable", () => {
  const CALL = { name: "greet", arguments: { input: "start" }, _meta: META };
  async function issued(f: Fixture) {
    f.state.run = { id: "r1", entryId: "greet", status: "waiting", lastCheckpointId: "cp1", output: PRIVATE,
      checkpoints: [{ id: "cp1", phase: "waiting", nextNodeIds: ["question"] }] };
    f.state.interrupts = [pendingInterrupt()];
    const response = await f.mcp(CALL, true);
    expect(response.status).toBe(200);
    const { result } = await response.json();
    expect(result.resultType).toBe("input_required");
    const key = Object.keys(result.inputRequests)[0]!;
    return { answer: (content: unknown) => ({ ...CALL, requestState: result.requestState,
      inputResponses: { [key]: { action: "accept", content } } }) };
  }
  const resolves = (f: Fixture) => f.seen.filter((item) => item.path.endsWith("/resolve"));

  it.each([
    ["answer", { response: { providerFileId: FILE_ID } }],
    ["answer with the snake_case key", { response: [{ type: "file", provider_file_id: FILE_ID }] }],
  ])("refuses an %s, resolves nothing, and takes the clean answer on retry", async (_name, content) => {
    const f = await fixture();
    const { answer } = await issued(f);
    f.seen.length = 0;
    await refusedMcp(await f.mcp(answer(content), true), f);
    expect(resolves(f)).toEqual([]);
    // The continuation was not consumed by the refusal.
    const retry = await f.mcp(answer({ response: "west" }), true);
    expect(retry.status).toBe(200);
    expect((await retry.json()).result.isError).toBe(false);
    expect(resolves(f)).toEqual([expect.objectContaining({ path: "/studio/v1/interrupts/interrupt-1/resolve",
      body: { decision: "answer", answer: "west" } })]);
  });
});

function slackHarness() {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const close of cleanups.splice(0).reverse()) await close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });
  const secret = () => randomBytes(32).toString("hex");
  const config = (): SlackChannelConfig => ({
    deploymentId: "fixture-deployment", entryId: "greet", teamId: "T-fixture", appId: "A-fixture", botUserId: "U-bot", requireMention: false,
    allowedChannels: ["C-fixture"], allowedUsers: ["U-one", "U-two"], indicators: false,
    signingSecretRef: { env: "FIXTURE_SLACK_SIGNING_SECRET" }, botTokenRef: { env: "FIXTURE_SLACK_BOT_TOKEN" }
  });
  function event(id = "Ev-one", extra: Record<string, unknown> = {}, envelope: Record<string, unknown> = {}) {
    return { type: "event_callback", team_id: "T-fixture", api_app_id: "A-fixture", event_id: id,
      event: { type: "message", user: "U-one", channel: "C-fixture", channel_type: "channel", text: "Ada", ts: "1700000000.001", ...extra },
      ...envelope };
  }
  function signed(raw: string, key: string, timestamp = String(Math.floor(Date.now() / 1000))) {
    return { "content-type": "application/json", "x-slack-request-timestamp": timestamp,
      "x-slack-signature": `v0=${createHmac("sha256", key).update(`v0:${timestamp}:${raw}`).digest("hex")}` };
  }
  async function listen(server: Server) {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  type Thread = { id: string; entryId: string; metadata: Record<string, unknown> };
  type Run = { id: string; entryId: string; threadId: string; status: string; output: unknown };
  async function serve(auth: ServeAuthHandlers = {}, authenticate?: ServeAuthenticate,
    channel: Partial<SlackChannelConfig> & { allowDirectMessages?: boolean } = {}) {
    const token = secret(), upstreamToken = secret(), signingSecret = secret(), botToken = secret();
    const seen: Array<{ method: string; path: string; authorization?: string; key?: string; body: Record<string, unknown>; stamp?: string | string[]; scope?: string | string[] }> = [];
    const posts: Array<{ path: string; authorization?: string; body: Record<string, unknown> }> = [];
    const threads: Thread[] = [], runs: Run[] = [], deliveries: typeof posts = [], postTimes: number[] = [];
    const state = { draining: false, hold: "", mismatch: "", output: "Hello, Ada" as unknown,
      slackStatus: 200, slackError: undefined as string | undefined,
      slackStatuses: [] as number[], slackRetryAfter: "0.05" };
    const boundAuth = bindThreadResourceAuth(auth, { threads: {
      get: (id: string) => threads.find(thread => thread.id === id),
      linkOf: (id: string) => runs.find(run => run.id === id)
    } } as unknown as StudioDevStore)!;
    const held: Array<() => void> = [];
    const upstream = createServer((req, res) => {
      void (async () => {
        let raw = "";
        for await (const chunk of req) raw += String(chunk);
        const url = new URL(req.url ?? "/", "http://fixture.invalid"), method = req.method ?? "GET";
        const body = raw ? JSON.parse(raw) as Record<string, unknown> : {};
        seen.push({ method, path: req.url ?? "/", authorization: req.headers.authorization,
          key: typeof req.headers["idempotency-key"] === "string" ? req.headers["idempotency-key"] : undefined, body,
          stamp: req.headers["x-omega-thread-stamp"], scope: req.headers["x-omega-thread-scope"] });
        const reply = (value: unknown, status = 200) => {
          res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value));
        };
        if (url.pathname === "/studio/v1/threads" && method === "GET") {
          const metadata = JSON.parse(url.searchParams.get("metadata") ?? "{}");
          const matches = threads.filter(thread => thread.entryId === url.searchParams.get("entry") &&
            Object.entries(metadata).every(([key, value]) => thread.metadata[key] === value));
          const answer = () => reply({ threads: state.mismatch === "list-entry" && threads[0]
            ? [{ ...threads[0], entryId: "other" }] : matches, total: matches.length, nextOffset: null });
          if (state.hold === "list") held.push(answer); else answer();
          return;
        }
        if (url.pathname === "/studio/v1/threads" && method === "POST") {
          const thread = { id: `thread-${threads.length + 1}`, entryId: String(body.entryId), metadata: body.metadata as Record<string, unknown> };
          threads.push(thread);
          return reply({ ...thread, ...(state.mismatch === "thread-entry" ? { entryId: "other" } : {}),
            ...(state.mismatch === "thread-key" ? { metadata: { channelKey: "other" } } : {}) }, 201);
        }
        const start = /^\/studio\/v1\/threads\/([^/]+)\/runs$/.exec(url.pathname);
        if (start && method === "POST") {
          const thread = threads.find(item => item.id === start[1]);
          const run = { id: `run-${runs.length + 1}`, entryId: thread?.entryId ?? "missing", threadId: start[1]!, status: "running", output: null };
          runs.push(run);
          return reply({ ...run, ...(state.mismatch === "run-entry" ? { entryId: "other" } : {}),
            ...(state.mismatch === "run-thread" ? { threadId: "other" } : {}) }, 202);
        }
        const join = /^\/studio\/v1\/runs\/([^/]+)\/join$/.exec(url.pathname);
        if (join) {
          const run = runs.find(item => item.id === join[1]);
          const answer = () => reply({ ...run, status: "succeeded", output: state.output,
            ...(state.mismatch === "join-id" ? { id: "other" } : {}),
            ...(state.mismatch === "join-entry" ? { entryId: "other" } : {}),
            ...(state.mismatch === "join-thread" ? { threadId: "other" } : {}) });
          if (state.hold === "join") held.push(answer); else answer();
          return;
        }
        if (url.pathname === "/studio/v1/info") return reply({ mode: "serve" });
        reply({ error: { code: "not_found", message: "Fixture route not found" } }, 404);
      })().catch(() => { res.writeHead(500); res.end(); });
    });
    const base = await listen(upstream);
    const slack = createServer((req, res) => {
      void (async () => {
        let raw = "";
        for await (const chunk of req) raw += String(chunk);
        posts.push({ path: req.url ?? "/", authorization: req.headers.authorization, body: JSON.parse(raw) });
        postTimes.push(Date.now());
        const status = state.slackStatuses.shift() ?? state.slackStatus;
        if (status === 200 && state.slackError === undefined) deliveries.push(posts[posts.length - 1]!);
        res.writeHead(status, { "content-type": "application/json", "retry-after": state.slackRetryAfter });
        res.end(JSON.stringify(status === 429 ? { ok: false, error: "ratelimited" }
          : state.slackError === undefined ? { ok: true, ts: "1700000000.999" } : { ok: false, error: state.slackError }));
      })().catch(() => { res.writeHead(500); res.end(); });
    });
    const slackBase = await listen(slack);
    const installation = { ...config(), ...channel, apiBaseUrl: `${slackBase}/api/` };
    const mount = createSlackChannelMount(installation, {
      env: { FIXTURE_SLACK_SIGNING_SECRET: signingSecret, FIXTURE_SLACK_BOT_TOKEN: botToken }, auth: boundAuth,
      upstream: { host: "127.0.0.1", port: Number(new URL(base).port), token: upstreamToken }, draining: () => state.draining
    });
    const front = await startFrontServer({ host: "127.0.0.1", port: 0,
      tokenDigest: `sha256:${createHash("sha256").update(token).digest("hex")}`,
      upstream: { host: "127.0.0.1", port: Number(new URL(base).port), token: upstreamToken },
      studioPage: false, auth: boundAuth, ...(authenticate === undefined ? {} : { authenticate }),
      origins: new ServeOriginPolicy(["https://allowed.example"]), draining: () => state.draining,
      mounts: [mount, ...SERVE_MOUNTS],
      health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }) });
    const url = `http://127.0.0.1:${front.port}`;
    const release = () => { state.hold = ""; for (const answer of held.splice(0)) answer(); };
    cleanups.push(async () => { release(); await front.close(100); await mount.close(100); });
    const post = (value: unknown = event(), extra: Record<string, string> = {}, entry = "greet") => {
      const raw = typeof value === "string" ? value : JSON.stringify(value);
      return fetch(`${url}/channels/slack/${entry}`, { method: "POST", headers: { ...signed(raw, signingSecret), ...extra }, body: raw });
    };
    const settle = async () => { await mount.settled(); };
    return { url, token, upstreamToken, signingSecret, botToken, seen, posts, deliveries, postTimes, threads, runs, state, post, settle, release,
      closeChannel: () => mount.close(0), channelState: () => mount.state() };
  }

    return { serve, event };
  }

function teamsHarness() {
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
    const state = { draining: false, hold: "", mismatch: "", replyStatus: 200, replyScript: [] as number[], typingStatus: 200, typingHang: false, output: "Hello, Ada" as unknown };
    const boundAuth = bindThreadResourceAuth(auth, { threads: {
      get: (id: string) => threads.find(thread => thread.id === id), linkOf: (id: string) => runs.find(run => run.id === id)
    } } as unknown as StudioDevStore)!;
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
          const answer = () => reply({ ...run, status: "succeeded", output: state.output,
            ...(state.mismatch === "join-id" ? { id: "other" } : {}), ...(state.mismatch === "join-entry" ? { entryId: "other" } : {}),
            ...(state.mismatch === "join-thread" ? { threadId: "other" } : {}) });
          if (state.hold === "join") held.push(answer); else answer(); return;
        }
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
    const mount = createTeamsChannelMount(config(configExtra), { env: { FIXTURE_TEAMS_APP_PASSWORD: password }, auth: boundAuth, fetch: transport,
      upstream: { host: "127.0.0.1", port: Number(new URL(base).port), token: upstreamToken }, draining: () => state.draining });
    const front = await startFrontServer({ host: "127.0.0.1", port: 0, tokenDigest: `sha256:${createHash("sha256").update(token).digest("hex")}`,
      upstream: { host: "127.0.0.1", port: Number(new URL(base).port), token: upstreamToken }, studioPage: false, auth: boundAuth,
      origins: new ServeOriginPolicy(["https://allowed.example"]), draining: () => state.draining, mounts: [mount, ...SERVE_MOUNTS],
      health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }) });
    const url = `http://127.0.0.1:${front.port}`;
    const release = () => { state.hold = ""; for (const answer of held.splice(0)) answer(); };
    cleanups.push(async () => { release(); await mount.close(100); await front.close(100); });
    const post = (value: unknown = activity(), headers: Record<string, string> = {}, entry = "greet") => fetch(`${url}/channels/teams/${entry}`, {
      method: "POST", headers: { "content-type": "application/json", authorization: bearer(), ...headers }, body: typeof value === "string" ? value : JSON.stringify(value) });
    return { mount, url, token, upstreamToken, password, accessToken, seen, posts, remote, threads, runs, state, post, release, settle: () => mount.settled() };
  }

    return { serve, activity };
  }

function gmailHarness() {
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
    const state = { draining: false, hold: "", mismatch: "", gmailStatus: 200, watchStatus, historyId: "100", output: "Hello, Ada" as unknown,
      accessToken, tokenDelayMs: 0, tokenHeld: false };
    const releases: Array<() => void> = [];
    const release = () => { state.hold = ""; for (const resolve of releases.splice(0)) resolve(); };
    const wait = (signal?: AbortSignal | null) => new Promise<void>((resolve, reject) => {
      signal?.throwIfAborted();
      const onAbort = () => reject(new Error("Fixture request aborted"));
      releases.push(() => { signal?.removeEventListener("abort", onAbort); resolve(); });
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    const boundAuth = bindThreadResourceAuth(auth, { threads: { get: (id: string) => threads.find(thread => thread.id === id),
      linkOf: (id: string) => runs.find(run => run.id === id) } } as unknown as StudioDevStore)!;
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
          return reply({ ...run, status: "succeeded", output: state.output, ...(state.mismatch === "join-id" ? { id: "other" } : {}),
            ...(state.mismatch === "join-entry" ? { entryId: "other" } : {}), ...(state.mismatch === "join-thread" ? { threadId: "other" } : {}) });
        }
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
      if (url.pathname.endsWith("/messages/send")) { replies.push(JSON.parse(String(init?.body))); return Response.json({ id: "sent" }); }
      const id = decodeURIComponent(url.pathname.split("/").at(-1)!);
      if (messages[id]) return Response.json(messages[id]);
      throw new Error("Unexpected fixture Google URL");
    };
    const mount = createGmailChannelMount(installation, { env: { FIXTURE_GMAIL_CLIENT_ID: clientId, FIXTURE_GMAIL_CLIENT_SECRET: clientSecret, FIXTURE_GMAIL_REFRESH_TOKEN: refreshToken },
      fetch: transport, auth: boundAuth, upstream: { host: "127.0.0.1", port: Number(new URL(base).port), token: upstreamToken }, draining: () => state.draining });
    const front = await startFrontServer({ host: "127.0.0.1", port: 0, tokenDigest: `sha256:${createHash("sha256").update(token).digest("hex")}`,
      upstream: { host: "127.0.0.1", port: Number(new URL(base).port), token: upstreamToken }, auth: boundAuth, studioPage: false,
      origins: new ServeOriginPolicy(["https://allowed.example"]), draining: () => state.draining, mounts: [mount, ...SERVE_MOUNTS],
      health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }) });
    const url = `http://127.0.0.1:${front.port}`;
    cleanups.push(async () => { release(); await mount.close(100); await front.close(100); });
    const post = (value: unknown = push(), extra: Record<string, string> = {}, entry = "greet") => fetch(`${url}/channels/gmail/${entry}`, {
      method: "POST", headers: { "content-type": "application/json", authorization: authorization(), ...extra }, body: typeof value === "string" ? value : JSON.stringify(value) });
    const settle = () => mount.settled(), seed = async () => { expect((await post(push("100"))).status).toBe(200); await settle(); };
    return { url, token, upstreamToken, clientId, clientSecret, refreshToken, accessToken, threads, runs, seen, replies, google, state, add, post, settle, seed, release,
      close: (graceMs = 100) => mount.close(graceMs), gmailCalls: () => google.filter(call => call.url.hostname === "gmail.googleapis.com") };
  }

    return { serve };
  }

function telegramHarness() {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const close of cleanups.splice(0).reverse()) await close();
    vi.restoreAllMocks(); vi.unstubAllEnvs();
  });
  const secret = () => randomBytes(32).toString("hex");
  const botCredential = () => `123456789:${secret()}`;
  const config = () => ({ deploymentId: "fixture-deployment", entryId: "greet", allowedChats: ["-1001", "555"],
    botTokenRef: { env: "FIXTURE_TELEGRAM_BOT_TOKEN" }, secretTokenRef: { env: "FIXTURE_TELEGRAM_SECRET_TOKEN" } });
  const update = (id = 1, extra: Record<string, unknown> = {}) => ({ update_id: id,
    message: { message_id: id + 100, from: { id: 7 }, chat: { id: -1001, type: "supergroup" }, text: "Ada", ...extra } });
  const header = "x-telegram-bot-api-secret-token";
  type Mount = ServeMount & { settled(): Promise<void>; close(graceMs: number): Promise<void> };
  type Config = ReturnType<typeof config>;
  type Factory = (config: Config, options: { env: NodeJS.ProcessEnv; upstream: { host: string; port: number; token: string };
    auth: ServeAuthHandlers; draining: () => boolean; stopped?: () => boolean; fetch: typeof fetch; inbox: ChannelInbox }) => Mount;
  async function factory(): Promise<Factory> {
    // A missing implementation fails each named contract test, not import collection during RED.
    const modulePath = "./channels-telegram.ts";
    const module = await import(modulePath).catch(() => undefined);
    expect(module?.createTelegramChannelMount, "Telegram channel mount must be implemented").toBeTypeOf("function");
    return module!.createTelegramChannelMount;
  }
  async function scratch() {
    const root = fileURLToPath(new URL("../../../../../.omega/task-2731/", import.meta.url));
    await mkdir(root, { recursive: true });
    const dir = await mkdtemp(path.join(root, "fixture-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    return dir;
  }
  async function listen(server: Server) {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
    return (server.address() as AddressInfo).port;
  }
  type Thread = { id: string; entryId: string; metadata: Record<string, unknown> };
  type Run = { id: string; entryId: string; threadId: string; status: string; output: unknown };
  async function serve(auth: ServeAuthHandlers = {}, channel: Partial<Config> = {}, durable = false) {
    const createMount = await factory();
    const token = secret(), upstreamToken = secret(), botToken = botCredential(), secretToken = secret();
    const seen: Array<{ method: string; path: string; authorization?: string; body: Record<string, unknown>; stamp?: string | string[]; scope?: string | string[] }> = [];
    const posts: Array<{ url: string; body: Record<string, unknown> }> = [];
    const threads: Thread[] = [], runs: Run[] = [], held: Array<() => void> = [];
    const state = { draining: false, stopped: false, hold: false, failSend: false, throwSend: false, output: "Hello, Ada", mismatch: false,
      script: [] as Array<() => Response> };
    const boundAuth = bindThreadResourceAuth(auth, { threads: {
      get: (id: string) => threads.find(thread => thread.id === id), linkOf: (id: string) => runs.find(run => run.id === id)
    } } as unknown as StudioDevStore)!;
    const port = await listen(createServer((req, res) => {
      void (async () => {
        let raw = ""; for await (const chunk of req) raw += String(chunk);
        const url = new URL(req.url ?? "/", "http://fixture.invalid"), method = req.method ?? "GET";
        const body = raw ? JSON.parse(raw) : {};
        seen.push({ method, path: req.url ?? "/", authorization: req.headers.authorization, body,
          stamp: req.headers["x-omega-thread-stamp"], scope: req.headers["x-omega-thread-scope"] });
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
          return reply(thread ?? { error: { code: "not_found", message: "Fixture thread not found" } }, thread ? 200 : 404);
        }
        const start = /^\/studio\/v1\/threads\/([^/]+)\/runs$/.exec(url.pathname);
        if (start && method === "POST") {
          const run = { id: `run-${runs.length + 1}`, entryId: threads.find(t => t.id === start[1])!.entryId,
            threadId: start[1]!, status: "running", output: null };
          runs.push(run); return reply(run, 202);
        }
        const join = /^\/studio\/v1\/runs\/([^/]+)\/join$/.exec(url.pathname);
        if (join) {
          const run = runs.find(r => r.id === join[1]);
          const answer = () => reply({ ...run, status: "succeeded", output: state.output, ...(state.mismatch ? { threadId: "foreign" } : {}) });
          if (state.hold) held.push(answer); else answer(); return;
        }
        reply({ error: { code: "not_found", message: "Fixture route not found" } }, 404);
      })().catch(() => { res.writeHead(500); res.end(); });
    }));
    const store = durable ? await StudioDevStore.open({ location: path.join(await scratch(), "inbox.sqlite") }) : undefined;
    if (store) cleanups.push(async () => { store.close(); });
    const installation = { ...config(), ...channel };
    const transport: typeof fetch = async (url, init) => {
      posts.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      if (state.throwSend) throw new Error(`transport:${botToken}:${secretToken}`);
      const scripted = state.script.shift(); if (scripted) return scripted();
      return Response.json(state.failSend ? { ok: false, description: `echo:${botToken}:${secretToken}` }
        : { ok: true, result: { message_id: 900 } });
    };
    const make = () => createMount(installation, { env: { FIXTURE_TELEGRAM_BOT_TOKEN: botToken, FIXTURE_TELEGRAM_SECRET_TOKEN: secretToken },
      upstream: { host: "127.0.0.1", port, token: upstreamToken }, auth: boundAuth, draining: () => state.draining, stopped: () => state.stopped,
      fetch: transport, inbox: new ChannelInbox(store ? { store } : {}) });
    let mount = make();
    const front = await startFrontServer({ host: "127.0.0.1", port: 0,
      tokenDigest: `sha256:${createHash("sha256").update(token).digest("hex")}`, upstream: { host: "127.0.0.1", port, token: upstreamToken },
      studioPage: false, origins: new ServeOriginPolicy([]), draining: () => state.draining, auth: boundAuth,
      mounts: [{ name: "telegram-fixture", matches: c => mount.matches(c), access: c => mount.access(c), handle: c => mount.handle(c) }, ...SERVE_MOUNTS],
      health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }) });
    const url = `http://127.0.0.1:${front.port}`;
    const release = () => { state.hold = false; for (const answer of held.splice(0)) answer(); };
    cleanups.push(async () => { release(); await front.close(100); await mount.close(100); });
    const post = (value: unknown = update(), headers: Record<string, string> = { [header]: secretToken }, route = "/channels/telegram/greet") =>
      fetch(url + route, { method: "POST", headers, body: typeof value === "string" ? value : JSON.stringify(value) });
    return { url, token, botToken, secretToken, upstreamToken, seen, posts, threads, runs, state, post, release,
      settle: () => mount.settled(), close: () => mount.close(0), restart: async () => { await mount.close(0); mount = make(); } };
  }

    return { serve, update };
  }

function whatsappHarness() {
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
    const seen: Array<{ method: string; path: string; authorization?: string; body: Record<string, unknown>; stamp?: string | string[]; scope?: string | string[] }> = [];
    const posts: Array<{ url: string; authorization: string | null; body: Record<string, unknown> }> = [];
    const threads: Thread[] = [], runs: Run[] = [], held: Array<() => void> = [];
    const threadCreates = new Map<string, Thread>();
    let threadSequence = 0;
    const state = { draining: false, stopped: false, hold: false, sendStatus: 200, sendScript: [] as number[], readStatus: 200, readBody: undefined as unknown, throwRead: false, readHold: undefined as Promise<void> | undefined, malformedSend: false, throwSend: false, output: "Hello, Ada", mismatch: false,
      lookupStatus: 200, disconnectLookup: false, foreignNotFound: false, inboxMaxItems: undefined as number | undefined };
    const boundAuth = bindThreadResourceAuth(auth, { threads: {
      get: (id: string) => threads.find(thread => thread.id === id), linkOf: (id: string) => runs.find(run => run.id === id)
    } } as unknown as StudioDevStore)!;
    const port = await listen(createServer((req, res) => {
      void (async () => {
        let raw = ""; for await (const chunk of req) raw += String(chunk);
        const url = new URL(req.url ?? "/", "http://fixture.invalid"), method = req.method ?? "GET", body = raw ? JSON.parse(raw) : {};
        seen.push({ method, path: req.url ?? "/", authorization: req.headers.authorization, body,
          stamp: req.headers["x-omega-thread-stamp"], scope: req.headers["x-omega-thread-scope"] });
        const reply = (value: unknown, status = 200) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
        if (url.pathname === "/studio/v1/threads" && method === "GET") {
          const metadata = JSON.parse(url.searchParams.get("metadata") ?? "{}");
          const matches = threads.filter(thread => thread.entryId === url.searchParams.get("entry") && thread.metadata.channelKey === metadata.channelKey);
          return reply({ threads: matches, total: matches.length, nextOffset: null });
        }
        if (url.pathname === "/studio/v1/threads" && method === "POST") {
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
          const answer = () => reply({ ...run, status: "succeeded", output: state.output, ...(state.mismatch ? { threadId: "foreign" } : {}) });
          if (state.hold) held.push(answer); else answer(); return;
        }
        reply({ error: { code: "not_found", message: "Fixture route not found" } }, 404);
      })().catch(() => { res.writeHead(500); res.end(); });
    }));
    const store = durable ? await StudioDevStore.open({ location: path.join(await scratch(), "inbox.sqlite") }) : undefined;
    if (store) cleanups.push(async () => { store.close(); });
    const installation = { ...config(), ...channel };
    const readSignals: AbortSignal[] = [];
    const transport: typeof fetch = async (url, init) => {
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

    return { serve, webhook, message };
  }

// Channel run input is always a string (a message text, a mail body), so no request-level refusal applies to it. These cases show
// that a text mentioning providerFileId, with an id-shaped value, runs as the same plain string: no refusal and no false positive.
const CHANNEL_TEXT = `use providerFileId ${FILE_ID} and provider_file_id as words`;
const runInput = (seen: Array<{ path: string; body: unknown }>) => (seen.find((call) => call.path.endsWith("/runs"))?.body as { input?: unknown } | undefined)?.input;

describe("channel inbound text that mentions providerFileId runs as a plain string", () => {
  it("slack", async () => {
    const h = slackHarness();
    const f = await h.serve();
    expect((await f.post(h.event("Ev-one", { text: CHANNEL_TEXT }))).status).toBe(200);
    await f.settle();
    expect(f.runs).toHaveLength(1);
    expect(runInput(f.seen)).toBe(CHANNEL_TEXT);
  });

  it("teams", async () => {
    const h = teamsHarness();
    const f = await h.serve();
    expect((await f.post(h.activity("activity-one", { text: `<at>bot</at> ${CHANNEL_TEXT}` }))).status).toBe(200);
    await f.settle();
    expect(f.runs).toHaveLength(1);
    expect(runInput(f.seen)).toBe(CHANNEL_TEXT);
  });

  it("gmail", async () => {
    const h = gmailHarness();
    const f = await h.serve();
    await f.seed(); f.add("m-providerFileId");
    expect((await f.post()).status).toBe(200);
    await f.settle();
    expect(f.runs).toHaveLength(1);
    expect(runInput(f.seen)).toBe("Question m-providerFileId");
  });

  it("telegram", async () => {
    const h = telegramHarness();
    const f = await h.serve();
    expect((await f.post(h.update(1, { text: CHANNEL_TEXT }))).status).toBe(200);
    await f.settle();
    expect(f.runs).toHaveLength(1);
    expect(runInput(f.seen)).toBe(CHANNEL_TEXT);
  });

  it("whatsapp", async () => {
    const h = whatsappHarness();
    const f = await h.serve();
    expect((await f.post(h.webhook([{ ...h.message(), text: { body: CHANNEL_TEXT } }]))).status).toBe(200);
    await f.settle();
    expect(f.runs).toHaveLength(1);
    expect(runInput(f.seen)).toBe(CHANNEL_TEXT);
  });
});

