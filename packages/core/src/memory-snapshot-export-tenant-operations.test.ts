/**
 * a snapshot export filtered to one workspace, owner, agent or scope carries only that scope's operation
 * history.
 *
 * At 31df9088 `exportSnapshot` filtered `records` (and `blocks`, `links`) by the export's scope and tenant options,
 * but `operations` was the store's whole log, so a bundle exported for one workspace held other workspaces' record
 * ids and content in `operations[].before` and `operations[].after`. Each store below plants foreign canaries (a live
 * foreign record, a deleted one, a foreign block and a link to a foreign record) and scans the filtered bundle's bytes
 * for them. An `orgId` or `sessionId` on the export is refused:
 * the export does not filter records by them, so such a bundle would hold every organization's records under a
 * stated organization. An export with no filter carries the whole log, as at 31df9088.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  FileMemoryStore,
  InMemoryMemoryStore,
  MemorySnapshotBundleStore,
  memorySnapshotBundleToJson,
  type MemorySnapshotBundle,
  type MemorySnapshotExportOptions,
  type MemoryStore,
  type MemoryTenancy
} from "@omega/memory";
import { SqliteMemoryStore } from "./sqlite.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const step of cleanup.splice(0).reverse()) await step(); });

const CANARY = {
  liveContent: "canary-ref1065-live-foreign-content",
  deletedContent: "canary-ref1065-deleted-foreign-content",
  blockContent: "canary-ref1065-foreign-block-content"
} as const;

const MINE = { workspaceId: "ws-mine", ownerId: "owner-mine", agentId: "agent-mine" } as const;
const FOREIGN = { workspaceId: "ws-foreign", ownerId: "owner-foreign", agentId: "agent-foreign" } as const;

type Kind = "memory" | "file" | "sqlite";

async function open(kind: Kind, tenancy: MemoryTenancy = "single-org"): Promise<MemoryStore> {
  const dir = await mkdtemp(path.join(tmpdir(), "ref1065-export-ops-"));
  const file = path.join(dir, kind === "sqlite" ? "memory.db" : "memory.json");
  const store = kind === "memory" ? new InMemoryMemoryStore({ tenancy }) : kind === "file" ? new FileMemoryStore(file, { tenancy }) : await SqliteMemoryStore.open(file, { tenancy });
  cleanup.push(async () => { if (store instanceof SqliteMemoryStore) store.close(); await rm(dir, { recursive: true, force: true }); });
  return store;
}

interface Seeded {
  readonly mineId: string;
  readonly unboundId: string;
  readonly mineBlockId: string;
  readonly mineKinds: readonly string[];
  /** Every foreign string the store holds or logged: contents and ids. */
  readonly foreign: readonly string[];
}

/** The planted store: this scope's records with history, and the foreign canaries (a live record, a deleted one, a block, a link to a foreign record). */
async function seed(store: MemoryStore): Promise<Seeded> {
  const mine = await store.put({ scope: "user", ...MINE, content: "mine first", tags: [], importance: 0.5 });
  const update = (store as { update?: (id: string, patch: { content: string }) => Promise<unknown> }).update; // the in-memory and file stores; the core SQLite store has no update
  if (update !== undefined) expect(await update.call(store, mine.id, { content: "mine second" })).toBeDefined();
  const unbound = await store.put({ scope: "global", content: "unbound record", tags: [], importance: 0.5 });
  const live = await store.put({ scope: "user", ...FOREIGN, content: CANARY.liveContent, tags: [], importance: 0.5 });
  const deleted = await store.put({ scope: "user", ...FOREIGN, content: CANARY.deletedContent, tags: [], importance: 0.5 });
  expect(await store.delete(deleted.id)).toBe(true);
  const foreignBlock = await store.createBlock({ label: "foreign brief", content: CANARY.blockContent, scope: "user", ...FOREIGN, agentIds: [FOREIGN.agentId] });
  const mineBlock = await store.createBlock({ label: "mine brief", content: "mine block", scope: "user", ...MINE, agentIds: [MINE.agentId] });
  const outward = await store.createLink({ sourceId: mine.id, targetId: live.id, kind: "about" });
  await store.createLink({ sourceId: mine.id, targetId: unbound.id, kind: "supports" });
  return { mineId: mine.id, unboundId: unbound.id, mineBlockId: mineBlock.id, mineKinds: update !== undefined ? ["record.put", "record.update"] : ["record.put"], foreign: [CANARY.liveContent, CANARY.deletedContent, CANARY.blockContent, live.id, deleted.id, foreignBlock.id, outward.id] };
}

function leaked(bundle: MemorySnapshotBundle, foreign: readonly string[]): string[] {
  const bytes = JSON.stringify(memorySnapshotBundleToJson(bundle)), raw = JSON.stringify(bundle);
  return foreign.filter((canary) => bytes.includes(canary) || raw.includes(canary));
}

const FILTERS: ReadonlyArray<readonly [string, MemorySnapshotExportOptions]> = [
  ["workspace", { workspaceId: MINE.workspaceId }],
  ["owner", { ownerId: MINE.ownerId }],
  ["agent", { agentId: MINE.agentId }],
  ["workspace and owner", { workspaceId: MINE.workspaceId, ownerId: MINE.ownerId }]
];

