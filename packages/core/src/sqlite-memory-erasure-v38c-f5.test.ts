import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, describe, expect, it } from "vitest";
import {
  InMemoryMemoryStore,
  verifiablyDeleteMemory,
  type MemoryOperation,
  type MemoryDeletionReceipt,
  type MemoryStore,
} from "@omega/memory";
import { SqliteMemoryStore } from "./index.js";

// v3.8c RED (c') on SQLite (fi-security F5, record ca4024d9; ruling 7d30adbf condition 1): SqliteMemoryStore (single-org by default)
// asks the same erasureEntryWriteGuard / erasureDataCarriesOrg predicate. An orgId that sits ONLY inside a logged snapshot bundle (a natural
// administrator restore of another org's sealed bundle whose record is then deleted; or one operation row inserted with node:sqlite while no
// handle is open, as SqliteMemoryStore has no op-log import: a snapshot.restore row, or a record.delete row holding a parked copy) must turn the single-org exception off: X's entries byte-identical, receipt
// verified:false. Controls: no org anywhere (scrubbed, REL parity); a nested orgId "" is missing (scrubbed).
// Evidence class: deterministic synthetic fixtures; no model, no network. Messages are value-free.

const CONTENT = "Ana V38C_F5_SQLITE_SYNTH_CANARY private note";
const admin = { allTenants: true as const, actor: { userId: "fixture-administrator" } };
type Entry = "E1 verifiablyDeleteMemory" | "E2 delete+redactMemoryOperations";
const entries: readonly Entry[] = ["E1 verifiablyDeleteMemory", "E2 delete+redactMemoryOperations"];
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
  const dir = await mkdtemp(join(tmpdir(), "omega-ome69v38c-sqlite-"));
  dirs.push(dir);
  const path = join(dir, "mem.db");
  const handle = async () => {
    const store = await SqliteMemoryStore.open(path);
    stores.push(store);
    return store;
  };
  const log = async (): Promise<MemoryOperation[]> => {
    const fresh = await SqliteMemoryStore.open(path);
    try {
      return await fresh.listOperations();
    } finally {
      fresh.close();
    }
  };
  return { path, store: await handle(), handle, log };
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
): Promise<MemoryDeletionReceipt | undefined> {
  if (entry === "E1 verifiablyDeleteMemory")
    return verifiablyDeleteMemory(administrator(store), id, { verifyAttempts: 1 });
  expect(await store.delete(id, { redactContent: true, ...admin }), "fixture: the E2 delete").toBe(
    true,
  );
  await store.redactMemoryOperations(id, { includeLinks: true });
  return undefined;
}

const entriesOf = (log: readonly MemoryOperation[], memoryId: string): string =>
  JSON.stringify(log.filter((op) => op.memoryId === memoryId));
const user = (
  content: string,
  metadata?: Record<string, unknown>,
): Parameters<MemoryStore["put"]>[0] =>
  ({
    ownerId: "owner-a",
    scope: "user" as const,
    content,
    tags: [],
    importance: 0.5,
    ...(metadata === undefined ? {} : { metadata }),
  }) as Parameters<MemoryStore["put"]>[0];
async function seedPair(store: SqliteMemoryStore) {
  const ana = await store.put(user(CONTENT));
  const quoter = await store.put(
    user("Bo quotes Ana", { quote: { memoryId: ana.id, field: "content", text: CONTENT } }),
  );
  return { ana, quoter };
}

/**
 * One operation row that holds a record carrying `org` only below its top level, inserted while no handle is open: `restore`, a
 * snapshot.restore row whose bundle's nested record carries it; `parked`, a record.delete row of an id that is not live whose `before` holds a
 * parked copy ({ id, record }) carrying it. No top-level orgId anywhere.
 */
function plantRow(path: string, shape: "restore" | "parked", org: string): void {
  const at = new Date().toISOString(),
    id = "mem_v38c_zed";
  const zed = {
    id,
    orgId: org,
    ownerId: "owner-z",
    scope: "user",
    content: "An unrelated org-z note",
    tags: [],
    importance: 0.5,
    createdAt: at,
    updatedAt: at,
  };
  const bundle = {
    id: "memb_v38c",
    fingerprint: "v38c",
    exportedAt: at,
    snapshot: { id: "snap_v38c", createdAt: at, records: [], blocks: [], fingerprint: "v38c" },
    records: [zed],
    blocks: [],
    links: [],
    operations: [],
  };
  const db = new DatabaseSync(path);
  try {
    if (shape === "restore")
      db.prepare(
        "INSERT INTO omega_memory_operations (id, kind, created_at, after_json) VALUES (?, 'snapshot.restore', ?, ?)",
      ).run("memop_v38c_forged_bundle", at, JSON.stringify(bundle));
    else
      db.prepare(
        "INSERT INTO omega_memory_operations (id, kind, created_at, memory_id, before_json) VALUES (?, 'record.delete', ?, ?, ?)",
      ).run("memop_v38c_forged_parked", at, id, JSON.stringify({ id, record: zed }));
  } finally {
    db.close();
  }
}

