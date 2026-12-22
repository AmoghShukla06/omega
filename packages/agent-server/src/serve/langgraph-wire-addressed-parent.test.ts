// WA27: an addressed bridge state names the next distinct checkpoint in wire history,
// not its older Omega twin or a run marker (test/langgraph-sdk-conformance.md, get_state).
import { canonicalJson } from "@omega/core";
import {
  parseStudioThreadHistoryBody, parseStudioThreadHistoryQuery, STUDIO_HISTORY_ORDER, StudioProtocolError,
  type JsonObject, type StudioCheckpointState, type StudioHistoryPage, type StudioLangGraphCheckpointRef, type StudioThreadState
} from "@omega/studio-protocol";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { startAgentServer } from "./agent-server.js";
import * as proxy from "./proxy.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-langgraph-addressed-parent-token-00000000000000";
const OWNER = "fixture-owner";
const READER = "fixture-reader";
// Its first thread-history decision is allowed, every later one refused.
const LATE_READER = "fixture-reader-later-refused";
const THREAD = "77100000-0000-4000-8000-000000000027";
const STUDIO = `/studio/v1/threads/${THREAD}`;
const WIRE = `/threads/${THREAD}`;
const cleanups: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanups.splice(0).reverse()) await close();
});

// The two records of the update share a native row. The waiting boundary has none.
const nativeRef = (checkpoint_id: string): StudioLangGraphCheckpointRef => ({
  thread_id: THREAD, checkpoint_ns: "", checkpoint_id, checkpoint_map: null
});
const row = (id: string, phase: StudioCheckpointState["checkpoint"]["phase"], step: number, second: number, nativeId?: string, nativeParent?: string): StudioCheckpointState => {
  const runId = phase === "finished" || id === "u-after" ? "update-run" : "prior-run";
  const createdAt = `2026-01-01T00:00:0${second}.000Z`;
  return {
    runId, threadId: THREAD,
    checkpoint: { id, phase, state: {}, nextNodeIds: [], superstep: step, createdAt, completedNodeIds: [], scheduledNodeIds: [], matchedEdgeIds: [] },
    metadata: { source: "loop", step, run_id: runId },
    ...(nativeId === undefined ? {} : { native: {
      values: { count: step }, next: [], checkpoint: nativeRef(nativeId),
      metadata: { source: nativeId === "N3" ? "update" : "loop", step, parents: {} },
      created_at: nativeId === "N3" ? "2026-01-01T00:00:04.000Z" : createdAt,
      parent_checkpoint: nativeParent === undefined ? null : nativeRef(nativeParent), tasks: [], interrupts: []
    } })
  };
};
const DEFAULT_HISTORY = [
  row("u-fin", "finished", 3, 5, "N3", "N2"), row("u-after", "after_superstep", 3, 4, "N3", "N2"),
  row("w", "waiting", 2, 3), row("b", "after_superstep", 2, 2, "N2", "N1"), row("a", "after_superstep", 1, 1, "N1")
];
/** The fabricated thread's Studio history, newest first (each test sets it through serve). */
let HISTORY: readonly StudioCheckpointState[] = DEFAULT_HISTORY;
/** The GET history pages Studio answered (the addressed state's parent lookup reads GET pages). */
let historyGets = 0;
const missing = (id: string) => new StudioProtocolError("checkpoint_not_found", "Checkpoint not in thread history", 404, { threadId: THREAD, checkpointId: id });

function historyPage(query: ReturnType<typeof parseStudioThreadHistoryQuery>): StudioHistoryPage {
  const { before, checkpoint, limit, metadata } = query;
  const cursor = before ?? checkpoint;
  let start = 0;
  if (cursor !== undefined) {
    const index = HISTORY.findIndex(item => before === undefined
      ? item.native?.checkpoint.checkpoint_ns === "" && item.native.checkpoint.checkpoint_id === checkpoint
      : item.checkpoint.id === before);
    if (index < 0) throw missing(cursor);
    start = index + (before === undefined ? 0 : 1);
  }
  const tail = HISTORY.slice(start).filter(item => {
    const matchable: JsonObject = { ...item.native?.metadata };
    return Object.entries(metadata ?? {}).every(([key, value]) => Object.hasOwn(matchable, key) && canonicalJson(matchable[key]!) === canonicalJson(value));
  });
  const items = tail.slice(0, limit);
  return { order: STUDIO_HISTORY_ORDER, items, before: tail.length > limit ? items.at(-1)!.checkpoint.id : null };
}

