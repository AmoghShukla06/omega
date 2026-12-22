import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  compareWorkflowRunKeys, InMemoryWorkflowRunStore, listWorkflowRunsOrdered, type AgentWorkflow, type AgentWorkflowCheckpoint,
  type WorkflowRunKey, type WorkflowRunRecord
} from "@omega/core";
import type { StudioRunListItem, StudioRunStatus } from "@omega/studio-protocol";
import * as devStoreModule from "../store/dev-store.js";
import { StudioDevStore } from "../store/dev-store.js";
import { registerLiveStudioServer } from "./interrupted-recovery.js";
import { listStudioRuns } from "./run-view.js";

// Resolve through an existing module so RED collects every named case on the unchanged base.
interface Query {
  entryId: string;
  limit?: number;
  contextId?: string;
  statuses?: readonly StudioRunStatus[];
  updatedAtGte?: string;
  after?: WorkflowRunKey;
  budget?: { remaining: number };
  signal?: AbortSignal;
}
interface Page { runs: StudioRunListItem[]; after?: WorkflowRunKey; hasMore: boolean; checked: number }
type Legacy = { get(id: string): Promise<WorkflowRunRecord | undefined> };
async function query(store: StudioDevStore, options: Query, legacy?: Legacy): Promise<Page> {
  const fn = (devStoreModule as unknown as {
    listStudioRunCandidates?: (store: StudioDevStore, options: Query, legacy?: Legacy) => Promise<Page>
  }).listStudioRunCandidates;
  expect(typeof fn, "server-owned candidate function is exported").toBe("function");
  return fn!(store, options, legacy);
}
const stores: StudioDevStore[] = [];
const dirs: string[] = [];
const unregister: Array<() => void> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const off of unregister.splice(0)) off();
  for (const store of stores.splice(0)) store.close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
const T = "2026-01-01T00:00:00.000Z";
const workflow: AgentWorkflow = { id: "flow", name: "Flow", nodes: [{ id: "input", kind: "input" }], edges: [] };
const checkpoint = (id = "cp"): AgentWorkflowCheckpoint => ({
  id, phase: "after_superstep", superstep: 0, createdAt: T, completedNodeIds: [], scheduledNodeIds: [],
  matchedEdgeIds: [], nextNodeIds: ["next"], state: {}
});
function record(id: string, updatedAt = T, status: WorkflowRunRecord["status"] = "succeeded", paused = false): WorkflowRunRecord {
  const checkpoints = paused ? [checkpoint()] : [];
  const run: WorkflowRunRecord["run"] = {
    id, workflowId: "flow", traceId: "trace", status, startedAt: T, endedAt: updatedAt, supersteps: checkpoints.length,
    output: paused ? { waiting: { kind: "breakpoint", checkpointId: "cp", before: ["next"], after: [], nextNodeIds: ["next"], reason: "Paused" } } : null,
    steps: [], checkpoints
  };
  return { id, workflowId: "flow", traceId: "trace", status, createdAt: T, updatedAt, startedAt: T,
    endedAt: updatedAt, workflow, input: { input: null }, run, streamEvents: [] };
}
async function open(native = true) {
  const records = new Map<string, WorkflowRunRecord>();
  const runs = new InMemoryWorkflowRunStore();
  const get = vi.spyOn(runs, "get").mockImplementation(async (id) => records.get(id));
  if (native) {
    vi.spyOn(runs, "listOrdered").mockImplementation((request) =>
      listWorkflowRunsOrdered({ get: async (id) => records.get(id) }, request)
    );
  } else {
    Object.defineProperty(runs, "listOrdered", { value: undefined });
  }
  const store = await StudioDevStore.open({ location: ":memory:", runs });
  stores.push(store);
  return { store, records, get, runs };
}
function link(store: StudioDevStore, id: string, entryId: string | null = "entry", threadId: string | null = null) {
  store.threads.link({ runId: id, entryId, threadId, createdAt: T });
}
function index(store: StudioDevStore, id: string, at = T, status: StudioRunStatus = "succeeded", cp?: string) {
  const server = `live-${id}`;
  unregister.push(registerLiveStudioServer(server));
  store.index.start({ id, workflowId: "flow", traceId: "trace", executionId: id, createdAt: T, startedAt: at,
    workflow, input: { input: null }, steps: [], checkpoints: cp === undefined ? [] : [checkpoint(cp)], status },
  status === "running" ? { pid: process.pid, server, attempt: id } : undefined);
}
const ids = (page: Page) => page.runs.map((run) => run.id);
type Filter = Omit<Query, "after" | "limit" | "budget">;
async function queryAll(store: StudioDevStore, options: Filter): Promise<Page> {
  const fn = (devStoreModule as unknown as { listAllStudioRunCandidates?: (store: StudioDevStore, options: Filter) => Promise<Page> })
    .listAllStudioRunCandidates;
  expect(typeof fn, "single-pass candidate function is exported").toBe("function");
  return fn!(store, options);
}

