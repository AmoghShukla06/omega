import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  createMemorySnapshotBundle,
  createTenantScopedMemoryStore,
  FileMemoryStore,
  InMemoryMemoryStore,
  verifiablyDeleteMemory,
  type MemoryConnector,
  type MemoryOperation,
  type MemoryStore,
  type MemoryTenancy,
} from "@omega/memory";
import { SqliteMemoryStore } from "./sqlite.js";

// v3.8 writer H10 (#19183), fi-security H9 rulings 1 and 2 (FISEC-H9-RULINGS-1-3). A redaction stub of the erased id (an own entry with
// metadata.redacted === true and no before or after snapshot) that a restore carried in is completed by an erase ONLY when the erased id is placed and
// the stub's own place, which the store-written snapshot.restore entry that carried it stamps from the store's own state, equals the erased record's
// place. Otherwise the stub is counted, its bytes stay as they were, and the receipt reads verified:false. Columns are in the H10 RESULT
// (REL 1cc1eca8 | H8 e4d0a14a | H9 aafad928 | H10). Evidence class: deterministic fixtures through public entry points. Synthetic data only.

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});
const ANA = { ownerId: "zzh10-owner-ana", orgId: "zzh10-org-a" };
const BO = { ownerId: "zzh10-owner-ana", orgId: "zzh10-org-b" };
const RAW_ACTOR = "zzh10-raw-actor-id@example.invalid";
const NOTE = "zzh10 synthetic caller audit note";
const admin = { allTenants: true as const, actor: { userId: "zzh10-fixture-administrator" } };
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
/** A loosely typed option bag (the administrator's allTenants and actor fields on calls whose public types leave them out). */
function loose<T = any>(value: object): T {
  return value as T;
} // eslint-disable-line @typescript-eslint/no-explicit-any

async function open(
  backend: string,
  tenancy: MemoryTenancy,
): Promise<{
  store: InMemoryMemoryStore | FileMemoryStore | SqliteMemoryStore;
  close: () => void;
}> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-h10-stubs-"));
  dirs.push(dir);
  const file = path.join(dir, backend === "sqlite" ? "memory.db" : "memory.json");
  const store =
    backend === "memory"
      ? new InMemoryMemoryStore({ tenancy })
      : backend === "file"
        ? new FileMemoryStore(file, { tenancy })
        : await SqliteMemoryStore.open(file, { tenancy });
  return {
    store,
    close: () => {
      if (store instanceof SqliteMemoryStore) store.close();
    },
  };
}
function administrator(store: MemoryConnector): MemoryStore {
  return new Proxy(store as MemoryStore, {
    get(inner, key) {
      if (key === "list")
        return (scope: Parameters<MemoryStore["list"]>[0]) =>
          inner.list(scope, { allTenants: true });
      if (key === "delete")
        return (id: string, opts: Parameters<MemoryStore["delete"]>[1]) =>
          inner.delete(id, { ...opts, ...admin });
      const value = Reflect.get(inner, key);
      return typeof value === "function"
        ? (value as (...args: unknown[]) => unknown).bind(inner)
        : value;
    },
  });
}
/** Two stubs of `memoryId`, logged before `before`: one with a raw actor id and caller metadata, one with a legacy 8-hex fingerprint only. */
function stubs(memoryId: string, before: string): MemoryOperation[] {
  const at = (seconds: number) => new Date(Date.parse(before) - seconds * 1000).toISOString();
  return [
    {
      id: "zzh10-stub-actor",
      kind: "record.delete",
      createdAt: at(2),
      memoryId,
      actorAgentId: RAW_ACTOR,
      metadata: { redacted: true, note: NOTE },
    },
    {
      id: "zzh10-stub-8hex",
      kind: "record.put",
      createdAt: at(1),
      memoryId,
      metadata: { redacted: true, afterSha256: "1a2b3c4d" },
    },
  ];
}
const byId = async (store: MemoryConnector, id: string) =>
  JSON.stringify(
    (await store.listOperations(loose({ allTenants: true }))).find((op) => op.id === id),
  );