async function check(
  opened: Awaited<ReturnType<typeof open>>,
  store: SqliteMemoryStore,
  ids: { ana: { id: string }; quoter: { id: string } },
  entry: Entry,
  failClosed: boolean,
  what: string,
) {
  const before = entriesOf(await opened.log(), ids.quoter.id);
  expect(before, "fixture: X's entry holds the erased text").toContain(CONTENT);
  const receipt = await erase(entry, store, ids.ana.id);
  const after = entriesOf(await opened.log(), ids.quoter.id);
  if (failClosed) {
    expect
      .soft(
        after === before,
        `F5 ${what}: the erase WROTE an org-less entry while an orgId sits in a logged bundle`,
      )
      .toBe(true);
    if (receipt !== undefined)
      expect
        .soft(receipt, `F5 ${what}: X's unscrubbed entry was not counted`)
        .toMatchObject({ found: true, verified: false });
  } else {
    expect
      .soft(after.includes(CONTENT), `control ${what}: X's entry was not scrubbed (REL parity)`)
      .toBe(false);
    if (receipt !== undefined)
      expect
        .soft(receipt, `control ${what}: the receipt does not verify`)
        .toMatchObject({ found: true, verified: true });
  }
}

describe("SqliteMemoryStore (single-org default): RED (c') an orgId only inside a logged bundle turns the exception off (v3.8c F5)", () => {
  for (const entry of entries) {
    for (const [shape, label] of [
      ["restore", "a snapshot.restore row whose bundle's nested record"],
      ["parked", "a record.delete row whose parked copy (before.record)"],
    ] as const) {
      it(
        `(c') ${label} carries an orgId, ${entry}: X's entry is not written and is counted`,
        T,
        async () => {
          const opened = await open();
          const ids = await seedPair(opened.store);
          opened.store.close();
          plantRow(opened.path, shape, "org-z");
          const store = await opened.handle();
          expect(
            JSON.stringify(await opened.log()),
            "fixture: the log holds the nested orgId",
          ).toContain('"orgId":"org-z"');
          expect(
            JSON.stringify(await store.list(undefined, { allTenants: true })),
            "fixture: no live record names an organization",
          ).not.toContain("org-z");
          await check(opened, store, ids, entry, true, `forged ${shape} row`);
        },
      );
    }

    it(
      `(c') natural flow: an administrator restores another org's sealed bundle, deletes its record, ${entry}: X's entry is not written and is counted`,
      T,
      async () => {
        const opened = await open();
        const donor = new InMemoryMemoryStore({ tenancy: "multi-tenant" });
        const z = await donor.put(
          {
            orgId: "org-z",
            ownerId: "owner-z",
            scope: "user",
            content: "An unrelated org-z note",
            tags: [],
            importance: 0.5,
          },
          { ...admin },
        );
        await opened.store.restoreSnapshot(
          await donor.exportSnapshot({ ...admin, includeOperations: false }),
          { ...admin },
        );
        expect(
          await opened.store.delete(z.id, { ...admin }),
          "fixture: the restored org-z record is deleted",
        ).toBe(true);
        expect(
          JSON.stringify(await opened.store.list(undefined, { allTenants: true })),
          "fixture: no live record names an organization",
        ).not.toContain("org-z");
        expect(
          JSON.stringify(await opened.log()),
          "fixture: the logged restore bundle holds the org",
        ).toContain('"orgId":"org-z"');
        const ids = await seedPair(opened.store);
        await check(opened, opened.store, ids, entry, true, "natural restore");
      },
    );

    it(
      `control: no org anywhere, ${entry}: X's entry is scrubbed and the receipt verifies`,
      T,
      async () => {
        const opened = await open();
        await check(opened, opened.store, await seedPair(opened.store), entry, false, "no org");
      },
    );

    it(
      `control: a parked copy's nested orgId "" is missing, ${entry}: X's entry is scrubbed and the receipt verifies`,
      T,
      async () => {
        const opened = await open();
        const ids = await seedPair(opened.store);
        opened.store.close();
        plantRow(opened.path, "parked", ""); // not the restore shape: on SQLite any logged restore row already fails closed (the item-7 restore-row guard, review 18164 F4), with or without an org
        await check(opened, await opened.handle(), ids, entry, false, 'nested orgId ""');
      },
    );
  }
});
