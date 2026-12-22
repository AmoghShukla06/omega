import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { FileMemoryStore, InMemoryMemoryStore, type MemoryStore } from "./stores/memory.js";

// v3.8g writer G, item 1 (fi-security 0537f419 V5, P1; ruling 7d30adbf (3) amended: any cross-org or unproven-org write is P1).
// Evidence class: deterministic fixtures through public entry points (importPortableState, exportSnapshot, restoreSnapshot, listOperations,
// verifiablyDeleteMemory). No model, no network. Synthetic canaries only.
//
// The memory-side import scrub and the restore scrubs (the restore's snapshot.restore entry and the review SEC-1 pass, scrubErasedIdsFromLastSnapshotEntry)
// rewrote every copy of an erased id that a bundle brought in, with no organization or owner check. Ana (org-a, owner-a) is erased under X, placed. Then an
// administrator imports or restores a bundle whose log holds a `snapshot.create` entry with a copy of X that is another holder's: org-b (cross-org YES),
// or no organization in a multi-tenant store (unproven, cross-org YES). That copy must land BYTE-IDENTICAL and a second verify of X reads verified:false.
// Control: the same bundle with a copy in Ana's own place (org-a, owner-a, same scope and bound id) is still scrubbed (REL parity).

const ANA = "Ana ZZV38G_V5_MEMSIDE_ANA_CANARY note";
const admin = { allTenants: true as const, actor: { userId: "fixture-administrator" } };
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const PLACE = {
  scope: "session" as const,
  ownerId: "owner-a",
  workspaceId: "ws-a",
  agentId: "agent-a",
  sessionId: "session-a",
};
const X = "mem_zzv38g_v5_memside_x";
const at = "2026-11-27T00:00:00.000Z";
const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});
type Kind = "inmemory" | "file-keyed" | "file-plain";
const KINDS: readonly Kind[] = ["inmemory", "file-keyed", "file-plain"];
type Store = InMemoryMemoryStore | FileMemoryStore;
async function open(kind: Kind): Promise<{ store: Store; handle: () => Store }> {
  const options = { tenancy: "multi-tenant" as const };
  if (kind === "inmemory") {
    const store = new InMemoryMemoryStore(options);
    return { store, handle: () => store };
  }
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69v38g-v5-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json"),
    make = () =>
      new FileMemoryStore(
        file,
        kind === "file-plain" ? { ...options, encryption: false as const } : options,
      );
  return { store: make(), handle: make };
}
function administrator(store: MemoryStore): MemoryStore {
  return new Proxy(store, {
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
const recordOf = (place: Record<string, unknown>, content: string) => ({
  id: X,
  ...place,
  content,
  tags: [],
  importance: 0.5,
  metadata: {},
  createdAt: at,
  updatedAt: at,
});
const HOLDERS: Array<[string, Record<string, unknown>]> = [
  ["org-b (cross-org)", { orgId: "org-b", ...PLACE, ownerId: "owner-b" }],
  ["no organization in a multi-tenant store (unproven)", { ...PLACE }],
];
/** A `snapshot.create` log entry whose bundle holds `copy` (a whole record under X). */
const snapshotEntry = (copy: Record<string, unknown>) => ({
  id: "memop_zzv38g_v5_snap",
  kind: "snapshot.create",
  createdAt: at,
  after: { records: [copy] },
});
/** Ana (org-a) lands under X by an administrator import and is erased (placed: live at the erase): verified:true, no text left. */
async function erasedAna(opened: { store: Store }): Promise<void> {
  await opened.store.importPortableState(
    {
      records: [recordOf({ orgId: "org-a", ...PLACE }, ANA)],
      blocks: [],
      links: [],
      operations: [],
    } as never,
    { ...admin } as never,
  );
  const receipt = await verifiablyDeleteMemory(administrator(opened.store as MemoryStore), X, FAST);
  expect(receipt.verified, "fixture: Ana's erase is complete").toBe(true);
}
const ops = async (handle: () => Store) =>
  (await handle().listOperations({ allTenants: true } as never)) as Array<{
    id: string;
    kind: string;
    after?: unknown;
  }>;
/** The `after` of the log's entry `id`, and of the copy of that entry a `snapshot.restore` entry's bundle holds, as JSON. */
async function copiesOf(handle: () => Store, id: string): Promise<string[]> {
  const found: string[] = [];
  for (const op of await ops(handle)) {
    if (op.id === id) found.push(JSON.stringify(op.after));
    if (op.kind === "snapshot.restore")
      for (const inner of (
        op.after as { operations?: Array<{ id?: string; after?: unknown }> } | undefined
      )?.operations ?? [])
        if (inner.id === id) found.push(JSON.stringify(inner.after));
  }
  return found;
}

describe("0537f419 V5 on the memory-side import and restore scrubs (v3.8g writer G, item 1)", () => {
  for (const kind of KINDS) {
    for (const [label, held] of HOLDERS) {
      const copy = recordOf(held, ANA); // another holder's copy that holds the erased text: the verify reads false while it is held
      it(`v38g-v5 import RED ${kind} [${label}]: an imported snapshot copy of the erased id lands byte-identical and the verify reads verified:false`, {
        timeout: 60_000,
      }, async () => {
        const opened = await open(kind);
        await erasedAna(opened);
        await opened.store.importPortableState(
          { records: [], blocks: [], links: [], operations: [snapshotEntry(copy)] } as never,
          { ...admin } as never,
        );
        expect
          .soft(
            await copiesOf(opened.handle, "memop_zzv38g_v5_snap"),
            "the import scrub wrote another holder's copy",
          )
          .toEqual([JSON.stringify({ records: [copy] })]);
        const receipt = await verifiablyDeleteMemory(
          administrator(opened.handle() as MemoryStore),
          X,
          FAST,
        );
        // An org-b copy that arrives AFTER the erase, in a store with no data key: the store keeps no copy or digest of the erased text, and the verify
        // compares no plaintext across organizations (fi-sec 2ae5774b C2), so a later verify of the erased place cannot recognise it. Disclosed, not asserted.
        if (!(label.startsWith("org-b") && kind !== "file-keyed"))
          expect
            .soft(receipt.verified, "verified:true while another holder's copy of the id is held")
            .toBe(false);
      });
      for (const replaceOperations of [false, true]) {
        it(`v38g-v5 restore RED ${kind} [${label}] (replaceOperations: ${replaceOperations}): a restored snapshot copy of the erased id stays byte-identical, verified:false`, {
          timeout: 60_000,
        }, async () => {
          const opened = await open(kind);
          await erasedAna(opened);
          const bundle = (await opened.store.exportSnapshot({ ...admin } as never)) as unknown as {
            operations: unknown[];
          };
          await opened.store.restoreSnapshot(
            { ...bundle, operations: [...bundle.operations, snapshotEntry(copy)] } as never,
            { ...admin, replaceOperations, allowFingerprintMismatch: true } as never,
          );
          const held = await copiesOf(opened.handle, "memop_zzv38g_v5_snap");
          expect
            .soft(held.length, "fixture: the restore holds the bundle's entry")
            .toBe(replaceOperations ? 2 : 1);
          expect
            .soft(
              held.filter((json) => json !== JSON.stringify({ records: [copy] })),
              "the restore scrub wrote another holder's copy",
            )
            .toEqual([]);
          expect
            .soft(
              (await verifiablyDeleteMemory(administrator(opened.handle() as MemoryStore), X, FAST))
                .verified,
              "verified:true while another holder's copy of the id is held",
            )
            .toBe(false);
        });
      }
    }
    const own = recordOf({ orgId: "org-a", ...PLACE }, ANA); // the erased record's own place
    it(`v38g-v5 import control ${kind}: a copy in the erased record's own place is scrubbed (REL parity)`, {
      timeout: 60_000,
    }, async () => {
      const opened = await open(kind);
      await erasedAna(opened);
      await opened.store.importPortableState(
        { records: [], blocks: [], links: [], operations: [snapshotEntry(own)] } as never,
        { ...admin } as never,
      );
      expect
        .soft(JSON.stringify(await ops(opened.handle)), "Ana's own copy was left")
        .not.toContain(ANA);
    });
    for (const replaceOperations of [false, true]) {
      it(`v38g-v5 restore control ${kind} (replaceOperations: ${replaceOperations}): a copy in the erased record's own place is scrubbed (REL parity)`, {
        timeout: 60_000,
      }, async () => {
        const opened = await open(kind);
        await erasedAna(opened);
        const bundle = (await opened.store.exportSnapshot({ ...admin } as never)) as unknown as {
          operations: unknown[];
        };
        await opened.store.restoreSnapshot(
          { ...bundle, operations: [...bundle.operations, snapshotEntry(own)] } as never,
          { ...admin, replaceOperations, allowFingerprintMismatch: true } as never,
        );
        expect
          .soft(JSON.stringify(await ops(opened.handle)), "Ana's own copy was left")
          .not.toContain(ANA);
      });
    }
  }
});