for (const kind of ["memory", "file", "sqlite"] as const) {
  describe(`${kind} store: a filtered snapshot export carries only its scope's operations`, () => {
    for (const [name, filter] of FILTERS) {
      it(`a ${name}-filtered export holds no foreign record id, block id or content, and keeps this scope's history`, async () => {
        const store = await open(kind);
        const seeded = await seed(store);
        const bundle = await store.exportSnapshot(filter);
        expect(bundle.records.map((record) => record.id).sort()).toEqual([seeded.mineId, seeded.unboundId].sort());
        expect(leaked(bundle, seeded.foreign)).toEqual([]);
        // this scope's own history is carried: its put (and update), the unbound record's put, its block and the link inside the scope
        expect(bundle.operations!.filter((op) => op.memoryId === seeded.mineId).map((op) => op.kind)).toEqual(seeded.mineKinds);
        expect(bundle.operations!.some((op) => op.memoryId === seeded.unboundId)).toBe(true);
        expect(bundle.operations!.some((op) => op.blockId === seeded.mineBlockId && op.kind === "block.create")).toBe(true);
        const insideLink = bundle.links!.find((link) => link.targetId === seeded.unboundId)!;
        expect(bundle.operations!.some((op) => op.linkId === insideLink.id && op.kind === "link.create")).toBe(true);
        // every carried entry names a record, block or link the bundle carries
        const carried = new Set([...bundle.records.map((r) => r.id), ...bundle.blocks.map((b) => b.id), ...(bundle.links ?? []).map((l) => l.id)]);
        for (const op of bundle.operations!) expect([op.memoryId, op.blockId, op.linkId].filter((id) => id !== undefined).every((id) => carried.has(id!))).toBe(true);
      });
    }

    it("a scope-filtered export carries no entry of another scope", async () => {
      const store = await open(kind);
      const other = await store.put({ scope: "global", content: CANARY.liveContent, tags: [], importance: 0.5 });
      const mine = await store.put({ scope: "user", ownerId: MINE.ownerId, content: "user scope", tags: [], importance: 0.5 });
      const bundle = await store.exportSnapshot({ scope: "user" });
      expect(bundle.records.map((record) => record.id)).toEqual([mine.id]);
      expect(bundle.operations!.map((op) => op.memoryId)).toEqual([mine.id]);
      expect(leaked(bundle, [CANARY.liveContent, other.id])).toEqual([]);
    });

    it("the filtered bundle restores into a fresh store with its own history and no foreign canary", async () => {
      const store = await open(kind);
      const seeded = await seed(store);
      const bundle = await store.exportSnapshot({ workspaceId: MINE.workspaceId });
      const parsed = JSON.parse(JSON.stringify(memorySnapshotBundleToJson(bundle))) as MemorySnapshotBundle; // the bytes `omega memory snapshot export` writes
      for (const replaceOperations of [false, true]) {
        const fresh = await open(kind);
        await fresh.restoreSnapshot(parsed, { replaceOperations });
        expect((await fresh.list()).map((record) => record.id).sort()).toEqual(bundle.records.map((record) => record.id).sort());
        const log = await fresh.listOperations();
        expect(seeded.foreign.filter((canary) => JSON.stringify(log).includes(canary))).toEqual([]);
        if (replaceOperations) for (const op of bundle.operations!) expect(log.some((entry) => entry.id === op.id)).toBe(true);
        const again = await fresh.exportSnapshot({ workspaceId: MINE.workspaceId });
        expect(again.records).toEqual(bundle.records);
        expect(leaked(again, seeded.foreign)).toEqual([]);
      }
    });

    it("an unfiltered export carries the whole log (the operator's export)", async () => {
      const store = await open(kind);
      const seeded = await seed(store);
      const bundle = await store.exportSnapshot();
      const log = await store.listOperations();
      expect(bundle.operations).toEqual(log);
      expect(leaked(bundle, seeded.foreign)).toEqual(seeded.foreign);
      const withoutLog = await store.exportSnapshot({ includeOperations: false, workspaceId: MINE.workspaceId });
      expect(withoutLog.operations).toEqual([]);
    });

    it.each(["orgId", "sessionId"] as const)("refuses an export filtered by %s, which the export does not apply to records", async (field) => {
      const store = await open(kind, "multi-tenant");
      await store.put({ scope: "user", ownerId: MINE.ownerId, orgId: "org-mine", content: "mine", tags: [], importance: 0.5 });
      await store.put({ scope: "user", ownerId: FOREIGN.ownerId, orgId: "org-foreign", content: CANARY.liveContent, tags: [], importance: 0.5 });
      const before = await store.listOperations();
      await expect(store.exportSnapshot({ [field]: field === "orgId" ? "org-mine" : "session-mine" } as MemorySnapshotExportOptions)).rejects.toThrow(new RegExp(`exportSnapshot does not filter by ${field}`));
      expect(await store.listOperations()).toEqual(before);
    });
  });
}

describe("MemorySnapshotBundleStore: a filtered export of a loaded bundle carries only its scope's operations", () => {
  it("a workspace-filtered export of a bundle store holds no foreign canary", async () => {
    const source = new InMemoryMemoryStore();
    const seeded = await seed(source);
    const whole = await source.exportSnapshot();
    const store = new MemorySnapshotBundleStore(whole);
    const bundle = await store.exportSnapshot({ workspaceId: MINE.workspaceId });
    expect(leaked(bundle, seeded.foreign)).toEqual([]);
    expect(bundle.operations!.filter((op) => op.memoryId === seeded.mineId).length).toBe(2);
    expect((await store.exportSnapshot()).operations).toEqual(whole.operations);
  });
});
