// WA33: how a wire history page after a bridge cursor finds the cursor's native checkpoint (mounts/langgraph/README.md):
// the lookup is the request's own POST history read and decision, finds the cursor by its Omega id among the newest 1800 Studio rows,
// and ends early, with the same page, when a checkpoint read shows the cursor's native is not that of any row the page lists.
import { canonicalJson } from "@omega/core";
import {
  parseStudioThreadHistoryBody, parseStudioThreadHistoryQuery, STUDIO_HISTORY_ORDER, StudioProtocolError,
  type JsonObject, type StudioCheckpointState, type StudioHistoryPage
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
const TOKEN = "synthetic-langgraph-history-lookup-token-000000000000000";
const SCOPED = "lookup-scoped";
const OUTSIDE = "lookup-outside";
const THREAD = "77100000-0000-4000-8000-0000000003a4";
const STUDIO_HISTORY = `/studio/v1/threads/${THREAD}/history`;
const cleanups: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanups.splice(0).reverse()) await close();
});

const row = (id: string, phase: StudioCheckpointState["checkpoint"]["phase"], step: number, nativeId?: string): StudioCheckpointState => {
  const createdAt = "2026-01-01T00:00:00.000Z";
  return {
    runId: "r", threadId: THREAD,
    checkpoint: { id, phase, state: {}, nextNodeIds: [], superstep: step, createdAt, completedNodeIds: [], scheduledNodeIds: [], matchedEdgeIds: [] },
    metadata: { source: "loop", step, run_id: "r" },
    ...(nativeId === undefined ? {} : { native: {
      values: { count: step }, next: [], checkpoint: { thread_id: THREAD, checkpoint_ns: "", checkpoint_id: nativeId, checkpoint_map: null },
      metadata: { source: "loop", step, parents: {} }, created_at: createdAt, parent_checkpoint: null, tasks: [], interrupts: []
    } })
  };
};
// u-fin and u-after are one native checkpoint (an update); w is a run's waiting marker.
const SMALL = [
  row("u-fin", "finished", 3, "N3"), row("u-after", "after_superstep", 3, "N3"),
  row("w", "waiting", 2), row("b", "after_superstep", 2, "N2"), row("a", "after_superstep", 1, "N1")
];
/** `depth` distinct newer rows, then x-fin and its older twin x-after (NX), then y (`yNative`), then `tail`. */
const deep = (depth: number, tail: StudioCheckpointState[] = [], yNative = "NY") => [
  ...Array.from({ length: depth }, (_, index) => row(`f${index}`, "after_superstep", 10_000 - index, `F${index}`)),
  row("x-fin", "finished", 9, "NX"), row("x-after", "after_superstep", 9, "NX"), row("y", "after_superstep", 8, yNative), ...tail
];
/** 40 rows of one native checkpoint NZ: the request reads 36 of them and lists one. */
const twins = () => Array.from({ length: 40 }, (_, index) => row(`z${index}`, "after_superstep", 7, "NZ"));

type Seen = { method: string; body: JsonObject | undefined; query: string; scope: string | undefined };

function historyPage(history: readonly StudioCheckpointState[], query: ReturnType<typeof parseStudioThreadHistoryQuery>): StudioHistoryPage {
  const { before, checkpoint, limit, metadata } = query;
  const cursor = before ?? checkpoint;
  let start = 0;
  if (cursor !== undefined) {
    // As Studio on a bridge thread: `before` names an Omega id, `checkpoint` a native id (its newest row, inclusive).
    const index = history.findIndex(item => before === undefined
      ? item.native?.checkpoint.checkpoint_ns === "" && item.native.checkpoint.checkpoint_id === checkpoint
      : item.checkpoint.id === before);
    if (index < 0) throw new StudioProtocolError("checkpoint_not_found", "Checkpoint not in thread history", 404, { threadId: THREAD, checkpointId: cursor });
    start = index + (before === undefined ? 0 : 1);
  }
  const tail = history.slice(start).filter(item => Object.entries(metadata ?? {})
    .every(([key, value]) => Object.hasOwn(item.metadata ?? {}, key) && canonicalJson((item.metadata as JsonObject)[key]!) === canonicalJson(value)));
  const items = tail.slice(0, limit);
  return { order: STUDIO_HISTORY_ORDER, items, before: tail.length > limit ? items.at(-1)!.checkpoint.id : null };
}

// History reads: SCOPED gets a thread filter the thread's metadata satisfies, OUTSIDE one it does not.
const AUTH = `
  export const auth = {
    authenticate: ({ headers }) => {
      const key = headers['x-api-key'];
      return key === '${SCOPED}' || key === '${OUTSIDE}' ? { kind: 'user', id: key } : undefined;
    },
    auth: { '*': request => {
      const history = request.operationId === 'getThreadHistory' || request.operationId === 'queryThreadHistory';
      if (!history) return { allow: true };
      return { allow: true, filter: { graph_id: request.principal.id === '${SCOPED}' ? 'greet' : 'other' } };
    } }
  };
`;

