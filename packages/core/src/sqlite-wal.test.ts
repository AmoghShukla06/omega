import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { createManagedSandboxSqliteStateStore } from "./harness-os/managed-sandbox/sqlite-state-store.js";
import { createWorkQueueSqliteEventStore } from "./harness-os/process-queue/sqlite-store.js";
import { createRealtimeRoomSqliteStateStore } from "./harness-os/realtime/state-store.js";
import { createAgentProcessKernelSqliteSnapshotStore } from "./harness-os/runtime/durable-process-kernel.js";
import { createPromotionLedgerSqliteStore } from "./harness-os/runtime/promotion-ledger-sqlite-store.js";
import { createSocietySqliteStore } from "./harness-os/runtime/society-sqlite-store.js";
import { createSqliteSideEffectLedger } from "./harness-os/society/distributed-runtime.js";
import { switchToWal } from "./sqlite-wal.js";

// SQLite refuses the switch to WAL mode at once while another connection writes, whatever the busy timeout. These tests
// force that: the test process holds the write lock of a new file while other processes open it.

const { DatabaseSync } = createRequire(import.meta.url)(
  "node:sqlite",
) as typeof import("node:sqlite");

type Open = (options: { databasePath: string; timeoutMs?: number }) => unknown;
const STORES: Readonly<Record<string, { module: string; factory: string; open: Open }>> = {
  "process-kernel": {
    module: "./harness-os/runtime/durable-process-kernel.ts",
    factory: "createAgentProcessKernelSqliteSnapshotStore",
    open: createAgentProcessKernelSqliteSnapshotStore,
  },
  society: {
    module: "./harness-os/runtime/society-sqlite-store.ts",
    factory: "createSocietySqliteStore",
    open: createSocietySqliteStore,
  },
  "promotion-ledger": {
    module: "./harness-os/runtime/promotion-ledger-sqlite-store.ts",
    factory: "createPromotionLedgerSqliteStore",
    open: createPromotionLedgerSqliteStore,
  },
  "managed-sandbox": {
    module: "./harness-os/managed-sandbox/sqlite-state-store.ts",
    factory: "createManagedSandboxSqliteStateStore",
    open: createManagedSandboxSqliteStateStore,
  },
  "realtime-room": {
    module: "./harness-os/realtime/state-store.ts",
    factory: "createRealtimeRoomSqliteStateStore",
    open: createRealtimeRoomSqliteStateStore,
  },
  "side-effect": {
    module: "./harness-os/society/distributed-runtime.ts",
    factory: "createSqliteSideEffectLedger",
    open: createSqliteSideEffectLedger,
  },
  "work-queue": {
    module: "./harness-os/process-queue/sqlite-store.ts",
    factory: "createWorkQueueSqliteEventStore",
    open: createWorkQueueSqliteEventStore,
  },
};

const OPENERS = 4;
const ROUNDS = 3;
const HOLD_MS = 200;
const CHILD = `
  const opens = {};
  for (const [name, { module, factory }] of Object.entries(JSON.parse(process.argv[1]))) opens[name] = (await import(module))[factory];
  process.on("message", ({ store, databasePath }) => process.send("opening", () => {
    try { opens[store]({ databasePath }).close(); process.send("opened"); } catch (error) { process.send(String(error)); }
  }));
  process.send("ready");
`;

function openIn(child: ChildProcess, store: string, databasePath: string) {
  let started: () => void = () => undefined;
  const opening = new Promise<void>((resolve) => {
    started = resolve;
  });
  const result = new Promise<unknown>((resolve) => {
    const listen = (message: unknown) => {
      if (message === "opening") return started();
      child.off("message", listen);
      resolve(message);
    };
    child.on("message", listen);
  });
  child.send({ store, databasePath });
  return { opening, result };
}

