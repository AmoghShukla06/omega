import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SqliteBrainMemoryBackend } from "./sqlite-brain-memory.js";

// The three statements `retrieve` runs once per scored row.
const PER_ROW_SQL = [
  "SELECT ts FROM uses WHERE memory_id = ?",
  "SELECT weight FROM assoc_edges WHERE src_id = ? AND dst_id = ?",
  "SELECT tag FROM tags WHERE memory_id = ? ORDER BY tag ASC",
] as const;

const TAGS = ["alpha", "beta", "gamma", "delta", "epsilon"] as const;
const QUERIES = [
  "alpha rollout",
  "beta gamma",
  "note about delta",
  "epsilon alpha beta",
  "gamma rollout",
] as const;

// Hits for the scenario below as returned by the code that prepared every
// statement once per row, before statements were reused (`id:score`).
const PER_ROW_PREPARE_HITS = [
  ["m17:0.772422855", "m20:0.772381728", "m15:0.772349051", "m22:0.772330816", "m12:0.772265489"],
  ["m17:0.765557036", "m20:0.765549807", "m15:0.765414298", "m12:0.765361057", "m22:0.757945057"],
  ["m18:0.839149118", "m16:0.839117313", "m13:0.839076962", "m11:0.839053882", "m08:0.839023690"],
  ["m15:0.890863356", "m20:0.882180554", "m10:0.833521780", "m05:0.833485528", "m00:0.820125112"],
  ["m17:0.824132286", "m12:0.824092881", "m22:0.823238688", "m18:0.772988740", "m13:0.772947438"],
];

interface Clock {
  t: number;
}

const dirs: string[] = [];
const opened: SqliteBrainMemoryBackend[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (opened.length > 0) {
    try {
      opened.pop()?.close();
    } catch {
      /* already closed */
    }
  }
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  }
});

async function tempDbPath(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-brain-stmt-cache-"));
  dirs.push(dir);
  return path.join(dir, "brain.db");
}

async function open(file: string, clock: Clock): Promise<SqliteBrainMemoryBackend> {
  const backend = await SqliteBrainMemoryBackend.open(file, { now: () => clock.t });
  opened.push(backend);
  return backend;
}

async function seed(backend: SqliteBrainMemoryBackend, clock: Clock): Promise<void> {
  for (let i = 0; i < 24; i += 1) {
    clock.t += 60_000;
    await backend.store({
      id: `m${String(i).padStart(2, "0")}`,
      content: `note ${i} about ${TAGS[i % 5]} and ${TAGS[(i * 3 + 1) % 5]} rollout`,
      tags: [TAGS[i % 5]!, TAGS[(i * 2 + 1) % 5]!],
    });
  }
}

function summarize(hits: ReadonlyArray<{ id: string; score: number }>): string[] {
  return hits.map((hit) => `${hit.id}:${hit.score.toFixed(9)}`);
}

function preparedCount(spy: { mock: { calls: unknown[][] } }, sql: string): number {
  return spy.mock.calls.filter((call) => call[0] === sql).length;
}

