import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { createTenantScopedMemoryStore } from "./memory-tenant-scoped-store.js";
import {
  FileMemoryStore,
  supportsMemoryOperationRedaction,
  type MemorySnapshotBundle,
  type MemoryTenancy,
} from "./stores/memory.js";

// v3.8 writer H6, delta review #18593 N-1 (P2 EXISTING, the F-2 class of fi-security 751d8c1d / 57657cd9 R3(a); a fix forward, not a disclosure):
// on a FileMemoryStore, a TENANT VIEW's plain delete followed by view.redactMemoryOperations(id) (or by verifiablyDeleteMemory(view, id)) did not list
// the id as erased, so the administrator's later restore or import of an older backup re-landed the erased record LIVE. The File store lists the id
// for the view's call too, and marks it so that no later scrub of the store (a locked open, another step's publish) writes an entry the view's call
// counted: the canary bytes are identical after the listing, a later put and a reopen.
// Evidence class: deterministic fixtures through public entry points (createTenantScopedMemoryStore, put, delete, redactMemoryOperations,
// verifiablyDeleteMemory, exportSnapshot, restoreSnapshot, importPortableState, erasedIds, list, listOperations). No model, no network. Synthetic data only.

const CANARY = "ZZV38H6_N1_SYNTH_CANARY";
const identity = { ownerId: "same-user", orgId: "acme" };
const input = {
  scope: "user" as const,
  ...identity,
  content: `Ana keeps ${CANARY}`,
  tags: [] as string[],
  importance: 0.5,
};
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});
const clone = (bundle: MemorySnapshotBundle): MemorySnapshotBundle =>
  JSON.parse(JSON.stringify(bundle)) as MemorySnapshotBundle;
type Route = "redact" | "vdm";

/** The canary-holding substrings of the store's document bytes, in order (the document is written in the clear: encryption off). */
const canaryBytes = async (file: string): Promise<string[]> =>
  (await readFile(file, "utf8")).split("\n").filter((line) => line.includes(CANARY));
const liveIds = async (store: FileMemoryStore) =>
  (await store.list(undefined, { allTenants: true } as never)).map((record) => record.id);

/** Ana put through the view (with `withBo`, Bo, another owner of the same org, put first by the administrator); the older backup exported by the administrator; Ana plainly deleted THROUGH THE VIEW; then the view's redaction or verifiablyDeleteMemory(view). */
async function viewPlainDeleteThenErase(tenancy: MemoryTenancy, route: Route, withBo = true) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69v38h6-n1-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  const store = new FileMemoryStore(file, { tenancy, encryption: false });
  const view = createTenantScopedMemoryStore(store, identity);
  if (withBo) await store.put({ ...input, ownerId: "bo", content: "Bo keeps a plain note" });
  const ana = await view.put(input);
  const older = clone(await store.exportSnapshot());
  expect(await view.delete(ana.id), "fixture: the view's plain delete").toBe(true);
  const beforeErase = await canaryBytes(file);
  expect(
    beforeErase.length,
    "fixture: the log holds the canary after the plain delete",
  ).toBeGreaterThan(0);
  if (route === "redact") {
    if (!supportsMemoryOperationRedaction(view)) throw new Error("redaction capability missing");
    await view.redactMemoryOperations(ana.id);
  } else {
    await verifiablyDeleteMemory(view, ana.id, FAST);
  }
  expect(await liveIds(store), "fixture: Ana is not live after the erase").not.toContain(ana.id);
  return { dir, file, store, view, anaId: ana.id, older, beforeErase };
}

