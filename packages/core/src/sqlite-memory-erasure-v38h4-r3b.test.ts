import { describe, expect, it } from "vitest";
import {
  createMemorySnapshotBundle,
  InMemoryMemoryStore,
  verifiablyDeleteMemory,
  type MemoryOperation,
  type MemoryStore,
} from "@omega/memory";
import { SqliteMemoryStore } from "./sqlite.js";

// v3.8 writer H4 (#18446), fi-security 57657cd9 R3(b): MEASURE sqlite-memory-audit-mark-restore against an ORDINARY own round trip. The cell
// restores, with replaceOperations, a log holding ONE forged entry (another store's tombstone audit delete of the live id, its actor and identity
// rewritten to carry a canary). The ruling: "If an ordinary own round trip is verified:true at REL, it is a P2 regression: fix it. If not, it is P3
// (fail-closed on forged input), documented." The cells below are the ordinary own round trips on the same fixture (no forged or foreign entry), which
// must verify true and leave no text, and the foreign-entry cells, which record what the store does with a carried entry it did not write. Columns are
// in the H4 RESULT (REL 1cc1eca8 | V37 521a7cdd | fold 85a9be6d | 272119d6 | H4). Evidence class: deterministic fixtures through public entry points.
// No model, no network. Synthetic canaries only.

const CANARY = "ZZV38H4_R3B_SYNTH_CANARY";
const admin = { allTenants: true as const, actor: { userId: "fixture-administrator" } };
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
function administrator(store: SqliteMemoryStore): MemoryStore {
  return new Proxy(store as unknown as MemoryStore, {
    get(target, key) {
      if (key === "delete")
        return (id: string, opts: object) =>
          (target as unknown as SqliteMemoryStore).delete(id, { ...opts, ...admin } as never);
      const value = Reflect.get(target, key);
      return typeof value === "function"
        ? (value as (...args: unknown[]) => unknown).bind(target)
        : value;
    },
  });
}
const rowsHolding = async (store: SqliteMemoryStore, token: string) =>
  (await store.listOperations({ allTenants: true } as never))
    .map((op) => JSON.stringify(op))
    .filter((op) => op.includes(token));

type Round =
  | "own put, own log restored (replaceOperations)"
  | "own put, own log restored twice"
  | "two own puts, own log restored (replaceOperations)"
  | "own put, plain restore (log kept)";
describe("57657cd9 R3(b) (v3.8 H4): the ordinary own round trip on the audit-mark-restore fixture erases and verifies true", () => {
  for (const round of [
    "own put, own log restored (replaceOperations)",
    "own put, own log restored twice",
    "two own puts, own log restored (replaceOperations)",
    "own put, plain restore (log kept)",
  ] as Round[]) {
    it(`h4 r3b own round trip [${round}]: verified:true, no row holds the text`, async () => {
      const raw = await SqliteMemoryStore.open(":memory:", { tenancy: "single-org" });
      try {
        const record = await raw.put({
          scope: "workspace",
          workspaceId: "w",
          content: `synthetic note ${CANARY}`,
          tags: [],
          importance: 0.5,
        });
        if (round.includes("two own puts"))
          await raw.put({
            scope: "workspace",
            workspaceId: "w",
            content: "a second synthetic note",
            tags: [],
            importance: 0.5,
          });
        const bundle = await raw.exportSnapshot({ ...admin } as never);
        const replaceOperations = !round.includes("plain restore");
        await raw.restoreSnapshot(bundle, { replaceOperations, actor: admin.actor } as never);
        if (round.includes("twice"))
          await raw.restoreSnapshot(await raw.exportSnapshot({ ...admin } as never), {
            replaceOperations,
            actor: admin.actor,
          } as never);
        expect(
          (await rowsHolding(raw, CANARY)).length,
          "fixture: the log holds the text",
        ).toBeGreaterThan(0);
        expect
          .soft(
            (await verifiablyDeleteMemory(administrator(raw), record.id, FAST)).verified,
            "an ordinary own round trip does not verify",
          )
          .toBe(true);
        expect.soft(await rowsHolding(raw, CANARY), "a row holds the erased text").toEqual([]);
      } finally {
        raw.close();
      }
    });
  }
});

