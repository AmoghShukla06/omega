import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { StudioRunIndex } from "../runs/run-index.js";
import { StudioDevStore } from "./dev-store.js";
import { openStudioSqlite, sqliteTransaction, sqliteWrite } from "./sqlite.js";

const { DatabaseSync } = createRequire(import.meta.url)(
  "node:sqlite",
) as typeof import("node:sqlite");
const { exec } = DatabaseSync.prototype;
const root = mkdtempSync(path.join(tmpdir(), "omega-studio-locked-"));
afterEach(() => {
  vi.restoreAllMocks();
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

function expectPlainWords(error: unknown, location: string): void {
  expect(error).toMatchObject({
    code: "ERR_SQLITE_ERROR",
    errcode: 5,
    cause: { message: "database is locked" },
    details: { lockedFile: location },
  });
  const { message } = error as Error;
  expect(message).toContain("Another Omega process has this project's Studio database open");
  expect(message).toContain("database is locked");
  expect(message).toContain("Stop the other `omega dev` or `omega serve`");
  expect(message).not.toContain(root); // the message reaches crash reports, `details` does not
}

it("a new store another process holds: says so, closes its handle, and waits once for the busy timeout", async () => {
  const location = path.join(root, "new.sqlite");
  const writer = new DatabaseSync(location);
  writer.exec("BEGIN IMMEDIATE;");
  const close = vi.spyOn(DatabaseSync.prototype, "close");
  const started = performance.now();
  const error = await openStudioSqlite(location, 2_000).catch((thrown: unknown) => thrown);
  // The vacuum setting waits for the whole timeout. The WAL switch is refused at once and must not start a second wait.
  expect(performance.now() - started).toBeLessThan(3_600);
  expectPlainWords(error, location);
  expect(close).toHaveBeenCalledTimes(1);
  writer.close();
});

it("a WAL store another process writes to: opening the dev store says so", async () => {
  const location = path.join(root, "wal.sqlite");
  const writer = new DatabaseSync(location);
  writer.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (a); BEGIN IMMEDIATE;");
  const error = await StudioDevStore.open({ location }).catch((thrown: unknown) => thrown);
  expectPlainWords(error, location);
  writer.close();
}, 60_000);

it("any other error of the open comes back as it is", async () => {
  const location = path.join(root, "other.sqlite");
  const failure = Object.assign(new Error("disk I/O error"), { errcode: 10 });
  vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (
    this: InstanceType<typeof DatabaseSync>,
    sql: string,
  ) {
    if (sql.includes("journal_mode")) throw failure;
    return exec.call(this, sql);
  });
  expect(await openStudioSqlite(location).catch((thrown: unknown) => thrown)).toBe(failure);
});

function runWrite(db: Parameters<typeof sqliteWrite>[0]): void {
  new StudioRunIndex(db).discardBreakpoints(
    "run",
    { pid: process.pid, server: "test", attempt: "attempt" },
    () => undefined,
  );
}

it.each([
  ["a transaction", /^COMMIT/, sqliteTransaction],
  ["a write", /^COMMIT/, sqliteWrite],
  [
    "a write inside a transaction",
    /^RELEASE/,
    (db: Parameters<typeof sqliteWrite>[0], body: () => void) =>
      sqliteTransaction(db, () => sqliteWrite(db, body)),
  ],
  ["a write of a run", /^COMMIT/, runWrite],
  [
    "a write of a run inside a transaction",
    /^RELEASE/,
    (db: Parameters<typeof sqliteWrite>[0]) => sqliteTransaction(db, () => runWrite(db)),
  ],
] as const)("%s reports a full disk", async (name, statement, run) => {
  const db = await openStudioSqlite(path.join(root, `${name}.sqlite`));
  db.exec("CREATE TABLE studio_runs (id TEXT PRIMARY KEY, breakpoints_json TEXT);");
  // On a full disk SQLite can end the transaction itself, so the ROLLBACK after it fails too.
  const failure = Object.assign(new Error("database or disk is full"), { errcode: 13 });
  vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (
    this: InstanceType<typeof DatabaseSync>,
    sql: string,
  ) {
    if (!statement.test(sql)) return exec.call(this, sql);
    exec.call(this, "ROLLBACK;");
    throw failure;
  });
  let thrown: unknown;
  try {
    run(db, () => undefined);
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBe(failure);
  vi.restoreAllMocks();
  db.close();
});
