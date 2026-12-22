import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  memoryDeletionReceiptToJson,
  verifiablyDeleteMemory,
  type MemoryDeletionReceipt,
} from "./memory-deletion.js";
import { FileMemoryStore, InMemoryMemoryStore, type MemoryStore } from "./stores/memory.js";

// v3.2 (RED agent, item RCPT-2). Evidence class: deterministic fixtures through the public entry point verifiablyDeleteMemory
// (no model, no network). The APIs used exist at REL, v3, v3.1 and the start head.
//
// Rule under test: provenance.writtenAt on a deletion receipt is NORMALISED with new Date(x).toISOString(), not passed through. A value the
// engine cannot read as a date is absent; a value it reads is the canonical ISO string of that instant (24 characters,
// YYYY-MM-DDTHH:mm:ss.sssZ). At the start head the check is a regular expression plus Date.parse, so a timestamp with an offset, with no
// millisecond digits, with a 24:00 hour, with a day the month does not have, or with a nine-digit fraction reaches the receipt as written.
// The expected value is computed from the engine's own Date in the test, so the file does not depend on a calendar-validation choice: for
// '2026-02-30T00:00:00Z' and '2026-01-01T24:00:00Z' (which this engine reads and shifts) the receipt holds the canonical string or no
// writtenAt, not the verbatim input; for an unreadable value no writtenAt.

const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const CANONICAL = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

type Kind = "inmemory" | "file-keyed" | "file-plain";
const kinds: readonly Kind[] = ["inmemory", "file-keyed", "file-plain"];
async function open(kind: Kind): Promise<InMemoryMemoryStore | FileMemoryStore> {
  if (kind === "inmemory") return new InMemoryMemoryStore();
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69v32-rcpt2-"));
  dirs.push(dir);
  return new FileMemoryStore(
    path.join(dir, "memory.json"),
    kind === "file-plain" ? { encryption: false } : {},
  );
}

async function receiptWith(kind: Kind, writtenAt: string): Promise<MemoryDeletionReceipt> {
  const store: MemoryStore = await open(kind);
  const record = await store.put({
    scope: "workspace",
    workspaceId: "ws-v32",
    content: "Ana-v32-rcpt2 keeps a spare key under the third pot",
    importance: 0.5,
    tags: [],
    metadata: { provenance: { protocol: "omega-memory-provenance/v0", source: "user", writtenAt } },
  });
  const receipt = await verifiablyDeleteMemory(store, record.id, FAST);
  expect(receipt.found, "fixture: the record was found").toBe(true);
  return receipt;
}
const writtenAtViews = (receipt: MemoryDeletionReceipt): unknown[] => [
  (receipt.provenance as { writtenAt?: unknown } | undefined)?.writtenAt,
  (memoryDeletionReceiptToJson(receipt).provenance as { writtenAt?: unknown } | undefined)
    ?.writtenAt,
];

/** Readable by the engine and not already canonical: the receipt holds exactly the canonical string. */
const normalised: ReadonlyArray<readonly [string, string]> = [
  ["a timestamp with a numeric offset", "2026-01-01T00:00:00+05:30"],
  ["a negative offset of 23:59", "2026-01-01T00:00:00-23:59"],
  ["no millisecond digits", "2026-02-03T04:05:06Z"],
  ["a nine-digit fraction", "2026-01-01T00:00:00.123456789Z"],
  ["a two-digit fraction", "2026-01-01T00:00:00.12Z"],
  ["year 0000", "0000-01-01T00:00:00Z"],
];
/** The engine reads and shifts these: the receipt holds the canonical string or no writtenAt, not the input. */
const shifted: ReadonlyArray<readonly [string, string]> = [
  ["a day the month does not have", "2026-02-30T00:00:00Z"],
  ["an hour of 24", "2026-01-01T24:00:00Z"],
];
/** Not a date for the engine: no writtenAt. */
const unreadable: ReadonlyArray<readonly [string, string]> = [
  ["month 13", "2026-13-45T99:99:99Z"],
  ["a planted tail", "2026-01-01T00:00:00Z and a planted tail"],
  ["a date without a time", "2026-01-01"],
  ["words", "Jan 1 2026"],
];

describe.each(kinds)(
  "RCPT-2 %s store: provenance.writtenAt on the receipt is normalised with toISOString",
  (kind) => {
    for (const [label, input] of normalised) {
      it(`RCPT-2 ${kind} E1: ${label} (${input}) reaches the receipt as the canonical ISO string, not verbatim`, async () => {
        expect(
          Number.isFinite(new Date(input).getTime()),
          "fixture: the engine reads the input",
        ).toBe(true);
        const expected = new Date(input).toISOString();
        expect(expected === input, "fixture: the input is not already canonical").toBe(false);
        for (const held of writtenAtViews(await receiptWith(kind, input)))
          expect.soft(held, `writtenAt ${JSON.stringify(input)} was not normalised`).toBe(expected);
      });
    }

    for (const [label, input] of shifted) {
      it(`RCPT-2 ${kind} E1: ${label} (${input}) is not passed through verbatim: the canonical string or absent`, async () => {
        const canonical = new Date(input).toISOString();
        for (const held of writtenAtViews(await receiptWith(kind, input))) {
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
      });
    }

    for (const [label, input] of unreadable) {
      it(`v32 positive control RCPT-2 ${kind} E1: ${label} (${input}) is not a date, so writtenAt is absent`, async () => {
        for (const held of writtenAtViews(await receiptWith(kind, input)))
          expect(held, `writtenAt ${JSON.stringify(input)} reached the receipt`).toBeUndefined();
      });
    }

    it(`v32 positive control RCPT-2 ${kind} E1: an already canonical timestamp is kept as it is`, async () => {
      for (const held of writtenAtViews(await receiptWith(kind, "2026-02-03T04:05:06.789Z")))
        expect(held).toBe("2026-02-03T04:05:06.789Z");
    });

    it(`RCPT-2 ${kind} E1: every writtenAt a receipt holds is canonical (it equals its own toISOString), whatever the input`, async () => {
      for (const input of [...normalised, ...shifted, ...unreadable].map(([, value]) => value)) {
        for (const held of writtenAtViews(await receiptWith(kind, input))) {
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
    });
  },
);
