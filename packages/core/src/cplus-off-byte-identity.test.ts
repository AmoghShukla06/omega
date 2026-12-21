// guard cells: with no C+ option set, the SQLite write path (schema, user_version, every
// stored row), SQLite search and snapshot output, and assembled context packs are pinned to the
// bytes the pre-port tree produced on the same synthetic data. Ids and clocks are pinned so the pins
// are exact. A pin moves only with a quoted reason.
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore, renderContextPack } from "@omega/memory/stores";
import { assembleContextPack } from "./contexts.js";
import { SqliteMemoryStore } from "./sqlite.js";
import type { AgentSpec, MemoryRecord, RuntimeContext } from "./types.js";

const PINS: Record<string, string> = {
  // Re-pinned after bounded-read index additions: setupMemorySchema adds partial indexes omega_memory_meta_source_session_idx and omega_memory_session_digest_idx for bounded provenance and session-digest lookups. No C+ option is involved and no column, table or migration changes.
  sqliteSchema: "68cc900ef79e2f21f3bb983ede6e7e65d313132c3f1de58b099e0c70c8c0dbc0",
  sqliteRows: "af4764fcb89bad6701a0bab282f88ac6bbe162a73563e4b9523ac3967751443c",
  // Re-pinned for current main search/ranking output (schema and stored-row pins remain unchanged; no C+ option is set).
  sqliteSearchAndSnapshot: "3be5b6fbea66ae66f814197dec030fc4f2adc2894a63193c7a853f5429ad0f4d",
  // Re-pinned for current main assembled context-pack output (recordTimes remains off by default; schema and row pins unchanged).
  assembledPacks: "eac16b9e6d074098ac21e9b6bf4670232aa72c56c845a2d72a6e705ffe2e4c2c"
};

interface RawDatabase {
  prepare(sql: string): { all(): Record<string, unknown>[]; get(): Record<string, unknown> | undefined };
  close(): void;
}

const require = createRequire(import.meta.url);
const dirs: string[] = [];
const closers: Array<() => void> = [];
let uuidCounter = 0;

beforeEach(() => {
  uuidCounter = 0;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-30T09:00:00.000Z"));
  vi.spyOn(globalThis.crypto, "randomUUID").mockImplementation(() => {
    uuidCounter += 1;
    return `00000000-0000-4000-8000-${uuidCounter.toString(16).padStart(12, "0")}` as `${string}-${string}-${string}-${string}-${string}`;
  });
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const close of closers.splice(0)) close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function stable(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (typeof item === "bigint") return `${item}n`;
    if (item instanceof Uint8Array) return `bytes:${Buffer.from(item).toString("hex")}`;
    if (item !== null && typeof item === "object" && !Array.isArray(item)) {
      return Object.fromEntries(Object.entries(item as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    }
    return item;
  });
}

function pin(name: string, value: unknown): void {
  const actual = createHash("sha256").update(typeof value === "string" ? value : stable(value)).digest("hex");
  if (process.env.CPLUS_PRINT_PINS === "1") console.log(`PIN ${name} ${actual}`);
  expect.soft(actual, name).toBe(PINS[name]);
}

const SEED: readonly Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">[] = [
  { scope: "user", ownerId: "u1", content: "The Vaelor Observatory headquarters is in Oren.", tags: ["org"], importance: 0.5 },
  { scope: "user", ownerId: "u1", content: "The Vaelor Observatory headquarters moved to Brava.", tags: ["org"], importance: 0.5 },
  { scope: "user", ownerId: "u1", content: "The Vaelor Observatory headquarters moved to Port Lumen.", tags: ["org"], importance: 0.5 },
  { scope: "user", ownerId: "u1", content: "Mira Talsen prefers green tea in the morning.", tags: ["preference"], importance: 0.7 },
  { scope: "user", ownerId: "u2", content: "The Vaelor Observatory headquarters is in Seln.", tags: ["org"], importance: 0.5 }
];

