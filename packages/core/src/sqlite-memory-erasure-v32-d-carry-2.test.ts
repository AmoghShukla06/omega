import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, describe, expect, it } from "vitest";
import {
  verifiablyDeleteMemory,
  type MemoryOperation,
  type MemoryDeletionReceipt,
  type MemoryStore,
} from "@omega/memory";
import { SqliteMemoryStore } from "./index.js";

// v3.2 (RED) on SQLite, item d-carry-2: ONE org-bearing record or logged snapshot anywhere in a single-org-configured store must not turn
// the counting off (fi-security ruling A). Evidence class: deterministic fixtures through public entry points (no model, no network); the one
// logged snapshot is an operation row inserted with node:sqlite (a store's own snapshot omits the orgId and SqliteMemoryStore has no op-log
// import). Same cases as packages/memory/src/memory-erasure-v32-d-carry-2.test.ts, minus the parked trigger (SQLite has no tombstones).
// Fixture: tenancy "single-org", an erased org-less record, two live org-less same-scope peers whose operation rows quote its text or name its
// id, and ONE org-z item. Expected at the v3.2 head: nothing is written to the peers' rows and E1 reads verified:false with ONE fixed constant
// value-free reason. SQLite has no record update, so the peers keep the quote in their live body; SQLite's verify does not count a live body.
// Positive controls (pass at the start head 77c016e0 and at the v3.2 head): (pc1) no orgId anywhere: the peer is scrubbed and a clean erase
// verifies; (pc2) a clean erase beside an org-z item verifies; (pc3) a peer of a KNOWN DIFFERENT org is not counted; (pc4) a same-org peer is
// scrubbed although an org-z record exists.

const CONTENT = "Ana V32_D_CARRY_2_CANARY_1 private note";
const owner = "owner-a";
const admin = { allTenants: true as const, actor: { userId: "fixture-administrator" } };
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
type Entry = "E1 verifiablyDeleteMemory" | "E2 delete+redactMemoryOperations";
const entries: readonly Entry[] = ["E1 verifiablyDeleteMemory", "E2 delete+redactMemoryOperations"];
type Trigger = "one live org-z record" | "one org-z logged snapshot";
const triggers: readonly Trigger[] = ["one live org-z record", "one org-z logged snapshot"];
const T = { timeout: 60_000 };

