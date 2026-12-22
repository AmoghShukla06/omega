import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, expect, it, vi } from "vitest";

const { DatabaseSync } = createRequire(import.meta.url)(
  "node:sqlite",
) as typeof import("node:sqlite");

// Of many processes that open a new store together, one can meet another's write lock exactly at the WAL switch, which
// SQLite refuses at once. To meet it every time, each child stops right before the switch until this process holds the
// lock, and this process keeps the lock until SQLite has refused every child once.

const PROCESSES = 4;
const ROUNDS = 3;
const CHILD = `
  import { existsSync, writeFileSync } from "node:fs";
  import { DatabaseSync } from "node:sqlite";
  const [name, storeUrl] = process.argv.slice(1);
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
  const { openStudioSqlite } = await import(storeUrl);
  process.on("message", async (next) => {
    location = next;
    stopped = false;
    try {
      const db = await openStudioSqlite(location);
      const { journal_mode } = db.prepare("PRAGMA journal_mode").get();
      db.close();
      process.send(journal_mode);
    } catch (error) { process.send(String(error)); }
  });
  process.send("ready");
`;

const root = mkdtempSync(path.join(tmpdir(), "omega-studio-open-"));
const children: ChildProcess[] = [];
afterAll(() => {
  for (const child of children) child.kill();
  rmSync(root, { recursive: true, force: true });
});
const message = (child: ChildProcess) =>
  new Promise<unknown>((resolve) => child.once("message", resolve));

it("opens a new store in every process although another connection writes at the moment of the WAL switch", async () => {
  const names = Array.from({ length: PROCESSES }, (_, index) => String(index));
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
          new URL("./sqlite.ts", import.meta.url).href,
        ],
        {
          cwd: fileURLToPath(new URL("../..", import.meta.url)),
          stdio: ["ignore", "inherit", "inherit", "ipc"],
        },
      ),
    );
  }
  await Promise.all(children.map(message));
  for (let round = 0; round < ROUNDS; round += 1) {
    const location = path.join(root, `${round}.sqlite`);
    const all = (state: string) =>
      vi.waitFor(
        () =>
          expect(names.filter((name) => existsSync(`${location}.${name}.${state}`))).toEqual(names),
        { timeout: 60_000, interval: 5 },
      );
    const opened = children.map(message);
    for (const child of children) child.send(location);
    await all("waits");
    const writer = new DatabaseSync(location);
    writer.exec("BEGIN IMMEDIATE;");
    writeFileSync(`${location}.locked`, "");
    await all("refused");
    writer.exec("ROLLBACK;");
    writer.close();
    expect(await Promise.all(opened)).toEqual(names.map(() => "wal"));
  }
}, 120_000);