/** Restore the store's own state with `carried` added to its log (replaceOperations), as an operator's restore of a log backup does. */
async function carryIn(
  store: MemoryConnector,
  carried: MemoryOperation[],
  extra: object = {},
): Promise<void> {
  const bundle = await store.exportSnapshot(loose({ ...admin }));
  await store.restoreSnapshot(
    createMemorySnapshotBundle({ ...bundle, operations: [...carried, ...bundle.operations] }),
    loose({ replaceOperations: true, actor: admin.actor, ...extra }),
  );
}

for (const backend of ["memory", "file", "sqlite"])
  for (const tenancy of ["single-org", "multi-tenant"] as const) {
    describe(`H10 ruling 1 ${backend} ${tenancy}: a carried redaction stub of the erased id`, () => {
      it("h10 r1 RED another-org stub: the stub's stamped place names another organization: counted, bytes as they were, verified:false", async () => {
        const { store, close } = await open(backend, tenancy);
        try {
          const record = await store.put({
            ...BO,
            scope: "user",
            content: "zzh10 synthetic record text",
            tags: [],
            importance: 0.5,
          });
          const [put] = await store.listOperations(
            loose({ memoryId: record.id, allTenants: true }),
          );
          await carryIn(store, stubs(record.id, put!.createdAt)); // the restore stamps the id at org-b: the store held it there before and lands it there
          const rehome = await store.exportSnapshot(loose({ ...admin }));
          await store.restoreSnapshot(
            createMemorySnapshotBundle({
              ...rehome,
              records: rehome.records.map((held) =>
                held.id === record.id ? { ...held, orgId: ANA.orgId } : held,
              ),
            }),
            loose({ allowOrgRehome: true, ...admin }),
          );
          const held = [
            await byId(store, "zzh10-stub-actor"),
            await byId(store, "zzh10-stub-8hex"),
          ];
          const receipt = await verifiablyDeleteMemory(administrator(store), record.id, FAST);
          expect(
            [await byId(store, "zzh10-stub-actor"), await byId(store, "zzh10-stub-8hex")],
            "a stub stamped at another organization was written",
          ).toEqual(held);
          expect(receipt.verified).toBe(false);
        } finally {
          close();
        }
      });

      it("h10 r1 RED org-absent stub: the restore that carried the stub stamps no place for the id (it held no record of it): counted, bytes as they were, verified:false", async () => {
        const { store, close } = await open(backend, tenancy);
        try {
          const record = await store.put({
            ...ANA,
            scope: "user",
            content: "zzh10 synthetic record text",
            tags: [],
            importance: 0.5,
          });
          const [put] = await store.listOperations(
            loose({ memoryId: record.id, allTenants: true }),
          );
          const bundle = await store.exportSnapshot(loose({ ...admin }));
          expect(
            await store.delete(record.id, loose({ ...admin })),
            "fixture: the plain delete",
          ).toBe(true);
          await store.restoreSnapshot(
            createMemorySnapshotBundle({
              ...bundle,
              operations: [...stubs(record.id, put!.createdAt), ...bundle.operations],
            }),
            loose({ replaceOperations: true, actor: admin.actor }),
          );
          expect(
            (await store.list(undefined, loose({ allTenants: true }))).map((held) => held.id),
            "fixture: the restore lands the record",
          ).toContain(record.id);
          const held = [
            await byId(store, "zzh10-stub-actor"),
            await byId(store, "zzh10-stub-8hex"),
          ];
          const receipt = await verifiablyDeleteMemory(administrator(store), record.id, FAST);
          expect(
            [await byId(store, "zzh10-stub-actor"), await byId(store, "zzh10-stub-8hex")],
            "a stub with no proven place was written",
          ).toEqual(held);
          expect(receipt.verified).toBe(false);
        } finally {
          close();
        }
      });

      it("h10 r1 RED forged stamp: a stamp the restoring caller passes in its metadata is dropped: counted, bytes as they were, verified:false", async () => {
        const { store, close } = await open(backend, tenancy);
        try {
          const record = await store.put({
            ...ANA,
            scope: "user",
            content: "zzh10 synthetic record text",
            tags: [],
            importance: 0.5,
          });
          const [put] = await store.listOperations(
            loose({ memoryId: record.id, allTenants: true }),
          );
          const bundle = await store.exportSnapshot(loose({ ...admin }));
          expect(
            await store.delete(record.id, loose({ ...admin })),
            "fixture: the plain delete",
          ).toBe(true);
          const forged = {
            omegaRestorePlaces: { [record.id]: ["user", ANA.orgId, ANA.ownerId, "", "", ""] },
          };
          await store.restoreSnapshot(
            createMemorySnapshotBundle({
              ...bundle,
              operations: [...stubs(record.id, put!.createdAt), ...bundle.operations],
            }),
            loose({
              replaceOperations: true,
              actor: { ...admin.actor, metadata: forged },
              metadata: forged,
            }),
          );
          const row = (await store.listOperations(loose({ allTenants: true })))
            .filter((op) => op.kind === "snapshot.restore")
            .at(-1);
          expect(
            JSON.stringify(row?.metadata ?? {}),
            "the caller's stamp reached the store-written restore entry",
          ).not.toContain("omegaRestorePlaces");
          const held = [
            await byId(store, "zzh10-stub-actor"),
            await byId(store, "zzh10-stub-8hex"),
          ];
          const receipt = await verifiablyDeleteMemory(administrator(store), record.id, FAST);
          expect(
            [await byId(store, "zzh10-stub-actor"), await byId(store, "zzh10-stub-8hex")],
            "a stub placed by a caller's stamp was written",
          ).toEqual(held);
          expect(receipt.verified).toBe(false);
        } finally {
          close();
        }
      });

      it.each(["administrator", "tenant"])(
        "h10 r1 control: a placed same-org stub is completed (raw ids and caller metadata out, 8-hex out, id/kind/time/record id kept) and the erase verifies (%s)",
        async (via) => {
          const { store, close } = await open(backend, tenancy);
          try {
            const record = await store.put({
              ...ANA,
              scope: "user",
              content: "zzh10 synthetic record text",
              tags: [],
              importance: 0.5,
            });
            const [put] = await store.listOperations(
              loose({ memoryId: record.id, allTenants: true }),
            );
            const carried = stubs(record.id, put!.createdAt);
            await carryIn(store, carried);
            const erasing =
              via === "tenant"
                ? createTenantScopedMemoryStore(store, ANA, { tenancy })
                : administrator(store);
            const receipt = await verifiablyDeleteMemory(erasing, record.id, FAST);
            const after = await store.listOperations(loose({ allTenants: true }));
            for (const stub of carried) {
              const held = after.find((op) => op.id === stub.id)!;
              expect({
                id: held.id,
                kind: held.kind,
                createdAt: held.createdAt,
                memoryId: held.memoryId,
              }).toEqual({
                id: stub.id,
                kind: stub.kind,
                createdAt: stub.createdAt,
                memoryId: stub.memoryId,
              });
              expect(held.metadata?.redacted).toBe(true);
              expect(
                held.before === undefined &&
                  held.after === undefined &&
                  held.actorAgentId === undefined &&
                  held.actorUserId === undefined,
              ).toBe(true);
            }
            for (const text of [RAW_ACTOR, NOTE, "1a2b3c4d", "zzh10 synthetic record text"])
              expect(JSON.stringify(after), text).not.toContain(text);
            if (!(backend === "sqlite" && via === "tenant"))
              expect(receipt).toMatchObject({ verified: true, auditContentResidual: false }); // the release contract's own carve-out (memory-audit-redaction-contract.test.ts:179)
          } finally {
            close();
          }
        },
      );
    });
  }