// ListTasks' request-scoped pass over a real dev store (sqlite links + core runs), above 1,000 linked runs.
describe("single-pass entry candidates for ListTasks", () => {
  it("returns every candidate of a 1,001-run entry in order, reading each link once", async () => {
    const { store, records } = await open();
    for (let n = 0; n < 1001; n++) { const id = `id-${String(n).padStart(4, "0")}`; link(store, id); records.set(id, record(id)); }
    const all = await queryAll(store, { entryId: "entry" });
    expect(all.runs).toHaveLength(1001);
    expect(ids(all)).toEqual([...ids(all)].sort());
    expect(all).toMatchObject({ hasMore: false, checked: 1001 });
  });

  it("charges every entry link whatever the filters, so a hidden context costs what an absent one does", async () => {
    const { store, records } = await open();
    for (let n = 0; n < 1001; n++) { const id = `id-${n}`; link(store, id, "entry", n < 3 ? "small" : "large"); records.set(id, record(id)); }
    const small = await queryAll(store, { entryId: "entry", contextId: "small" });
    const absent = await queryAll(store, { entryId: "entry", contextId: "absent" });
    expect(small.runs).toHaveLength(3);
    expect(absent.runs).toHaveLength(0);
    expect([small.checked, absent.checked]).toEqual([1001, 1001]);
  });

  it("fails closed above 10,000 entry links even when the filters match nothing", async () => {
    const { store } = await open();
    for (let n = 0; n < 10001; n++) link(store, `id-${n}`);
    await expect(queryAll(store, { entryId: "entry", contextId: "absent" })).rejects.toThrow("Studio candidate capacity exceeded");
  });
});

