import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { SqliteVectorMemoryStore } from "../backends/memory-sqlite-vector.js";
import { createMemorySqliteEventStore } from "../event-log/sqlite-store.js";

// SQLite refuses the switch to WAL mode at once while another connection writes, whatever the busy timeout. These tests
// force that: the test process holds the write lock of a new file while other processes open it.

const { DatabaseSync } = createRequire(import.meta.url)(
  "node:sqlite",
) as typeof import("node:sqlite");

// The switch itself is tested beside core's copy of sqlite-wal.ts, which also checks that the two copies are the same.
const STORES: Readonly<
  Record<string, (databasePath: string, timeoutMs?: number) => Promise<unknown>>
> = {
  "memory-event": async (databasePath, timeoutMs) =>
    createMemorySqliteEventStore({ databasePath, timeoutMs }),
  "memory-vector": (databasePath, timeoutMs) =>
    SqliteVectorMemoryStore.open(databasePath, { timeoutMs }),
};

const OPENERS = 4;
const ROUNDS = 3;
const HOLD_MS = 200;
const CHILD = `
  const { createMemorySqliteEventStore } = await import(process.argv[1]);
  const { SqliteVectorMemoryStore } = await import(process.argv[2]);
  const opens = {
    "memory-event": async (databasePath) => createMemorySqliteEventStore({ databasePath }),
    "memory-vector": (databasePath) => SqliteVectorMemoryStore.open(databasePath)
  };
  process.on("message", ({ store, databasePath }) => process.send("opening", async () => {
    try { (await opens[store](databasePath)).close(); process.send("opened"); } catch (error) { process.send(String(error)); }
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
          new URL("../event-log/sqlite-store.ts", import.meta.url).href,
          new URL("../backends/memory-sqlite-vector.ts", import.meta.url).href,
        ],
        {
          cwd: fileURLToPath(new URL("../..", import.meta.url)),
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
    async (store, open) => {
      const databasePath = newFile();
      const writer = new DatabaseSync(databasePath);
      writer.exec("BEGIN IMMEDIATE;");
      const close = vi.spyOn(DatabaseSync.prototype, "close");
      await expect(open(databasePath, 20)).rejects.toThrow(
        `Could not switch the ${store} SQLite database to WAL mode within 20 ms: another connection holds it (database is locked).`,
      );
      expect(close).toHaveBeenCalledTimes(1);
      writer.close();
    },
  );
});
