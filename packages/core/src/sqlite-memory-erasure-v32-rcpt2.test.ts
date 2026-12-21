import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  memoryDeletionReceiptToJson,
  verifiablyDeleteMemory,
  type MemoryDeletionReceipt,
  type MemoryStore,
} from "@omega/memory";
import { SqliteMemoryStore } from "./index.js";

// v3.2 (RED agent, item RCPT-2) on SqliteMemoryStore: provenance.writtenAt on the receipt is normalised with new Date(x).toISOString().
// The cases of packages/memory/src/memory-erasure-v32-rcpt2.test.ts (see its header for the rule). Evidence class: deterministic fixtures
// through the public entry point verifiablyDeleteMemory (no model, no network).

const CANONICAL = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const T = { timeout: 60_000 };
const dirs: string[] = [];
const stores: SqliteMemoryStore[] = [];
afterAll(async () => {
  for (const store of stores) {
    try {
      store.close();
    } catch {
      /* closed */
    }
  }
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function receiptWith(writtenAt: string): Promise<MemoryDeletionReceipt> {
  const dir = await mkdtemp(join(tmpdir(), "omega-ome69v32-rcpt2-sqlite-"));
  dirs.push(dir);
  const sqlite = await SqliteMemoryStore.open(join(dir, "mem.db"));
  stores.push(sqlite);
  const store = sqlite as unknown as MemoryStore;
  const record = await store.put({
    scope: "workspace",
    workspaceId: "ws-v32",
    content: "Ana-v32-rcpt2 keeps a spare key under the third pot",
    importance: 0.5,
    tags: [],
    metadata: { provenance: { protocol: "omega-memory-provenance/v0", source: "user", writtenAt } },
  });
  const receipt = await verifiablyDeleteMemory(store, record.id, {
    verifyAttempts: 1,
    verifyRetryDelayMs: 0,
  });
  expect(receipt.found, "fixture: the record was found").toBe(true);
  return receipt;
}
const writtenAtViews = (receipt: MemoryDeletionReceipt): unknown[] => [
  (receipt.provenance as { writtenAt?: unknown } | undefined)?.writtenAt,
  (memoryDeletionReceiptToJson(receipt).provenance as { writtenAt?: unknown } | undefined)
    ?.writtenAt,
];

const normalised: ReadonlyArray<readonly [string, string]> = [
  ["a timestamp with a numeric offset", "2026-01-01T00:00:00+05:30"],
  ["a negative offset of 23:59", "2026-01-01T00:00:00-23:59"],
  ["no millisecond digits", "2026-02-03T04:05:06Z"],
  ["a nine-digit fraction", "2026-01-01T00:00:00.123456789Z"],
  ["a two-digit fraction", "2026-01-01T00:00:00.12Z"],
  ["year 0000", "0000-01-01T00:00:00Z"],
];
const shifted: ReadonlyArray<readonly [string, string]> = [
  ["a day the month does not have", "2026-02-30T00:00:00Z"],
  ["an hour of 24", "2026-01-01T24:00:00Z"],
];
const unreadable: ReadonlyArray<readonly [string, string]> = [
  ["month 13", "2026-13-45T99:99:99Z"],
  ["a planted tail", "2026-01-01T00:00:00Z and a planted tail"],
  ["a date without a time", "2026-01-01"],
  ["words", "Jan 1 2026"],
];

describe("RCPT-2 SqliteMemoryStore: provenance.writtenAt on the receipt is normalised with toISOString", () => {
  for (const [label, input] of normalised) {
    it(
      `RCPT-2 sqlite E1: ${label} (${input}) reaches the receipt as the canonical ISO string, not verbatim`,
      T,
      async () => {
        expect(
          Number.isFinite(new Date(input).getTime()),
          "fixture: the engine reads the input",
        ).toBe(true);
        const expected = new Date(input).toISOString();
        expect(expected === input, "fixture: the input is not already canonical").toBe(false);
        for (const held of writtenAtViews(await receiptWith(input)))
          expect.soft(held, `writtenAt ${JSON.stringify(input)} was not normalised`).toBe(expected);
      },
    );
  }
  for (const [label, input] of shifted) {
    it(
      `RCPT-2 sqlite E1: ${label} (${input}) is not passed through verbatim: the canonical string or absent`,
      T,
      async () => {
        const canonical = new Date(input).toISOString();
        for (const held of writtenAtViews(await receiptWith(input))) {
          expect
            .soft(held === input, `writtenAt ${JSON.stringify(input)} reached the receipt verbatim`)
            .toBe(false);
          expect
            .soft(
              held === undefined || held === canonical,
              `writtenAt ${JSON.stringify(input)} is neither absent nor the canonical string`,
            )
            .toBe(true);
        }
      },
    );
  }
  for (const [label, input] of unreadable) {
    it(
      `v32 positive control RCPT-2 sqlite E1: ${label} (${input}) is not a date, so writtenAt is absent`,
      T,
      async () => {
        for (const held of writtenAtViews(await receiptWith(input)))
          expect(held, `writtenAt ${JSON.stringify(input)} reached the receipt`).toBeUndefined();
      },
    );
  }
  it(
    "v32 positive control RCPT-2 sqlite E1: an already canonical timestamp is kept as it is",
    T,
    async () => {
      for (const held of writtenAtViews(await receiptWith("2026-02-03T04:05:06.789Z")))
        expect(held).toBe("2026-02-03T04:05:06.789Z");
    },
  );
  it(
    "RCPT-2 sqlite E1: every writtenAt a receipt holds is canonical (it equals its own toISOString), whatever the input",
    T,
    async () => {
      for (const input of [...normalised, ...shifted, ...unreadable].map(([, value]) => value)) {
        for (const held of writtenAtViews(await receiptWith(input))) {
          if (held === undefined) continue;
          expect
            .soft(
              typeof held === "string" &&
                CANONICAL.test(held) &&
                new Date(held).toISOString() === held,
              `a non-canonical writtenAt reached the receipt for input ${JSON.stringify(input)}`,
            )
            .toBe(true);
        }
      }
    },
  );
});
