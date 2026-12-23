import { createHash, createHmac, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { StudioDevStore } from "@omega/studio";
import type { StudioInterrupt } from "@omega/studio-protocol/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ServeAuthHandlers, ServeAuthRequest } from "../auth/actions.js";
import { startFrontServer } from "../front-server.js";
import { ServeOriginPolicy } from "../origin-policy.js";
import { ChannelInbox } from "./channel-inbox.js";
import { createSlackChannelMount } from "./channels-slack.js";
import { SERVE_MOUNTS } from "./index.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
  vi.restoreAllMocks();
});
const secret = () => randomBytes(32).toString("hex");
const root = "1700000000.001";
function signed(raw: string, key: string, timestamp = String(Math.floor(Date.now() / 1000))) {
  return { "x-slack-request-timestamp": timestamp,
    "x-slack-signature": `v0=${createHmac("sha256", key).update(`v0:${timestamp}:${raw}`).digest("hex")}` };
}
async function listen(server: Server) {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
type Call = { path: string; method: string; body: Record<string, unknown>; authorization?: string | undefined; key?: string | undefined; prefer?: string | undefined };
type Run = { id: string; threadId: string; entryId: string; status: string; output: unknown };
type SlackBody = { channel?: string; thread_ts?: string; text?: string; ts?: string;
  blocks?: Array<{ type: string; elements?: Array<{ type: string; action_id: string; text: { type: string; text: string }; value: string }> }> };
async function serve(options: { approvers?: readonly string[]; auth?: ServeAuthHandlers; dm?: boolean; flatDm?: boolean; inbox?: ChannelInbox } = {}) {
  let inbox = options.inbox;
  const chat = options.dm ? "D-one" : "C-fixture";
  const token = secret(), upstreamToken = secret(), signingSecret = secret(), botToken = secret();
  const seen: Call[] = [], posts: Array<{ path: string; body: SlackBody; authorization?: string | undefined }> = [];
  const threads: Array<{ id: string; entryId: string; metadata: Record<string, unknown> }> = [], runs: Run[] = [];
  const interrupts: StudioInterrupt[] = [], held: Array<() => void> = [];
  const state = { holdResolve: false, holdJoin: false, mismatch: "", slackError: "", expiresAt: null as string | null, failResolve: false, failInterruptReads: false, generic404: false };
  const upstream = createServer((req, res) => {
    void (async () => {
      let raw = ""; for await (const chunk of req) raw += String(chunk);
      const url = new URL(req.url ?? "/", "http://fixture.invalid"), method = req.method ?? "GET";
      const body = raw ? JSON.parse(raw) as Record<string, unknown> : {};
      seen.push({ path: req.url ?? "/", method, body, authorization: req.headers.authorization,
        key: typeof req.headers["idempotency-key"] === "string" ? req.headers["idempotency-key"] : undefined, prefer: req.headers.prefer });
      const reply = (value: unknown, status = 200) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
      if (url.pathname === "/studio/v1/threads" && method === "GET") {
        const metadata = JSON.parse(url.searchParams.get("metadata") ?? "{}") as Record<string, unknown>;
        const found = threads.filter(thread => thread.entryId === url.searchParams.get("entry") && thread.metadata.channelKey === metadata.channelKey);
        return reply({ threads: found, total: found.length, nextOffset: null });
      }
      if (url.pathname === "/studio/v1/threads" && method === "POST") {
        const thread = { id: `thread-${threads.length + 1}`, entryId: String(body.entryId), metadata: body.metadata as Record<string, unknown> };
        threads.push(thread); return reply(thread, 201);
      }
      const start = /^\/studio\/v1\/threads\/([^/]+)\/runs$/.exec(url.pathname);
      if (start && method === "POST") {
        const run: Run = { id: `run-${runs.length + 1}`, threadId: start[1]!, entryId: String(body.entry), status: "waiting", output: null };
        runs.push(run);
        interrupts.push({ id: `interrupt-${runs.length}`, runId: run.id, threadId: run.threadId, entryId: run.entryId,
          workflowId: "fixture-workflow", kind: "approval", nodeId: "review", label: "Review change", key: "approval-key",
          checkpointId: "checkpoint-1", reason: "Confirm the change", input: null, answerSchema: null, breakpoint: null,
          decisions: ["approve", "reject"], status: "pending", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
          expiresAt: state.expiresAt, resolution: null });
        return reply(run, 202);
      }
      const join = /^\/studio\/v1\/runs\/([^/]+)\/join$/.exec(url.pathname);
      if (join) {
        const run = runs.find(item => item.id === join[1]);
        const answer = () => reply({ ...run, ...(state.mismatch === "join-entry" ? { entryId: "other" } : {}) });
        if (state.holdJoin && run?.status === "succeeded") held.push(answer); else answer();
        return;
      }
      if (state.failInterruptReads && method === "GET" && url.pathname.startsWith("/studio/v1/interrupts")) {
        return reply({ error: { code: "unavailable", message: "Fixture outage" } }, 503);
      }
      const one = /^\/studio\/v1\/interrupts\/([^/]+)$/.exec(url.pathname);
      if (one && method === "GET" && state.generic404) return reply({ error: { code: "not_found", message: "Fixture route not found" } }, 404);
      if (one && method === "GET") {
        const item = interrupts.find(value => value.id === one[1]);
        return item ? reply(item) : reply({ error: { code: "interrupt_not_found", message: "Fixture interrupt not found" } }, 404);
      }
      if (url.pathname === "/studio/v1/interrupts") {
        return reply({ interrupts: interrupts.filter(item => item.runId === url.searchParams.get("runId") && item.status === url.searchParams.get("status"))
          .map(item => ({ ...item, ...(state.mismatch === "interrupt-entry" ? { entryId: "other" } : {}),
            ...(state.mismatch === "interrupt-run" ? { runId: "other" } : {}),
            ...(state.mismatch === "interrupt-thread" ? { threadId: "other" } : {}) })), pending: interrupts.length, lastEventId: null });
      }
      const resolve = /^\/studio\/v1\/interrupts\/([^/]+)\/resolve$/.exec(url.pathname);
      if (resolve && method === "POST") {
        if (state.failResolve) return reply({ error: { code: "unavailable", message: "Fixture outage" } }, 503);
        const item = interrupts.find(value => value.id === resolve[1]);
        if (!item || item.status !== "pending") return reply({ error: { code: "interrupt_already_resolved", message: "Fixture conflict" } }, 409);
        const run = runs.find(value => value.id === item.runId)!;
        const answer = () => {
          const resolved = { ...item, status: "resolved" as const };
          interrupts[interrupts.indexOf(item)] = resolved;
          run.status = "succeeded"; run.output = body.decision === "approve" ? "Approved reply" : "Rejected reply";
          reply({ interrupt: resolved, receipt: { id: "receipt-1" }, run: { ...run,
            ...(state.mismatch === "resolve-entry" ? { entryId: "other" } : {}) } }, 202);
        };
        if (state.holdResolve) held.push(answer); else answer();
        return;
      }
      return reply({ error: { code: "not_found", message: "Fixture route not found" } }, 404);
    })().catch(() => { res.writeHead(500); res.end(); });
  });
  const base = await listen(upstream);
  const slack = createServer((req, res) => {
    void (async () => {
      let raw = ""; for await (const chunk of req) raw += String(chunk);
      posts.push({ path: req.url ?? "/", body: JSON.parse(raw) as SlackBody, authorization: req.headers.authorization });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(state.slackError ? { ok: false, error: state.slackError } : { ok: true, ts: `1700000000.${900 + posts.length}` }));
    })().catch(() => { res.writeHead(500); res.end(); });
  });
  const slackBase = await listen(slack);
  const createMounts = () => ["greet", "other"].map(entryId => createSlackChannelMount({ deploymentId: "fixture-deployment", entryId,
    teamId: "T-fixture", appId: "A-fixture", botUserId: "U-bot", requireMention: false, allowedChannels: ["C-fixture"], allowedUsers: ["U-one", "U-two"], indicators: false,
    ...(options.approvers === undefined ? {} : { approvers: options.approvers }), ...(options.dm ? { allowDirectMessages: true } : {}),
    ...(options.flatDm ? { directMessages: "flat" } : {}),
    signingSecretRef: { env: "FIXTURE_SLACK_SIGNING_SECRET" }, botTokenRef: { env: "FIXTURE_SLACK_BOT_TOKEN" }, apiBaseUrl: `${slackBase}/api/`
  }, { env: { FIXTURE_SLACK_SIGNING_SECRET: signingSecret, FIXTURE_SLACK_BOT_TOKEN: botToken }, ...(options.auth === undefined ? {} : { auth: options.auth }),
    ...(inbox === undefined ? {} : { inbox }),
    upstream: { host: "127.0.0.1", port: Number(new URL(base).port), token: upstreamToken }, draining: () => draining }));
  let draining = false, mounts = createMounts();
  const openFront = () => startFrontServer({ host: "127.0.0.1", port: 0,
    tokenDigest: `sha256:${createHash("sha256").update(token).digest("hex")}`,
    upstream: { host: "127.0.0.1", port: Number(new URL(base).port), token: upstreamToken }, studioPage: false,
    origins: new ServeOriginPolicy(["https://allowed.example"]), draining: () => draining,
    mounts: [...mounts, ...SERVE_MOUNTS], health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }) });
  let front = await openFront(), url = `http://127.0.0.1:${front.port}`;
  const restart = async (nextInbox: ChannelInbox) => {
    await front.close(100); await Promise.all(mounts.map(mount => mount.close(100)));
    inbox = nextInbox; mounts = createMounts(); front = await openFront(); url = `http://127.0.0.1:${front.port}`;
  };
  const release = () => { state.holdResolve = false; state.holdJoin = false; for (const answer of held.splice(0)) answer(); };
  cleanups.push(async () => { release(); await front.close(100); await Promise.all(mounts.map(mount => mount.close(100))); });
  const settle = async () => { await Promise.all(mounts.map(mount => mount.settled())); };
  const event = async (id = "Ev-one", ts = root) => {
    const raw = JSON.stringify({ type: "event_callback", team_id: "T-fixture", api_app_id: "A-fixture", event_id: id,
      event: { type: "message", user: "U-one", channel: chat, ...(options.dm ? { channel_type: "im" } : {}), text: "Change it", ts } });
    return fetch(`${url}/channels/slack/greet`, { method: "POST", headers: { "content-type": "application/json", ...signed(raw, signingSecret) }, body: raw });
  };
  const approval = () => posts.find(post => post.body.blocks?.some(block => block.type === "actions"));
  const value = () => {
    const token = approval()?.body.blocks?.find(block => block.type === "actions")?.elements?.[0]?.value;
    expect(token).toBeTruthy(); return token!;
  };
  const payload = (action = "omega_approve", user = "U-two", tokenValue?: string) => ({ type: "block_actions", api_app_id: "A-fixture",
    team: { id: "T-fixture" }, user: { id: user }, channel: { id: chat },
    container: { type: "message", channel_id: chat, message_ts: "1700000000.901", thread_ts: root },
    message: { ts: "1700000000.901", thread_ts: root }, actions: [{ action_id: action, value: tokenValue ?? value() }] });
  const interact = (body: unknown, entry = "greet", headers: Record<string, string> = {}) => {
    const raw = new URLSearchParams({ payload: JSON.stringify(body) }).toString();
    return fetch(`${url}/channels/slack/${entry}/interactions`, { method: "POST", body: raw,
      headers: { "content-type": "application/x-www-form-urlencoded", ...signed(raw, signingSecret), ...headers } });
  };
  const start = async () => { expect((await event()).status).toBe(200); await settle(); expect(approval()).toBeDefined(); };
  return { url, token, upstreamToken, signingSecret, botToken, seen, posts, runs, interrupts, state, event, start, settle, release,
    approval, value, payload, interact, restart, drain: (value: boolean) => { draining = value; }, channelState: () => mounts[0]!.state() };
}

