/**
 * A snapshot restore skips the write gate only for a held record the bundle carries identical in every persisted field.
 * A held record the gate refuses today (written under `writeGate: false`) that a restore moves to another workspace, or
 * gives another owner, tags or metadata, is an edit, so the restore is refused with MEMORY_WRITE_BLOCKED; the same record
 * carried unchanged still passes. This holds for every restoreSnapshot, not only a consolidation's.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  FileMemoryStore,
  InMemoryMemoryStore,
  createMemoryWriteGate,
  memorySnapshotBundleFingerprint,
  type MemoryRecord,
  type MemorySnapshotBundle,
  type MemoryWriteGate
} from "./index.js";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});
const HELD = { scope: "workspace", workspaceId: "ws-a", agentId: "assistant", kind: "semantic", importance: 0.5, tags: [] as string[], content: "Ana deploys with " + "AKIA" + "ABCDEFGHIJKLMNOP" } as const;

/** The edits a restore may make to the held record without touching its id, scope or content. */
const EDITS: ReadonlyArray<readonly [string, (record: MemoryRecord) => MemoryRecord]> = [
  ["moves it to another workspace", (record) => ({ ...record, workspaceId: "ws-b" })],
  ["gives it another owner", (record) => ({ ...record, ownerId: "bo" })],
  ["gives it other tags", (record) => ({ ...record, tags: ["shared-with-cy"] })],
  ["gives it other metadata", (record) => ({ ...record, metadata: { ...(record.metadata ?? {}), note: "from Dee" } })],
  ["gives it another agent", (record) => ({ ...record, agentId: "helper" })],
  ["gives it another kind", (record) => ({ ...record, kind: "episodic" })]
];

/** The bundle with the held record (by id) edited, re-fingerprinted so only the gate can refuse it. */
function edited(bundle: MemorySnapshotBundle, id: string, edit: (record: MemoryRecord) => MemoryRecord): MemorySnapshotBundle {
  const records = bundle.records.map((record) => (record.id === id ? edit(record) : record));
  return { ...bundle, records, fingerprint: memorySnapshotBundleFingerprint({ ...bundle, records }) };
}

/** The default gate, armed after the held record is written (as a store whose gate came later). */
function laterGate(): { readonly gate: MemoryWriteGate; arm(): void } {
  const real = createMemoryWriteGate();
  let armed = false;
  return {
    gate: {
      screen: (candidate) => (armed ? real.screen(candidate) : { verdict: "clean", blocked: false, blockedBy: [], findings: [], contradictions: [], content: candidate.content } as unknown as ReturnType<MemoryWriteGate["screen"]>)
    },
    arm: () => {
      armed = true;
    }
  };
}

async function fileStores() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-gate-identical-"));
  dirs.push(dir);
  const file = path.join(dir, "store.json");
  const open = new FileMemoryStore(file, { embedder: null, writeGate: false });
  const held = await open.put({ ...HELD, tags: [] });
  return { held, gated: () => new FileMemoryStore(file, { embedder: null }) };
}

describe("a restore skips the gate only for a held record identical in every field", () => {
  for (const [what, edit] of EDITS) {
    it(`InMemoryMemoryStore: a restore that ${what} is refused with MEMORY_WRITE_BLOCKED`, async () => {
      const later = laterGate();
      const store = new InMemoryMemoryStore({ embedder: null, writeGate: later.gate });
      const held = await store.put({ ...HELD, tags: [] });
      later.arm();
      const bundle = await store.exportSnapshot({ includeOperations: true });
      await expect(store.restoreSnapshot(edited(bundle, held.id, edit))).rejects.toMatchObject({ code: "MEMORY_WRITE_BLOCKED" });
      expect((await store.list()).find((record) => record.id === held.id)?.workspaceId).toBe("ws-a");
    });

    it(`FileMemoryStore: a restore that ${what} is refused with MEMORY_WRITE_BLOCKED`, async () => {
      const { held, gated } = await fileStores();
      const store = gated();
      const bundle = await store.exportSnapshot({ includeOperations: true });
      await expect(store.restoreSnapshot(edited(bundle, held.id, edit))).rejects.toMatchObject({ code: "MEMORY_WRITE_BLOCKED" });
      expect((await gated().list()).find((record) => record.id === held.id)).toEqual(held);
    });
  }

  it("the unchanged held record still restores, in both stores", async () => {
    const later = laterGate();
    const memory = new InMemoryMemoryStore({ embedder: null, writeGate: later.gate });
    await memory.put({ ...HELD, tags: [] });
    later.arm();
    await expect(memory.restoreSnapshot(await memory.exportSnapshot({ includeOperations: true }))).resolves.toBeDefined();
    const { held, gated } = await fileStores();
    const store = gated();
    await expect(store.restoreSnapshot(await store.exportSnapshot({ includeOperations: true }))).resolves.toBeDefined();
    expect((await gated().list()).map((record) => record.id)).toContain(held.id);
  });

  it("a held record with deeply nested metadata, carried unchanged, still restores", async () => {
    const later = laterGate();
    const store = new InMemoryMemoryStore({ embedder: null, writeGate: later.gate });
    let deep: Record<string, unknown> = { leaf: "Cy" };
    for (let level = 0; level < 200; level += 1) deep = { level, next: deep };
    await store.put({ ...HELD, tags: [], metadata: deep as MemoryRecord["metadata"] });
    later.arm();
    await expect(store.restoreSnapshot(await store.exportSnapshot({ includeOperations: true }))).resolves.toBeDefined();
  });

  const HIDDEN: ReadonlyArray<readonly [string, (record: MemoryRecord) => MemoryRecord]> = [
    ["tags with a non-enumerable entry", (record) => ({ ...record, tags: Object.defineProperty([] as string[], "0", { value: "shared-with-cy", enumerable: false }) })],
    ["sparse tags", (record) => ({ ...record, tags: new Array<string>(1) })],
    ["tags holding undefined", (record) => ({ ...record, tags: [undefined as unknown as string] })],
    ["metadata with an inherited toJSON", (record) => ({ ...record, metadata: Object.create({ toJSON: () => ({ note: "from Dee" }) }) as MemoryRecord["metadata"] })],
    ["metadata holding a non-finite number", (record) => ({ ...record, metadata: { ...(record.metadata ?? {}), score: Number.NaN } })]
  ];
  for (const [what, edit] of HIDDEN) {
    it(`InMemoryMemoryStore: a restore whose held record carries ${what} is screened`, async () => {
      const later = laterGate();
      const store = new InMemoryMemoryStore({ embedder: null, writeGate: later.gate });
      const held = await store.put({ ...HELD, tags: [] });
      later.arm();
      const bundle = await store.exportSnapshot({ includeOperations: true });
      const records = bundle.records.map((record) => (record.id === held.id ? edit(record) : record));
      const refused = what === "sparse tags" || what === "tags holding undefined" ? { name: "TypeError", message: expect.stringContaining("tags[0]") } : { code: "MEMORY_WRITE_BLOCKED" }; // P1-8: a tag that is not a string is refused before the gate
      await expect(store.restoreSnapshot({ ...bundle, records }, { allowFingerprintMismatch: true })).rejects.toMatchObject(refused);
    });
  }
});