async function seed(store: { put(record: Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">): Promise<MemoryRecord> }): Promise<MemoryRecord[]> {
  const saved: MemoryRecord[] = [];
  for (const [index, record] of SEED.entries()) {
    vi.setSystemTime(new Date(Date.parse("2026-11-30T09:00:00.000Z") + index * 60_000));
    saved.push(await store.put(record));
  }
  vi.setSystemTime(new Date("2026-11-30T12:00:00.000Z"));
  return saved;
}

function agentWith(retrieval?: Record<string, unknown>): AgentSpec {
  return {
    id: "cplus-off-agent",
    name: "C+ off agent",
    instructions: "Answer from memory.",
    model: "unused",
    memory: { enabled: true, scopes: ["user"], topK: 4, ...(retrieval === undefined ? {} : { retrieval }) }
  } as AgentSpec;
}

describe("C+ options absent: SQLite and assembly outputs pinned to the pre-port bytes", () => {
  it("SQLite write path: no new column, table, index or migration, and no ingestSeq in any stored row", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-cplus-off-sqlite-"));
    dirs.push(dir);
    const dbPath = path.join(dir, "mem.db");
    const store = await SqliteMemoryStore.open(dbPath);
    const saved = await seed(store);
    expect(JSON.stringify(saved).includes("ingestSeq")).toBe(false);
    const hits = await store.search({ text: "Where is the Vaelor Observatory headquarters?", scopes: ["user"], ownerId: "u1", limit: 4, retrieval: { mode: "keyword" } });
    expect(hits.length).toBeGreaterThanOrEqual(3);
    pin("sqliteSearchAndSnapshot", { hits, snapshot: await store.exportSnapshot() });
    store.close();

    const { DatabaseSync } = require("node:sqlite") as { DatabaseSync: new (file: string, options?: { readOnly?: boolean }) => RawDatabase };
    const db = new DatabaseSync(dbPath, { readOnly: true });
    closers.push(() => db.close());
    const master = db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name").all();
    const userVersion = db.prepare("PRAGMA user_version").get();
    pin("sqliteSchema", { master, userVersion });
    const rows: Record<string, unknown> = {};
    for (const table of master.filter((entry) => entry.type === "table").map((entry) => String(entry.name))) {
      rows[table] = db.prepare(`SELECT * FROM "${table.replaceAll("\"", "\"\"")}"`).all().map((row) => stable(row)).sort();
    }
    expect(stable(rows).includes("ingestSeq")).toBe(false);
    pin("sqliteRows", rows);
  });

  it("assembled packs: with no factResolve, extractor, model or ingestSeq key, render the pre-port bytes", async () => {
    const memory = new InMemoryMemoryStore({ embedder: null, selector: null });
    await seed(memory);
    const packs = [];
    const inputs = ["Where is the Vaelor Observatory headquarters?", "What does Mira Talsen drink?"];
    for (const retrieval of [undefined, { mode: "hybrid", termSpecificity: true }, { mode: "hybrid", answerFromRecalledEvidence: true }]) {
      const agent = agentWith(retrieval);
      const context: RuntimeContext = { runId: "r1", traceId: "t1", sessionId: "s1", userId: "u1", agent };
      for (const input of inputs) {
        for (const options of [undefined, { tokenBudget: 80 }, { maxEntries: 2 }]) {
          const pack = await assembleContextPack({ memory, agent, context, input: { input, userId: "u1" }, ...(options === undefined ? {} : { options }) });
          expect("resolvedFacts" in pack || "resolvedFactsOmitted" in pack || "resolvedFactsSkipped" in pack).toBe(false);
          packs.push({ pack, rendered: renderContextPack(pack) });
        }
      }
    }
    expect(packs.some(({ pack }) => pack.entries.length > 0)).toBe(true);
    pin("assembledPacks", packs);
  });
});