const terminalDetails = "private Studio rejection/error details";
async function terminalFixture(decision: "approve" | "reject", status: "failed" | "refused" | "cancelled") {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-slack-approval-terminal-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  cleanups.push(async () => { store.close(); });
  const inbox = new ChannelInbox({ store });
  let f!: Awaited<ReturnType<typeof serve>>;
  f = await serve({ inbox, auth: { "*": request => {
    if (request.operationId === "joinRun" && f.interrupts[0]?.status === "resolved") {
      Object.assign(f.runs[0]!, { status, output: terminalDetails, error: { message: terminalDetails } });
      f.interrupts[0] = { ...f.interrupts[0], resolution: { decision, reason: terminalDetails, answer: null,
        actor: "private Studio actor", resolvedAt: "2026-01-01T00:00:01Z", receiptId: "receipt-1" } };
    }
    return { allow: true };
  } } });
  await f.start();
  const installation = createHash("sha256").update(JSON.stringify(["fixture-deployment", "T-fixture", "A-fixture", "greet"])).digest("hex");
  const item = inbox.pending("slack", installation)[0]!;
  const output = decision === "reject" ? "Denied; the run did not continue." : "Approved, but I could not finish this request. Send your message again to retry.";
  return { f, inbox, item, output, restart: async () => {
    const next = new ChannelInbox({ store }); await f.restart(next); await f.settle(); return next;
  } };
}

