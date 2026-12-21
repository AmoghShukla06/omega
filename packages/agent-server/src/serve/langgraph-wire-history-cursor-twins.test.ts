// WA33: a wire history page after an Omega cursor must not repeat its native checkpoint
// (mounts/langgraph/README.md). Studio's `before` uses Omega ids, but bridge `checkpoint` uses native ids.
import { canonicalJson } from "@omega/core";
import {
  parseStudioThreadHistoryBody, parseStudioThreadHistoryQuery, STUDIO_HISTORY_ORDER, StudioProtocolError,
  type JsonObject, type StudioCheckpointState, type StudioHistoryPage
} from "@omega/studio-protocol";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { startAgentServer } from "./agent-server.js";
import * as proxy from "./proxy.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-langgraph-history-cursor-token-00000000000000";
const THREAD = "77100000-0000-4000-8000-000000000033";
const STUDIO_HISTORY = `/studio/v1/threads/${THREAD}/history`;
const cleanups: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanups.splice(0).reverse()) await close();
});

// A bridge step can be recorded again across runs. Their start metadata can differ even though the native row is identical.
const runStart: Record<string, JsonObject> = {
  latest: { batch: "new" }, previous: { batch: "selected" }, earliest: { batch: "old" }
};
const row = (id: string, phase: StudioCheckpointState["checkpoint"]["phase"], runId: string,
  step: number, second: number, nativeId?: string): StudioCheckpointState => {
  const createdAt = `2026-01-01T00:00:0${second}.000Z`;
  return {
    runId, threadId: THREAD,
    checkpoint: { id, phase, state: {}, nextNodeIds: [], superstep: step, createdAt, completedNodeIds: [], scheduledNodeIds: [], matchedEdgeIds: [] },
    metadata: { ...runStart[runId], source: "loop", step, run_id: runId },
    ...(nativeId === undefined ? {} : { native: {
      values: { count: step }, next: [], checkpoint: { thread_id: THREAD, checkpoint_ns: "", checkpoint_id: nativeId, checkpoint_map: null },
      metadata: { source: "loop", step, parents: {} }, created_at: nativeId === "N3" ? "2026-01-01T00:00:04.000Z" : createdAt,
      parent_checkpoint: null, tasks: [], interrupts: []
    } })
  };
};
const HISTORY = [
  row("u-fin", "finished", "latest", 3, 5, "N3"), row("u-after", "after_superstep", "previous", 3, 4, "N3"),
  row("w", "waiting", "previous", 2, 3), row("b", "after_superstep", "previous", 2, 2, "N2"),
  row("a", "after_superstep", "earliest", 1, 1, "N1")
];

function historyPage(query: ReturnType<typeof parseStudioThreadHistoryQuery>): StudioHistoryPage {
  const { before, checkpoint, limit, metadata } = query;
  const cursor = before ?? checkpoint;
  let start = 0;
  if (cursor !== undefined) {
    const index = HISTORY.findIndex(item => before === undefined
      ? item.native?.checkpoint.checkpoint_ns === "" && item.native.checkpoint.checkpoint_id === checkpoint
      : item.checkpoint.id === before);
    if (index < 0) throw new StudioProtocolError("checkpoint_not_found", "Checkpoint not in thread history", 404, { threadId: THREAD, checkpointId: cursor });
    start = index + (before === undefined ? 0 : 1);
  }
  // As in Studio history.ts, resolve the cursor against all rows first, then filter and page the tail.
  const tail = HISTORY.slice(start).filter(item => {
    const matchable: JsonObject = { ...runStart[item.runId], ...item.native?.metadata };
    return Object.entries(metadata ?? {}).every(([key, value]) => Object.hasOwn(matchable, key) && canonicalJson(matchable[key]!) === canonicalJson(value));
  });
  const items = tail.slice(0, limit);
  return { order: STUDIO_HISTORY_ORDER, items, before: tail.length > limit ? items.at(-1)!.checkpoint.id : null };
}

async function serve() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "langgraph-history-cursor-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  const server = await startAgentServer({
    projectPath: dir, port: 0, token: TOKEN, storePath: path.join(dir, "runs.sqlite"), env: { ...process.env, OMEGA_RUN_SOURCE: "check" }
  });
  cleanups.push(() => server.close());
  const realFetch = globalThis.fetch;
  const post = (route: string, body: unknown) => realFetch(server.url + route, {
    method: "POST", headers: { "x-api-key": TOKEN, "content-type": "application/json" },
    body: JSON.stringify(body), signal: AbortSignal.timeout(20_000)
  });
  const created = await post("/threads", { thread_id: THREAD, metadata: { graph_id: "greet" } });
  expect(created.status).toBe(200);
  expect(await created.json()).toMatchObject({ thread_id: THREAD });

  // Both the primary POST and the mount's secondary reads see the same fake Studio history.
  const fake = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://127.0.0.1");
    const send = (status: number, body: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    try {
      if (url.pathname !== STUDIO_HISTORY || (req.method !== "GET" && req.method !== "POST")) {
        send(404, { error: { code: "not_found" } }); return;
      }
      const text = req.method === "POST" ? await Array.fromAsync(req.setEncoding("utf8")) : [];
      const query = req.method === "POST" ? parseStudioThreadHistoryBody(JSON.parse(text.join("")), THREAD) : parseStudioThreadHistoryQuery(url.searchParams);
      send(200, historyPage(query));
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
    return forward(req, res, url.pathname === STUDIO_HISTORY ? { ...options, upstream: { ...options.upstream, host, port } } : options);
  });
  vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    return realFetch(url.pathname === STUDIO_HISTORY ? origin + url.pathname + url.search : input, init);
  });
  return (body: unknown) => post(`/threads/${THREAD}/history`, body);
}

it.each([
  { form: "string cursor with limit 1", body: { limit: 1, before: "u-fin" }, ids: ["b"] },
  { form: "config cursor with limit 1", body: { limit: 1, before: { configurable: { checkpoint_id: "u-fin" } } }, ids: ["b"] },
  { form: "string cursor with limit 2", body: { limit: 2, before: "u-fin" }, ids: ["b", "a"] },
  // The result filter admits u-after and b, but not the cursor u-fin (nor a).
  { form: "cursor outside result metadata filter", body: { limit: 2, before: "u-fin", metadata: { batch: "selected" } }, ids: ["b"] }
])("WA33-$form: history after the cursor omits its older native twin", { timeout: 60_000 }, async ({ body, ids }) => {
  const history = await serve();
  const response = await history(body);
  expect(response.status).toBe(200);
  const items: Array<{ checkpoint: { checkpoint_id: string } }> = await response.json();
  expect(items.map(item => item.checkpoint.checkpoint_id)).toEqual(ids);
});
