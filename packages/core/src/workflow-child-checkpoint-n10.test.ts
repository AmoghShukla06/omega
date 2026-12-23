// The child checkpoint store under load and failure: a child's history costs work in proportion to its checkpoints on every
// built-in store (counted, not timed), a store that is busy or broken does not fail the run, several processes open one fresh SQLite file at once,
// an item index must be a whole number, and a stateless child keeps the chain that lets its descendants be deleted.
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";
import * as core from "./index.js";
import {
  AgentWorkflowRunner, InMemoryTraceSink, OmegaRuntime,
  type AgentWorkflow, type AgentWorkflowCheckpoint, type JsonObject
} from "./index.js";

/** The bytes the built-in stores read and write: file contents, and the text values that go in and out of SQLite. */
const moved = vi.hoisted(() => ({ bytes: 0 }));
const countBytes = vi.hoisted(() => (value: unknown): void => {
  if (typeof value === "string") moved.bytes += Buffer.byteLength(value);
  else if (value instanceof Uint8Array) moved.bytes += value.byteLength;
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    readFile: async (...args: Parameters<typeof fs.readFile>) => { const data = await fs.readFile(...args); countBytes(data); return data; },
    writeFile: async (...args: Parameters<typeof fs.writeFile>) => { countBytes(args[1]); return fs.writeFile(...args); },
    appendFile: async (...args: Parameters<typeof fs.appendFile>) => { countBytes(args[1]); return fs.appendFile(...args); }
  };
});

type Entry = { childRunId: string; workflowId: string; parentRunId: string; nodeId: string; itemIndex?: number; checkpoints: AgentWorkflowCheckpoint[] };
type ChildStore = {
  recordChild(entry: Entry): Promise<void>;
  appendChildCheckpoints?(entry: Omit<Entry, "checkpoints">, checkpoints: AgentWorkflowCheckpoint[]): Promise<void>;
  linkCheckpoints(parentRunId: string, checkpoints: Array<{ checkpointId: string; links: Array<{ nodeId: string; itemIndex?: number; childRunId: string }> }>): Promise<void>;
  childCheckpoints(childRunId: string): Promise<AgentWorkflowCheckpoint[]>;
  childRunId(parentRunId: string, parentCheckpointId: string, nodeId: string, itemIndex?: number): Promise<string | undefined>;
  deleteRun(runId: string): Promise<void>;
  size(): Promise<number>;
};
type Statement = { run(...p: unknown[]): unknown; get(...p: unknown[]): unknown; all(...p: unknown[]): unknown[] };
type Database = { exec(sql: string): void; prepare(sql: string): Statement };
const exported = core as unknown as {
  InMemoryWorkflowChildCheckpointStore: new () => ChildStore;
  FileWorkflowChildCheckpointStore: new (file: string) => ChildStore;
  SqliteWorkflowChildCheckpointStore: new (db: unknown) => ChildStore;
};
const sqliteModuleName = "node:sqlite";
const { DatabaseSync } = await import(sqliteModuleName) as { DatabaseSync: new (location: string) => Database };
const scratch = await mkdtemp(path.join(tmpdir(), "omega-child-store-n10-"));
afterAll(async () => { await rm(scratch, { recursive: true, force: true }); });
let counter = 0;
/** A SQLite database that counts the bytes of the values bound to its statements and of the rows they return. */
function countedDatabase(): Database {
  const db = new DatabaseSync(":memory:");
  const countRow = (row: unknown): void => Object.values(row ?? {}).forEach(countBytes);
  return {
    exec: (sql) => db.exec(sql),
    prepare: (sql) => {
      const statement = db.prepare(sql);
      return {
        run: (...params) => { params.forEach(countBytes); return statement.run(...params); },
        get: (...params) => { params.forEach(countBytes); const row = statement.get(...params); countRow(row); return row; },
        all: (...params) => { params.forEach(countBytes); const rows = statement.all(...params); rows.forEach(countRow); return rows; }
      };
    }
  };
}
/** Each store, and how many times a run of `chain` reads or writes the bytes of its child's history there, whatever its length. */
const STORES: ReadonlyArray<readonly [name: string, make: () => ChildStore, passes: number]> = [
  ["in-memory", () => new exported.InMemoryWorkflowChildCheckpointStore(), 0],
  // One append; then the whole file is read and written for the finished entry and for each of the run's four link writes.
  ["file", () => new exported.FileWorkflowChildCheckpointStore(path.join(scratch, `store-${counter += 1}.json`)), 11],
  ["sqlite", () => new exported.SqliteWorkflowChildCheckpointStore(countedDatabase()), 2]
];