// Known limit (P3, fi-security 57657cd9 R3(b)): a log restored with replaceOperations that carries a delete of the LIVE id which this store did not write (the
// audit-mark-restore cell's forged entry, or another store's entry as written) is read as a life boundary, so the copy of the record the restore's own
// snapshot.restore row embeds is not proven the record's own (R-1). The erase fails closed: the record is erased (not live), no row is written for
// another holder (the restore row stays byte-identical; only the erased id's own content-free entries are redacted, as at REL), and the receipt reads verified:false. The ordinary own round trips above
// verify true at every tree. The parity target (verified:true) is the audit-mark-restore cell, kept as REL shows it and skipped as this known limit.
describe("57657cd9 R3(b) (v3.8 H4): a carried delete of the live id that the store did not write fails closed (known limit, P3)", () => {
  for (const forged of [true, false])
    it(`h4 r3b known limit [${forged ? "forged: another store's tombstone delete, actor and identity rewritten (the audit-mark-restore cell)" : "another store's tombstone delete, carried as written"}]: erased, nothing written to another holder, verified:false`, async () => {
      const raw = await SqliteMemoryStore.open(":memory:", { tenancy: "single-org" });
      try {
        const record = await raw.put({
          scope: "workspace",
          workspaceId: "w",
          content: `synthetic note ${CANARY}`,
          tags: [],
          importance: 0.5,
        });
        const other = new InMemoryMemoryStore();
        await other.importPortableState({
          records: [record],
          blocks: [],
          links: [],
          operations: [],
        });
        await other.tombstone(record.id, { reason: "r", ...admin });
        const written = (await other.listOperations()).find(
          (operation) => operation.kind === "record.delete" && operation.memoryId === record.id,
        ) as MemoryOperation;
        const carried = forged
          ? ({
              ...structuredClone(written),
              id: "memop_forged",
              actorUserId: "ZZV38H4_R3B_FORGED_ACTOR",
              metadata: {
                ...(written.metadata as object),
                identity: { note: "ZZV38H4_R3B_FORGED_ACTOR" },
              },
            } as unknown as MemoryOperation)
          : written;
        const bundle = await raw.exportSnapshot();
        await raw.restoreSnapshot(
          createMemorySnapshotBundle({ ...bundle, operations: [carried] }),
          { replaceOperations: true, actor: admin.actor },
        );
        const pre = (await raw.listOperations({ allTenants: true } as never)).map((op) =>
          JSON.stringify(op),
        );
        const receipt = await verifiablyDeleteMemory(administrator(raw), record.id, FAST);
        const post = (await raw.listOperations({ allTenants: true } as never)).map((op) =>
          JSON.stringify(op),
        );
        expect
          .soft(
            (await raw.list(undefined, { allTenants: true } as never)).map((held) => held.id),
            "the erased record is live",
          )
          .not.toContain(record.id);
        expect
          .soft(
            pre
              .filter((row) => row.includes('"kind":"snapshot.restore"'))
              .filter((row) => !post.includes(row)),
            "the restore row was written",
          )
          .toEqual([]);
        expect
          .soft(
            post
              .filter((row) => !pre.includes(row))
              .map(
                (row) =>
                  JSON.parse(row) as {
                    kind: string;
                    memoryId?: string;
                    before?: unknown;
                    after?: unknown;
                  },
              )
              .filter(
                (row) =>
                  row.memoryId !== record.id || row.before !== undefined || row.after !== undefined,
              ),
            "a row other than the erased id's own content-free entries was written",
          )
          .toEqual([]); // the carried content-free delete of the erased id itself is the erased record's own under the proven single-org rule (v3.8f erasureRestoredEntryPlaced; REL redacts it too)
        expect
          .soft(
            post.filter((row) => row.includes(CANARY) && !pre.includes(row)),
            "a row written after the erase holds the erased text",
          )
          .toEqual([]);
        expect
          .soft(
            post
              .filter((row) => row.includes(CANARY))
              .map((row) => (JSON.parse(row) as { kind: string }).kind),
            "the rows left holding the text",
          )
          .toEqual(["snapshot.restore"]);
        expect
          .soft(receipt.verified, "verified:true while the restore row holds the erased text")
          .toBe(false);
      } finally {
        raw.close();
      }
    });
});
