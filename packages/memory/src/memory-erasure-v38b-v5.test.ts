import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { FileMemoryStore, InMemoryMemoryStore, type MemoryStore } from "./stores/memory.js";

// v3.8b V5 (fi-security delta read 0537f419, P1 EXISTING; ruling 7d30adbf (3) amended: any cross-org or unproven-org write is P1).
// Evidence class: deterministic fixtures through public entry points (put, exportSnapshot, restoreSnapshot, listOperations,
// verifiablyDeleteMemory). No model, no network. Synthetic canary only.
//
// The snapshot-entry scrub rewrote every copy of the erased id held in a `snapshot.*` entry with no org or owner check. Here an
// administrator restores a bundle whose record under Ana's id X is another holder's (org-b; no org in a multi-tenant store; org-a
// with another owner), then restores Ana's own bundle, then erases Ana (org-a, owner-a). Every copy of X that the log's snapshot
// entries hold for the other holder must stay BYTE-IDENTICAL, and the receipt must read verified:false while it holds the text.
// Control: the same round trip with Ana's own bundle only is still scrubbed and verifies true (REL parity).
// cross-org: org-b YES; unproven org YES (an org that cannot be proven equal); other owner NO (same org).

const TEXT = "Ana ZZV38B_V5_SYNTH_CANARY private note";
const admin = { allTenants: true as const, actor: { userId: "fixture-administrator" } };
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const PLACE = {
  scope: "session" as const,
  orgId: "org-a",
  ownerId: "owner-a",
  workspaceId: "ws-a",
  agentId: "agent-a",
  sessionId: "session-a",
};
const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});
type Kind = "inmemory" | "file-keyed" | "file-plain";
async function open(kind: Kind): Promise<{
  store: InMemoryMemoryStore | FileMemoryStore;
  handle: () => InMemoryMemoryStore | FileMemoryStore;
}> {
  const options = { tenancy: "multi-tenant" as const };
  if (kind === "inmemory") {
    const store = new InMemoryMemoryStore(options);
    return { store, handle: () => store };
  }
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69v38b-v5-"));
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
/** Every object at any depth of the log's `snapshot.*` entries that names `id` by `id` and holds a field `foreign` says is another holder's, as JSON. */
function foreignCopies(
  operations: readonly unknown[],
  id: string,
  foreign: (copy: Record<string, unknown>) => boolean,
): string[] {
  const found: string[] = [];
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(walk);
      return;
    }
    if (value === null || typeof value !== "object") return;
    const object = value as Record<string, unknown>;
    if (object.id === id && foreign(object)) found.push(JSON.stringify(object));
    Object.values(object).forEach(walk);
  };
  for (const op of operations)
    if (
      typeof (op as { kind?: unknown }).kind === "string" &&
      (op as { kind: string }).kind.startsWith("snapshot.")
    )
      walk(op);
  return found;
}
const X = "mem_zzv38b_v5_x";
const at = "2026-11-27T00:00:00.000Z";
/** Land `record` under X by an administrator import, export a bundle of the store and restore it (a round trip), so a `snapshot.restore` entry holds the sealed copy. */
async function landAndSnapshot(
  store: InMemoryMemoryStore | FileMemoryStore,
  record: Record<string, unknown>,
): Promise<void> {
  await store.importPortableState(
    {
      records: [
        {
          id: X,
          ...record,
          content: TEXT,
          tags: ["ZZV38B_V5_TAG"],
          importance: 0.5,
          metadata: {},
          createdAt: at,
          updatedAt: at,
        },
      ],
      blocks: [],
      links: [],
      operations: [],
    } as never,
    { ...admin } as never,
  );
  const bundle = await store.exportSnapshot({ ...admin } as never);
  await store.restoreSnapshot(bundle as never, { ...admin } as never);
}
const CELLS = [
  {
    label: "org-b sealed copy",
    crossOrg: "yes",
    holder: { ...PLACE, orgId: "org-b", ownerId: "owner-b" } as Record<string, unknown>,
    foreign: (copy: Record<string, unknown>) => copy.ownerId === "owner-b",
  },
  {
    label: "unproven-org copy (no org, multi-tenant)",
    crossOrg: "yes",
    holder: (({ orgId: _o, ...rest }) => ({ ...rest, ownerId: "owner-b" }))(PLACE) as Record<
      string,
      unknown
    >,
    foreign: (copy: Record<string, unknown>) => copy.ownerId === "owner-b",
  },
  {
    label: "other-owner copy (org-a, owner-b)",
    crossOrg: "no",
    holder: { ...PLACE, ownerId: "owner-b" } as Record<string, unknown>,
    foreign: (copy: Record<string, unknown>) => copy.ownerId === "owner-b",
  },
] as const;