/** A child with `steps` supersteps, nested once: the parent holds one child whose history has about `steps` checkpoints. */
function chain(steps: number): AgentWorkflow {
  const nodes: AgentWorkflow["nodes"] = [{ id: "in", kind: "input" }];
  const edges: AgentWorkflow["edges"] = [];
  let previous = "in";
  for (let index = 1; index <= steps; index += 1) {
    nodes.push({ id: `s${index}`, kind: "decision", config: { input: { n: index } } });
    edges.push({ id: `e${index}`, source: previous, target: `s${index}` });
    previous = `s${index}`;
  }
  nodes.push({ id: "out", kind: "output", config: { inputFrom: "input" } });
  edges.push({ id: "last", source: previous, target: "out" });
  const child: AgentWorkflow = { id: "chain", name: "Chain", entryNodeIds: ["in"], outputNodeId: "out", nodes, edges };
  return {
    id: "top", name: "Top", entryNodeIds: ["in"], outputNodeId: "out",
    nodes: [{ id: "in", kind: "input" }, { id: "kid", kind: "workflow", config: { workflow: child as unknown as JsonObject, inputFrom: "input" } }, { id: "out", kind: "output", config: { inputFrom: "nodes.kid" } }],
    edges: [{ id: "a", source: "in", target: "kid" }, { id: "b", source: "kid", target: "out" }]
  };
}
const runnerOf = (options: Record<string, unknown>) => new AgentWorkflowRunner({
  runtime: new OmegaRuntime({ trace: new InMemoryTraceSink() }), maxSupersteps: 2000, ...options
} as ConstructorParameters<typeof AgentWorkflowRunner>[0]);

/**
 * What a run with one child of `steps` supersteps asks of a store, for each checkpoint of the child's history: how often the runner
 * hands it over, how often its id is read, and how many times its bytes are read or written. A checkpoint holds the state of every
 * step before it, so a longer history has larger checkpoints: the bytes are counted against the size of the history itself.
 */
async function costPerCheckpoint(store: ChildStore, steps: number): Promise<{ handedOver: number; idReads: number; bytes: number }> {
  let handedOver = 0, idReads = 0, childRunId = "";
  const counted = (checkpoints: AgentWorkflowCheckpoint[]) => checkpoints.map((checkpoint) => {
    handedOver += 1;
    return Object.defineProperty({ ...checkpoint }, "id", { enumerable: true, get: () => { idReads += 1; return checkpoint.id; } });
  });
  const append = store.appendChildCheckpoints?.bind(store);
  const childCheckpoints = {
    recordChild: (entry: Entry) => { childRunId = entry.childRunId; return store.recordChild({ ...entry, checkpoints: counted(entry.checkpoints) }); },
    ...(append === undefined ? {} : { appendChildCheckpoints: ((entry, checkpoints) => append(entry, counted(checkpoints))) as typeof append }),
    linkCheckpoints: store.linkCheckpoints.bind(store),
    childCheckpoints: store.childCheckpoints.bind(store)
  };
  moved.bytes = 0;
  const run = await runnerOf({ childCheckpoints }).run(chain(steps), { input: "x" });
  const work = { handedOver, idReads, bytes: moved.bytes };
  expect(run.status).toBe("succeeded");
  expect(await store.size()).toBe(1);
  const history = await store.childCheckpoints(childRunId);
  expect(history.length).toBeGreaterThanOrEqual(steps);
  return {
    handedOver: work.handedOver / history.length,
    idReads: work.idReads / history.length,
    bytes: work.bytes / Buffer.byteLength(JSON.stringify(history))
  };
}

