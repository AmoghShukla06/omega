import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import {
  FileMemoryStore,
  InMemoryMemoryStore,
  type MemorySnapshotBundle,
} from "./stores/memory.js";

// v3.8 writer H5 (#18527), independent review #18486 of H4, fi-security 751d8c1d (lead steer), 28d5a8be (placement predicate):
//  F-1 (P3, a regression vs REL 1cc1eca8): a record plainly deleted BEFORE a migration (a whole-store restore with replaceOperations into an EMPTY store)
//      could not be erased: verified:false, its own text kept in the migrated log. 751d8c1d PREFERRED: migrated entries PLACE under the same 28d5a8be
//      predicate (org per 7d30adbf, owner exact, scope + bound id present and passing; import-marked never places). TEST-MOVE AMENDMENT (751d8c1d): the
//      F-1 cells may expect a write / verified:true ONLY where that predicate passes, each with a paired negative that stays counted. Fixed here for the
//      replaceOperations restore (the migrated log is the store's own; the migration restore is not a life boundary of an id its history deleted). A
//      restore WITHOUT replaceOperations carries the history only inside its own snapshot.restore row: no own delete places the id, so that cell stays
//      counted (verified:false, the restore row byte-identical): a known limit the page states.
//  Q-1 (751d8c1d, amends 57657cd9 R1 for GLOBAL scope only): a global-scope `before`'s bound id IS the organization. It places ONLY when the single-
//      organization gate passes (or the org is proven equal in a multi-org store), the owner is exact ("" == "" only) and the target is global too.
//      Anything else is COUNTED, bytes unchanged. Only the "global + proven org" cell may expect a write / verified:true.
// Evidence class: deterministic fixtures through public entry points (put, delete, exportSnapshot, restoreSnapshot, importPortableState, listOperations,
// verifiablyDeleteMemory) plus, for the owner-one-side and global-vs-user negatives, one edit of the migrated bundle (the store file is trusted,
// 57657cd9 residual; a bundle is input). No model, no network. Synthetic canaries only.

const CANARY = "ZZV38H5_F1Q1_SYNTH_CANARY";
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});
type Kind = "inmemory" | "file";
type Store = InMemoryMemoryStore | FileMemoryStore;
async function open(
  kind: Kind,
  tenancy: "single-org" | "multi-tenant" = "single-org",
): Promise<Store> {
  if (kind === "inmemory") return new InMemoryMemoryStore({ tenancy });
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69v38h5-f1-"));
  dirs.push(dir);
  return new FileMemoryStore(path.join(dir, "memory.json"), { tenancy, encryption: false });
}
const clone = (bundle: MemorySnapshotBundle): MemorySnapshotBundle =>
  JSON.parse(JSON.stringify(bundle)) as MemorySnapshotBundle;
const rowsHolding = async (store: Store) =>
  (await store.listOperations(undefined, { allTenants: true } as never))
    .map((op) => JSON.stringify(op))
    .filter((op) => op.includes(CANARY));
const putRows = async (store: Store) =>
  (await rowsHolding(store)).filter(
    (row) => (JSON.parse(row) as { kind: string }).kind === "record.put",
  );
const ADMIN = { allTenants: true as const, actor: { userId: "fixture-administrator" } };
/** A multi-tenant store as its platform administrator: list and delete act for every tenant (the h4-r2 administrator proxy). */
function administrator(store: Store): Store {
  return new Proxy(store, {
    get(inner, key) {
      if (key === "list") return (scope: unknown) => inner.list(scope as never, ADMIN as never);
      if (key === "delete")
        return (id: string, opts: object) => inner.delete(id, { ...opts, ...ADMIN } as never);
      const value = Reflect.get(inner, key, inner);
      return typeof value === "function" ? value.bind(inner) : value;
    },
  });
}
const SCOPES = {
  agent: { scope: "agent", agentId: "agent-a" },
  user: { scope: "user", ownerId: "owner-a" },
  workspace: { scope: "workspace", workspaceId: "ws-a" },
  global: { scope: "global" },
} as const;
type ScopeName = keyof typeof SCOPES;

/** Store A: Bo and Ana put in `place`, Ana plainly deleted; the bundle exported after the delete (its log holds Ana's put and delete). */
async function exportedAfterPlainDelete(
  kind: Kind,
  place: object,
  edit?: (bundle: MemorySnapshotBundle, anaId: string) => void,
): Promise<{ bundle: MemorySnapshotBundle; anaId: string }> {
  const source = await open(kind);
  await source.put({
    ...place,
    kind: "semantic",
    content: "Bo keeps a plain note",
    tags: [],
    importance: 0.5,
  } as never);
  const ana = await source.put({
    ...place,
    kind: "semantic",
    content: `Ana keeps ${CANARY}`,
    tags: [],
    importance: 0.5,
  } as never);
  expect(await source.delete(ana.id), "fixture: the plain delete").toBe(true);
  const bundle = clone(await source.exportSnapshot());
  edit?.(bundle, ana.id);
  return { bundle, anaId: ana.id };
}
function deleteBefore(bundle: MemorySnapshotBundle, anaId: string): Record<string, unknown> {
  const entry = bundle.operations?.find(
    (op) => op.kind === "record.delete" && op.memoryId === anaId,
  ) as { before?: Record<string, unknown> } | undefined;
  if (entry?.before === undefined) throw new Error("fixture: the delete's before");
  return entry.before;
}

