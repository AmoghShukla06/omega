import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it, expect } from "vitest";
import { StudioClient } from "@omega/studio-protocol";
import { studioLocalFolder } from "../datasets/files.js";
import type { StudioProject } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { datasetKeySegment, UNSTAMPED_DATASET_KEY } from "../datasets/scope.js";
import { StudioDevStore } from "../store/dev-store.js";
import { StudioLocalTrace, studioTraceDirectory } from "./local-trace.js";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const token = "studio_sidecars_test_token_0000000000000000";
const event = { kind: "workflow.started", timestamp: "2026-01-01T00:00:00.000Z" };

function directory(): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "studio-sidecars-")));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function open(location: string): Promise<StudioDevStore> {
  const store = await StudioDevStore.open({ location });
  cleanups.push(() => store.close());
  return store;
}

async function serve(store: StudioDevStore): Promise<StudioClient> {
  const project: StudioProject = { name: "sidecars", root: path.dirname(store.location), source: "manifest", entries: [], secretValues: [] };
  const server = await startStudioServer({ project, devStore: store, token });
  cleanups.push(() => server.close());
  return new StudioClient({ baseUrl: server.url, token });
}

function seed(file: string, text: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
}

const traceFile = (location: string, runId: string) => path.join(studioTraceDirectory(location), `${runId}.json`);