describe.each(STORES)("the cost of a child's history (%s)", (_name, make, passes) => {
  it("is no higher for each checkpoint of a history of 200 than of one of 50", async () => {
    const short = await costPerCheckpoint(make(), 50);
    const long = await costPerCheckpoint(make(), 200);
    // Once when it is taken, and once in the whole entry when the child returns.
    expect(long.handedOver, "times each checkpoint was handed to the store").toBeLessThanOrEqual(2);
    expect(long.idReads, "times each checkpoint's id was read").toBeLessThanOrEqual(short.idReads);
    expect(long.bytes, "times each byte of the history was read or written").toBeLessThanOrEqual(short.bytes * 1.05);
    expect(long.bytes, "times each byte of the history was read or written").toBeLessThanOrEqual(passes + 0.5);
    // A store that writes at all moves each byte at least once: the counters see it.
    expect(long.bytes).toBeGreaterThanOrEqual(Math.min(passes, 1));
  }, 60_000);
});

class Failing extends exported.InMemoryWorkflowChildCheckpointStore {
  calls = 0;
  constructor(private readonly failures: number, private readonly code: string | undefined = "SQLITE_BUSY") { super(); }
  private maybeFail(): void {
    this.calls += 1;
    if (this.calls <= this.failures) throw Object.assign(new Error("database is locked"), this.code === undefined ? {} : { code: this.code });
  }
  override async recordChild(entry: Entry): Promise<void> { this.maybeFail(); return super.recordChild(entry); }
  override async linkCheckpoints(...args: Parameters<ChildStore["linkCheckpoints"]>): Promise<void> { this.maybeFail(); return super.linkCheckpoints(...args); }
}
const small = chain(3);

describe("a child store that is busy or broken", () => {
  it("is retried, and the run carries on and finishes", async () => {
    const store = new Failing(3);
    const run = await runnerOf({ childCheckpoints: store }).run(small, { input: "x" });
    expect(run.status).toBe("succeeded");
    expect(await store.size()).toBe(1);
  });

  it("does not fail the run when it keeps failing: the gap is logged and traced", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const trace = new InMemoryTraceSink();
      const store = new Failing(1_000_000, "SQLITE_IOERR");
      const run = await new AgentWorkflowRunner({ runtime: new OmegaRuntime({ trace }), childCheckpoints: store } as ConstructorParameters<typeof AgentWorkflowRunner>[0]).run(small, { input: "x" });
      expect(run.status).toBe("succeeded");
      expect(warn).toHaveBeenCalled();
      expect(trace.events.some((event) => event.kind === ("workflow.child_history.unrecorded" as never))).toBe(true);
      expect(String(warn.mock.calls[0]![0])).not.toContain("database is locked");
    } finally { warn.mockRestore(); }
  });
});

describe("several processes open one fresh SQLite file at once", () => {
  it("all succeed", async () => {
    const dist = fileURLToPath(new URL("../dist/index.js", import.meta.url));
    const script = path.join(scratch, "open.mjs");
    await writeFile(script, `
      import { DatabaseSync } from "node:sqlite";
      const { SqliteWorkflowChildCheckpointStore } = await import(process.argv[2]);
      const wait = Number(process.argv[4]) - Date.now();
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      const db = new DatabaseSync(process.argv[3]);
      new SqliteWorkflowChildCheckpointStore(db);
      db.close();
    `);
    for (let round = 0; round < 3; round += 1) {
      const file = path.join(scratch, `fresh-${round}.sqlite`);
      const start = Date.now() + 1500;
      const codes = await Promise.all([0, 1, 2, 3].map(() => new Promise<{ code: number | null; err: string }>((resolve) => {
        const child = spawn(process.execPath, ["--no-warnings", script, dist, file, String(start)], { stdio: ["ignore", "ignore", "pipe"] });
        let err = "";
        child.stderr.on("data", (chunk: Buffer) => { err += chunk.toString(); });
        child.on("close", (code) => resolve({ code, err }));
      })));
      for (const { code, err } of codes) expect(code, err.split("\n")[0]).toBe(0);
    }
  }, 60_000);
});

