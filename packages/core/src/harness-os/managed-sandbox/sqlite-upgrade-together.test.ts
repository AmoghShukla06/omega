import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { OMEGA_MANAGED_SANDBOX_PROTOCOL } from "./types.js";

const { DatabaseSync } = createRequire(import.meta.url)(
  "node:sqlite",
) as typeof import("node:sqlite");

// An old file lacks the tenant and event columns, and the store adds them when it opens the file. Each child stops
// right before its first write to the schema until every child is there, so all of them have seen the column missing.

const PROCESSES = 4;
const ROUNDS = 3;
const NOW = "2026-01-01T00:00:00.000Z";
const CHILD = `
  import { existsSync, writeFileSync } from "node:fs";
  import { DatabaseSync } from "node:sqlite";
  const [name, count, storeUrl] = process.argv.slice(1);
  const { exec } = DatabaseSync.prototype;
  let location;
  let stopped = false;
  DatabaseSync.prototype.exec = function (sql) {
    if (!stopped && /ALTER TABLE|BEGIN IMMEDIATE/.test(sql)) {
      stopped = true;
      writeFileSync(location + "." + name + ".waits", "");
      const all = () => Array.from({ length: Number(count) }, (_, n) => location + "." + n + ".waits").every((file) => existsSync(file));
      while (!all()) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
    }
    return exec.call(this, sql);
  };
  const { createManagedSandboxSqliteStateStore } = await import(storeUrl);
  process.on("message", (next) => {
    location = next;
    stopped = false;
    try {
      const store = createManagedSandboxSqliteStateStore({ databasePath: location });
      const { wallMs } = store.meter.report("sb-1");
      const { state } = store.registry.get("sb-1");
      store.close();
      process.send({ state, wallMs });
    } catch (error) { process.send(String(error)); }
  });
  process.send("ready");
`;

const root = mkdtempSync(path.join(tmpdir(), "omega-sandbox-upgrade-"));
const children: ChildProcess[] = [];
const names = Array.from({ length: PROCESSES }, (_, index) => String(index));
const message = (child: ChildProcess) =>
  new Promise<unknown>((resolve) => child.once("message", resolve));
beforeAll(async () => {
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
          String(PROCESSES),
          new URL("./sqlite-state-store.ts", import.meta.url).href,
        ],
        {
          cwd: fileURLToPath(new URL("../../..", import.meta.url)),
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

/** A file as the first version of the store made it: no `tenant_id` and no `event_id`. */
function oldFile(location: string): void {
  const db = new DatabaseSync(location);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE omega_managed_sandbox_records (row_seq INTEGER PRIMARY KEY AUTOINCREMENT, sandbox_id TEXT NOT NULL,
      state TEXT NOT NULL, provider_kind TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      generation INTEGER NOT NULL, label TEXT, snapshot_ref_id TEXT, workspace_id TEXT, payload_json TEXT NOT NULL) STRICT;
    CREATE TABLE omega_managed_sandbox_meter_deltas (delta_seq INTEGER PRIMARY KEY AUTOINCREMENT, sandbox_id TEXT NOT NULL,
      wall_ms REAL NOT NULL, output_bytes INTEGER NOT NULL, charged_at TEXT NOT NULL, payload_json TEXT NOT NULL) STRICT;
    CREATE TABLE omega_managed_sandbox_service_intents (intent_seq INTEGER PRIMARY KEY AUTOINCREMENT,
      sandbox_id TEXT NOT NULL, service_id TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL, payload_json TEXT NOT NULL) STRICT;
  `);
  const record = {
    protocol: OMEGA_MANAGED_SANDBOX_PROTOCOL,
    id: "sb-1",
    state: "active",
    providerKind: "local",
    createdAt: NOW,
    updatedAt: NOW,
    generation: 1,
    workspace: { id: "ws-1", rootDir: "/tmp/ws-1", providerId: "local", createdAt: NOW },
  };
  db.prepare(
    "INSERT INTO omega_managed_sandbox_records (sandbox_id, state, provider_kind, created_at, updated_at, generation, payload_json) VALUES (?,?,?,?,?,?,?)",
  ).run("sb-1", "active", "local", NOW, NOW, 1, JSON.stringify(record));
  db.prepare(
    "INSERT INTO omega_managed_sandbox_meter_deltas (sandbox_id, wall_ms, output_bytes, charged_at, payload_json) VALUES (?,?,?,?,?)",
  ).run("sb-1", 9, 3, NOW, JSON.stringify({ id: "sb-1", wallMs: 9, outputBytes: 3, at: NOW }));
  db.close();
}

it("several processes open an old file at the same moment, and each reads its rows", async () => {
  for (let round = 0; round < ROUNDS; round += 1) {
    const location = path.join(root, `${round}.sqlite`);
    oldFile(location);
    const opened = children.map(message);
    for (const child of children) child.send(location);
    expect(await Promise.all(opened)).toEqual(names.map(() => ({ state: "active", wallMs: 9 })));
    expect(names.every((name) => existsSync(`${location}.${name}.waits`))).toBe(true);
    const db = new DatabaseSync(location);
    const columns = (table: string) =>
      db
        .prepare(`PRAGMA table_info(${table})`)
        .all()
        .map((column) => column.name)
        .filter((name) => name === "tenant_id" || name === "event_id");
    expect(columns("omega_managed_sandbox_records")).toEqual(["tenant_id"]);
    expect(columns("omega_managed_sandbox_meter_deltas")).toEqual(["tenant_id", "event_id"]);
    expect(columns("omega_managed_sandbox_service_intents")).toEqual(["tenant_id"]);
    db.close();
  }
}, 120_000);