/** A serve fixture whose thread's Studio history is `history`; `refuseCheckpoint` makes Studio answer a checkpoint read with that status. */
async function serve(history: readonly StudioCheckpointState[], options: { withAuth?: boolean; refuseCheckpoint?: number } = {}) {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "langgraph-history-lookup-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  if (options.withAuth) {
    await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
      entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }], auth: { path: "./auth.mjs:auth" }
    }));
    await writeFile(path.join(dir, "auth.mjs"), AUTH);
  }
  const server = await startAgentServer({
    projectPath: dir, port: 0, token: TOKEN, storePath: path.join(dir, "runs.sqlite"), env: { ...process.env, OMEGA_RUN_SOURCE: "check" }
  });
  cleanups.push(() => server.close());
  const realFetch = globalThis.fetch;
  const post = (route: string, body: unknown, key = options.withAuth ? SCOPED : TOKEN) => realFetch(server.url + route, {
    method: "POST", headers: { "x-api-key": key, "content-type": "application/json" },
    body: JSON.stringify(body), signal: AbortSignal.timeout(60_000)
  });
  const created = await post("/threads", { thread_id: THREAD, metadata: { graph_id: "greet" } });
  expect(created.status).toBe(200);
  await created.text();

  const seen: Seen[] = [];
  const fake = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://127.0.0.1");
    const send = (status: number, body: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    try {
      if (url.pathname !== STUDIO_HISTORY || (req.method !== "GET" && req.method !== "POST")) { send(404, { error: { code: "not_found" } }); return; }
      const text = req.method === "POST" ? (await Array.fromAsync(req.setEncoding("utf8"))).join("") : "";
      const body = text === "" ? undefined : JSON.parse(text) as JsonObject;
      const scope = req.headers["x-omega-thread-scope"];
      seen.push({ method: req.method!, body, query: url.search, scope: typeof scope === "string" ? scope : undefined });
      const query = req.method === "POST" ? parseStudioThreadHistoryBody(body, THREAD) : parseStudioThreadHistoryQuery(url.searchParams);
      if (query.checkpoint !== undefined && options.refuseCheckpoint !== undefined) {
        send(options.refuseCheckpoint, { error: { code: "invalid_request", message: "refused by the test" } }); return;
      }
      send(200, historyPage(history, query));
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
  vi.spyOn(proxy, "forwardRequest").mockImplementation((req, res, opts) => {
    const url = new URL(opts.upstream.path ?? req.url!, origin);
    return forward(req, res, url.pathname === STUDIO_HISTORY ? { ...opts, upstream: { ...opts.upstream, host, port } } : opts);
  });
  vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    return realFetch(url.pathname === STUDIO_HISTORY ? origin + url.pathname + url.search : input, init);
  });
  return { seen, history: async (body: unknown, key?: string) => {
    const response = await post(`/threads/${THREAD}/history`, body, key);
    const text = await response.text();
    let value: unknown; try { value = JSON.parse(text); } catch { value = text; }
    return { status: response.status, ids: Array.isArray(value) ? (value as Array<{ checkpoint: { checkpoint_id: string } }>).map(item => item.checkpoint.checkpoint_id) : value };
  } };
}

/** Each Studio call as one short label: the main page, a fill page, a lookup page from the newest row or after one, a checkpoint read. */
const calls = (seen: readonly Seen[]) => seen.map(({ method, body }) => method === "GET" ? "fill"
  : body?.checkpoint !== undefined ? `checkpoint:${(body.checkpoint as JsonObject).checkpoint_id}`
    : Object.hasOwn(body ?? {}, "limit") && body!.limit === 200 && body!.metadata === undefined ? `lookup:${String(body!.before ?? "newest")}` : "main");

it("WA33-lookup-scope: under a thread-filter policy the lookup is a POST like the request's own (no scope header, no metadata), never reached from outside", { timeout: 60_000 }, async () => {
  const { seen, history } = await serve(SMALL, { withAuth: true });
  expect(await history({ limit: 1, before: "u-fin", metadata: { run_id: "r" } })).toEqual({ status: 200, ids: ["b"] });
  expect(calls(seen)).toEqual(["main", "lookup:newest", "fill"]);
  expect(seen.filter(call => call.method === "POST").map(call => call.scope)).toEqual([undefined, undefined]);
  expect(seen[1]!.body).toEqual({ limit: 200 });
  seen.length = 0;
  expect((await history({ limit: 1, before: "u-fin" }, OUTSIDE)).status).toBe(404);
  expect(seen).toEqual([]);
});

it.each([
  { form: "marker cursor", body: { limit: 1, before: "w" }, ids: ["b"], studio: ["main", "lookup:newest"] },
  { form: "older-twin cursor", body: { limit: 1, before: "u-after" }, ids: ["b"], studio: ["main", "lookup:newest"] },
  { form: "flat checkpoint-object cursor", body: { limit: 1, before: { thread_id: THREAD, checkpoint_ns: "", checkpoint_id: "u-fin" } }, ids: ["b"],
    studio: ["main", "lookup:newest", "fill"] }
])("WA33-lookup-$form: the page after it lists the next distinct native checkpoint", { timeout: 60_000 }, async ({ body, ids, studio }) => {
  const { seen, history } = await serve(SMALL);
  expect(await history(body)).toEqual({ status: 200, ids });
  expect(calls(seen)).toEqual(studio);
});