describe("Slack terminal approval outcomes", () => {
  it("recovery uses the latest approval decision rather than an earlier rejection", async () => {
    const { f, inbox, item, output, restart } = await terminalFixture("approve", "failed");
    vi.spyOn(inbox, "recordOutput").mockImplementationOnce(() => { throw new Error("Fixture commit unavailable"); });
    await f.interact(f.payload()); await f.settle();
    const latest = f.interrupts[0]!;
    f.interrupts.push({ ...latest, id: "earlier-rejection", resolution: { ...latest.resolution!, decision: "reject",
      resolvedAt: "2026-01-01T00:00:00Z" } });
    const next = await restart();
    expect(next.get(item)).toMatchObject({ state: "delivered", output });
    expect(f.posts.filter(post => post.path === "/api/chat.postMessage" && post.body.text === output)).toHaveLength(1);
    expect(JSON.stringify(f.posts)).not.toContain(terminalDetails);
  });

  it.each([
    ["reject", "failed"], ["reject", "cancelled"], ["approve", "failed"], ["approve", "cancelled"]
  ] as const)("%s ending %s delivers a sanitized outcome, updates the message and completes admission", async (decision, status) => {
    const { f, inbox, item, output, restart } = await terminalFixture(decision, status);
    expect((await f.interact(f.payload(`omega_${decision}`))).status).toBe(200); await f.settle();
    expect(f.posts.filter(post => post.path === "/api/chat.postMessage" && post.body.text === output)).toHaveLength(1);
    const updates = f.posts.filter(post => post.path === "/api/chat.update");
    expect(updates).toHaveLength(1); expect(updates[0]?.body.text).toBe(decision === "reject" ? "Denied by <@U-two>" : "Approved by <@U-two>");
    expect(updates[0]?.body.blocks?.some(block => block.type === "actions")).toBe(false);
    expect(inbox.get(item)).toMatchObject({ state: "delivered", output });
    expect(JSON.stringify(f.posts)).not.toContain(terminalDetails);
    expect(f.seen.filter(call => call.path.endsWith("/join"))).toHaveLength(2);
    const calls = f.seen.length, posts = f.posts.length;
    const next = await restart(); await f.event(); await f.settle();
    expect(next.get(item)).toMatchObject({ state: "delivered", output });
    expect(f.seen).toHaveLength(calls); expect(f.posts).toHaveLength(posts); expect(f.runs).toHaveLength(1);
  });

  it.each(["reject", "approve"] as const)("%s persists a failed-send outcome and replays it without Studio", async decision => {
    const { f, inbox, item, output, restart } = await terminalFixture(decision, "failed");
    f.state.slackError = "fixture_delivery_failure";
    await f.interact(f.payload(`omega_${decision}`)); await f.settle();
    expect(inbox.get(item)).toMatchObject({ state: "admitted", output });
    f.state.slackError = "";
    const calls = f.seen.length, posts = f.posts.length;
    const next = await restart();
    expect(f.seen).toHaveLength(calls);
    expect(f.posts.slice(posts)).toMatchObject([{ path: "/api/chat.postMessage", body: { text: output } }]);
    expect(next.get(item)).toMatchObject({ state: "delivered", output });
    expect(JSON.stringify(f.posts)).not.toContain(terminalDetails);
  });

  it.each([
    ["reject", "failed"], ["reject", "cancelled"], ["approve", "failed"], ["approve", "cancelled"]
  ] as const)("%s recovers a %s recorded run before any outcome was stored", async (decision, status) => {
    const { f, inbox, item, output, restart } = await terminalFixture(decision, status);
    vi.spyOn(inbox, "recordOutput").mockImplementationOnce(() => { throw new Error("Fixture commit unavailable"); });
    await f.interact(f.payload(`omega_${decision}`)); await f.settle();
    expect(inbox.get(item)).toMatchObject({ state: "admitted", runId: "run-1" });
    expect(inbox.get(item)?.output).toBeUndefined();
    const next = await restart();
    expect(next.get(item)).toMatchObject({ state: "delivered", output });
    expect(f.runs).toHaveLength(1);
    expect(f.seen.filter(call => call.path.endsWith("/resolve"))).toHaveLength(1);
    expect(f.seen.filter(call => call.path.endsWith("/join"))).toHaveLength(3);
    expect(f.posts.filter(post => post.path === "/api/chat.postMessage" && post.body.text === output)).toHaveLength(1);
    expect(JSON.stringify(f.posts)).not.toContain(terminalDetails);
    const calls = f.seen.length, posts = f.posts.length;
    await restart(); expect(f.seen).toHaveLength(calls); expect(f.posts).toHaveLength(posts);
  });
});

