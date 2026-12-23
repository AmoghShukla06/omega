import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

// SQLite refuses the switch to WAL mode at once while another connection writes, whatever the busy timeout. To meet
// that every time, each child stops right before the switch until this process holds the write lock, and this process
// keeps the lock until SQLite has refused every child once.

const PROCESSES = 4;
const ROUNDS = 3;
const TASKS = 8;
const CHILD = `
  import { existsSync, writeFileSync } from "node:fs";
  import { DatabaseSync } from "node:sqlite";
  const [name, runStoresUrl, corpusRunnerUrl, corpusPath] = process.argv.slice(1);
  const { exec } = DatabaseSync.prototype;
  let location;
  let stopped = false;
  DatabaseSync.prototype.exec = function (sql) {
    if (stopped || !sql.includes("journal_mode = WAL")) return exec.call(this, sql);
    stopped = true;
    writeFileSync(location + "." + name + ".waits", "");
    while (!existsSync(location + ".locked")) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
    try { return exec.call(this, sql); } catch (error) {
      writeFileSync(location + "." + name + ".refused", "");
      throw error;
    }
  };
  const { SqliteTerminalBenchRepairRunStore, SqliteTerminalBenchScheduledRunRecordStore } = await import(runStoresUrl);
  const { runTuiCorpus } = await import(corpusRunnerUrl);
  const opens = {
    "repair runs": async () => { (await SqliteTerminalBenchRepairRunStore.open(location)).close(); return 0; },
    "scheduled runs": async () => { (await SqliteTerminalBenchScheduledRunRecordStore.open(location)).close(); return 0; },
    "TUI corpus": async () => (await runTuiCorpus({
      corpusPath, statePath: location, owner: name, retryDelayMs: 3_600_000, runner: async () => ({ status: "deferred" }),
    })).summary.claimed,
  };
  process.on("message", async (next) => {
    location = next.location;
    stopped = false;
    try { process.send({ claimed: await opens[next.store]() }); } catch (error) { process.send({ error: String(error) }); }
  });
  process.send("ready");
`;

const root = mkdtempSync(path.join(tmpdir(), "omega-bench-open-"));
const children: ChildProcess[] = [];
const names = Array.from({ length: PROCESSES }, (_, index) => String(index));
const message = (child: ChildProcess) =>
  new Promise<unknown>((resolve) => child.once("message", resolve));
beforeAll(async () => {
  const corpusPath = path.join(root, "corpus.json");
  writeFileSync(
    corpusPath,
    JSON.stringify(
      Array.from({ length: TASKS }, (_, index) => ({ id: `task-${index}`, prompt: "wait" })),
    ),
  );
  for (const name of names) {
    children.push(
      spawn(
        process.execPath,
        [
          "--import",
          "tsx",
          "--no-warnings",
          "--input-type=module",
          "-e",
          CHILD,
          name,
          new URL("./sqlite-run-stores.ts", import.meta.url).href,
          new URL("./tui-corpus-runner.ts", import.meta.url).href,
          corpusPath,
        ],
        {
          cwd: fileURLToPath(new URL("..", import.meta.url)),
          stdio: ["ignore", "inherit", "inherit", "ipc"],
        },
      ),
    );
  }
  await Promise.all(children.map(message));
}, 120_000);
afterAll(() => {
  for (const child of children) child.kill();
  rmSync(root, { recursive: true, force: true });
});

it.each([
  ["repair runs", 0],
  ["scheduled runs", 0],
  ["TUI corpus", TASKS],
] as const)(
  "%s: every process opens a new file although another connection writes at the moment of the WAL switch",
  async (store, claims) => {
    for (let round = 0; round < ROUNDS; round += 1) {
      const location = path.join(root, `${store}-${round}.sqlite`);
      const all = (state: string) =>
        vi.waitFor(
          () =>
            expect(names.filter((name) => existsSync(`${location}.${name}.${state}`))).toEqual(
              names,
            ),
          { timeout: 60_000, interval: 5 },
        );
      const opened = children.map(message);
      for (const child of children) child.send({ store, location });
      await all("waits");
      const writer = new DatabaseSync(location);
      writer.exec("BEGIN IMMEDIATE;");
      writeFileSync(`${location}.locked`, "");
      await all("refused");
      writer.exec("ROLLBACK;");
      const results = (await Promise.all(opened)) as { claimed?: number; error?: string }[];
      expect(results.filter((result) => result.error !== undefined)).toEqual([]);
      // Each corpus task is claimed by one process only.
      expect(results.reduce((sum, result) => sum + (result.claimed ?? 0), 0)).toBe(claims);
      expect(writer.prepare("PRAGMA journal_mode;").get()).toEqual({ journal_mode: "wal" });
      expect(writer.prepare("PRAGMA integrity_check;").get()).toEqual({ integrity_check: "ok" });
      writer.close();
    }
  },
  120_000,
);