function addressedState(id: string | null): StudioThreadState {
  const item = id === null ? HISTORY[0]! : HISTORY.find(row => row.checkpoint.id === id);
  if (item === undefined) throw missing(id!);
  const { runId, checkpoint, native } = item;
  return {
    threadId: THREAD, runId, ...(native === undefined ? {} : { native }),
    state: {
      runId, threadId: THREAD, status: checkpoint.phase === "finished" ? "succeeded" : checkpoint.phase === "waiting" ? "waiting" : "running",
      checkpointId: checkpoint.id, phase: checkpoint.phase, superstep: checkpoint.superstep,
      values: checkpoint.state, next: checkpoint.nextNodeIds, completed: checkpoint.completedNodeIds, output: null
    }
  };
}

const AUTH = `
  export const auth = {
    authenticate: ({ headers }) => {
      const key = headers['x-api-key'];
      return key === '${OWNER}' || key === '${READER}' || key === '${LATE_READER}' ? { kind: 'user', id: key } : undefined;
    },
    auth: { '*': request => {
      const history = request.operationId === 'getThreadHistory' || request.operationId === 'queryThreadHistory';
      if (history && request.principal.id === '${LATE_READER}') {
        globalThis.__wa27LateDecisions = (globalThis.__wa27LateDecisions ?? 0) + 1;
        if (globalThis.__wa27LateDecisions > 1) return { allow: false, status: 403, reason: 'History refused after the first page' };
      }
      return history && request.principal.id === '${READER}' ? { allow: false, status: 403, reason: 'History refused' } : { allow: true };
    } }
  };
`;

async function serve(history: readonly StudioCheckpointState[] = DEFAULT_HISTORY) {
  HISTORY = history;
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "langgraph-addressed-parent-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }], auth: { path: "./auth.mjs:auth" }
  }));
  await writeFile(path.join(dir, "auth.mjs"), AUTH);
  const server = await startAgentServer({
    projectPath: dir, port: 0, token: TOKEN, storePath: path.join(dir, "runs.sqlite"), env: { ...process.env, OMEGA_RUN_SOURCE: "check" }
  });
  cleanups.push(() => server.close());
  const realFetch = globalThis.fetch;
  const call = (method: string, route: string, body?: unknown, key = OWNER) => realFetch(server.url + route, {
    method, headers: { "x-api-key": key, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(20_000)
  });
  const created = await call("POST", "/threads", { thread_id: THREAD, metadata: { graph_id: "greet" } });
  expect(created.status).toBe(200);
  expect(await created.json()).toMatchObject({ thread_id: THREAD });

  // Redirect only the fabricated thread's admitted state/history. Everything else uses the real Studio.
  const targets = (url: URL) => url.pathname === `${STUDIO}/state` || url.pathname === `${STUDIO}/history`;
  const fake = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://127.0.0.1");
    const send = (status: number, body: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    try {
      if (url.pathname === `${STUDIO}/state` && req.method === "GET") {
        send(200, addressedState(url.searchParams.get("checkpointId"))); return;
      }
      if (url.pathname === `${STUDIO}/history` && (req.method === "GET" || req.method === "POST")) {
        const text = req.method === "POST" ? await Array.fromAsync(req.setEncoding("utf8")) : [];
        if (req.method === "GET") historyGets += 1;
        const query = req.method === "POST" ? parseStudioThreadHistoryBody(JSON.parse(text.join("")), THREAD) : parseStudioThreadHistoryQuery(url.searchParams);
        send(200, historyPage(query)); return;
      }
      send(404, { error: { code: "not_found" } });
    } catch (error) {
      if (error instanceof StudioProtocolError) send(error.status, error.toJSON());
      else send(500, { error: String(error) });
    }
  });
  await new Promise<void>((resolve, reject) => fake.once("error", reject).listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve, reject) => fake.close(error => error ? reject(error) : resolve())));
  const { address: host, port } = fake.address() as AddressInfo;
  const origin = `http://${host}:${port}`;
  const forward = proxy.forwardRequest;
  vi.spyOn(proxy, "forwardRequest").mockImplementation((req, res, options) => {
    const url = new URL(options.upstream.path ?? req.url!, origin);
    return forward(req, res, targets(url) ? { ...options, upstream: { ...options.upstream, host, port } } : options);
  });
  vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    return realFetch(targets(url) ? origin + url.pathname + url.search : input, init);
  });
  return call;
}

type WireState = { checkpoint: { checkpoint_id: string }; parent_checkpoint: { checkpoint_id: string } | null };

