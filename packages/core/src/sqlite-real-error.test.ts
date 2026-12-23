import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { createManagedSandboxSqliteStateStore } from "./harness-os/managed-sandbox/sqlite-state-store.js";
import { createAgentProcessKernelSqliteSnapshotStore } from "./harness-os/runtime/durable-process-kernel.js";
import { createSocietySqliteStore } from "./harness-os/runtime/society-sqlite-store.js";
import { createSocietyScheduler } from "./harness-os-society-scheduler.js";
import { runWithColdInitRetry } from "./sqlite-brain-memory.js";

const { DatabaseSync } = createRequire(import.meta.url)(
  "node:sqlite",
) as typeof import("node:sqlite");
const { exec } = DatabaseSync.prototype;
const root = mkdtempSync(path.join(tmpdir(), "omega-sqlite-error-"));
afterEach(() => {
  vi.restoreAllMocks();
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** On a full disk SQLite can end the transaction itself: the next statement that matches does that and fails so. */
function fullDiskAt(statement: RegExp): void {
  vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (
    this: InstanceType<typeof DatabaseSync>,
    sql: string,
  ) {
    if (!statement.test(sql)) return exec.call(this, sql);
    exec.call(this, "ROLLBACK;");
    throw Object.assign(new Error("database or disk is full"), { errcode: 13 });
  });
}
const FULL = expect.objectContaining({ message: "database or disk is full", errcode: 13 });

function thrownBy(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error("nothing was thrown");
}

it("the upgrade of an old managed-sandbox file reports a full disk, and works once there is room", () => {
  const databasePath = path.join(root, "sandbox.sqlite");
  const db = new DatabaseSync(databasePath);
  db.exec(`CREATE TABLE omega_managed_sandbox_records (row_seq INTEGER PRIMARY KEY AUTOINCREMENT, sandbox_id TEXT NOT NULL,
    state TEXT NOT NULL, provider_kind TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    generation INTEGER NOT NULL, label TEXT, snapshot_ref_id TEXT, workspace_id TEXT, payload_json TEXT NOT NULL) STRICT;`);
  db.close();
  fullDiskAt(/ALTER TABLE/);
  expect(thrownBy(() => createManagedSandboxSqliteStateStore({ databasePath }))).toEqual(FULL);
  vi.restoreAllMocks();
  createManagedSandboxSqliteStateStore({ databasePath }).close?.();
});

it("a process-kernel snapshot reports a full disk", () => {
  const store = createAgentProcessKernelSqliteSnapshotStore({
    databasePath: path.join(root, "kernel.sqlite"),
  });
  fullDiskAt(/^COMMIT/);
  const snapshot = { capturedAt: "2026-01-01T00:00:00.000Z", processes: [] };
  expect(thrownBy(() => store.saveSnapshot(snapshot as never))).toEqual(FULL);
  store.close();
});

it("a society save reports a full disk", () => {
  const store = createSocietySqliteStore({ databasePath: path.join(root, "society.sqlite") });
  fullDiskAt(/^COMMIT/);
  const { snapshot } = createSocietyScheduler({ societyId: "full" });
  expect(thrownBy(() => store.persist("full", [], snapshot()))).toEqual(FULL);
  store.close();
});

it("a process that waits for a held file sleeps instead of using a processor core", () => {
  const locked = Object.assign(new Error("database is locked"), { errcode: 5 });
  const before = process.cpuUsage();
  const started = performance.now();
  expect(
    thrownBy(() =>
      runWithColdInitRetry(() => {
        throw locked;
      }, 1_500),
    ),
  ).toBe(locked);
  const waited = performance.now() - started;
  const { user, system } = process.cpuUsage(before);
  expect(waited).toBeGreaterThanOrEqual(1_450);
  expect((user + system) / 1_000).toBeLessThan(waited / 2);
});