describe("Slack rejection of a run core ends refused", () => {
  // Core ends a run whose required approval was rejected before any step succeeded as refused (WORKFLOW_APPROVAL_REJECTED).
  it("a reject ending refused delivers the Denied reply once", async () => {
    const { f, inbox, item, output } = await terminalFixture("reject", "refused");
    expect(output).toBe("Denied; the run did not continue.");
    expect((await f.interact(f.payload("omega_reject"))).status).toBe(200); await f.settle();
    const messages = f.posts.filter(post => post.path === "/api/chat.postMessage");
    const replies = messages.filter(post => post.body.blocks === undefined);
    expect(replies).toHaveLength(1); expect(replies[0]?.body).toMatchObject({ text: output, thread_ts: "1700000000.001" });
    expect(messages.filter(post => post.body.text === output)).toHaveLength(1);
    const updates = f.posts.filter(post => post.path === "/api/chat.update");
    expect(updates).toHaveLength(1); expect(updates[0]?.body.text).toBe("Denied by <@U-two>");
    expect(inbox.get(item)).toMatchObject({ state: "delivered", output });
    expect(JSON.stringify(f.posts)).not.toContain(terminalDetails);
  });
});

describe("Slack channel approvals", () => {
  it("an interrupted run posts one threaded approval message with Approve and Reject buttons", async () => {
    const f = await serve(); await f.start();
    expect(f.posts).toHaveLength(1);
    expect(f.approval()).toMatchObject({ path: "/api/chat.postMessage", authorization: `Bearer ${f.botToken}`,
      body: { channel: "C-fixture", thread_ts: root, text: expect.stringContaining("Confirm the change") } });
    expect(f.approval()?.body.text).toContain("Review change");
    expect(f.approval()?.body.text).toContain("Choices: Approve or Reject");
    expect(f.approval()?.body.text).toContain("Who may decide: <@U-one>, <@U-two>");
    expect(f.approval()?.body.blocks?.find(block => block.type === "context")).toEqual({ type: "context",
      elements: [{ type: "mrkdwn", text: "Who may decide: <@U-one>, <@U-two>" }] });
    const buttons = f.approval()?.body.blocks?.find(block => block.type === "actions")?.elements;
    expect(buttons?.map(button => ({ type: button.type, id: button.action_id, text: button.text }))).toEqual([
      { type: "button", id: "omega_approve", text: { type: "plain_text", text: "Approve" } },
      { type: "button", id: "omega_reject", text: { type: "plain_text", text: "Reject" } }
    ]);
    expect(buttons?.[0]?.value).toBe(buttons?.[1]?.value);
    for (const binding of ["run-1", "interrupt-1", "greet"]) expect(f.value()).not.toContain(binding);
    await f.event(); await f.settle(); expect(f.posts).toHaveLength(1);
    expect(f.seen.filter(call => call.path.startsWith("/studio/v1/interrupts?") && call.method === "GET")).toHaveLength(1);
  });

  it("a signed Approve from a default approver resumes the same run, posts its reply and updates who decided", async () => {
    const asked: ServeAuthRequest[] = [];
    const f = await serve({ auth: { "*": request => { asked.push(request); return { allow: true }; } } }); await f.start();
    asked.length = 0;
    expect((await f.interact(f.payload())).status).toBe(200); await f.settle();
    expect(f.runs).toHaveLength(1);
    expect(f.seen.filter(call => call.path.endsWith("/resolve"))).toEqual([expect.objectContaining({
      path: "/studio/v1/interrupts/interrupt-1/resolve", method: "POST", body: { decision: "approve" }, prefer: "respond-async", key: expect.any(String)
    })]);
    expect(asked.map(request => request.operationId)).toEqual(["resolveInterrupt", "joinRun"]);
    expect(asked.every(request => request.principal.kind === "channel" && request.principal.id === "channel:slack:T-fixture:U-two")).toBe(true);
    expect(f.seen.every(call => call.authorization === `Bearer ${f.upstreamToken}`)).toBe(true);
    expect(f.posts).toContainEqual(expect.objectContaining({ path: "/api/chat.postMessage", body: { channel: "C-fixture", thread_ts: root, text: "Approved reply" } }));
    const updated = f.posts.find(post => post.path === "/api/chat.update");
    expect(updated).toMatchObject({ authorization: `Bearer ${f.botToken}`, body: { channel: "C-fixture", ts: "1700000000.901", text: expect.stringContaining("U-two") } });
    expect(updated?.body.text).toBe("Approved by <@U-two>");
    expect(updated?.body.blocks?.some(block => block.type === "actions")).toBe(false);
  });

  it("an approval posted in an opted-in DM can be decided there although the DM is not in allowedChannels", async () => {
    const f = await serve({ dm: true }); await f.start();
    expect(f.approval()?.body.channel).toBe("D-one");
    expect((await f.interact(f.payload())).status).toBe(200); await f.settle();
    expect(f.seen.filter(call => call.path.endsWith("/resolve"))).toHaveLength(1);
    expect(f.posts).toContainEqual(expect.objectContaining({ path: "/api/chat.postMessage", body: { channel: "D-one", thread_ts: root, text: "Approved reply" } }));
  });

  it("Reject resumes with a rejection and its required reason", async () => {
    const f = await serve(); await f.start();
    expect((await f.interact(f.payload("omega_reject"))).status).toBe(200); await f.settle();
    expect(f.seen.find(call => call.path.endsWith("/resolve"))?.body).toEqual({ decision: "reject", reason: "Denied in Slack by <@U-two>" });
    expect(f.posts.some(post => post.path === "/api/chat.postMessage" && post.body.text === "Rejected reply")).toBe(true);
    expect(f.posts.find(post => post.path === "/api/chat.update")?.body.text).toBe("Denied by <@U-two>");
  });

  it("a non-approver is acknowledged without upstream work or consuming the token", async () => {
    const f = await serve({ approvers: ["U-reviewer"] }); await f.start(); const count = f.seen.length;
    expect((await f.interact(f.payload())).status).toBe(200); await f.settle();
    expect(f.seen).toHaveLength(count); expect(f.posts).toHaveLength(1);
    expect((await f.interact(f.payload("omega_approve", "U-reviewer"))).status).toBe(200); await f.settle();
    expect(f.seen.filter(call => call.path.endsWith("/resolve"))).toHaveLength(1);
  });

  it("an explicitly empty approvers list disables decisions instead of defaulting to allowedUsers", async () => {
    const f = await serve({ approvers: [] }); await f.start(); const count = f.seen.length;
    expect((await f.interact(f.payload())).status).toBe(200); await f.settle(); expect(f.seen).toHaveLength(count);
  });

  it("bad, missing, tampered and stale callback signatures return 401 before upstream", async () => {
    const f = await serve(), raw = new URLSearchParams({ payload: JSON.stringify({ type: "block_actions" }) }).toString();
    for (const headers of [{ ...signed(raw, f.signingSecret), "x-slack-signature": "v0=wrong" }, {},
      signed(raw + " ", f.signingSecret), signed(raw, f.signingSecret, String(Math.floor(Date.now() / 1000) - 301)),
      signed(raw, f.signingSecret, String(Math.floor(Date.now() / 1000) + 600))]) {
      expect((await fetch(`${f.url}/channels/slack/greet/interactions`, { method: "POST", body: raw,
        headers: { "content-type": "application/x-www-form-urlencoded", authorization: `Bearer ${f.token}`, ...headers } })).status).toBe(401);
    }
    await f.settle(); expect(f.seen).toEqual([]); expect(f.posts).toEqual([]);
  });

  it("tampered and concurrent replayed tokens cannot resume a second time", async () => {
    const f = await serve(); await f.start(); const value = f.value(), count = f.seen.length;
    const tampered = `${value[0] === "A" ? "B" : "A"}${value.slice(1)}`;
    expect((await f.interact(f.payload("omega_approve", "U-two", tampered))).status).toBe(200); await f.settle();
    expect(f.seen).toHaveLength(count);
    f.state.holdResolve = true;
    expect((await f.interact(f.payload("omega_approve", "U-two", value))).status).toBe(200);
    await vi.waitFor(() => expect(f.seen.filter(call => call.path.endsWith("/resolve"))).toHaveLength(1));
    const responses = await Promise.all([f.interact(f.payload("omega_approve", "U-two", value)), f.interact(f.payload("omega_reject", "U-two", value))]);
    expect(responses.map(response => response.status)).toEqual([200, 200]);
    f.release(); await f.settle();
    await f.interact(f.payload("omega_approve", "U-two", value)); await f.settle();
    expect(f.seen.filter(call => call.path.endsWith("/resolve"))).toHaveLength(1);
    expect(f.posts.filter(post => post.path === "/api/chat.update")).toHaveLength(1);
    expect(f.posts.filter(post => post.body.text === "Approved reply")).toHaveLength(1);
  });

  it("a token for another configured entry is refused without consuming the original approval", async () => {
    const f = await serve(); await f.start(); const payload = f.payload(), count = f.seen.length;
    expect((await f.interact(payload, "other")).status).toBe(200); await f.settle(); expect(f.seen).toHaveLength(count);
    expect((await f.interact(payload)).status).toBe(200); await f.settle();
    expect(f.seen.filter(call => call.path.endsWith("/resolve"))).toHaveLength(1);
  });

  it("foreign installations, channels and messages cannot spend an approval token", async () => {
    const f = await serve(); await f.start(); const count = f.seen.length;
    for (const patch of [{ team: { id: "T-other" } }, { api_app_id: "A-other" }, { channel: { id: "C-other" } },
      { container: { type: "message", channel_id: "C-fixture", message_ts: "other" } },
      { actions: [{ action_id: "other_action", value: f.value() }] }]) {
      expect((await f.interact({ ...f.payload(), ...patch })).status).toBe(200);
    }
    await f.settle(); expect(f.seen).toHaveLength(count);
    await f.interact(f.payload()); await f.settle(); expect(f.seen.filter(call => call.path.endsWith("/resolve"))).toHaveLength(1);
  });

  it("a held resume or final join cannot delay Slack acknowledgement", async () => {
    const f = await serve(); await f.start(); f.state.holdResolve = true; f.state.holdJoin = true;
    const response = await Promise.race([f.interact(f.payload()), new Promise<never>((_resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Slack approval acknowledgement exceeded 3 seconds")), 2900); timer.unref();
    })]);
    expect(response.status).toBe(200);
    await vi.waitFor(() => expect(f.seen.some(call => call.path.endsWith("/resolve"))).toBe(true));
    f.release(); await f.settle(); expect(f.posts.some(post => post.body.text === "Approved reply")).toBe(true);
  });

  it("bound runs:update denial prevents the decision and reply", async () => {
    const f = await serve({ auth: { "runs:update": () => ({ allow: false, status: 403, reason: "Fixture denial" }) } }); await f.start();
    expect((await f.interact(f.payload())).status).toBe(200); await f.settle();
    expect(f.seen.some(call => call.path.endsWith("/resolve"))).toBe(false); expect(f.posts).toHaveLength(1);
  });

  it.each(["interrupt-entry", "interrupt-run", "interrupt-thread"])("a foreign %s association cannot post buttons", async mismatch => {
    const f = await serve(); f.state.mismatch = mismatch;
    expect((await f.event()).status).toBe(200); await f.settle(); expect(f.posts).toEqual([]);
  });

  it.each(["resolve-entry", "join-entry"])("a changed %s association cannot deliver another run's output", async mismatch => {
    const f = await serve(); await f.start(); f.state.mismatch = mismatch;
    expect((await f.interact(f.payload())).status).toBe(200); await f.settle();
    expect(f.posts.some(post => post.body.text === "Approved reply")).toBe(false);
  });

  it("draining refuses a decision before consuming its token so it can be retried", async () => {
    const f = await serve(); await f.start(); f.drain(true);
    expect((await f.interact(f.payload())).status).toBe(503); await f.settle();
    expect(f.seen.some(call => call.path.endsWith("/resolve"))).toBe(false);
    f.drain(false); await f.interact(f.payload()); await f.settle();
    expect(f.seen.filter(call => call.path.endsWith("/resolve"))).toHaveLength(1);
  });

  it("interactions preserve Origin admission and only the exact POST route is exempt from bearer admission", async () => {
    const f = await serve();
    expect((await f.interact({}, "greet", { origin: "https://blocked.example" })).status).toBe(403);
    for (const route of ["/channels/slack/unknown/interactions", "/channels/slack/greet/interactions/extra"]) {
      expect((await fetch(f.url + route, { method: "POST" })).status).toBe(401);
    }
    expect((await fetch(`${f.url}/channels/slack/greet/interactions`)).status).toBe(401);
    await f.settle(); expect(f.seen).toEqual([]);
  });

  it("callback bodies are size-capped and malformed forms cannot reach Studio", async () => {
    const f = await serve();
    for (const [raw, status, type] of [["x".repeat(200_001), 413, "application/x-www-form-urlencoded"],
      ["payload=%7B", 400, "application/x-www-form-urlencoded"], ["payload={}", 400, "application/json"]] as const) {
      expect((await fetch(`${f.url}/channels/slack/greet/interactions`, { method: "POST", body: raw,
        headers: { "content-type": type, ...signed(raw, f.signingSecret) } })).status).toBe(status);
    }
    await f.settle(); expect(f.seen).toEqual([]); expect(f.posts).toEqual([]);
  });

  it("approval delivery auth failures disable the channel without credential or callback leakage", async () => {
    const lines: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => { lines.push(String(chunk)); return true; }) as typeof process.stderr.write);
    const f = await serve(); f.state.slackError = "invalid_auth";
    await f.event(); await f.settle();
    expect(f.channelState()).toEqual({ status: "disabled", reason: "invalid_auth" });
    const count = f.seen.length;
    expect((await f.interact(f.payload("omega_approve", "U-two", "not-a-token"))).status).toBe(200); await f.settle();
    expect(f.seen).toHaveLength(count);
    const rendered = JSON.stringify(f.seen) + lines.join("\n") + JSON.stringify(f.channelState());
    expect(rendered).not.toContain(f.botToken); expect(rendered).not.toContain(f.signingSecret);
  });
});