describe.each(STORES)("an item index (%s)", (_name, make) => {
  it.each([1.5, Number.NaN, Number.POSITIVE_INFINITY])("must be a whole number: %s is refused", async (bad) => {
    const store = make();
    await expect(store.linkCheckpoints("P", [{ checkpointId: "c", links: [{ nodeId: "kid", itemIndex: bad, childRunId: "x" }] }])).rejects.toThrow(/item index/i);
    await expect(store.recordChild({ childRunId: "x", workflowId: "w", parentRunId: "P", nodeId: "kid", itemIndex: bad, checkpoints: [] })).rejects.toThrow(/item index/i);
    expect(await store.childRunId("P", "c", "kid", bad)).toBeUndefined();
  });
});

describe("the file child checkpoint store's format", () => {
  it("is a new version, so an older build refuses the file instead of misreading it, and the earlier version still reads", async () => {
    const file = path.join(scratch, "versioned.json");
    const store = new exported.FileWorkflowChildCheckpointStore(file);
    await store.recordChild({ childRunId: "x", workflowId: "w", parentRunId: "P", nodeId: "kid", checkpoints: [] });
    expect(JSON.parse(await readFile(file, "utf8")).version).toBe(2);
    const earlier = path.join(scratch, "earlier-version.json");
    await writeFile(earlier, `${JSON.stringify({ version: 1, children: [{ childRunId: "y", workflowId: "w", parentRunId: "P", nodeId: "kid", checkpoints: [] }], links: [] })}\n`);
    expect(await new exported.FileWorkflowChildCheckpointStore(earlier).size()).toBe(1);
  });
});

describe("the SQLite child store's indexes", () => {
  it("has one on the child run id of its links, for the delete that looks a child up", () => {
    const db = new DatabaseSync(":memory:");
    new exported.SqliteWorkflowChildCheckpointStore(db);
    const indexes = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'omega_child_checkpoint_links'").all() as Array<{ sql: string | null }>;
    expect(indexes.some((row) => /child_run_id/.test(row.sql ?? "") && !/PRIMARY/.test(row.sql ?? ""))).toBe(true);
  });
});

describe("a stateless child", () => {
  it("keeps the chain that lets its descendants be deleted with the run", async () => {
    const leaf: AgentWorkflow = { id: "leaf", name: "Leaf", entryNodeIds: ["in"], outputNodeId: "out", nodes: [{ id: "in", kind: "input" }, { id: "out", kind: "output", config: { inputFrom: "input" } }], edges: [{ id: "a", source: "in", target: "out" }] };
    const middle: AgentWorkflow = { id: "middle", name: "Middle", entryNodeIds: ["in"], outputNodeId: "out",
      nodes: [{ id: "in", kind: "input" }, { id: "kid", kind: "workflow", config: { workflow: leaf as unknown as JsonObject, inputFrom: "input" } }, { id: "out", kind: "output", config: { inputFrom: "nodes.kid" } }],
      edges: [{ id: "a", source: "in", target: "kid" }, { id: "b", source: "kid", target: "out" }] };
    const top: AgentWorkflow = { id: "top", name: "Top", entryNodeIds: ["in"], outputNodeId: "out",
      nodes: [{ id: "in", kind: "input" }, { id: "kid", kind: "workflow", config: { workflow: middle as unknown as JsonObject, inputFrom: "input", persistence: "stateless" } }, { id: "out", kind: "output", config: { inputFrom: "nodes.kid" } }],
      edges: [{ id: "a", source: "in", target: "kid" }, { id: "b", source: "kid", target: "out" }] };
    for (const [, make] of STORES) {
      const store = make();
      const run = await runnerOf({ childCheckpoints: store }).run(top, { input: "x" });
      expect(run.status).toBe("succeeded");
      await store.deleteRun(run.id);
      expect(await store.size()).toBe(0);
    }
  });
});
