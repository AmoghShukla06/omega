import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, describe, expect, it } from "vitest";
import {
  createTenantScopedMemoryStore,
  verifiablyDeleteMemory,
  type MemoryOperation,
  type MemoryDeletionReceipt,
  type MemoryStore,
} from "@omega/memory";
import { SqliteMemoryStore } from "./index.js";

// v3.1 (RED) on SQLite: the single-organization rule of an administrator's erase (lead + fi-security ruling 7d30adbf, STEER 1).
// Evidence class: deterministic fixtures through public entry points (no model, no network); every store API used exists at REL (1cc1eca8),
// at v3 (be1c7dd6) and at the v3.1 head. Two fixtures read or edit the database file directly with node:sqlite, as a raw document edit
// would on a file store: the byte check (every table row) and case e2's seeded snapshot (one inserted operation row whose after_json
// carries an orgId; a store's own logged snapshot omits the orgId, and SqliteMemoryStore has no op-log import).
//
// Rule under test (cases as in packages/memory/src/memory-erasure-v31-single-org.test.ts):
//   (a) single-org store, no orgId anywhere: a live same-scope org-less record's entry that quotes the erased text or names the id is
//       scrubbed, the operation rows hold none of the erased text, the receipt verifies. (p1-10) a same-scope org-less derived fact is erased.
//   (b) MIXED, (d) configured multi-tenant with org-less records, (e1/e2) one org-bearing record or snapshot, (f) fresh handle, (g) tenant
//       view: fail-closed, the other record's entries are byte-identical and not counted. (h) same-org positive controls.
// SQLite has no record update, so the other records keep the quote in their live body; an erase does not edit another live record, so the
// byte check reads every table except the live records (omega_memory and its full-text index) and SQLite's verify does not count a live
// body (at REL either). Messages are value-free: comparisons are booleans.

const CONTENT = "Ana V31_SINGLE_ORG_CANARY_1 private note";
const owner = "owner-a";
const admin = { allTenants: true as const, actor: { userId: "fixture-administrator" } };
type Tenancy = { tenancy?: "single-org" | "multi-tenant" };
type Entry = "E1 verifiablyDeleteMemory" | "E2 delete+redactMemoryOperations";
const entries: readonly Entry[] = ["E1 verifiablyDeleteMemory", "E2 delete+redactMemoryOperations"];
const tenancies: readonly [string, Tenancy][] = [
  ["tenancy omitted", {}],
  ['tenancy "single-org"', { tenancy: "single-org" }],
];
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

async function open(tenancy: Tenancy = {}) {
  const dir = await mkdtemp(join(tmpdir(), "omega-ome69v31-sqlite-"));
  dirs.push(dir);
  const path = join(dir, "mem.db");
  const handle = async (options: Tenancy = tenancy) => {
    const store = await SqliteMemoryStore.open(path, options);
    stores.push(store);
    return store;
  };
  const store = await handle();
  /** The operation log as stored, read back through a fresh handle. */
  const log = async (): Promise<MemoryOperation[]> => {
    const fresh = await SqliteMemoryStore.open(path, tenancy);
    try {
      return await fresh.listOperations();
    } finally {
      fresh.close();
    }
  };
  /** Every row of every table, as text; without `withRecords` the live records (omega_memory and its full-text index) are skipped. */
  const bytes = (withRecords = false): string => {
    const db = new DatabaseSync(path);
    try {
      const tables = (
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
          name: string;
        }[]
      )
        .map((row) => row.name)
        .filter(
          (name) =>
            withRecords || (name !== "omega_memory" && !name.startsWith("omega_memory_fts")),
        );
      return tables
        .map((name) =>
          JSON.stringify(
            db.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all(),
            (_key, value: unknown) =>
              value instanceof Uint8Array ? Buffer.from(value).toString("latin1") : value,
          ),
        )
        .join("\n");
    } finally {
      db.close();
    }
  };
  return { path, store, handle, log, bytes };
}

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
  alreadyDeleted = false,
): Promise<MemoryDeletionReceipt | undefined> {
  if (entry === "E1 verifiablyDeleteMemory")
    return verifiablyDeleteMemory(administrator(store), id, { verifyAttempts: 1 });
  expect(await store.delete(id, { redactContent: true, ...admin }), "fixture: the E2 delete").toBe(
    !alreadyDeleted,
  );
  await store.redactMemoryOperations(id, { includeLinks: true });
  return undefined;
}