it.each([
  { depth: 1799, ids: ["y"] }, // x-fin is the 1800th row: its twin x-after is skipped
  { depth: 1800, ids: ["x-after"] } // x-fin is past the 1800 rows the lookup reads: its twin is listed
])("WA33-lookup-bound: a cursor after $depth newer rows, whose twin is on the page, is read for 9 pages", { timeout: 60_000 }, async ({ depth, ids }) => {
  const { seen, history } = await serve(deep(depth));
  expect(await history({ limit: 1, before: "x-fin" })).toEqual({ status: 200, ids });
  // The checkpoint read finds the cursor itself, whose native NX is listed (x-after): only the full read decides, as before.
  expect(calls(seen)).toEqual(["main", "lookup:newest", "checkpoint:NX",
    ...Array.from({ length: 8 }, (_, index) => `lookup:f${index * 200 + 199}`)]);
});

it("WA33-lookup-past-first-page: a cursor 300 rows down whose twin is on the page is not ruled out, and its second page finds it", { timeout: 60_000 }, async () => {
  const { seen, history } = await serve(deep(300));
  expect(await history({ limit: 1, before: "x-fin" })).toEqual({ status: 200, ids: ["y"] });
  expect(calls(seen)).toEqual(["main", "lookup:newest", "checkpoint:NX", "lookup:f199"]);
});

it("WA33-lookup-above: a checkpoint read whose page lies wholly above the cursor rules nothing out", { timeout: 60_000 }, async () => {
  // NM's newest row m-new is 251 rows above the cursor m-fin (also NM): the read of NM holds neither the cursor nor a row after it.
  const fillers = (prefix: string, count: number, step: number) => Array.from({ length: count }, (_, index) => row(`${prefix}${index}`, "after_superstep", step - index, `${prefix.toUpperCase()}${index}`));
  const { seen, history } = await serve([...fillers("f", 250, 9000), row("m-new", "after_superstep", 8000, "NM"), ...fillers("g", 250, 7000),
    row("m-fin", "finished", 50, "NM"), row("m-after", "after_superstep", 50, "NM"), row("y", "after_superstep", 40, "NY")]);
  expect(await history({ limit: 1, before: "m-fin" })).toEqual({ status: 200, ids: ["y"] });
  expect(calls(seen)).toEqual(["main", "lookup:newest", "checkpoint:NM", "lookup:f199", "lookup:g148"]);
});

it("WA33-lookup-cost: a cursor past the 1800 rows whose native is not on the page ends its lookup after one checkpoint read", { timeout: 60_000 }, async () => {
  const { seen, history } = await serve(deep(1800, twins()));
  expect(await history({ limit: 3, before: "y" })).toEqual({ status: 200, ids: ["z0"] });
  // 11 Studio calls, where the full lookup made 18 (1 main page, 8 fill pages of z-twins, 9 lookup pages): the checkpoint read of NZ
  // starts at z0, a row the request already read, so the cursor y is not an NZ row and its native cannot change the page.
  expect(calls(seen)).toEqual(["main", ...Array.from({ length: 8 }, () => "fill"), "lookup:newest", "checkpoint:NZ"]);
});

it.each([
  { case: "a refused checkpoint read (400, as past Studio's native bound)", history: () => deep(1800, twins()), refuseCheckpoint: 400 },
  { case: "a busy bridge (409)", history: () => deep(1800, twins()), refuseCheckpoint: 409 },
  { case: "the cursor's own native on the page", history: () => deep(1800, twins(), "NZ"), refuseCheckpoint: undefined }
])("WA33-lookup-cost-fallback: with $case the lookup reads on, bounded, with the same page", { timeout: 60_000 }, async ({ history: rows, refuseCheckpoint }) => {
  const { seen, history } = await serve(rows(), { refuseCheckpoint });
  expect(await history({ limit: 3, before: "y" })).toEqual({ status: 200, ids: ["z0"] });
  expect(calls(seen)).toEqual(["main", ...Array.from({ length: 8 }, () => "fill"), "lookup:newest", "checkpoint:NZ",
    ...Array.from({ length: 8 }, (_, index) => `lookup:f${index * 200 + 199}`)]);
});

it("WA33-lookup-skip: a page that lists no native checkpoint reads no lookup", { timeout: 60_000 }, async () => {
  // The page after u-fin lists only i (a failed step with no native row); b is read but not listed, so the cursor's native cannot matter.
  const { seen, history } = await serve([row("u-fin", "finished", 3, "N3"), row("i", "failed", 2), row("b", "after_superstep", 2, "N2"), row("a", "after_superstep", 1, "N1")]);
  expect(await history({ limit: 1, before: "u-fin" })).toEqual({ status: 200, ids: ["i"] });
  expect(calls(seen)).toEqual(["main"]);
});