describe("Slack approvals in a flat DM (directMessages: \"flat\")", () => {
  it("FLAT_DM_APPROVAL: the prompt and the decision reply post without thread_ts; the decider check and action ids are unchanged", async () => {
    const f = await serve({ dm: true, flatDm: true }); await f.start();
    expect(f.approval()?.body.channel).toBe("D-one");
    expect(Object.hasOwn(f.approval()!.body, "thread_ts")).toBe(false);
    expect(f.approval()?.body.blocks?.find(block => block.type === "actions")?.elements?.map(button => button.action_id)).toEqual(["omega_approve", "omega_reject"]);
    // A non-approver is still refused without upstream work.
    expect((await f.interact(f.payload("omega_approve", "U-stranger"))).status).toBe(200); await f.settle();
    expect(f.seen.filter(call => call.path.endsWith("/resolve"))).toHaveLength(0);
    expect((await f.interact(f.payload())).status).toBe(200); await f.settle();
    expect(f.seen.filter(call => call.path.endsWith("/resolve"))).toHaveLength(1);
    expect(f.posts).toContainEqual(expect.objectContaining({ path: "/api/chat.postMessage", body: { channel: "D-one", text: "Approved reply" } }));
    expect(f.posts.find(post => post.path === "/api/chat.update")?.body).toMatchObject({ channel: "D-one", ts: "1700000000.901" });
  });

  it("FLAT_DM_APPROVAL_PENDING: a new top-level DM while an approval is pending starts no run and gets a fixed reply (lens #5957 P2)", async () => {
    const f = await serve({ dm: true, flatDm: true }); await f.start();
    expect(f.runs).toHaveLength(1);
    expect((await f.event("Ev-two", "1700000000.200")).status).toBe(200); await f.settle();
    // The shared Studio thread still has run-1 waiting at its approval: no second run starts beside it.
    expect(f.runs).toHaveLength(1);
    expect(f.posts).toContainEqual(expect.objectContaining({ path: "/api/chat.postMessage",
      body: { channel: "D-one", text: "Waiting for the approval above. Decide it first, then send your message again." } }));
    // Once the approval is decided, a new top-level DM starts a run again.
    expect((await f.interact(f.payload())).status).toBe(200); await f.settle();
    expect((await f.event("Ev-three", "1700000000.300")).status).toBe(200); await f.settle();
    expect(f.runs).toHaveLength(2);
  });

  it("FLAT_DM_APPROVAL_DECIDED_IN_STUDIO: once the approval is resolved outside Slack, the next DM runs (lens #5967 P2)", async () => {
    const f = await serve({ dm: true, flatDm: true }); await f.start();
    f.interrupts[0] = { ...f.interrupts[0]!, status: "resolved" };
    expect((await f.event("Ev-two", "1700000000.200")).status).toBe(200); await f.settle();
    expect(f.runs).toHaveLength(2);
  });

  it("FLAT_DM_APPROVAL_EXPIRED: once the approval expires undecided, the next DM runs (lens #5967 P2)", async () => {
    const f = await serve({ dm: true, flatDm: true });
    f.state.expiresAt = new Date(Date.now() + 1_500).toISOString(); await f.start();
    await new Promise(resolve => setTimeout(resolve, 1_700));
    expect((await f.event("Ev-two", "1700000000.200")).status).toBe(200); await f.settle();
    expect(f.runs).toHaveLength(2);
  });

  it("FLAT_DM_APPROVAL_STUDIO_UNREADABLE: when Studio cannot confirm the approval, a new DM stays gated with the fixed reply (lens #5974 P3)", async () => {
    const f = await serve({ dm: true, flatDm: true }); await f.start();
    f.state.failInterruptReads = true;
    expect((await f.event("Ev-two", "1700000000.200")).status).toBe(200); await f.settle();
    expect(f.runs).toHaveLength(1);
    expect(f.posts).toContainEqual(expect.objectContaining({ path: "/api/chat.postMessage",
      body: { channel: "D-one", text: "Waiting for the approval above. Decide it first, then send your message again." } }));
    // Failing closed is temporary: once Studio answers again (still pending here), it keeps gating, and a deleted one clears.
    f.state.failInterruptReads = false;
    expect((await f.event("Ev-three", "1700000000.300")).status).toBe(200); await f.settle();
    expect(f.runs).toHaveLength(1);
  });

  it("FLAT_DM_APPROVAL_DELETED: an approval Studio no longer has (404) stops gating the DM (lens #6005 P2)", async () => {
    const f = await serve({ dm: true, flatDm: true }); await f.start();
    f.interrupts.splice(0, 1);
    expect((await f.event("Ev-two", "1700000000.200")).status).toBe(200); await f.settle();
    expect(f.runs).toHaveLength(2);
  });

  it("FLAT_DM_APPROVAL_GENERIC_404: only Studio's interrupt_not_found clears the gate; another 404 keeps the DM waiting (lens #6111 P3, #6163 P2-3)", async () => {
    const f = await serve({ dm: true, flatDm: true }); await f.start();
    f.state.generic404 = true;
    expect((await f.event("Ev-two", "1700000000.200")).status).toBe(200); await f.settle();
    expect(f.runs).toHaveLength(1);
    expect(f.posts).toContainEqual(expect.objectContaining({ path: "/api/chat.postMessage",
      body: { channel: "D-one", text: "Waiting for the approval above. Decide it first, then send your message again." } }));
  });

  it("FLAT_DM_APPROVAL_DECIDE_FAILED: a decision that fails keeps the DM waiting and its buttons usable (lens #5967 P3)", async () => {
    const f = await serve({ dm: true, flatDm: true }); await f.start();
    f.state.failResolve = true;
    expect((await f.interact(f.payload())).status).toBe(200); await f.settle();
    expect((await f.event("Ev-two", "1700000000.200")).status).toBe(200); await f.settle();
    expect(f.runs).toHaveLength(1);
    f.state.failResolve = false;
    expect((await f.interact(f.payload())).status).toBe(200); await f.settle();
    expect(f.interrupts[0]?.status).toBe("resolved");
    expect((await f.event("Ev-three", "1700000000.300")).status).toBe(200); await f.settle();
    expect(f.runs).toHaveLength(2);
  });
});