const entriesOf = (log: readonly MemoryOperation[], memoryId: string): string =>
  JSON.stringify(log.filter((op) => op.memoryId === memoryId));
const liveOf = async (store: SqliteMemoryStore, id: string): Promise<string> =>
  JSON.stringify(
    (await store.list(undefined, { allTenants: true })).filter((record) => record.id === id),
  );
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
  store: MemoryStore,
  erasedOrg: string | undefined,
  otherOrg: string | undefined,
) {
  const ana = await store.put(user(erasedOrg, CONTENT));
  const quoter = await store.put(user(otherOrg, "Bo quotes Ana", quoting(ana.id)));
  const namer = await store.put(user(otherOrg, "Cy links Ana", naming(ana.id)));
  return { ana, quoter, namer };
}

async function expectUntouched(
  log: () => Promise<MemoryOperation[]>,
  ids: readonly string[],
  run: () => Promise<MemoryDeletionReceipt | undefined>,
  what: string,
) {
  const before = await log();
  for (const id of ids)
    expect(
      entriesOf(before, id),
      "fixture: the other record's entry names the erased record",
    ).not.toBe("[]");
  const receipt = await run();
  const after = await log();
  for (const id of ids)
    expect
      .soft(
        entriesOf(after, id) === entriesOf(before, id),
        `${what}: the erase wrote another record's entry`,
      )
      .toBe(true);
  if (receipt !== undefined)
    expect
      .soft(
        receipt,
        `${what}: an unscrubbed reference in the caller's own scope did not withhold verified`,
      )
      .toMatchObject({ found: true, verified: false }); // v3.2 ruling A: an entry the erase did not scrub, in the caller's own scope by ids with an unknown org, makes the receipt verified:false
}

