// Synthetic authorization boundaries over the real serve front, proxy, Studio worker and SQLite store.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioDevStore } from "@omega/studio";
import type { StudioChangeFrame, StudioReceiptList, StudioThread } from "@omega/studio-protocol";
import { applyStudioChangeFrame, EMPTY_STUDIO_PROJECT_STATE, parseStudioChangeFrame, StudioClient } from "@omega/studio-protocol/client";
import { afterEach, expect, it, vi } from "vitest";
import { receiptRoutes, serveChangeStream, studioChangeHub, StudioOpenStreams, StudioReceiptLog, type StudioChangeListener, type StudioRouteContext } from "@omega/studio/testing";
import { startAgentServer } from "./agent-server.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-receipt-change-scope-token-000000000000000";
const at = "2026-01-01T00:00:00.000Z";
const forged = { "x-omega-thread-scope": JSON.stringify({ owner: "bob" }) };
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

// Header identities are deterministic test credentials, not a production authentication example.
const POLICY = `
  export const auth = {
    authenticate: ({ headers }) => ({ kind: 'user', id: typeof headers['x-fixture-user'] === 'string' ? headers['x-fixture-user'] : 'alice' }),
    auth: { '*': request => {
      const user = request.principal.id;
      if (['createThread', 'copyThread'].includes(request.operationId)) return { allow: true, metadata: { owner: user } };
      if (['listReceipts', 'streamChanges'].includes(request.operationId)) {
        if (user === 'plain') return { allow: true };
        if (user === 'bad') return { allow: true, filter: { owner: 5 } };
        if (user === 'huge') return { allow: true, filter: Object.fromEntries(Array.from({ length: 9 }, (_, i) => ['k' + i, 'v'])) };
        return { allow: true, filter: { owner: user } };
      }
      return { allow: true };
    } }
  };
`;