// These are internal store tests: no A2A requests, policy decisions or version advertisements.
describe("entry-scoped ordered Studio candidates", () => {
  it("interleaves both backends across link batches and pages exactly once", async () => {
    const { store, records, runs } = await open();
    const expected: WorkflowRunKey[] = [];
    for (let n = 0; n < 211; n++) {
      const id = `id-${String(n).padStart(3, "0")}`;
      const at = new Date(Date.parse(T) + ((n * 53) % 211) * 1000).toISOString();
      link(store, id);
      if (n % 2 === 0) index(store, id, at); else records.set(id, record(id, at));
      if (n % 7 === 0) { indexIfAbsent(store, id, at); records.set(id, record(id, at)); }
      expected.push({ id, updatedAt: at });
    }
    const native = vi.spyOn(runs, "listOrdered");
    vi.spyOn(runs, "list").mockRejectedValue(new Error("unbounded core read"));
    vi.spyOn(store.index, "list").mockImplementation(() => { throw new Error("unbounded index read"); });
    vi.spyOn(store.index, "running").mockImplementation(() => { throw new Error("unbounded recovery read"); });
    vi.spyOn(store.threads, "links").mockImplementation(() => { throw new Error("unbounded links read"); });
    const seen: string[] = [];
    const budget = { remaining: 10000 };
    let after: WorkflowRunKey | undefined;
    for (let pageNo = 0; pageNo < 40; pageNo++) {
      const page = await query(store, { entryId: "entry", limit: 7, budget, ...(after === undefined ? {} : { after }) });
      expect(page.runs.length).toBeLessThanOrEqual(7);
      expect(page.checked).toBe(211);
      seen.push(...ids(page));
      if (!page.hasMore) break;
      expect(page.after).toEqual({ id: page.runs.at(-1)!.id, updatedAt: page.runs.at(-1)!.updatedAt });
      after = page.after;
    }
    expect(seen).toEqual(expected.sort(compareWorkflowRunKeys).map((key) => key.id));
    expect(new Set(seen).size).toBe(211);
    expect(native.mock.calls.length).toBeGreaterThan(3);
    for (const [batch] of native.mock.calls) {
      expect(batch.runIds.length).toBeLessThanOrEqual(100);
      expect(batch.limit).toBe(100);
      expect(batch.statuses).toBeUndefined();
      expect(batch.updatedAtGte).toBeUndefined();
      expect(batch.after).toBeUndefined();
    }
  });

  it("uses exact instants and code-unit id ties with strictly-after continuation", async () => {
    const { store, records } = await open();
    for (const [id, at] of [
      ["z", "2026-01-01T00:00:00.123456789Z"], ["a", "2026-01-01T01:00:00.1234567890+01:00"],
      ["b", "2026-01-01T00:00:00.123456788Z"], ["A", "2026-01-01T00:00:00.123456789Z"]
    ] as const) { link(store, id); records.set(id, record(id, at)); }
    const first = await query(store, { entryId: "entry", limit: 2 });
    expect(ids(first)).toEqual(["A", "a"]);
    const second = await query(store, { entryId: "entry", limit: 2, after: first.after! });
    expect(ids(second)).toEqual(["z", "b"]);
    expect(second.hasMore).toBe(false);
    expect(ids(await query(store, { entryId: "entry", after: second.after! }))).toEqual([]);
  });

  it("includes linked core-only runs and excludes unlinked or other-entry runs", async () => {
    const { store, records } = await open();
    for (const id of ["core", "other", "unbound", "no-link"]) records.set(id, record(id));
    link(store, "core"); link(store, "other", "elsewhere"); link(store, "unbound", null);
    link(store, "dangling"); index(store, "index-other"); link(store, "index-other", "elsewhere");
    expect(ids(await query(store, { entryId: "entry" }))).toEqual(["core"]);
    expect(ids(await query(store, { entryId: "missing" }))).toEqual([]);
  });

  it("does not treat an empty first core batch as global exhaustion", async () => {
    const { store, records } = await open();
    for (let n = 0; n < 100; n++) link(store, `a-${n}`);
    link(store, "z"); records.set("z", record("z"));
    const page = await query(store, { entryId: "entry" });
    expect(ids(page)).toEqual(["z"]);
    expect(page.checked).toBe(101);
  });

  it.each(["native", "fallback"] as const)("supports the configured %s core candidate API", async (kind) => {
    const { store, records, runs, get } = await open(kind === "native");
    records.set("core", record("core")); link(store, "core");
    vi.spyOn(runs, "list").mockRejectedValue(new Error("must not list"));
    expect(ids(await query(store, { entryId: "entry" }))).toEqual(["core"]);
    expect(get.mock.calls.every(([id]) => id === "core")).toBe(true);
  });

  it.each(["memory", "sqlite"] as const)("composes with the default %s core store", async (kind) => {
    let location = ":memory:";
    if (kind === "sqlite") {
      const dir = await mkdtemp(path.join(tmpdir(), "studio-candidates-")); dirs.push(dir);
      location = path.join(dir, "studio.sqlite");
    }
    const store = await StudioDevStore.open({ location }); stores.push(store);
    const source = record("core");
    const saved = await store.runs.save({ workflow, input: source.input, run: source.run });
    link(store, "core"); index(store, "index", T);
    link(store, "index");
    const page = await query(store, { entryId: "entry" });
    expect(ids(page)).toEqual(["core", "index"]);
    expect(page.runs[0]!.updatedAt).toBe(saved.updatedAt);
  });

  it("preserves listStudioRuns precedence and breakpoint projection", async () => {
    const { store, records, runs } = await open();
    const cases: Array<[string, StudioRunStatus, WorkflowRunRecord["status"], string | undefined, boolean]> = [
      ["cancel", "cancelled", "succeeded", undefined, false], ["running", "running", "waiting", undefined, false],
      ["past", "running", "succeeded", "cp", false], ["behind", "interrupted", "succeeded", "missing", false],
      ["queued", "queued", "waiting", undefined, false], ["settled", "failed", "succeeded", undefined, false],
      ["paused", "succeeded", "waiting", undefined, true]
    ];
    for (const [id, status, coreStatus, cp, paused] of cases) {
      index(store, id, "2026-01-02T00:00:00Z", status, cp); link(store, id);
      const core = record(id, "2026-01-03T00:00:00Z", coreStatus, paused);
      records.set(id, id === "past" ? { ...core, run: { ...core.run, checkpoints: [checkpoint()] } } : core);
    }
    records.set("only-core", record("only-core", T, "waiting", true)); link(store, "only-core");
    index(store, "only-index", T, "paused"); link(store, "only-index");
    vi.spyOn(runs, "list").mockImplementation(async () => [...records.values()]);
    const expected = await listStudioRuns({ runs, index: store.runStore.index });
    const page = await query(store, { entryId: "entry" });
    expect(page.runs.map(({ id, status, updatedAt }) => ({ id, status, updatedAt }))).toEqual(
      expected.sort(compareWorkflowRunKeys).map(({ id, status, updatedAt }) => ({ id, status, updatedAt }))
    );
    expect(page.runs.find((row) => row.id === "cancel")!.status).toBe("cancelled");
    expect(page.runs.find((row) => row.id === "paused")!.status).toBe("paused");
    expect(page.runs.find((row) => row.id === "only-core")!.status).toBe("paused");
  });

  it("filters only the resolved view rather than the losing core timestamp or status", async () => {
    const { store, records } = await open();
    index(store, "cancel", "2026-01-03T00:00:00Z", "cancelled"); link(store, "cancel");
    records.set("cancel", record("cancel", T, "failed"));
    const page = await query(store, { entryId: "entry", statuses: ["cancelled"], updatedAtGte: "2026-01-02T00:00:00Z",
      after: { id: "boundary", updatedAt: "2026-01-04T00:00:00Z" } });
    expect(ids(page)).toEqual(["cancel"]);
    expect(ids(await query(store, { entryId: "entry", statuses: ["failed"] }))).toEqual([]);
  });

  it("combines context, mapped status alternatives and inclusive fractional lower bounds", async () => {
    const { store, records } = await open();
    const exact = "2026-01-01T00:00:00.000000001Z";
    records.set("pause", record("pause", exact, "waiting", true)); link(store, "pause", "entry", "thread");
    records.set("wait", record("wait", exact, "waiting")); link(store, "wait", "entry", "thread");
    records.set("old", record("old", T, "waiting")); link(store, "old", "entry", "thread");
    records.set("done", record("done", exact)); link(store, "done", "entry", "thread");
    records.set("stateless", record("stateless", exact, "waiting")); link(store, "stateless");
    expect(ids(await query(store, { entryId: "entry", contextId: "thread", statuses: ["waiting", "paused"],
      updatedAtGte: "2026-01-01T01:00:00.0000000010+01:00" }))).toEqual(["pause", "wait"]);
    expect(ids(await query(store, { entryId: "entry", contextId: "stateless" }))).toEqual(["stateless"]);
    expect(ids(await query(store, { entryId: "entry", contextId: "pause" }))).toEqual([]);
    expect(ids(await query(store, { entryId: "entry", statuses: [] }))).toEqual([]);
  });

  it("includes legacy fallback only for linked ids absent from both current backends", async () => {
    const { store, records } = await open();
    for (const id of ["legacy", "index", "core"]) link(store, id);
    index(store, "index", T, "cancelled"); records.set("core", record("core"));
    const get = vi.fn(async (id: string) => record(id, T, "failed"));
    const page = await query(store, { entryId: "entry" }, { get });
    expect(ids(page)).toEqual(["core", "index", "legacy"]);
    expect(page.runs.map((row) => row.status)).toEqual(["succeeded", "cancelled", "failed"]);
    expect(get.mock.calls).toEqual([["legacy"]]);
  });

  it("defaults to 50, permits 100, and exposes only lean linked summaries", async () => {
    const { store, records } = await open();
    for (let n = 0; n < 101; n++) { const id = `id-${n}`; link(store, id); records.set(id, record(id)); }
    const normal = await query(store, { entryId: "entry" });
    expect(normal.runs).toHaveLength(50); expect(normal.hasMore).toBe(true);
    const max = await query(store, { entryId: "entry", limit: 100 });
    expect(max.runs).toHaveLength(100); expect(max.hasMore).toBe(true);
    expect(Object.keys(max.runs[0]!).sort()).toEqual([
      "createdAt", "entryId", "id", "lastCheckpointId", "status", "threadId", "traceId", "updatedAt", "workflowId"
    ]);
  });

  it("carries the trace id of the source that wins, as listStudioRuns selects it", async () => {
    const { store, records } = await open();
    for (const id of ["lead", "settled", "core", "legacy"]) link(store, id);
    // A cancel is Studio's decision (the index leads); a settled index row yields to core's record.
    index(store, "lead", T, "cancelled"); records.set("lead", { ...record("lead"), traceId: "core-trace" });
    index(store, "settled", T, "failed"); records.set("settled", { ...record("settled"), traceId: "core-trace" });
    records.set("core", { ...record("core"), traceId: "core-only" });
    const page = await query(store, { entryId: "entry" }, { get: async (id) => ({ ...record(id, T, "failed"), traceId: "legacy-trace" }) });
    expect(Object.fromEntries(page.runs.map((row) => [row.id, row.traceId]))).toEqual({
      lead: "trace", settled: "core-trace", core: "core-only", legacy: "legacy-trace"
    });
  });

  it.each([0, -1, 101, 1.5, NaN, Infinity])("rejects invalid limit %s before backend reads", async (limit) => {
    const { store, get } = await open();
    await expect(query(store, { entryId: "entry", limit })).rejects.toBeInstanceOf(RangeError);
    expect(get).not.toHaveBeenCalled();
  });

  it.each(["2026-02-30T00:00:00Z", "2026-01-01", "not-a-time"])("rejects invalid lower bound %s on an empty entry", async (updatedAtGte) => {
    const { store } = await open();
    await expect(query(store, { entryId: "entry", updatedAtGte })).rejects.toBeInstanceOf(RangeError);
  });

  it("rejects malformed continuation and empty entry before reads", async () => {
    const { store, get } = await open();
    await expect(query(store, { entryId: "entry", after: { id: "", updatedAt: T } })).rejects.toBeInstanceOf(RangeError);
    await expect(query(store, { entryId: "entry", after: { id: "x", updatedAt: "bad" } })).rejects.toBeInstanceOf(RangeError);
    await expect(query(store, { entryId: "" })).rejects.toBeInstanceOf(RangeError);
    expect(get).not.toHaveBeenCalled();
  });

  it("shares candidate budget across calls, counting dangling and filtered links", async () => {
    const { store, records } = await open();
    records.set("visible", record("visible")); link(store, "visible"); link(store, "dangling");
    const budget = { remaining: 4 };
    expect((await query(store, { entryId: "entry", statuses: [], budget })).checked).toBe(2);
    expect(budget.remaining).toBe(2);
    await query(store, { entryId: "entry", budget });
    expect(budget.remaining).toBe(0);
    await expect(query(store, { entryId: "entry", budget })).rejects.toThrow("Studio candidate capacity exceeded");
  });

  it("fails closed before core reads when a link batch exceeds remaining capacity", async () => {
    const { store, get } = await open(); link(store, "a"); link(store, "b");
    await expect(query(store, { entryId: "entry", budget: { remaining: 1 } })).rejects.toThrow("Studio candidate capacity exceeded");
    expect(get).not.toHaveBeenCalled();
  });

  it("enforces the default 10000-check ceiling without returning a partial page", async () => {
    const { store } = await open();
    for (let n = 0; n < 10001; n++) link(store, `id-${n}`);
    index(store, "id-0");
    await expect(query(store, { entryId: "entry" })).rejects.toThrow("Studio candidate capacity exceeded");
  });

  it.each([-1, 10001, 0.5, NaN])("rejects invalid shared budget %s", async (remaining) => {
    const { store } = await open();
    await expect(query(store, { entryId: "entry", budget: { remaining } })).rejects.toBeInstanceOf(RangeError);
  });

  it("aborts before reads and after an asynchronous candidate read", async () => {
    const { store, runs, get } = await open(); link(store, "a");
    const early = new AbortController(); early.abort(new Error("early stop"));
    await expect(query(store, { entryId: "entry", signal: early.signal })).rejects.toThrow("early stop");
    expect(get).not.toHaveBeenCalled();
    const late = new AbortController();
    vi.spyOn(runs, "listOrdered").mockImplementation(async () => { late.abort(new Error("late stop")); return []; });
    await expect(query(store, { entryId: "entry", signal: late.signal })).rejects.toThrow("late stop");
    expect(get).not.toHaveBeenCalled();
  });

  it("propagates backend failure instead of a partial success", async () => {
    const { store, runs } = await open(); index(store, "a"); link(store, "a");
    vi.spyOn(runs, "listOrdered").mockRejectedValue(new Error("storage failed"));
    await expect(query(store, { entryId: "entry" })).rejects.toThrow("storage failed");
  });

  it("snapshots query filters and continuation before asynchronous reads", async () => {
    const { store, records, runs } = await open();
    records.set("a", record("a")); link(store, "a");
    const statuses: StudioRunStatus[] = ["succeeded"];
    const after = { id: "x", updatedAt: "2026-01-02T00:00:00Z" };
    const options: Query = { entryId: "entry", statuses, after, limit: 1 };
    const original = runs.listOrdered.bind(runs);
    vi.spyOn(runs, "listOrdered").mockImplementation(async (batch) => {
      statuses[0] = "failed"; after.updatedAt = "2025-01-01T00:00:00Z";
      options.entryId = "elsewhere"; options.contextId = "missing"; options.limit = 0;
      return original(batch);
    });
    expect(ids(await query(store, options))).toEqual(["a"]);
  });

  it("continues from a removed boundary without membership invalidation", async () => {
    const { store, records } = await open();
    for (const id of ["a", "b", "c"]) { records.set(id, record(id)); link(store, id); }
    const first = await query(store, { entryId: "entry", limit: 1 });
    records.delete("a"); store.sqlite.prepare("DELETE FROM studio_run_links WHERE run_id = ?").run("a");
    expect(ids(await query(store, { entryId: "entry", after: first.after! }))).toEqual(["b", "c"]);
  });
});

function indexIfAbsent(store: StudioDevStore, id: string, at: string) {
  if (store.index.get(id) === undefined) index(store, id, at);
}