describe("SqliteMemoryStore: the single-organization rule of an erase (v3.1)", () => {
  for (const [label, tenancy] of tenancies) {
    for (const entry of entries) {
      it(
        `[single-org regression] (a) ${label}, ${entry}: a live same-scope org-less record whose entry quotes the erased text or names the id is scrubbed, and the receipt verifies over no residual`,
        T,
        async () => {
          const opened = await open(tenancy);
          const { ana, quoter, namer } = await seedPair(
            opened.store as unknown as MemoryStore,
            undefined,
            undefined,
          );
          for (const record of [ana, quoter, namer])
            expect(JSON.stringify(record), "fixture: the record names no orgId").not.toContain(
              "orgId",
            );
          expect(
            entriesOf(await opened.log(), quoter.id).includes(CONTENT),
            "fixture: the quoting record's entry holds the erased text",
          ).toBe(true);
          expect(
            entriesOf(await opened.log(), namer.id).includes(ana.id),
            "fixture: the naming record's entry names the erased id",
          ).toBe(true);

          const receipt = await erase(entry, opened.store, ana.id);
          const log = await opened.log();
          expect
            .soft(
              entriesOf(log, quoter.id).includes(CONTENT),
              "REGRESSION: a live same-scope org-less record's entry keeps the erased text",
            )
            .toBe(false);
          expect
            .soft(
              entriesOf(log, namer.id).includes(ana.id),
              "REGRESSION: a live same-scope org-less record's entry still names the erased id",
            )
            .toBe(false);
          expect
            .soft(
              opened.bytes().includes(CONTENT),
              "REGRESSION: a database row outside the live records still holds the erased text",
            )
            .toBe(false);
          if (receipt !== undefined)
            expect
              .soft(receipt, "the receipt does not read verified:true after a complete erase")
              .toMatchObject({ found: true, verified: true, auditContentResidual: false });
        },
      );
    }
  }

  const binding = { agentId: "agent-a", sessionId: "session-a" };
  const source = (turnId: string) => ({
    version: "omega-conversation-raw/v1",
    conversationId: "conv-1",
    sessionId: binding.sessionId,
    turnIndex: 0,
    turnId,
    speaker: "ana",
    role: "user",
    coordinateSystem: "stored-record",
    originalSpan: { start: 0, end: 30 },
    participants: [{ id: "ana", name: "Ana" }],
  });
  const turn = {
    ...binding,
    scope: "session" as const,
    kind: "episodic" as const,
    content: CONTENT,
    tags: ["conversation"],
    importance: 0.3,
    metadata: { source: source("t1") },
  };
  const fact = (turnId: string) => ({
    ...binding,
    scope: "session" as const,
    kind: "semantic" as const,
    content: "Ana shared a contact detail",
    tags: ["conversation", "conversation-fact"],
    importance: 0.5,
    metadata: {
      source: source("t1"),
      fact: {
        version: "omega-conversation-fact/v1",
        canonicalKey: JSON.stringify(["omega-conversation-fact/v1", "ana", "shared", "V31_obj"]),
        subjectId: JSON.stringify(["conv-1", "participant", "ana"]),
        subject: "Ana",
        relation: "shared",
        object: "V31_obj",
        assertionStatus: "asserted",
        negated: false,
        event: false,
        sourceRecordIds: [turnId],
        sourceTurnIds: ["t1"],
        sourceSpans: [{ recordId: turnId, turnId: "t1", start: 0, end: 10, quote: "Ana shared" }],
        participants: [{ id: "ana", name: "Ana" }],
      },
    },
  });
  for (const [label, tenancy] of tenancies) {
    it(
      `(p1-10) ${label}, E1 verifiablyDeleteMemory: a same-scope org-less derived fact of the erased org-less turn is erased, and the receipt verifies`,
      T,
      async () => {
        const opened = await open(tenancy);
        const t1 = await opened.store.put(turn),
          f1 = await opened.store.put(fact(t1.id));
        for (const record of [t1, f1])
          expect(JSON.stringify(record), "fixture: the record names no orgId").not.toContain(
            "orgId",
          );
        const receipt = await erase("E1 verifiablyDeleteMemory", opened.store, t1.id);
        expect
          .soft(
            (await liveOf(opened.store, f1.id)) === "[]",
            "DEFECT P1-10 (single-org): the same-scope org-less derived fact survived the erase",
          )
          .toBe(true);
        expect
          .soft(receipt, "the receipt did not verify")
          .toMatchObject({ found: true, verified: true });
      },
    );
  }

  for (const entry of entries) {
    it(
      `(b) MIXED store, ${entry}: erasing an org-a record leaves a live org-less same-scope record that quotes or names it as it was, and the receipt reads verified:false`,
      T,
      async () => {
        const opened = await open();
        const { ana, quoter, namer } = await seedPair(
          opened.store as unknown as MemoryStore,
          "org-a",
          undefined,
        );
        await expectUntouched(
          opened.log,
          [quoter.id, namer.id],
          () => erase(entry, opened.store, ana.id),
          "MIXED, org-a erased",
        );
      },
    );

    it(
      `(b) MIXED store, ${entry}: erasing an org-less record leaves a live org-a same-scope record that quotes or names it as it was, and the receipt reads verified:false`,
      T,
      async () => {
        const opened = await open();
        const { ana, quoter, namer } = await seedPair(
          opened.store as unknown as MemoryStore,
          undefined,
          "org-a",
        );
        await expectUntouched(
          opened.log,
          [quoter.id, namer.id],
          () => erase(entry, opened.store, ana.id),
          "MIXED, org-less erased",
        );
      },
    );

    it(
      `(b) MIXED store, ${entry}: with org-a records present, erasing an org-less record leaves another live org-less same-scope record as it was, and the receipt reads verified:false`,
      T,
      async () => {
        const opened = await open();
        await opened.store.put(user("org-a", "An org-a note"));
        const { ana, quoter, namer } = await seedPair(
          opened.store as unknown as MemoryStore,
          undefined,
          undefined,
        );
        await opened.store.put(user("org-a", "An org-a note naming the erased id", naming(ana.id)));
        await expectUntouched(
          opened.log,
          [quoter.id, namer.id],
          () => erase(entry, opened.store, ana.id),
          "MIXED, org-less to org-less",
        );
      },
    );

    // (d) A multi-tenant put refuses a record with no orgId: the records are written through a single-org handle, which is closed, and the
    // erase runs on a handle of the same database opened with tenancy "multi-tenant".
    it(
      `(d) configured multi-tenant, records all org-less, ${entry}: a live org-less same-scope record is not written, and the receipt reads verified:false`,
      T,
      async () => {
        const opened = await open();
        const { ana, quoter, namer } = await seedPair(
          opened.store as unknown as MemoryStore,
          undefined,
          undefined,
        );
        opened.store.close();
        const multi = await opened.handle({ tenancy: "multi-tenant" });
        expect(
          await liveOf(multi, quoter.id),
          "fixture: the multi-tenant handle reads the org-less record",
        ).toContain(quoter.id);
        await expectUntouched(
          opened.log,
          [quoter.id, namer.id],
          () => erase(entry, multi, ana.id),
          "multi-tenant, all org-less",
        );
      },
    );

    it(
      `(e1) single-org, one unrelated record carries an orgId, ${entry}: a live org-less same-scope record is not written`,
      T,
      async () => {
        const opened = await open();
        await opened.store.put({
          orgId: "org-z",
          ownerId: "owner-z",
          scope: "user",
          content: "An unrelated org-z note",
          tags: [],
          importance: 0.5,
        });
        const { ana, quoter, namer } = await seedPair(
          opened.store as unknown as MemoryStore,
          undefined,
          undefined,
        );
        await expectUntouched(
          opened.log,
          [quoter.id, namer.id],
          () => erase(entry, opened.store, ana.id),
          "one org-bearing record",
        );
      },
    );

    // (e2) One logged snapshot carries an orgId: an operation row of a record that is not live, inserted with node:sqlite while no handle is open.
    it(
      `(e2) single-org, one logged snapshot carries an orgId, ${entry}: a live org-less same-scope record is not written`,
      T,
      async () => {
        const opened = await open();
        const { ana, quoter, namer } = await seedPair(
          opened.store as unknown as MemoryStore,
          undefined,
          undefined,
        );
        opened.store.close();
        const at = new Date().toISOString(),
          zed = "mem_v31_forged_org_snapshot";
        const db = new DatabaseSync(opened.path);
        try {
          db.prepare(
            "INSERT INTO omega_memory_operations (id, kind, created_at, memory_id, after_json) VALUES (?, 'record.put', ?, ?, ?)",
          ).run(
            "memop_v31_forged_org_snapshot",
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
          "fixture: the stored log holds a snapshot carrying an orgId",
        ).toContain('"orgId":"org-z"');
        expect(await liveOf(store, zed), "fixture: the snapshot's record is not live").toBe("[]");
        await expectUntouched(
          opened.log,
          [quoter.id, namer.id],
          () => erase(entry, store, ana.id),
          "one org-bearing snapshot",
        );
      },
    );

    // (f) Fresh-handle fallback: the delete (redactContent) on handle 1, the erase re-run on a fresh handle 2 whose only place of the erased
    // record is the durable place book. The durable place alone is not live, so the org-less live record is not written.
    it(
      `(f) single-org fresh handle, ${entry}: a re-run after a delete-without-redaction leaves a live org-less same-scope record as it was`,
      T,
      async () => {
        const opened = await open();
        const { ana, quoter, namer } = await seedPair(
          opened.store as unknown as MemoryStore,
          undefined,
          undefined,
        );
        expect(
          await opened.store.delete(ana.id, { redactContent: true, ...admin }),
          "fixture: the delete on handle 1",
        ).toBe(true);
        const fresh = await opened.handle();
        expect(
          await liveOf(fresh, ana.id),
          "fixture: the erased record is not live on the fresh handle",
        ).toBe("[]");
        expect(
          await liveOf(fresh, quoter.id),
          "fixture: the quoting record is live on the fresh handle",
        ).toContain(quoter.id);
        const before = await opened.log();
        const receipt = await erase(entry, fresh, ana.id, true);
        const after = await opened.log();
        if (receipt !== undefined)
          expect
            .soft(
              receipt,
              "fresh handle: an unscrubbed reference in the caller's own scope did not withhold verified",
            )
            .toMatchObject({ verified: false }); // v3.2 ruling A
        for (const id of [quoter.id, namer.id])
          expect
            .soft(
              entriesOf(after, id) === entriesOf(before, id),
              "fresh handle: the erase wrote a live org-less record's entry from the durable place alone",
            )
            .toBe(true);
      },
    );
  }

  it(
    "(g) tenant view over a single-org store, E1 and E2 through the view: no other org-less record's entry is written",
    T,
    async () => {
      for (const entry of entries) {
        const opened = await open();
        const view = createTenantScopedMemoryStore(opened.store, { ownerId: owner });
        const { ana, quoter, namer } = await seedPair(view, undefined, undefined);
        const before = await opened.log();
        if (entry === "E1 verifiablyDeleteMemory")
          await verifiablyDeleteMemory(view, ana.id, { verifyAttempts: 1 });
        else {
          expect(
            await view.delete(ana.id, { redactContent: true }),
            "fixture: the view's delete",
          ).toBe(true);
          await (view as unknown as SqliteMemoryStore).redactMemoryOperations(ana.id, {
            includeLinks: true,
          });
        }
        const after = await opened.log();
        for (const id of [quoter.id, namer.id])
          expect
            .soft(
              entriesOf(after, id) === entriesOf(before, id),
              `tenant view ${entry}: the erase wrote another org-less record's entry`,
            )
            .toBe(true);
      }
    },
  );

  for (const [label, tenancy] of [
    ["single-org", {}],
    ["multi-tenant", { tenancy: "multi-tenant" }],
  ] as const) {
    for (const entry of entries) {
      it(
        `(h) positive control, ${label} store, ${entry}: a live org-a same-scope record that quotes or names an org-a erased record is scrubbed`,
        T,
        async () => {
          const opened = await open(tenancy);
          const { ana, quoter, namer } = await seedPair(
            opened.store as unknown as MemoryStore,
            "org-a",
            "org-a",
          );
          const receipt = await erase(entry, opened.store, ana.id);
          const log = await opened.log();
          expect(
            entriesOf(log, quoter.id).includes(CONTENT),
            "the erase left the erased text in a same-org record's entry",
          ).toBe(false);
          expect(
            entriesOf(log, namer.id).includes(ana.id),
            "the erase left the erased id in a same-org record's entry",
          ).toBe(false);
          expect(
            opened.bytes().includes(CONTENT),
            "a database row outside the live records still holds the erased text",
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
  }

  // (k) v3.1 repair round, R6: where the erase may not write a live org-less record's entry (the erased record's place is read back from the
  // place book on a fresh handle, which is not live), the receipt does not read verified:true while that entry keeps the erased text or id.
  it(
    "(k) single-org fresh handle, E1: a receipt reads verified:true only when no other record's entry keeps the erased text or id",
    T,
    async () => {
      const opened = await open();
      const { ana, quoter, namer } = await seedPair(
        opened.store as unknown as MemoryStore,
        undefined,
        undefined,
      );
      expect(
        await opened.store.delete(ana.id, { redactContent: true, ...admin }),
        "fixture: the delete on handle 1",
      ).toBe(true);
      const fresh = await opened.handle();
      const receipt = await erase("E1 verifiablyDeleteMemory", fresh, ana.id, true);
      const log = await opened.log(),
        residual =
          entriesOf(log, quoter.id).includes(CONTENT) || entriesOf(log, namer.id).includes(ana.id);
      expect
        .soft(
          receipt?.verified === true && residual,
          "R6: the receipt reads verified:true while another record's entry keeps the erased text or id",
        )
        .toBe(false);
    },
  );
});
