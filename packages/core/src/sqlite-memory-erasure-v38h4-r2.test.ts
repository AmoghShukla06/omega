import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, describe, expect, it } from "vitest";
import {
  createMemorySnapshotBundle,
  verifiablyDeleteMemory,
  type MemoryOperation,
  type MemorySnapshotBundle,
  type MemoryStore,
} from "@omega/memory";
import { SqliteMemoryStore } from "./index.js";

// v3.8 writer H4 (#18446), fi-security 57657cd9 R2: the 6 core sqlite v3e "unproven (no organization, single-org store)" cells moved to written /
// verified:true at H3 (955920bb) are NOT covered by 3a107e45 until each meets Q2 conditions 1-4. This file is the machine-checked evidence, on the SAME
// fixture as sqlite-memory-erasure-v38e-v3.test.ts (Bo put in session scope with owner-a / ws-a / agent-a / session-a and no orgId, in a SQLite store
// opened with tenancy "single-org"; plain delete as an administrator; then the route: none, recordErasedIds, or an administrator's restore whose bundle
// lists the id as erased), checked just BEFORE the erase step:
//  (1) the single-org gate passes: the store's own data property tenancy === "single-org", the call is not through a tenant view, and no live record,
//      log `before`/`after` snapshot or restore bundle the erase reads carries a non-empty orgId;
//  (2) the placing entry is Bo's OWN newest store-written record.delete: the newest record.delete of the id that deleted a live record holds a `before`
//      with scope "session", sessionId "session-a" (the bound id, non-empty) and ownerId "owner-a" (compared exactly), no orgId, no import mark, and no
//      newer delete of the id holds a `before` of another place;
//  (4) PAIRED NEGATIVES on the same fixture stay COUNTED (Bo's rows byte-identical, verified:false): (a) the placing delete's `before` absent (one crafted
//      row edit; the store file is trusted, 57657cd9 residual), (b) a newer delete of another owner's record under the same id, (c) a newer delete of an
//      org-b record under the same id (the gate fails: the data carries an org), (d) the owner on one side only (R1: the placing `before` names no owner).
// Condition (3), the citation, is the comment in the v3e file. Evidence class: deterministic fixtures through public entry points (SqliteMemoryStore put,
// delete, recordErasedIds, exportSnapshot, restoreSnapshot, listOperations, list; verifiablyDeleteMemory) plus the one row edit for (a)/(d). Synthetic only.

const BTEXT = "Bo ZZV38H4_R2_SQLITE_SYNTH_CANARY private note";
const admin = { allTenants: true as const, actor: { userId: "fixture-administrator" } };
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const PLACE = {
  scope: "session" as const,
  ownerId: "owner-a",
  workspaceId: "ws-a",
  agentId: "agent-a",
  sessionId: "session-a",
};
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
const ROUTES = [
  "plain delete + redactMemoryOperations",
  "plain delete + recordErasedIds",
  "plain delete + restore carries the id",
] as const;
type Route = (typeof ROUTES)[number];
type Variant =
  | "before absent"
  | "another owner's newer delete"
  | "org-b newer delete"
  | "owner on one side only";
const ops = async (store: SqliteMemoryStore) =>
  (await store.listOperations({ allTenants: true } as never)) as MemoryOperation[];
const held = async (store: SqliteMemoryStore) =>
  (await ops(store)).map((op) => JSON.stringify(op)).filter((op) => op.includes(BTEXT));
const orgOf = (value: unknown): unknown =>
  value !== null && typeof value === "object" ? (value as { orgId?: unknown }).orgId : undefined;
const carriesOrg = (value: unknown): boolean => {
  const org = orgOf(value);
  return org !== undefined && org !== null && org !== "";
};