describe("751d8c1d F-1 (v3.8 H5): a record plainly deleted before a migration into an empty store is erased where the 28d5a8be predicate places it", () => {
  for (const kind of ["inmemory", "file"] as const)
    for (const scope of ["agent", "user", "workspace", "global"] as const) {
      // 28d5a8be + 751d8c1d: the predicate passes (single-org gate: store own data tenancy "single-org", raw store, no orgId anywhere; the newest own
      // store-written delete's before holds the scope and its bound id; not import-marked; the migration restore marks nothing): written, verified:true.
      it(`h5 f1 RED [${kind}] [${scope}] [replaceOperations true, empty store]: the erase scrubs Ana's migrated entries and verifies`, async () => {
        const { bundle, anaId } = await exportedAfterPlainDelete(kind, SCOPES[scope]);
        const target = await open(kind);
        await target.restoreSnapshot(bundle, {
          replaceOperations: true,
          allowFingerprintMismatch: true,
        } as never);
        expect(await rowsHolding(target), "fixture: the migrated log holds Ana's text").not.toEqual(
          [],
        );
        const receipt = await verifiablyDeleteMemory(target, anaId, FAST);
        expect(await rowsHolding(target), "a row holds Ana's text after the erase").toEqual([]);
        expect(receipt.verified).toBe(true);
      });
    }
  for (const kind of ["inmemory", "file"] as const)
    for (const scope of ["agent", "user"] as const) {
      // Known limit (751d8c1d fallback for this shape): a restore without replaceOperations carries the history only inside its own snapshot.restore row; no
      // own delete places the id, so the erase writes nothing there and reports verified:false. Expectation as 83613d50 (counted).
      it(`h5 f1 known limit [${kind}] [${scope}] [replaceOperations false, empty store]: counted, the restore row byte-identical, verified:false`, async () => {
        const { bundle, anaId } = await exportedAfterPlainDelete(kind, SCOPES[scope]);
        const target = await open(kind);
        await target.restoreSnapshot(bundle, {
          replaceOperations: false,
          allowFingerprintMismatch: true,
        } as never);
        const kept = await rowsHolding(target);
        const receipt = await verifiablyDeleteMemory(target, anaId, FAST);
        expect(await rowsHolding(target)).toEqual(kept);
        expect(receipt.verified).toBe(false);
      });
    }
  // PAIRED NEGATIVES (751d8c1d, 28d5a8be): the same migration, the predicate fails: counted, Ana's rows byte-identical, verified:false.
  for (const kind of ["inmemory", "file"] as const) {
    it(`h5 f1 negative [${kind}] [org unproven: a multi-tenant target store]: counted`, async () => {
      const { bundle, anaId } = await exportedAfterPlainDelete(kind, SCOPES.agent);
      const target = await open(kind, "multi-tenant");
      await target.restoreSnapshot(bundle, {
        replaceOperations: true,
        allowFingerprintMismatch: true,
        actor: { userId: "fixture-administrator" },
      } as never);
      const kept = await rowsHolding(target);
      const receipt = await verifiablyDeleteMemory(administrator(target), anaId, FAST);
      expect(await rowsHolding(target)).toEqual(kept);
      expect(receipt.verified).toBe(false);
    });
    it(`h5 f1 negative [${kind}] [owner on one side only: the placing before names no owner, the put names owner-a]: Ana's put counted`, async () => {
      const { bundle, anaId } = await exportedAfterPlainDelete(
        kind,
        { ...SCOPES.workspace, ownerId: "owner-a" },
        (edited, id) => {
          delete deleteBefore(edited, id).ownerId;
        },
      );
      const target = await open(kind);
      await target.restoreSnapshot(bundle, {
        replaceOperations: true,
        allowFingerprintMismatch: true,
      } as never);
      const put = await putRows(target);
      expect(put, "fixture: Ana's put holds her text").toHaveLength(1);
      const receipt = await verifiablyDeleteMemory(target, anaId, FAST);
      expect(await putRows(target), "Ana's put, byte-identical").toEqual(put);
      expect(receipt.verified).toBe(false);
    });
    it(`h5 f1 negative [${kind}] [import-marked: the history imported into a store that holds a record]: counted`, async () => {
      const { bundle, anaId } = await exportedAfterPlainDelete(kind, SCOPES.agent);
      const target = await open(kind);
      await target.put({
        ...SCOPES.agent,
        kind: "semantic",
        content: "Cy keeps a note",
        tags: [],
        importance: 0.5,
      } as never);
      await target.importPortableState({
        records: [],
        blocks: [],
        links: [],
        operations: bundle.operations ?? [],
      } as never);
      const kept = await rowsHolding(target);
      expect(kept, "fixture: the imported log holds Ana's text").not.toEqual([]);
      const receipt = await verifiablyDeleteMemory(target, anaId, FAST);
      expect(await rowsHolding(target)).toEqual(kept);
      expect(receipt.verified).toBe(false);
    });
    it(`h5 f1 negative [${kind}] [a replaceOperations restore into a store that holds a record]: the carried entries are marked, counted`, async () => {
      const { bundle, anaId } = await exportedAfterPlainDelete(kind, SCOPES.agent);
      const target = await open(kind);
      await target.put({
        ...SCOPES.agent,
        kind: "semantic",
        content: "Cy keeps a note",
        tags: [],
        importance: 0.5,
      } as never);
      await target.restoreSnapshot(bundle, {
        replaceOperations: true,
        allowFingerprintMismatch: true,
      } as never);
      const kept = (await rowsHolding(target)).filter((row) => !row.includes('"snapshot.restore"'));
      const receipt = await verifiablyDeleteMemory(target, anaId, FAST);
      expect(
        (await rowsHolding(target)).filter((row) => !row.includes('"snapshot.restore"')),
      ).toEqual(kept);
      expect(receipt.verified).toBe(false);
    });
  }
});