const root = mkdtempSync(path.join(tmpdir(), "omega-sqlite-wal-"));
let files = 0;
const newFile = () => path.join(root, `${files++}.sqlite`);
afterEach(() => {
  vi.restoreAllMocks();
});
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("several processes open a new SQLite file together", () => {
  let openers: ChildProcess[] = [];
  beforeAll(async () => {
    const modules = Object.fromEntries(
      Object.entries(STORES).map(([name, { module, factory }]) => [
        name,
        { module: new URL(module, import.meta.url).href, factory },
      ]),
    );
    openers = Array.from({ length: OPENERS }, () =>
      spawn(
        process.execPath,
        [
          "--import",
          "tsx",
          "--no-warnings",
          "--input-type=module",
          "-e",
          CHILD,
          JSON.stringify(modules),
        ],
        {
          cwd: fileURLToPath(new URL("..", import.meta.url)),
          stdio: ["ignore", "inherit", "inherit", "ipc"],
        },
      ),
    );
    await Promise.all(
      openers.map((child) => new Promise((resolve) => child.once("message", resolve))),
    );
  }, 120_000);
  afterAll(() => {
    for (const child of openers) child.kill();
  });

  it.each(Object.keys(STORES))(
    "the %s store opens in every process",
    async (store) => {
      for (let round = 0; round < ROUNDS; round += 1) {
        const databasePath = newFile();
        const writer = new DatabaseSync(databasePath);
        writer.exec("BEGIN IMMEDIATE;");
        const opens = openers.map((child) => openIn(child, store, databasePath));
        await Promise.all(opens.map((open) => open.opening));
        await new Promise((resolve) => setTimeout(resolve, HOLD_MS));
        writer.exec("ROLLBACK;");
        expect(await Promise.all(opens.map((open) => open.result))).toEqual(
          openers.map(() => "opened"),
        );
        expect(writer.prepare("PRAGMA journal_mode;").get()).toEqual({ journal_mode: "wal" });
        writer.close();
      }
    },
    120_000,
  );
});

describe("a file that stays locked", () => {
  it.each(Object.entries(STORES))(
    "the %s store says so and closes its handle",
    (store, { open }) => {
      const databasePath = newFile();
      const writer = new DatabaseSync(databasePath);
      writer.exec("BEGIN IMMEDIATE;");
      const close = vi.spyOn(DatabaseSync.prototype, "close");
      expect(() => open({ databasePath, timeoutMs: 20 })).toThrow(
        `Could not switch the ${store} SQLite database to WAL mode within 20 ms: another connection holds it (database is locked).`,
      );
      expect(close).toHaveBeenCalledTimes(1);
      writer.close();
    },
  );
});

describe("switchToWal", () => {
  const thrownBy = (run: () => void): unknown => {
    try {
      run();
    } catch (error) {
      return error;
    }
    throw new Error("nothing was thrown");
  };

  it("keeps SQLite's own codes on the error, so a caller that looks for a locked database finds one", () => {
    const databasePath = newFile();
    const writer = new DatabaseSync(databasePath);
    writer.exec("BEGIN IMMEDIATE;");
    const locked = thrownBy(() =>
      new DatabaseSync(databasePath).exec("PRAGMA journal_mode = WAL;"),
    );
    const error = thrownBy(() => switchToWal(new DatabaseSync(databasePath), "test", 0));
    expect(error).toMatchObject({ code: "ERR_SQLITE_ERROR", errcode: 5, cause: locked });
    writer.close();
  });

  it("does not wait on a file already in WAL mode, even while another connection writes", () => {
    const databasePath = newFile();
    const writer = new DatabaseSync(databasePath);
    writer.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (a); BEGIN IMMEDIATE;");
    const db = new DatabaseSync(databasePath);
    const exec = vi.spyOn(db, "exec");
    switchToWal(db, "test", 0);
    expect(exec).toHaveBeenCalledTimes(1);
    db.close();
    writer.close();
  });

  it("throws any other error as it is, after one try, and closes the handle", () => {
    const failure = Object.assign(new Error("disk I/O error"), { errcode: 10 });
    const exec = vi.fn(() => {
      throw failure;
    });
    const close = vi.fn();
    expect(thrownBy(() => switchToWal({ exec, close }, "test", 5_000))).toBe(failure);
    expect([exec.mock.calls.length, close.mock.calls.length]).toEqual([1, 1]);
  });

  it("is the same file in @omega/memory", () => {
    const copy = new URL("../../memory/src/internal/sqlite-wal.ts", import.meta.url);
    expect(readFileSync(copy, "utf8")).toBe(
      readFileSync(new URL("./sqlite-wal.ts", import.meta.url), "utf8"),
    );
  });
});