async function fixture(withPolicy = true) {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "receipt-change-scope-http-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "entries/review.ts"), `
    import { approvalStep, createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep } from '@omega/core';
    export const workflow = defineWorkflow({ id: 'review', name: 'Review', steps: [inputStep('input'),
      approvalStep('review', { approvalId: 'review', reason: 'Fixture approval' }), outputStep('final')] });
    export const app = createOmega({ trace: new InMemoryTraceSink() });
  `);
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [
      { id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" },
      { id: "review", kind: "workflow", module: "./entries/review.ts", export: "workflow" }
    ],
    ...(withPolicy ? { auth: { path: "./auth.mjs:auth" } } : {})
  }));
  if (withPolicy) await writeFile(path.join(dir, "auth.mjs"), POLICY);
  const storePath = path.join(dir, "runs.sqlite");
  const seed = await StudioDevStore.open({ location: storePath });
  seed.threads.create({ id: "planted", entryId: null, name: "planted", metadata: { owner: "alice" }, createdAt: at, updatedAt: at });
  seed.close();
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath, env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const call = (method: string, pathname: string, user: string | undefined, body?: unknown, extra: Record<string, string> = {}) => fetch(server.url + pathname, {
    method, headers: { authorization: `Bearer ${TOKEN}`, ...(user === undefined ? {} : { "x-fixture-user": user }),
      ...(body === undefined ? {} : { "content-type": "application/json" }), ...extra },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15_000)
  });
  const create = async (user: string | undefined) => {
    const response = await call("POST", "/studio/v1/threads", user, { metadata: { owner: "caller-controlled" } });
    expect(response.status).toBe(201);
    return (await response.json()).id as string;
  };
  const run = async (user: string | undefined, threadId: string | null, entry = "greet") => {
    const response = await call("POST", threadId === null ? "/studio/v1/runs" : `/studio/v1/threads/${encodeURIComponent(threadId)}/runs`,
      user, { entry, input: "Ada" });
    expect(response.status).toBe(200);
    const body = await response.json() as { id: string; status: string; threadId: string | null };
    expect(body.status).toBe(entry === "review" ? "waiting" : "succeeded");
    expect(body.threadId).toBe(threadId);
    expect(response.headers.get("studio-receipt-id")).toBeTruthy();
    return body.id;
  };
  const receipts = async (user: string | undefined, query = "", extra: Record<string, string> = {}) => {
    const response = await call("GET", `/studio/v1/receipts${query}`, user, undefined, extra);
    expect(response.status).toBe(200);
    return await response.json() as StudioReceiptList;
  };
  const follow = async (user: string | undefined, extra: Record<string, string> = {}) => {
    const client = new StudioClient({ baseUrl: server.url, token: TOKEN, fetch: (input, init) => {
      const headers = new Headers(init?.headers);
      if (user !== undefined) headers.set("x-fixture-user", user);
      for (const [name, value] of Object.entries(extra)) headers.set(name, value);
      return fetch(input, { ...init, headers });
    } });
    const held = { state: EMPTY_STUDIO_PROJECT_STATE, frames: [] as StudioChangeFrame[], errors: [] as unknown[] };
    const stream = client.openStream("/studio/v1/changes/stream", { onFrame: frame => {
      const change = parseStudioChangeFrame(frame);
      if (change === undefined) return;
      held.frames.push(change);
      held.state = applyStudioChangeFrame(held.state, change);
    }, onReconnect: (_attempt, error) => { held.errors.push(error); } }, true);
    const done = stream.done.catch(error => { held.errors.push(error); });
    cleanups.push(async () => { stream.close(); await done; });
    await expect.poll(() => held.frames.length, { timeout: 5_000 }).toBeGreaterThan(0);
    expect(held.errors).toEqual([]);
    return held;
  };
  return { call, create, run, receipts, follow, storePath };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
async function populate(f: Fixture, entry = "greet") {
  const aliceThread = await f.create("alice"), bobThread = await f.create("bob");
  const alice = await f.run("alice", aliceThread, entry), bob = await f.run("bob", bobThread, entry);
  const planted = await f.run("alice", "planted", entry), stateless = await f.run("alice", null, entry);
  const preset = await f.call("POST", "/studio/v1/entries/greet/presets", "alice", { name: "Unlinked receipt fixture", config: {} });
  expect(preset.status).toBe(201);
  return { aliceThread, bobThread, alice, bob, planted, stateless, all: [alice, bob, planted, stateless].sort() };
}
const receiptIds = (list: StudioReceiptList) => list.receipts.map(item => item.id).sort();
const receiptRuns = (list: StudioReceiptList) => list.receipts.flatMap(item => item.runId === null ? [] : [item.runId]).sort();

it("receipt lists scope thread-only and run-linked receipts before limits and totals, intersecting query filters", async () => {
  const f = await fixture(), rows = await populate(f);
  const alice = await f.receipts("alice"), bob = await f.receipts("bob"), plain = await f.receipts("plain");
  expect(receiptRuns(alice)).toEqual([rows.alice]);
  expect(receiptRuns(bob)).toEqual([rows.bob]);
  expect(alice.receipts.map(item => item.operationId).sort()).toEqual(["createThread", "createThreadRun"]);
  expect(alice.receipts.every(item => item.threadId === rows.aliceThread)).toBe(true);
  expect(alice.total).toBe(2);
  expect(bob.total).toBe(2);
  expect(await f.receipts("nobody")).toMatchObject({ receipts: [], total: 0 });
  expect(receiptRuns(plain)).toEqual(rows.all);
  expect(plain.receipts.some(item => item.operationId === "createPreset" && item.runId === null && item.threadId === null)).toBe(true);
  expect(receiptIds(await f.receipts("alice", "", forged))).toEqual(receiptIds(alice));
  expect(await f.receipts("plain", "", forged)).toEqual(plain);
  const limited = await f.receipts("alice", "?limit=1");
  expect(limited.receipts.map(item => item.runId)).toEqual([rows.alice]);
  expect(limited.total).toBe(2);
  for (const query of [`?runId=${rows.bob}`, `?threadId=${rows.bobThread}`, `?runId=${rows.stateless}`, "?threadId=planted"]) {
    expect(await f.receipts("alice", query)).toMatchObject({ receipts: [], total: 2 });
  }
  expect(receiptRuns(await f.receipts("alice", `?runId=${rows.alice}`))).toEqual([rows.alice]);
}, 60_000);

it("receipt scope reads current stamps and excludes missing-parent receipts", async () => {
  const f = await fixture(), thread = await f.create("alice"), runId = await f.run("alice", thread);
  expect(receiptRuns(await f.receipts("alice"))).toEqual([runId]);
  const store = await StudioDevStore.open({ location: f.storePath });
  try {
    store.threads.update(thread, { metadata: { owner: "bob", "omega:stamped": ["owner"] } }, at);
    expect(await f.receipts("alice")).toMatchObject({ receipts: [], total: 0 });
    expect(receiptRuns(await f.receipts("bob"))).toEqual([runId]);
    store.threads.delete(thread);
    expect(await f.receipts("bob")).toMatchObject({ receipts: [], total: 0 });
    expect(receiptRuns(await f.receipts("plain"))).toEqual([runId]);
  } finally { store.close(); }
}, 60_000);

it("change snapshots and live batches scope runs, nested threads, interrupts and removed ids", async () => {
  const f = await fixture(), rows = await populate(f, "review");
  const alice = await f.follow("alice", forged), bob = await f.follow("bob"), nobody = await f.follow("nobody");
  const plain = await f.follow("plain", forged);
  expect(Object.keys(alice.state.runs)).toEqual([rows.alice]);
  expect(Object.keys(alice.state.threads)).toEqual([rows.aliceThread]);
  expect(Object.values(alice.state.interrupts).map(item => item.runId)).toEqual([rows.alice]);
  expect(Object.keys(bob.state.runs)).toEqual([rows.bob]);
  expect(Object.keys(nobody.state.runs)).toEqual([]);
  expect(Object.keys(nobody.state.threads)).toEqual([]);
  expect(Object.keys(nobody.state.interrupts)).toEqual([]);
  expect(Object.keys(plain.state.runs).sort()).toEqual(rows.all);
  const hidden = [rows.bob, rows.bobThread, rows.planted, rows.stateless, "planted", ...Object.keys(bob.state.interrupts)];
  const laterBob = await f.run("bob", rows.bobThread, "review");
  const laterPlanted = await f.run("alice", "planted", "review"), laterStateless = await f.run("alice", null, "review");
  const laterAlice = await f.run("alice", rows.aliceThread, "review");
  await expect.poll(() => alice.state.runs[laterAlice]?.status, { timeout: 5_000 }).toBe("waiting");
  await expect.poll(() => bob.state.runs[laterBob]?.status, { timeout: 5_000 }).toBe("waiting");
  await expect.poll(() => plain.state.runs[laterStateless]?.status, { timeout: 5_000 }).toBe("waiting");
  expect(Object.keys(alice.state.runs).sort()).toEqual([rows.alice, laterAlice].sort());
  for (const thread of [rows.bobThread, "planted"]) {
    expect((await f.call("DELETE", `/studio/v1/threads/${thread}`, "plain")).status).toBe(200);
  }
  expect((await f.call("PATCH", `/studio/v1/threads/${rows.aliceThread}`, "alice", { name: "After removals" })).status).toBe(200);
  await expect.poll(() => alice.state.threads[rows.aliceThread]?.name, { timeout: 5_000 }).toBe("After removals");
  expect((await f.call("DELETE", `/studio/v1/threads/${rows.aliceThread}`, "alice")).status).toBe(200);
  await expect.poll(() => Object.keys(alice.state.threads), { timeout: 5_000 }).toEqual([]);
  expect(alice.frames.some(frame => frame.kind === "studio.changes" && frame.removedThreadIds.includes(rows.aliceThread))).toBe(true);
  for (const id of [...hidden, laterBob, laterPlanted, laterStateless]) expect(JSON.stringify(alice.frames)).not.toContain(id);
  expect(alice.errors).toEqual([]);
  expect(bob.errors).toEqual([]);
}, 60_000);

it("change emission checks current stamps and omits out-of-scope lineage parents", async () => {
  const f = await fixture(), rows = await populate(f);
  const copy = await f.call("POST", `/studio/v1/threads/${rows.bobThread}/copy`, "alice", {});
  expect(copy.status).toBe(201);
  const copied = await copy.json() as StudioThread;
  expect(copied.runs.length).toBeGreaterThan(0);
  const alice = await f.follow("alice");
  expect(alice.state.threads[copied.id]?.runs.length).toBeGreaterThan(0);
  expect(JSON.stringify(alice.frames)).not.toContain(rows.bob);
  const store = await StudioDevStore.open({ location: f.storePath });
  try {
    store.threads.update(rows.aliceThread, { metadata: { owner: "bob", "omega:stamped": ["owner"] } }, "2026-01-02T00:00:00.000Z");
    const hidden = await f.run("bob", rows.aliceThread);
    expect((await f.call("PATCH", `/studio/v1/threads/${copied.id}`, "alice", { name: "Emission barrier" })).status).toBe(200);
    await expect.poll(() => alice.state.threads[copied.id]?.name, { timeout: 5_000 }).toBe("Emission barrier");
    expect(JSON.stringify(alice.frames)).not.toContain(hidden);
    const fresh = await f.follow("alice");
    expect(fresh.state.runs[rows.alice]).toBeUndefined();
    expect(fresh.state.threads[rows.aliceThread]).toBeUndefined();
  } finally { store.close(); }
}, 60_000);

it("malformed receipt and change filters return 403 before any list or stream identifiers", async () => {
  const f = await fixture(), rows = await populate(f);
  const ids = [...rows.all, rows.aliceThread, rows.bobThread, ...receiptIds(await f.receipts("plain"))];
  for (const user of ["bad", "huge"]) for (const pathname of ["/studio/v1/receipts", "/studio/v1/changes/stream"]) {
    const response = await f.call("GET", pathname, user);
    expect(response.status).toBe(403);
    expect(response.headers.get("content-type")).not.toContain("text/event-stream");
    const body = await response.text();
    for (const id of ids) expect(body).not.toContain(id);
    expect(body).not.toContain('"receipts":');
    expect(body).not.toContain("studio.snapshot");
  }
}, 60_000);

it("without an authorization handler both feeds remain unscoped and ignore client scope headers", async () => {
  const f = await fixture(false), rows = await populate(f, "review");
  const plain = await f.receipts(undefined);
  expect(receiptRuns(plain)).toEqual(rows.all);
  expect(await f.receipts(undefined, "", forged)).toEqual(plain);
  const follower = await f.follow(undefined, forged);
  expect(Object.keys(follower.state.runs).sort()).toEqual(rows.all);
  expect(Object.keys(follower.state.threads).sort()).toEqual([rows.aliceThread, rows.bobThread, "planted"].sort());
  expect(Object.values(follower.state.interrupts).map(item => item.runId).sort()).toEqual(rows.all);
  const later = await f.run(undefined, null, "review");
  await expect.poll(() => follower.state.runs[later]?.status, { timeout: 5_000 }).toBe("waiting");
  expect(follower.errors).toEqual([]);
}, 60_000);

it("receipt lists exclude cross-owner copy lineage before totals and limits without changing receipt bytes", async () => {
  const f = await fixture(), rows = await populate(f);
  for (const [user, ownThread, otherThread] of [
    ["alice", rows.aliceThread, rows.bobThread], ["bob", rows.bobThread, rows.aliceThread]
  ] as const) {
    const before = await f.receipts(user);
    const copy = async (source: string) => {
      const response = await f.call("POST", `/studio/v1/threads/${source}/copy`, user, { name: "Receipt lineage fixture" });
      expect(response.status).toBe(201);
      const receiptId = response.headers.get("studio-receipt-id");
      expect(receiptId).toBeTruthy();
      const thread = await response.json() as StudioThread;
      expect(thread.metadata.owner).toBe(user);
      expect(thread.runs.length).toBeGreaterThan(0);
      return { receiptId, thread };
    };
    const same = await copy(ownThread), cross = await copy(otherThread);
    const plain = await f.receipts("plain");
    const sameReceipt = plain.receipts.find(item => item.id === same.receiptId);
    const crossReceipt = plain.receipts.find(item => item.id === cross.receiptId);
    expect(sameReceipt).toMatchObject({ threadId: same.thread.id, detail: { fromThreadId: ownThread } });
    expect(crossReceipt).toMatchObject({ threadId: cross.thread.id, detail: { fromThreadId: otherThread } });
    const scoped = await f.receipts(user);
    expect(scoped.receipts).toContainEqual(sameReceipt);
    expect(receiptIds(scoped)).not.toContain(cross.receiptId);
    expect(JSON.stringify(scoped)).not.toContain(otherThread);
    expect(scoped.total).toBe(before.total + 1);
    expect(await f.receipts(user, "?limit=1")).toEqual({ receipts: [sameReceipt], total: scoped.total });
    expect(await f.receipts(user, `?threadId=${cross.thread.id}`)).toEqual({ receipts: [], total: scoped.total });
    // Unscoped access still returns the original complete hashed receipt, not a redacted substitute.
    expect((await f.receipts("plain")).receipts.find(item => item.id === cross.receiptId)).toEqual(crossReceipt);
  }
}, 60_000);

it("receipt scope checks writer-defined run references but leaves user detail and hashes intact", async () => {
  // Synthetic receipts isolate every structural field, including the fork plan's duplicate source run id.
  const receipts = await StudioReceiptLog.open(":memory:", () => new Date(at));
  try {
    const append = (detail: Parameters<StudioReceiptLog["append"]>[0]["detail"]) => receipts.append({
      action: "run.fork", operationId: "forkRun", summary: "Synthetic structural reference fixture", threadId: "alice-thread", detail
    });
    const own = await append({ parentRunId: "alice-run", plan: { runId: "alice-run" },
      deletedRunIds: [], keptRunIds: ["alice-run"], reason: "bob-run", answer: { runId: "bob-run" } });
    const excluded = await Promise.all([
      append({ parentRunId: "bob-run" }), append({ parentRunId: "missing-run" }),
      append({ deletedRunIds: ["alice-run", "bob-run"] }), append({ keptRunIds: ["alice-run", "bob-run"] }),
      append({ parentRunId: "alice-run", plan: { runId: "bob-run" } }), append({ fromThreadId: "bob-thread" })
    ]);
    const all = await receipts.list();
    let result: StudioReceiptList | undefined;
    const scope = JSON.stringify({ owner: "alice" });
    const context = {
      req: { headers: { "x-omega-thread-scope": scope }, rawHeaders: ["x-omega-thread-scope", scope] },
      url: new URL("http://fixture.invalid/studio/v1/receipts?limit=1"),
      reply: { json: (_status: number, body: unknown) => { result = body as StudioReceiptList; } },
      state: { identity: { mode: "serve" }, calls: { contentLane: "on" }, controls: { receipts }, devStore: { threads: {
        linkOf: (id: string) => id === "alice-run" ? { threadId: "alice-thread" } : id === "bob-run" ? { threadId: "bob-thread" } : undefined,
        get: (id: string) => id === "alice-thread" ? { metadata: { owner: "alice", "omega:stamped": ["owner"] } } : undefined
      } } }
    } as unknown as StudioRouteContext;
    await receiptRoutes.find(route => route.operationId === "listReceipts")!.handle(context);
    expect(result).toEqual({ receipts: [all.receipts.find(item => item.id === own.id)], total: 1 });
    for (const receipt of excluded) expect(receiptIds(result!)).not.toContain(receipt.id);
    expect(await receipts.get(own.id)).toEqual(own);
    expect(await receipts.list()).toEqual(all);
    expect((await receipts.verify()).ok).toBe(true);
  } finally { receipts.close(); }
});

it.each(["writer end", "response destroyed"] as const)("pending scoped change batches do no store reads after %s", async closeMode => {
  // Deterministic lifecycle fixture: real emitter/writer, controlled hub delivery, no HTTP or wall-clock sleeps.
  vi.useFakeTimers();
  const streams = new StudioOpenStreams();
  const writes: string[] = [];
  const response = {
    destroyed: false, writableEnded: false, writableLength: 0,
    writeHead() { return response; }, flushHeaders() {}, once() { return response; },
    write(chunk: string) { writes.push(chunk); return true; },
    end() { response.writableEnded = true; return response; },
    destroy() { response.destroyed = true; return response; }
  };
  const get = vi.fn(() => ({ metadata: { owner: "alice", "omega:stamped": ["owner"] } }));
  const linkOf = vi.fn(() => ({ threadId: "alice-thread" }));
  const scope = JSON.stringify({ owner: "alice" });
  const context = {
    req: { headers: { "x-omega-thread-scope": scope }, rawHeaders: ["x-omega-thread-scope", scope] },
    reply: { stream: () => response },
    state: { identity: { mode: "serve" }, calls: { contentLane: "on" }, heartbeatMs: 0, streams, devStore: { threads: { get, linkOf } } }
  } as unknown as StudioRouteContext;
  let deliver!: StudioChangeListener;
  const close = vi.fn();
  const open = vi.spyOn(studioChangeHub(context.state), "open").mockImplementation(async listener => {
    deliver = listener;
    return { snapshot: { kind: "studio.snapshot", epoch: "fixture", seq: 0, runs: [], threads: [], interrupts: [] }, close };
  });
  const delta = (seq: number): Parameters<StudioChangeListener>[0] => ({
    kind: "studio.changes", epoch: "fixture", seq,
    runs: [{ id: "alice-run", threadId: "alice-thread", entryId: null, status: "succeeded", toolCallWaiting: false,
      attempt: 1, lastCheckpointId: null, updatedAt: at }],
    threads: [], interrupts: [], removedRunIds: [], removedThreadIds: [], removedInterruptIds: []
  });
  try {
    await serveChangeStream(context);
    deliver(delta(1));
    vi.advanceTimersByTime(40);
    expect(get).toHaveBeenCalled();
    expect(linkOf).toHaveBeenCalled();
    expect(writes.join("")).toContain('"id":"alice-run"');
    get.mockClear(); linkOf.mockClear();
    deliver(delta(2));
    expect(vi.getTimerCount()).toBe(1);
    expect(get).not.toHaveBeenCalled();
    if (closeMode === "writer end") streams.closeAll(); else response.destroyed = true;
    const written = [...writes];
    get.mockImplementation(() => { throw new Error("store closed"); });
    linkOf.mockImplementation(() => { throw new Error("store closed"); });
    // A queued projection after disposal would throw synchronously from the timer callback.
    expect(() => vi.advanceTimersByTime(100)).not.toThrow();
    expect(get).not.toHaveBeenCalled();
    expect(linkOf).not.toHaveBeenCalled();
    expect(writes).toEqual(written);
    expect(vi.getTimerCount()).toBe(0);
    streams.closeAll();
    expect(close).toHaveBeenCalledTimes(1);
  } finally {
    streams.closeAll(); open.mockRestore(); vi.clearAllTimers(); vi.useRealTimers();
  }
});