/** The fixture up to the route step; `atRoute` runs just BEFORE it (a restore route's scrub is the erase's first write), then the route runs. */
async function fixture(
  route: Route,
  variant?: Variant,
  atRoute?: (store: SqliteMemoryStore, id: string) => Promise<void>,
): Promise<{ store: SqliteMemoryStore; file: string; id: string; pre: string[] }> {
  const dir = await mkdtemp(join(tmpdir(), "omega-ome69v38h4-r2-sqlite-"));
  dirs.push(dir);
  const file = join(dir, "mem.db");
  let store = await SqliteMemoryStore.open(file, { tenancy: "single-org" });
  stores.push(store);
  const bo = await store.put({ ...PLACE, content: BTEXT, tags: [], importance: 0.5 } as Parameters<
    MemoryStore["put"]
  >[0]);
  expect(await store.delete(bo.id, { ...admin } as never)).toBe(true);
  if (variant === "another owner's newer delete" || variant === "org-b newer delete") {
    const bundle = (await store.exportSnapshot({ ...admin } as never)) as MemorySnapshotBundle,
      at = new Date().toISOString(); // an administrator's restore lands another holder's record under Bo's id (the memory pairs use an import; SqliteMemoryStore has none)
    await store.restoreSnapshot(
      createMemorySnapshotBundle({
        ...bundle,
        records: [
          ...bundle.records,
          {
            id: bo.id,
            ...PLACE,
            ownerId: "owner-b",
            ...(variant === "org-b newer delete" ? { orgId: "org-b" } : {}),
            content: "another holder's note",
            tags: [],
            importance: 0.5,
            metadata: {},
            createdAt: at,
            updatedAt: at,
          } as never,
        ],
      }),
      { ...admin, allowFingerprintMismatch: true } as never,
    );
    expect(
      await store.delete(bo.id, { ...admin } as never),
      "fixture: the other holder's delete",
    ).toBe(true);
  }
  if (variant === "before absent" || variant === "owner on one side only") {
    store.close();
    const db = new DatabaseSync(file);
    const row = db
      .prepare(
        "SELECT id, before_json FROM omega_memory_operations WHERE memory_id = ? AND kind = 'record.delete' ORDER BY rowid DESC LIMIT 1",
      )
      .get(bo.id) as { id: string; before_json: string };
    if (variant === "before absent")
      db.prepare("UPDATE omega_memory_operations SET before_json = NULL WHERE id = ?").run(row.id);
    else {
      const { ownerId: _gone, ...before } = JSON.parse(row.before_json) as Record<string, unknown>;
      db.prepare("UPDATE omega_memory_operations SET before_json = ? WHERE id = ?").run(
        JSON.stringify(before),
        row.id,
      );
    }
    db.close();
    store = await SqliteMemoryStore.open(file, { tenancy: "single-org" });
    stores.push(store);
  }
  const pre = await held(store);
  await atRoute?.(store, bo.id);
  if (route === "plain delete + recordErasedIds") await store.recordErasedIds([bo.id]);
  if (route === "plain delete + restore carries the id") {
    const bundle = (await store.exportSnapshot({ ...admin } as never)) as unknown as Record<
      string,
      unknown
    >;
    await store.restoreSnapshot(
      { ...bundle, erasedIds: [bo.id] } as never,
      { ...admin, allowFingerprintMismatch: true } as never,
    );
  }
  return { store, file, id: bo.id, pre };
}

