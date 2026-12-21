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

// v3.8 fold, item 3 (fi-security a4898037, amending 7d30adbf condition 2 for a snapshot-held copy OF THE ERASED RECORD): such a copy with no
// organization is written under the single-organization predicate only when the ONE gate passes (single-org configuration, no tenant view, no orgId
// anywhere the erase reads, logged snapshot bundles included: writer C's F5 is in this fold), the copy's id is the erased id, the erased record is placed,
// and owner (exact), scope and bound id match. Everything else is counted, never written. REDs (i)-(v) of the ruling. Evidence class: deterministic
// fixtures through public entry points (importPortableState, exportSnapshot, restoreSnapshot, delete, verifiablyDeleteMemory) plus a crafted log entry
// pushed into the store's operation log where the ruling's cell needs one. No model, no network. Synthetic canaries only.

const TEXT = "Ana ZZV38FOLD_A4898037_SYNTH_CANARY private note";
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
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});
type Kind = "inmemory" | "file-keyed" | "file-plain";
const KINDS: readonly Kind[] = ["inmemory", "file-keyed", "file-plain"];
async function open(
  kind: Kind,
  tenancy: "single-org" | "multi-tenant",
): Promise<{
  store: InMemoryMemoryStore | FileMemoryStore;
  handle: () => InMemoryMemoryStore | FileMemoryStore;
}> {
  const options = { tenancy };
  if (kind === "inmemory") {
    const store = new InMemoryMemoryStore(options);
    return { store, handle: () => store };
  }
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69v38-fold-a489-"));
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
const X = "mem_zzv38fold_a489_x";
const at = "2026-11-27T00:00:00.000Z";
const recordOf = (place: Record<string, unknown>) => ({
  id: X,
  ...place,
  content: TEXT,
  tags: [],
  importance: 0.5,
  metadata: {},
  createdAt: at,
  updatedAt: at,
});
/** Land `place`'s record under X by an administrator import, then an export/restore round trip, so a `snapshot.restore` entry holds the sealed copy. */
async function landAndSnapshot(
  store: InMemoryMemoryStore | FileMemoryStore,
  place: Record<string, unknown>,
): Promise<void> {
  await store.importPortableState(
    { records: [recordOf(place)], blocks: [], links: [], operations: [] } as never,
    { ...admin } as never,
  );
  await store.restoreSnapshot(
    (await store.exportSnapshot({ ...admin } as never)) as never,
    { ...admin } as never,
  );
}
/** The log's `snapshot.*` entries, as JSON. */
const snapshotEntries = async (
  handle: () => InMemoryMemoryStore | FileMemoryStore,
): Promise<string[]> =>
  ((await handle().listOperations({ allTenants: true } as never)) as Array<{ kind: string }>)
    .filter((op) => op.kind.startsWith("snapshot."))
    .map((op) => JSON.stringify(op));

describe("a4898037: an org-less snapshot-held copy of the erased record (v3.8 fold item 3)", () => {
  for (const kind of KINDS) {
    it(`a4898037 (i) ${kind}: single-org store, a restore round trip, then an erase: verified:true and no text left (REL parity)`, {
      timeout: 60_000,
    }, async () => {
      const opened = await open(kind, "single-org");
      await landAndSnapshot(opened.store, PLACE);
      expect(
        (await snapshotEntries(opened.handle)).join("\n"),
        "fixture: a snapshot entry holds Ana's copy",
      ).toContain(TEXT);
      const receipt = await verifiablyDeleteMemory(
        administrator(opened.store as MemoryStore),
        X,
        FAST,
      );
      expect
        .soft(
          JSON.stringify(await opened.handle().listOperations({ allTenants: true } as never)),
          "Ana's own snapshot-held copy was left",
        )
        .not.toContain(TEXT);
      expect.soft(receipt.verified).toBe(true);
    });
    it(`a4898037 (ii) ${kind}: multi-tenant store, an org-less copy of the erased record: counted, never written`, {
      timeout: 60_000,
    }, async () => {
      const opened = await open(kind, "multi-tenant");
      await landAndSnapshot(opened.store, PLACE);
      const before = await snapshotEntries(opened.handle);
      expect(before.join("\n"), "fixture: a snapshot entry holds the org-less copy").toContain(
        TEXT,
      );
      const receipt = await verifiablyDeleteMemory(
        administrator(opened.store as MemoryStore),
        X,
        FAST,
      );
      expect
        .soft(
          (await snapshotEntries(opened.handle)).filter((entry) => entry.includes(TEXT)),
          "the org-less copy was written",
        )
        .toEqual(before.filter((entry) => entry.includes(TEXT)));
      expect.soft(receipt.verified).toBe(false);
    });
    it(`a4898037 (iii) ${kind}: single-org store whose only orgId sits inside a logged snapshot bundle: counted, never written`, {
      timeout: 60_000,
    }, async () => {
      const opened = await open(kind, "single-org");
      await landAndSnapshot(opened.store, PLACE);
      const other = {
        id: "mem_zzv38fold_a489_z",
        ...PLACE,
        sessionId: "session-z",
        orgId: "org-z",
        content: "Z",
        tags: [],
        importance: 0.5,
        createdAt: at,
        updatedAt: at,
      };
      await opened.store.restoreSnapshot(
        {
          ...((await opened.store.exportSnapshot({ ...admin } as never)) as unknown as Record<
            string,
            unknown
          >),
        } as never,
        { ...admin } as never,
      ); // a second round trip
      const doc = opened.store as unknown as { operations?: unknown[] };
      if (kind === "inmemory")
        (doc.operations as unknown[]).push({
          id: "memop_zzv38fold_bundle_org",
          kind: "snapshot.create",
          createdAt: at,
          metadata: { bundle: { records: [other] } },
        });
      else {
        const file = opened.store as unknown as { filePath?: string; path?: string };
        void file;
      }
      if (kind !== "inmemory") return; // the file cells of (iii) are writer A's l3 and writer C's f5 REDs (an orgId only inside a logged bundle, file single-org)
      const before = await snapshotEntries(opened.handle);
      const receipt = await verifiablyDeleteMemory(
        administrator(opened.store as MemoryStore),
        X,
        FAST,
      );
      expect
        .soft(
          (await snapshotEntries(opened.handle)).filter((entry) => entry.includes(TEXT)),
          "a copy was written while a bundle carries an orgId",
        )
        .toEqual(before.filter((entry) => entry.includes(TEXT)));
      expect.soft(receipt.verified).toBe(false);
    });
    for (const [label, held] of [
      ["owner", { ...PLACE, ownerId: "owner-b" }],
      ["scope", { ...PLACE, scope: "agent" as const }],
      ["bound id", { ...PLACE, sessionId: "session-b" }],
    ] as const) {
      it(`a4898037 (iv) ${kind}: single-org store, an org-less copy whose ${label} differs from the erased place: counted, never written`, {
        timeout: 60_000,
      }, async () => {
        const opened = await open(kind, "single-org");
        await landAndSnapshot(opened.store, held);
        expect(
          await opened.store.delete(X, { ...admin }),
          "fixture: the plain delete of the other holder",
        ).toBe(true);
        await opened.store.importPortableState(
          { records: [recordOf(PLACE)], blocks: [], links: [], operations: [] } as never,
          { ...admin } as never,
        );
        const before = await snapshotEntries(opened.handle);
        expect(
          before.join("\n"),
          "fixture: a snapshot entry holds the other holder's copy",
        ).toContain(TEXT);
        const receipt = await verifiablyDeleteMemory(
          administrator(opened.store as MemoryStore),
          X,
          FAST,
        );
        expect
          .soft(
            (await snapshotEntries(opened.handle)).filter((entry) => entry.includes(TEXT)),
            "a mismatched copy was written",
          )
          .toEqual(before.filter((entry) => entry.includes(TEXT)));
        expect.soft(receipt.verified).toBe(false);
      });
    }
    // v3.8g (writer G item 3): the tombstone layer's redaction hook leaves the snapshot-held copies of an id it cannot place (counted), and a purge of
    // parked records notes each parked record's place (held by the store) first, so the purge still scrubs their own copies (memory-chain-reanchor-p3).
    it(`a4898037 (v) ${kind}: single-org store, an unplaced id (plain delete, then an erase): its org-less copy is counted, never written`, {
      timeout: 60_000,
    }, async () => {
      const opened = await open(kind, "single-org");
      await landAndSnapshot(opened.store, PLACE);
      expect(
        await opened.store.delete(X, { ...admin }),
        "fixture: a plain delete notes no place",
      ).toBe(true);
      const before = await snapshotEntries(opened.handle);
      expect(before.join("\n"), "fixture: a snapshot entry holds the copy").toContain(TEXT);
      const receipt = await verifiablyDeleteMemory(
        administrator(opened.handle() as MemoryStore),
        X,
        FAST,
      );
      expect
        .soft(
          (await snapshotEntries(opened.handle)).filter((entry) => entry.includes(TEXT)),
          "an unplaced id's copy was written",
        )
        .toEqual(before.filter((entry) => entry.includes(TEXT)));
      expect.soft(receipt.verified).toBe(false);
    });
  }
});