describe("Studio store sidecar ownership", () => {
  it("fresh custom store startup preserves unrelated sibling traces/keep.json", async () => {
    const dir = directory();
    const sentinel = path.join(dir, "traces", "keep.json");
    seed(sentinel, '{"note":"keep this file"}\n');
    const store = await open(path.join(dir, "local.sqlite"));
    await serve(store);
    expect(readFileSync(sentinel, "utf8")).toBe('{"note":"keep this file"}\n');
  });

  it("A.sqlite and B.sqlite have disjoint datasets and startup sweeps only their own traces", async () => {
    const dir = directory();
    const a = await open(path.join(dir, "A.sqlite"));
    const apiA = await serve(a);
    const rowA = await apiA.addDatasetRow("only-a", { input: "A", output: "answer A" });
    const traceA = StudioLocalTrace.forStore(a.location);
    traceA.record("run_A", event);
    await traceA.flush();
    expect(existsSync(traceFile(a.location, "run_A"))).toBe(true);

    const b = await open(path.join(dir, "B.sqlite"));
    const traceB = StudioLocalTrace.forStore(b.location);
    traceB.record("run_B", event);
    await traceB.flush();
    const apiB = await serve(b);
    expect(existsSync(traceFile(a.location, "run_A"))).toBe(true);
    expect(existsSync(traceFile(b.location, "run_B"))).toBe(false);
    expect(await StudioLocalTrace.forStore(b.location).read("run_A")).toEqual([]);
    expect((await apiB.datasets()).datasets).toEqual([]);
    await expect(apiB.dataset("only-a")).rejects.toMatchObject({ status: 404 });
    await expect(apiB.deleteDataset("only-a")).rejects.toMatchObject({ status: 404 });
    await expect(apiB.deleteDatasetRow("only-a", rowA.row.id)).rejects.toMatchObject({ status: 404 });
    await apiB.addDatasetRow("only-a", { input: "B" });
    expect((await apiA.dataset("only-a")).rows).toEqual([rowA.row]);
    expect((await apiB.dataset("only-a")).rows[0]?.input).toBe("B");
    await apiB.deleteDataset("only-a");
    expect((await apiA.dataset("only-a")).rows).toEqual([rowA.row]);
    expect(studioLocalFolder(a, "experiments")).not.toBe(studioLocalFolder(b, "experiments"));
    expect(StudioLocalTrace.forStore(a.location).sweep(() => false)).toBe(1);
  });

  it("sweep after reopen removes only explicitly owned traces, not files read or appended from an existing folder", async () => {
    const location = path.join(directory(), "custom.sqlite");
    const unowned = traceFile(location, "handwritten");
    seed(unowned, "[]\n");
    const trace = StudioLocalTrace.forStore(location);
    expect(await trace.read("handwritten")).toEqual([]);
    trace.record("handwritten", event);
    trace.record("owned", event);
    await trace.flush();
    const reopened = StudioLocalTrace.forStore(location);
    expect(reopened.sweep((id) => id === "owned")).toBe(0);
    expect(reopened.sweep(() => false)).toBe(1);
    expect(existsSync(unowned)).toBe(true);
    expect(existsSync(traceFile(location, "owned"))).toBe(false);
    expect(reopened.sweep(() => false)).toBe(0);
  });

  it("a stale ownership marker does not delete an externally replaced trace", async () => {
    const location = path.join(directory(), "custom.sqlite");
    const trace = StudioLocalTrace.forStore(location);
    trace.record("replaced", event);
    await trace.flush();
    const replacement = path.join(directory(), "replacement.json");
    seed(replacement, '{"note":"replacement belongs to the user"}\n');
    renameSync(replacement, traceFile(location, "replaced"));
    expect(StudioLocalTrace.forStore(location).sweep(() => false)).toBe(0);
    expect(readFileSync(traceFile(location, "replaced"), "utf8")).toBe('{"note":"replacement belongs to the user"}\n');
  });

  it("copied traces remain readable and owned after reopening and further writes", async () => {
    const location = path.join(directory(), "custom.sqlite");
    const trace = StudioLocalTrace.forStore(location);
    trace.record("source", event);
    trace.record("source", { ...event, kind: "workflow.finished" });
    await trace.flush();
    await trace.copy("source", "copy", (item) => item);
    expect(await trace.read("copy")).toHaveLength(2);
    const reopened = StudioLocalTrace.forStore(location);
    reopened.record("copy", event);
    await reopened.flush();
    expect(await reopened.read("copy")).toHaveLength(3);
    expect(reopened.sweep((id) => id === "source")).toBe(1);
    expect(await reopened.read("source")).toHaveLength(2);
  });

  it("existing default-layout traces and datasets stay visible without adopting legacy traces for deletion", async () => {
    const dir = directory();
    const location = path.join(dir, ".omega", "studio", "studio.sqlite");
    // Literal pre-upgrade paths: do not seed through the new path resolver.
    const legacyTrace = path.join(dir, ".omega", "studio", "traces", "legacy.json");
    const legacyDataset = path.join(dir, ".omega", "studio", "datasets", "legacy.jsonl");
    const oldEvent = { id: "event_legacy", traceId: "legacy", runId: "legacy", ...event, data: {} };
    seed(legacyTrace, JSON.stringify([oldEvent]));
    seed(legacyDataset, '{"input":"old input","output":"old output"}\n');
    const store = await open(location);
    const api = await serve(store);
    expect(studioTraceDirectory(location)).toBe(path.dirname(legacyTrace));
    expect(await StudioLocalTrace.forStore(location).read("legacy")).toEqual([oldEvent]);
    expect((await api.dataset("legacy")).rows[0]).toMatchObject({ input: "old input", output: "old output" });
    expect((await api.datasets()).datasets.map((item) => item.name)).toEqual(["legacy"]);
    const custom = await open(path.join(path.dirname(location), "other.sqlite"));
    const customApi = await serve(custom);
    expect((await customApi.datasets()).datasets).toEqual([]);
    expect(readFileSync(legacyTrace, "utf8")).toBe(JSON.stringify([oldEvent]));
    const migratedDataset = path.join(dir, ".omega", "studio", "datasets", "scopes", datasetKeySegment(UNSTAMPED_DATASET_KEY), "legacy.jsonl");
    expect(readFileSync(migratedDataset, "utf8")).toBe('{"input":"old input","output":"old output"}\n');
  });

  it.skipIf(process.platform === "win32")("directory aliases resolve to the same custom store sidecars", async () => {
    const dir = directory();
    const real = path.join(dir, "real");
    const alias = path.join(dir, "alias");
    mkdirSync(real);
    symlinkSync(real, alias, "dir");
    const location = path.join(real, "nested", "store.sqlite");
    const aliasLocation = path.join(alias, "nested", "store.sqlite");
    expect(studioTraceDirectory(aliasLocation)).toBe(studioTraceDirectory(location));
    expect(studioLocalFolder({ location: aliasLocation }, "datasets")).toBe(studioLocalFolder({ location }, "datasets"));
    const beforeOpen = studioTraceDirectory(aliasLocation);
    await open(location);
    expect(studioTraceDirectory(aliasLocation)).toBe(beforeOpen);
  });
});