describe("V5: an erase leaves another holder's snapshot-held copy of the erased id byte-identical and verified:false", () => {
  for (const kind of ["inmemory", "file-keyed", "file-plain"] as const)
    for (const cell of CELLS) {
      it(`v5 RED ${kind} [${cell.label}] (cross-org: ${cell.crossOrg}): the copy stays byte-identical, the receipt is verified:false`, {
        timeout: 60_000,
      }, async () => {
        const opened = await open(kind);
        await landAndSnapshot(opened.store, cell.holder);
        expect(
          await opened.store.delete(X, { ...admin }),
          "fixture: the administrator's plain delete of the other holder",
        ).toBe(true);
        await opened.store.importPortableState(
          {
            records: [
              {
                id: X,
                ...PLACE,
                content: TEXT,
                tags: ["ZZV38B_V5_TAG"],
                importance: 0.5,
                metadata: {},
                createdAt: at,
                updatedAt: at,
              },
            ],
            blocks: [],
            links: [],
            operations: [],
          } as never,
          { ...admin } as never,
        );
        const log = async () =>
          opened.handle().listOperations({ allTenants: true } as never) as Promise<unknown[]>;
        const before = foreignCopies(await log(), X, cell.foreign);
        expect(
          before.length,
          "fixture: the log's snapshot entries hold the other holder's copy",
        ).toBeGreaterThan(0);
        expect(before.join("\n"), "fixture: the other holder's copy holds the text").toContain(
          TEXT,
        );
        const receipt = await verifiablyDeleteMemory(
          administrator(opened.store as MemoryStore),
          X,
          FAST,
        );
        const after = foreignCopies(await log(), X, cell.foreign);
        expect
          .soft(after, "the other holder's snapshot-held copy was rewritten by the org-a erase")
          .toEqual(before);
        expect
          .soft(receipt.verified, "verified:true while another holder's copy holds the text")
          .toBe(false);
      });
    }
  for (const kind of ["inmemory", "file-keyed", "file-plain"] as const) {
    it(`v5 control ${kind} [same-place copy]: a round trip of Ana's own bundle is scrubbed and verifies true (REL parity)`, {
      timeout: 60_000,
    }, async () => {
      const opened = await open(kind);
      await landAndSnapshot(opened.store, { ...PLACE });
      const held = JSON.stringify(
        await opened.handle().listOperations({ allTenants: true } as never),
      );
      expect(held, "fixture: the snapshot entries hold Ana's copy").toContain(TEXT);
      const receipt = await verifiablyDeleteMemory(
        administrator(opened.store as MemoryStore),
        X,
        FAST,
      );
      expect(
        JSON.stringify(await opened.handle().listOperations({ allTenants: true } as never)),
        "Ana's own snapshot-held copy was left",
      ).not.toContain(TEXT);
      expect(receipt.verified).toBe(true);
    });
  }
});

describe("V5 tombstone path: parking the id leaves another holder's snapshot-held copy byte-identical (the tombstone layer's redaction hook)", () => {
  for (const kind of ["inmemory", "file-keyed", "file-plain"] as const) {
    it(`v5 RED tombstone ${kind} [org-b sealed copy] (cross-org: yes): the copy stays byte-identical after a park of the org-a record`, {
      timeout: 60_000,
    }, async () => {
      const opened = await open(kind);
      await landAndSnapshot(opened.store, { ...PLACE, orgId: "org-b", ownerId: "owner-b" });
      expect(
        await opened.store.delete(X, { ...admin }),
        "fixture: the administrator's plain delete of the other holder",
      ).toBe(true);
      await opened.store.importPortableState(
        {
          records: [
            {
              id: X,
              ...PLACE,
              content: TEXT,
              tags: ["ZZV38B_V5_TAG"],
              importance: 0.5,
              metadata: {},
              createdAt: at,
              updatedAt: at,
            },
          ],
          blocks: [],
          links: [],
          operations: [],
        } as never,
        { ...admin } as never,
      );
      const log = async () =>
        opened.handle().listOperations({ allTenants: true } as never) as Promise<unknown[]>;
      const foreign = (copy: Record<string, unknown>) => copy.ownerId === "owner-b";
      const before = foreignCopies(await log(), X, foreign);
      expect(
        before.length,
        "fixture: the log's snapshot entries hold the other holder's copy",
      ).toBeGreaterThan(0);
      await opened.store.tombstone(X, { reason: "decay-eviction", ...admin } as never);
      expect(
        foreignCopies(await log(), X, foreign),
        "the other holder's snapshot-held copy was rewritten by the park",
      ).toEqual(before);
    });
  }
});