describe("SqliteBrainMemoryBackend prepared-statement reuse", () => {
  it("prepares each per-row statement once per handle, across retrieves", async () => {
    const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
    const clock = { t: 1_000_000_000_000 };
    const backend = await open(await tempDbPath(), clock);
    await seed(backend, clock);

    const all = vi.spyOn(StatementSync.prototype, "all");
    for (const query of QUERIES) {
      clock.t += 300_000;
      expect((await backend.retrieve(query, 5)).length).toBeGreaterThan(0);
    }

    for (const sql of PER_ROW_SQL) {
      expect(preparedCount(prepare, sql)).toBe(1);
    }
    // The uses statement alone ran once per live row per retrieve.
    expect(all.mock.calls.length).toBeGreaterThanOrEqual(24 * QUERIES.length);
  });

  it("returns exactly the hits the per-row-prepare code returned", async () => {
    const clock = { t: 1_000_000_000_000 };
    const backend = await open(await tempDbPath(), clock);
    await seed(backend, clock);

    const got: string[][] = [];
    for (const query of QUERIES) {
      clock.t += 300_000;
      got.push(summarize(await backend.retrieve(query, 5)));
    }
    expect(got).toEqual(PER_ROW_PREPARE_HITS);
  });

  it("gives the same hits and write-back with a warm cache as with a fresh handle per retrieve", async () => {
    const warmClock = { t: 1_000_000_000_000 };
    const coldClock = { t: 1_000_000_000_000 };
    const warmFile = await tempDbPath();
    const coldFile = await tempDbPath();
    const warm = await open(warmFile, warmClock);
    await seed(warm, warmClock);
    let cold = await open(coldFile, coldClock);
    await seed(cold, coldClock);

    for (let round = 0; round < 3; round += 1) {
      for (const query of QUERIES) {
        warmClock.t += 300_000;
        coldClock.t += 300_000;
        cold.close();
        cold = await open(coldFile, coldClock);
        expect(await warm.retrieve(query, 5)).toEqual(await cold.retrieve(query, 5));
      }
      expect(await warm.decay(3_600_000)).toEqual(await cold.decay(3_600_000));
    }
    expect(await warm.allRecords()).toEqual(await cold.allRecords());
    expect(await warm.stats()).toEqual(await cold.stats());
  });

  it("drops the cache on close: a reopened handle prepares afresh and never runs an old statement", async () => {
    const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
    const clock = { t: 1_000_000_000_000 };
    const file = await tempDbPath();
    const first = await open(file, clock);
    await seed(first, clock);
    clock.t += 300_000;
    await first.retrieve(QUERIES[0], 5);

    const oldStatements = new Set<unknown>(
      prepare.mock.results
        .filter((_, i) => PER_ROW_SQL.some((sql) => prepare.mock.calls[i]![0] === sql))
        .map((result) => result.value),
    );
    expect(oldStatements.size).toBe(PER_ROW_SQL.length);
    first.close();

    const all = vi.spyOn(StatementSync.prototype, "all");
    const get = vi.spyOn(StatementSync.prototype, "get");
    const second = await open(file, clock);
    for (const query of QUERIES) {
      clock.t += 300_000;
      expect((await second.retrieve(query, 5)).length).toBeGreaterThan(0);
    }

    for (const sql of PER_ROW_SQL) {
      expect(preparedCount(prepare, sql)).toBe(2);
    }
    const contexts = [...all.mock.contexts, ...get.mock.contexts];
    expect(contexts.length).toBeGreaterThan(0);
    expect(contexts.filter((statement) => oldStatements.has(statement))).toEqual([]);
  });

  it("fails after close with the closed-database error, not a finalized-statement one", async () => {
    const clock = { t: 1_000_000_000_000 };
    const backend = await open(await tempDbPath(), clock);
    await seed(backend, clock);
    clock.t += 300_000;
    await backend.retrieve(QUERIES[0], 5);
    backend.close();

    const error = await backend.retrieve(QUERIES[1], 5).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/not open/i);
    expect((error as Error).message).not.toMatch(/finali[sz]ed/i);

    // `retrieve` fails at its first uncached prepare, so reach the cached
    // per-row paths directly: they must prepare again, not run a dead statement.
    const internals = backend as unknown as {
      tagsFor(id: string): string[];
      baseLevel(id: string, nowMs: number): number;
    };
    for (const perRow of [
      () => internals.tagsFor("m00"),
      () => internals.baseLevel("m00", clock.t),
    ]) {
      expect(perRow).toThrow(/not open/i);
      expect(perRow).not.toThrow(/finali[sz]ed/i);
    }
  });

  it("keeps returning correct hits after another connection changes the schema", async () => {
    const changedClock = { t: 1_000_000_000_000 };
    const controlClock = { t: 1_000_000_000_000 };
    const changedFile = await tempDbPath();
    const changed = await open(changedFile, changedClock);
    await seed(changed, changedClock);
    const control = await open(await tempDbPath(), controlClock);
    await seed(control, controlClock);

    changedClock.t += 300_000;
    controlClock.t += 300_000;
    expect(await changed.retrieve(QUERIES[0], 5)).toEqual(await control.retrieve(QUERIES[0], 5));

    const other = new DatabaseSync(changedFile);
    other.exec("CREATE INDEX test_uses_ts_idx ON uses(ts);");
    other.exec("ALTER TABLE tags ADD COLUMN note TEXT;");
    other.exec("ALTER TABLE assoc_edges ADD COLUMN note TEXT;");
    other.close();

    for (const query of QUERIES.slice(1)) {
      changedClock.t += 300_000;
      controlClock.t += 300_000;
      expect(await changed.retrieve(query, 5)).toEqual(await control.retrieve(query, 5));
    }
  });
});