const dirs: string[] = [];
const stores: SqliteMemoryStore[] = [];
afterAll(async () => {
  for (const store of stores) {
    try {
      store.close();
    } catch {
      /* closed by the test */
    }
  }
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function open() {
  const dir = await mkdtemp(join(tmpdir(), "omega-ome69v32-dc2-sqlite-"));
  dirs.push(dir);
  const path = join(dir, "mem.db");
  const handle = async () => {
    const store = await SqliteMemoryStore.open(path, { tenancy: "single-org" });
    stores.push(store);
    return store;
  };
  const store = await handle();
  const log = async (): Promise<MemoryOperation[]> => {
    const fresh = await SqliteMemoryStore.open(path, { tenancy: "single-org" });
    try {
      return await fresh.listOperations();
    } finally {
      fresh.close();
    }
  };
  return { path, store, handle, log };
}
type Opened = Awaited<ReturnType<typeof open>>;

function administrator(store: SqliteMemoryStore): MemoryStore {
  return new Proxy(store as unknown as MemoryStore, {
    get(inner, key) {
      if (key === "list")
        return (scope: Parameters<MemoryStore["list"]>[0]) =>
          inner.list(scope, { allTenants: true });
      if (key === "delete")
        return (id: string, opts: Parameters<MemoryStore["delete"]>[1]) =>
          inner.delete(id, { ...opts, ...admin });
      const value = Reflect.get(inner, key),
        own = Reflect.getOwnPropertyDescriptor(inner, key);
      return typeof value === "function" && own?.configurable !== false ? value.bind(inner) : value;
    },
  });
}

async function erase(
  entry: Entry,
  store: SqliteMemoryStore,
  id: string,
): Promise<MemoryDeletionReceipt | undefined> {
  if (entry === "E1 verifiablyDeleteMemory")
    return verifiablyDeleteMemory(administrator(store), id, FAST);
  expect(await store.delete(id, { redactContent: true, ...admin }), "fixture: the E2 delete").toBe(
    true,
  );
  await store.redactMemoryOperations(id, { includeLinks: true });
  return undefined;
}

const entriesOf = (log: readonly MemoryOperation[], memoryId: string): string =>
  JSON.stringify(log.filter((op) => op.memoryId === memoryId));
const user = (
  org: string | undefined,
  content: string,
  metadata?: Record<string, unknown>,
): Parameters<MemoryStore["put"]>[0] =>
  ({
    ...(org === undefined ? {} : { orgId: org }),
    ownerId: owner,
    scope: "user" as const,
    content,
    tags: [],
    importance: 0.5,
    ...(metadata === undefined ? {} : { metadata }),
  }) as Parameters<MemoryStore["put"]>[0];
const quoting = (id: string) => ({ quote: { memoryId: id, field: "content", text: CONTENT } });
const naming = (id: string) => ({ edge: { sourceId: id, kind: "supports" } });

async function seedPair(
  store: SqliteMemoryStore,
  erasedOrg: string | undefined,
  otherOrg: string | undefined,
) {
  const s = store as unknown as MemoryStore;
  const ana = await s.put(user(erasedOrg, CONTENT));
  const quoter = await s.put(user(otherOrg, "Bo quotes Ana", quoting(ana.id)));
  const namer = await s.put(user(otherOrg, "Cy links Ana", naming(ana.id)));
  return { ana, quoter, namer };
}

/** Plants ONE org-bearing item of another tenant. The snapshot trigger closes the handle (a raw row insert) and reopens it, so the caller reads `opened.store` again. */
async function plantOrgZ(opened: Opened, trigger: Trigger): Promise<SqliteMemoryStore> {
  if (trigger === "one live org-z record") {
    await opened.store.put({
      orgId: "org-z",
      ownerId: "owner-z",
      scope: "user",
      content: "An unrelated org-z note",
      tags: [],
      importance: 0.5,
    });
    return opened.store;
  }
  opened.store.close();
  const at = new Date().toISOString(),
    zed = "mem_v32_forged_org_snapshot";
  const db = new DatabaseSync(opened.path);
  try {
    db.prepare(
      "INSERT INTO omega_memory_operations (id, kind, created_at, memory_id, after_json) VALUES (?, 'record.put', ?, ?, ?)",
    ).run(
      "memop_v32_forged_org_snapshot",
      at,
      zed,
      JSON.stringify({
        id: zed,
        scope: "user",
        orgId: "org-z",
        ownerId: "owner-z",
        content: "An unrelated org-z note",
        tags: [],
        importance: 0.5,
        createdAt: at,
        updatedAt: at,
      }),
    );
  } finally {
    db.close();
  }
  const store = await opened.handle();
  expect(
    entriesOf(await opened.log(), zed),
    "fixture: the stored log holds a snapshot carrying org-z",
  ).toContain('"orgId":"org-z"');
  return store;
}

function expectValueFree(receipt: MemoryDeletionReceipt, others: readonly string[]) {
  const text = JSON.stringify(receipt);
  for (const needle of [...others, "org-z", "owner-z", "Bo quotes Ana", "Cy links Ana"])
    expect
      .soft(text.includes(needle), "the receipt names another record, tenant or text")
      .toBe(false);
}

describe("SqliteMemoryStore: one org-bearing record cannot turn the counting off (v3.2 d-carry-2)", () => {
  for (const trigger of triggers) {
    it(
      `[d-carry-2] sqlite, ${trigger}, E1 verifiablyDeleteMemory: an org-less same-scope peer's entry that holds the erased id and text is not written and the receipt reads verified:false`,
      T,
      async () => {
        const opened = await open();
        const store = await plantOrgZ(opened, trigger);
        const { ana, quoter, namer } = await seedPair(store, undefined, undefined);
        const before = await opened.log();
        for (const [id, needle] of [
          [quoter.id, CONTENT],
          [namer.id, ana.id],
        ] as const)
          expect(
            entriesOf(before, id),
            "fixture: the peer's entry holds the erased text or id",
          ).toContain(needle);
        const receipt = (await erase("E1 verifiablyDeleteMemory", store, ana.id))!;
        const after = await opened.log();
        for (const id of [quoter.id, namer.id])
          expect
            .soft(
              entriesOf(after, id) === entriesOf(before, id),
              "the erase wrote another record's entry",
            )
            .toBe(true);
        expect
          .soft(receipt, "an unscrubbed same-scope org-less entry did not withhold verified")
          .toMatchObject({ found: true, verified: false });
        expectValueFree(receipt, [quoter.id, namer.id]);
      },
    );

    it(
      `[d-carry-2] sqlite, ${trigger}, E2 delete+redactMemoryOperations: no write to the org-less same-scope peer's entry (no receipt; passes at every commit)`,
      T,
      async () => {
        const opened = await open();
        const store = await plantOrgZ(opened, trigger);
        const { ana, quoter, namer } = await seedPair(store, undefined, undefined);
        const before = await opened.log();
        await erase("E2 delete+redactMemoryOperations", store, ana.id);
        const after = await opened.log();
        for (const id of [quoter.id, namer.id])
          expect
            .soft(
              entriesOf(after, id) === entriesOf(before, id),
              "the erase wrote another record's entry",
            )
            .toBe(true);
      },
    );
  }

  it(
    "[d-carry-2] sqlite, one live org-z record, E2 then the verifying E1 re-run on the erased id: the receipt reads verified:false and no entry is written",
    T,
    async () => {
      const opened = await open();
      const store = await plantOrgZ(opened, "one live org-z record");
      const { ana, quoter, namer } = await seedPair(store, undefined, undefined);
      await erase("E2 delete+redactMemoryOperations", store, ana.id);
      const before = await opened.log();
      expect(
        entriesOf(before, quoter.id) + entriesOf(before, namer.id),
        "fixture: the E2 erase left the peers' entries as they were",
      ).toContain(CONTENT);
      const receipt = (await erase("E1 verifiablyDeleteMemory", store, ana.id))!;
      const after = await opened.log();
      for (const id of [quoter.id, namer.id])
        expect
          .soft(
            entriesOf(after, id) === entriesOf(before, id),
            "the verifying re-run wrote another record's entry",
          )
          .toBe(true);
      expect
        .soft(receipt.verified, "the re-run read verified:true over an unscrubbed same-scope entry")
        .toBe(false);
    },
  );

  it(
    "[d-carry-2] sqlite, one live org-z record, E1: the reason is ONE fixed constant (the same text for one residual peer and for two peers of other ids)",
    T,
    async () => {
      const reasons: (string | undefined)[] = [];
      for (const peers of [1, 2]) {
        const opened = await open();
        const store = await plantOrgZ(opened, "one live org-z record");
        const ana = await store.put(user(undefined, CONTENT));
        for (let n = 0; n < peers; n += 1)
          await store.put(user(undefined, `Peer ${n} quotes Ana`, quoting(ana.id)));
        const receipt = (await erase("E1 verifiablyDeleteMemory", store, ana.id))!;
        expect
          .soft(receipt.verified, "the receipt reads verified:true over a residual")
          .toBe(false);
        reasons.push(receipt.auditVerificationReason);
      }
      expect
        .soft(
          typeof reasons[0] === "string" && reasons[0].length > 0,
          "the receipt carries no reason",
        )
        .toBe(true);
      expect
        .soft(reasons[0] === reasons[1], "the reason differs between one and two residual entries")
        .toBe(true);
    },
  );

  for (const entry of entries) {
    it(
      `(pc1) sqlite, single-org with no orgId anywhere, ${entry}: an org-less live same-scope peer's entry is scrubbed and a clean erase verifies true`,
      T,
      async () => {
        const opened = await open();
        const { ana, quoter, namer } = await seedPair(opened.store, undefined, undefined);
        const receipt = await erase(entry, opened.store, ana.id);
        const log = await opened.log();
        expect(
          entriesOf(log, quoter.id).includes(CONTENT),
          "a live org-less peer's entry keeps the erased text",
        ).toBe(false);
        expect(
          entriesOf(log, namer.id).includes(ana.id),
          "a live org-less peer's entry keeps the erased id",
        ).toBe(false);
        if (receipt !== undefined)
          expect(receipt, "a complete erase did not verify").toMatchObject({
            found: true,
            verified: true,
            auditContentResidual: false,
          });
      },
    );

    it(
      `(pc3) sqlite, ${entry}: an entry of a live record of a KNOWN DIFFERENT org (org-z peer, org-a erased) is not written and not counted`,
      T,
      async () => {
        const opened = await open();
        const { ana, quoter, namer } = await seedPair(opened.store, "org-a", "org-z");
        const before = await opened.log();
        const receipt = await erase(entry, opened.store, ana.id);
        const after = await opened.log();
        for (const id of [quoter.id, namer.id])
          expect(
            entriesOf(after, id) === entriesOf(before, id),
            "the erase wrote another tenant's entry",
          ).toBe(true);
        if (receipt !== undefined)
          expect(receipt, "a known different org's entry was counted").toMatchObject({
            found: true,
            verified: true,
          });
      },
    );

    it(
      `(pc4) sqlite, ${entry}: a same-org (org-a) same-scope peer is scrubbed although an org-z record exists, and the receipt verifies`,
      T,
      async () => {
        const opened = await open();
        const store = await plantOrgZ(opened, "one live org-z record");
        const { ana, quoter, namer } = await seedPair(store, "org-a", "org-a");
        const receipt = await erase(entry, store, ana.id);
        const log = await opened.log();
        expect(
          entriesOf(log, quoter.id).includes(CONTENT),
          "a same-org peer's entry keeps the erased text",
        ).toBe(false);
        expect(
          entriesOf(log, namer.id).includes(ana.id),
          "a same-org peer's entry keeps the erased id",
        ).toBe(false);
        if (receipt !== undefined)
          expect(receipt, "the same-org erase did not verify").toMatchObject({
            found: true,
            verified: true,
            auditContentResidual: false,
          });
      },
    );
  }

  for (const trigger of triggers) {
    it(
      `(pc2) sqlite, ${trigger}, E1: a clean erase of an org-less record with no peer verifies true`,
      T,
      async () => {
        const opened = await open();
        const store = await plantOrgZ(opened, trigger);
        const ana = await store.put(user(undefined, CONTENT));
        const receipt = await erase("E1 verifiablyDeleteMemory", store, ana.id);
        expect(receipt, "a clean erase did not verify").toMatchObject({
          found: true,
          deleted: true,
          verified: true,
          auditContentResidual: false,
        });
      },
    );
  }
});