describe("57657cd9 R2 (v3.8 H4): the 6 core sqlite v3e unproven single-org cells meet 3a107e45 Q2 conditions 1 and 2 before the erase", () => {
  for (const route of ROUTES)
    for (const erase of ["redactMemoryOperations", "verifiablyDeleteMemory"] as const) {
      it(`h4 r2 conditions [${route}] [${erase}]: (1) the single-org gate passes; (2) Bo's own newest store-written delete places; then written, verified:true`, async () => {
        let eraseTarget: MemoryStore | undefined; // review #18593 N-2: ONE erase target, set here, asserted below and called after the fixture
        const { store, id } = await fixture(route, undefined, async (store, id) => {
          eraseTarget = erase === "redactMemoryOperations" ? store : administrator(store);
          // (1) the gate's inputs, read as the erase reads them, just before the route step
          const tenancy = Object.getOwnPropertyDescriptor(store, "tenancy");
          expect(
            tenancy && "value" in tenancy ? tenancy.value : undefined,
            "(1) the store's own data property tenancy",
          ).toBe("single-org");
          const log = await ops(store),
            records = await store.list(undefined, { allTenants: true } as never);
          expect(records.filter(carriesOrg), "(1) a live record carries an orgId").toEqual([]);
          expect(
            log.filter(
              (op) =>
                carriesOrg(op.before) ||
                carriesOrg(op.after) ||
                JSON.stringify([op.before ?? null, op.after ?? null]).includes('"orgId":"'),
            ),
            "(1) a logged snapshot or bundle carries an orgId",
          ).toEqual([]);
          if (route === "plain delete + restore carries the id")
            expect(
              JSON.stringify(await store.exportSnapshot({ ...admin } as never)).includes(
                '"orgId":"',
              ),
              "(1) the restored bundle carries an orgId",
            ).toBe(false);
          // (1) review #18486 F-4 (fi-security 751d8c1d): the "no tenant view" input, asserted. The erase runs on the SqliteMemoryStore object itself
          // (redactMemoryOperations) or through the administrator proxy over it (verifiablyDeleteMemory), never through a tenant view, and its options
          // carry no tenant redaction guard; no parked record carries an orgId. Review #18593 N-2: asserted on `eraseTarget`, the value the erase below
          // is called on (a tenant view is a plain object: its prototype is not SqliteMemoryStore.prototype).
          expect(eraseTarget, "(1) the erase target is set before the route step").toBeDefined();
          expect(
            Object.getPrototypeOf(eraseTarget),
            "(1) no tenant view: the erase target's prototype is SqliteMemoryStore's",
          ).toBe(SqliteMemoryStore.prototype);
          expect(
            Symbol.for("omega.memory.tenant-redaction-guard") in admin,
            "(1) no tenant view: the erase's options carry a tenant redaction guard",
          ).toBe(false);
          const parked =
            typeof (store as unknown as { listTombstones?: unknown }).listTombstones === "function"
              ? await (
                  store as unknown as { listTombstones(o: object): Promise<unknown[]> }
                ).listTombstones({ ...admin })
              : [];
          expect(
            parked.filter(
              (held) =>
                carriesOrg(held) || carriesOrg((held as { record?: unknown } | null)?.record),
            ),
            "(1) a parked record carries an orgId",
          ).toEqual([]);
          // (2) the placing entry
          const deletes = log.filter(
            (op) => op.memoryId === id && op.kind === "record.delete" && op.before !== undefined,
          );
          expect(deletes.length, "(2) Bo's deletes of a live record").toBe(1);
          const placing = deletes.at(-1)!,
            before = placing.before as Record<string, unknown>;
          expect(
            {
              id: before.id,
              scope: before.scope,
              sessionId: before.sessionId,
              ownerId: before.ownerId,
              orgId: before.orgId ?? "",
            },
            "(2) the placing before: scope, bound id, owner, no org",
          ).toEqual({
            id,
            scope: "session",
            sessionId: "session-a",
            ownerId: "owner-a",
            orgId: "",
          });
          expect(
            (placing.metadata as Record<string, unknown> | undefined)?.omegaImportedEntry,
            "(2) the placing delete is import-marked",
          ).toBeUndefined();
          expect(
            log
              .slice(log.indexOf(placing) + 1)
              .filter((op) => op.memoryId === id && op.kind === "record.delete"),
            "(2) a newer delete of the id",
          ).toEqual([]);
        });
        // the moved cell's outcome
        let verified: boolean | undefined;
        if (erase === "redactMemoryOperations")
          await (eraseTarget as SqliteMemoryStore).redactMemoryOperations(id, {
            ...admin,
          } as never);
        else verified = (await verifiablyDeleteMemory(eraseTarget!, id, FAST)).verified;
        expect
          .soft(await held(store), "Bo's text left after an own-delete-placed erase")
          .toEqual([]);
        if (erase === "verifiablyDeleteMemory") expect.soft(verified).toBe(true);
      });
    }
});

describe("57657cd9 R2 / 3a107e45 Q2 condition 4 (v3.8 H4): the SQLite paired negatives stay counted, Bo's rows byte-identical, verified:false", () => {
  for (const route of ROUTES)
    for (const variant of [
      "before absent",
      "another owner's newer delete",
      "org-b newer delete",
      "owner on one side only",
    ] as const)
      for (const erase of ["redactMemoryOperations", "verifiablyDeleteMemory"] as const) {
        it(`h4 r2 sqlite pair [${route}] [${variant}] [${erase}]: Bo's rows byte-identical${erase === "verifiablyDeleteMemory" ? ", verified:false" : ""}`, async () => {
          const { store, id, pre } = await fixture(route, variant);
          expect(pre.length, "fixture: Bo's rows hold his text").toBeGreaterThan(0);
          let verified: boolean | undefined;
          if (erase === "redactMemoryOperations")
            await store.redactMemoryOperations(id, { ...admin } as never);
          else verified = (await verifiablyDeleteMemory(administrator(store), id, FAST)).verified;
          const post = await held(store);
          const kept =
            variant === "before absent" || variant === "owner on one side only"
              ? pre.filter((row) => row.includes('"kind":"record.put"'))
              : pre; // (a)/(d): the crafted delete row itself is the trusted store file's (57657cd9 residual); Bo's record.put is the entry that must stay
          expect
            .soft(
              kept.filter((row) => !post.includes(row)),
              "an entry the placing delete cannot prove was written",
            )
            .toEqual([]);
          if (erase === "verifiablyDeleteMemory")
            expect.soft(verified, "verified:true while Bo's rows hold his text").toBe(false);
        });
      }
});