describe("delta review #18593 N-1 (v3.8 H6): a File tenant view's plain delete + erase lists the id; the older backup is refused; no extra write", () => {
  for (const tenancy of ["single-org", "multi-tenant"] satisfies MemoryTenancy[])
    for (const route of ["redact", "vdm"] satisfies Route[]) {
      for (const withBo of [true, false])
        it(`h6 n1 RED [file ${tenancy}] [${route}] [${withBo ? "with Bo" : "Ana alone"}]: the id is on the erased list`, async () => {
          const { file, store, anaId } = await viewPlainDeleteThenErase(tenancy, route, withBo);
          expect(
            await store.erasedIds(),
            "the erased list after the view's plain delete + erase",
          ).toContain(anaId);
          expect(
            await new FileMemoryStore(file, { tenancy, encryption: false }).erasedIds(),
            "the listing survives a reopen",
          ).toContain(anaId);
        });
      for (const replaceOperations of [false, true])
        it(`h6 n1 RED [file ${tenancy}] [${route}] [admin restore of the older backup] [replaceOperations ${replaceOperations}]: refused, Ana not live`, async () => {
          const { store, anaId, older } = await viewPlainDeleteThenErase(tenancy, route);
          await expect(
            store.restoreSnapshot(older, {
              replaceOperations,
              allowFingerprintMismatch: true,
            } as never),
            "the older backup re-landed the erased record",
          ).rejects.toThrow(/restore refused: 1 record id\(s\) were erased from this store/);
          expect(await liveIds(store), "the erased record is live after the restore").not.toContain(
            anaId,
          );
        });
      it(`h6 n1 RED [file ${tenancy}] [${route}] [admin importPortableState]: refused, Ana not live`, async () => {
        const { store, anaId, older } = await viewPlainDeleteThenErase(tenancy, route);
        const record = older.records.find((held) => held.id === anaId)!;
        await expect(
          store.importPortableState({
            records: [record],
            blocks: [],
            links: [],
            operations: [],
          } as never),
          "the import re-landed the erased record",
        ).rejects.toThrow(/import refused: 1 record id\(s\) were erased from this store/);
        expect(await liveIds(store)).not.toContain(anaId);
      });
      for (const withBo of [true, false])
        it(`h6 n1 [file ${tenancy}] [${route}] [${withBo ? "with Bo" : "Ana alone"}]: 0 extra writes: the canary bytes are identical after the erase, a later put and a reopen (and a reopened store's put)`, async () => {
          const { file, store, beforeErase } = await viewPlainDeleteThenErase(
            tenancy,
            route,
            withBo,
          );
          expect(
            await canaryBytes(file),
            "the listing wrote a canary-holding entry the view's call counted",
          ).toEqual(beforeErase);
          await store.put({ ...input, ownerId: "bo", content: "Bo adds a later note" });
          expect(
            await canaryBytes(file),
            "a later put's publish scrubbed what the view's call counted",
          ).toEqual(beforeErase);
          const reopened = new FileMemoryStore(file, { tenancy, encryption: false });
          await reopened.put({
            ...input,
            ownerId: "bo",
            content: "Bo adds a note after the reopen",
          });
          expect(
            await canaryBytes(file),
            "a locked open of a reopened store scrubbed what the view's call counted",
          ).toEqual(beforeErase);
        });
      it(`h6 n1 control [file ${tenancy}] [${route}]: allowErased: true (own field) re-adds Ana from the older backup`, async () => {
        const { store, anaId, older } = await viewPlainDeleteThenErase(tenancy, route);
        await store.restoreSnapshot(older, {
          allowErased: true,
          allowFingerprintMismatch: true,
        } as never);
        expect(await liveIds(store)).toContain(anaId);
        expect(await store.erasedIds(), "the re-added id leaves the erased list").not.toContain(
          anaId,
        );
      });
    }
  it("h6 n1 control [file multi-tenant]: another org's view lists nothing and redacts nothing for Ana's id (no authority is lent)", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69v38h6-n1-"));
    dirs.push(dir);
    const file = path.join(dir, "memory.json");
    const store = new FileMemoryStore(file, { tenancy: "multi-tenant", encryption: false });
    const owner = createTenantScopedMemoryStore(store, identity);
    const foreign = createTenantScopedMemoryStore(store, { ...identity, orgId: "globex" });
    const ana = await owner.put(input);
    expect(
      await store.delete(ana.id, {
        allTenants: true,
        actor: { userId: "fixture-administrator" },
      } as never),
      "fixture: the administrator's plain delete",
    ).toBe(true);
    const before = await canaryBytes(file);
    if (!supportsMemoryOperationRedaction(foreign)) throw new Error("redaction capability missing");
    expect(await foreign.redactMemoryOperations(ana.id)).toBe(0);
    expect(await store.erasedIds(), "another org's view listed the id").not.toContain(ana.id);
    expect(await canaryBytes(file)).toEqual(before);
  });
});