it.each([
  { form: "GET by id", method: "GET", route: `${WIRE}/state/u-fin`, body: undefined },
  { form: "POST by config", method: "POST", route: `${WIRE}/state/checkpoint`, body: { checkpoint: { checkpoint_id: "u-fin" } } }
])("WA27-$form: addressed state names the next distinct native checkpoint's Omega id", { timeout: 60_000 }, async ({ method, route, body }) => {
  const call = await serve();
  const history = await call("POST", `${WIRE}/history`, { limit: 3 });
  expect(history.status).toBe(200);
  const rows: WireState[] = await history.json();
  expect(rows.map(row => row.checkpoint.checkpoint_id)).toEqual(["u-fin", "b", "a"]);
  const result = await call(method, route, body);
  expect(result.status).toBe(200);
  const state: WireState = await result.json();
  expect(state.checkpoint.checkpoint_id).toBe("u-fin");
  expect(state.parent_checkpoint?.checkpoint_id).toBe(rows[1]!.checkpoint.checkpoint_id);
});

it("WA27-refusal: addressed state has null parent when its separate history read is refused", { timeout: 60_000 }, async () => {
  const call = await serve();
  const denied = await call("GET", `${STUDIO}/history`, undefined, READER);
  expect(denied.status).toBe(403);
  await denied.text();
  const result = await call("GET", `${WIRE}/state/u-fin`, undefined, READER);
  expect(result.status).toBe(200);
  expect(await result.json()).toMatchObject({ checkpoint: { checkpoint_id: "u-fin" }, parent_checkpoint: null });
});

// The lookup's rule and bounds (README: at most 9 Studio pages of 8 rows; a refused read answers null).
const markers = (count: number) => Array.from({ length: count }, (_, index) => row(`m${index}`, index % 2 === 0 ? "waiting" : "finished", 2, 3));
const update = () => [row("u-fin", "finished", 3, 5, "N3", "N2"), row("u-after", "after_superstep", 3, 4, "N3", "N2")];
const prior = () => [row("b", "after_superstep", 2, 2, "N2", "N1"), row("a", "after_superstep", 1, 1, "N1")];

/** The addressed state's parent id (null when absent) and the GET history pages its lookup read. */
async function parentOf(call: Awaited<ReturnType<typeof serve>>, id: string, key = OWNER) {
  historyGets = 0;
  const result = await call("GET", `${WIRE}/state/${id}`, undefined, key);
  expect(result.status).toBe(200);
  const state: WireState = await result.json();
  expect(state.checkpoint.checkpoint_id).toBe(id);
  return { parent: state.parent_checkpoint?.checkpoint_id ?? null, gets: historyGets };
}

it("WA27-older-twin: the older twin of an update names the next distinct native checkpoint, not its newer twin's marker", { timeout: 60_000 }, async () => {
  const call = await serve();
  expect(await parentOf(call, "u-after")).toEqual({ parent: "b", gets: 1 });
});

it("WA27-first: the thread's first checkpoint has no parent", { timeout: 60_000 }, async () => {
  const call = await serve();
  expect(await parentOf(call, "a")).toEqual({ parent: null, gets: 1 });
});

it("WA27-marker-only-page: a page of only markers (no native row) is skipped too, so the parent is on a later page", { timeout: 60_000 }, async () => {
  // Page 1: u-after and 7 markers. Page 2: 8 markers and no native row. Page 3 starts with b.
  const call = await serve([...update(), ...markers(15), ...prior()]);
  expect(await parentOf(call, "u-fin")).toEqual({ parent: "b", gets: 3 });
});

it.each([
  { markers: 70, parent: "b" }, // b is the 72nd row after u-fin, the last row the lookup reads
  { markers: 71, parent: null }, // b is the 73rd row
  { markers: 80, parent: null }
])("WA27-bound: with $markers markers before b the parent is $parent, after 9 pages of 8 rows", { timeout: 60_000 }, async ({ markers: count, parent }) => {
  const call = await serve([...update(), ...markers(count), ...prior()]);
  expect(await parentOf(call, "u-fin")).toEqual({ parent, gets: 9 });
});

it("WA27-later-page-refused: a refusal of a later page of the lookup answers a null parent", { timeout: 60_000 }, async () => {
  const call = await serve([...update(), ...markers(10), ...prior()]);
  expect(await parentOf(call, "u-fin")).toEqual({ parent: "b", gets: 2 });
  const state = globalThis as { __wa27LateDecisions?: number };
  state.__wa27LateDecisions = 0;
  // The first page (u-after and 7 markers) is allowed and holds no parent; the second page's decision is refused.
  expect(await parentOf(call, "u-fin", LATE_READER)).toEqual({ parent: null, gets: 1 });
  expect(state.__wa27LateDecisions).toBe(2);
});