describe("751d8c1d Q-1 (v3.8 H5): a global-scope before places only with the organization proven, the owner exact and a global target", () => {
  for (const kind of ["inmemory", "file"] as const) {
    it(`h5 q1 [${kind}] [global + proven org (single-org gate passes)]: written, verified:true (the one cell that may expect a write)`, async () => {
      const store = await open(kind);
      await store.put({
        ...SCOPES.global,
        kind: "semantic",
        content: "Bo keeps a plain note",
        tags: [],
        importance: 0.5,
      } as never);
      const ana = await store.put({
        ...SCOPES.global,
        kind: "semantic",
        content: `Ana keeps ${CANARY}`,
        tags: [],
        importance: 0.5,
      } as never);
      expect(await store.delete(ana.id)).toBe(true);
      const receipt = await verifiablyDeleteMemory(store, ana.id, FAST);
      expect(await rowsHolding(store)).toEqual([]);
      expect(receipt.verified).toBe(true);
    });
    it(`h5 q1 [${kind}] [global + unproven org in a multi-tenant store]: counted, bytes unchanged`, async () => {
      const { bundle, anaId } = await exportedAfterPlainDelete(kind, SCOPES.global);
      const target = await open(kind, "multi-tenant");
      await target.restoreSnapshot(bundle, {
        replaceOperations: true,
        allowFingerprintMismatch: true,
        actor: { userId: "fixture-administrator" },
      } as never);
      const kept = await rowsHolding(target);
      expect(kept).not.toEqual([]);
      const receipt = await verifiablyDeleteMemory(administrator(target), anaId, FAST);
      expect(await rowsHolding(target)).toEqual(kept);
      expect(receipt.verified).toBe(false);
    });
    it(`h5 q1 [${kind}] [a global before vs a user target]: the user-scope put is counted, bytes unchanged`, async () => {
      const { bundle, anaId } = await exportedAfterPlainDelete(kind, SCOPES.user, (edited, id) => {
        const before = deleteBefore(edited, id);
        before.scope = "global";
        delete before.ownerId;
      });
      const target = await open(kind);
      await target.restoreSnapshot(bundle, {
        replaceOperations: true,
        allowFingerprintMismatch: true,
      } as never);
      const put = await putRows(target);
      expect(put).toHaveLength(1);
      const receipt = await verifiablyDeleteMemory(target, anaId, FAST);
      expect(await putRows(target)).toEqual(put);
      expect(receipt.verified).toBe(false);
    });
    it(`h5 q1 [${kind}] [global, owner on one side only]: the put is counted, bytes unchanged`, async () => {
      const { bundle, anaId } = await exportedAfterPlainDelete(
        kind,
        { ...SCOPES.global, ownerId: "owner-a" },
        (edited, id) => {
          delete deleteBefore(edited, id).ownerId;
        },
      );
      const target = await open(kind);
      await target.restoreSnapshot(bundle, {
        replaceOperations: true,
        allowFingerprintMismatch: true,
      } as never);
      const put = await putRows(target);
      expect(put).toHaveLength(1);
      const receipt = await verifiablyDeleteMemory(target, anaId, FAST);
      expect(await putRows(target)).toEqual(put);
      expect(receipt.verified).toBe(false);
    });
    it(`h5 q1 [${kind}] [an import-marked global delete]: never places, counted`, async () => {
      const { bundle, anaId } = await exportedAfterPlainDelete(kind, SCOPES.global);
      const target = await open(kind);
      await target.put({
        ...SCOPES.global,
        kind: "semantic",
        content: "Cy keeps a note",
        tags: [],
        importance: 0.5,
      } as never);
      await target.importPortableState({
        records: [],
        blocks: [],
        links: [],
        operations: bundle.operations ?? [],
      } as never);
      const kept = await rowsHolding(target);
      expect(kept).not.toEqual([]);
      const receipt = await verifiablyDeleteMemory(target, anaId, FAST);
      expect(await rowsHolding(target)).toEqual(kept);
      expect(receipt.verified).toBe(false);
    });
  }
});
