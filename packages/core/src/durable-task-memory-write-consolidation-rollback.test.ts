/**
 * A durable `memory_write` step given `consolidation` keeps a rollback bundle that holds only the record its write
 * replaces, like a direct step. It used to keep and return a snapshot of the whole memory store, so compensating one
 * step restored the store as it was before that step (every other writer's later record went with it) and the step's
 * receipt carried every other tenant's records.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  FileMemoryStore,
  InMemoryMemoryConsolidationReceiptStore,
  InMemoryMemoryStore,
  InMemoryOmegaDurableTaskJournalStore,
  InMemoryOmegaDurableTaskMemoryRollbackBundleStore,
  applyOmegaDurableTaskMemoryWriteStep,
  compensateOmegaDurableTaskEpoch,
  createContextLease,
  createOmegaDurableTaskMemoryWriteCompensator,
  omegaDurableTaskMemoryWriteReceiptToJson,
  SqliteMemoryStore,
  type ContextLease,
  type MemoryConnector,
  type MemoryRecord,
  type MemorySnapshotBundle,
  type OmegaDurableTaskMemoryRecordInput,
} from "./index.js";

const AT = "2026-12-13T10:00:00.000Z";
const consolidation = () => ({
  receiptStore: new InMemoryMemoryConsolidationReceiptStore(),
  reviewerId: "lead",
  reviewEvidenceRefs: ["lease-review:lead-approved"],
});

/** One memory store and one rollback store shared by every writer, with a lease on the store's one block. */
async function sharedStore(
  memory: MemoryConnector = new InMemoryMemoryStore({ embedder: null, selector: null }),
) {
  const rollbackStore = new InMemoryOmegaDurableTaskMemoryRollbackBundleStore();
  const block = await memory.createBlock({
    label: "agent scratch",
    content: "",
    scope: "agent",
    agentIds: ["agent-a", "agent-b"],
  });
  const lease = (agentId: string): ContextLease =>
    createContextLease({
      id: `lease-${agentId}`,
      issuer: { id: "lead", kind: "agent", name: "lead" },
      holder: { id: agentId, agentId, kind: "agent", name: agentId },
      purpose: "remember a fact",
      scope: "agent",
      refs: [{ kind: "memory", id: block.id }],
      permissions: ["read", "write_back"],
      createdAt: "2026-12-13T09:00:00.000Z",
      expiresAt: "2027-01-01T00:00:00.000Z",
    });
  const write = (
    agentId: string,
    taskId: string,
    journal: InMemoryOmegaDurableTaskJournalStore,
    record: OmegaDurableTaskMemoryRecordInput,
  ) =>
    applyOmegaDurableTaskMemoryWriteStep({
      taskId,
      epochId: "epoch-1",
      stepId: "remember",
      journal,
      memory,
      rollbackStore,
      lease: lease(agentId),
      actorAgentId: agentId,
      at: AT,
      consolidation: consolidation(),
      record,
    });
  const undo = (taskId: string, journal: InMemoryOmegaDurableTaskJournalStore, agentId: string) =>
    compensateOmegaDurableTaskEpoch({
      taskId,
      epochId: "epoch-1",
      journal,
      compensate: createOmegaDurableTaskMemoryWriteCompensator({
        memory,
        rollbackStore,
        actorAgentId: agentId,
      }),
    });
  return { memory, rollbackStore, write, undo };
}

const fact = (
  agentId: string,
  orgId: string,
  content: string,
): OmegaDurableTaskMemoryRecordInput => ({
  scope: "agent",
  agentId,
  orgId,
  kind: "semantic",
  content,
  tags: ["fact"],
  importance: 0.8,
});

const contents = async (memory: MemoryConnector) =>
  (await memory.list()).map((record) => record.content).sort();

describe("durable memory_write with consolidation: record-scoped rollback", () => {
  it("compensating one agent's step removes only that step's record; another tenant's step and a later plain write stay", async () => {
    const { memory, rollbackStore, write, undo } = await sharedStore();
    const seed = await memory.put({
      scope: "agent",
      agentId: "agent-a",
      orgId: "acme",
      kind: "semantic",
      content: "acme baseline",
      tags: [],
      importance: 0.5,
    });
    const journalA = new InMemoryOmegaDurableTaskJournalStore();
    const journalB = new InMemoryOmegaDurableTaskJournalStore();

    const receiptA = await write(
      "agent-a",
      "task-a",
      journalA,
      fact("agent-a", "acme", "acme invoices close on the 25th"),
    );
    const receiptB = await write(
      "agent-b",
      "task-b",
      journalB,
      fact("agent-b", "globex", "globex invoices close on the 3rd"),
    );
    expect([receiptA.status, receiptB.status]).toEqual(["succeeded", "succeeded"]);
    const later = await memory.put({
      scope: "agent",
      agentId: "agent-b",
      orgId: "initech",
      kind: "semantic",
      content: "initech plain write",
      tags: [],
      importance: 0.5,
    });

    const compensation = await undo("task-a", journalA, "agent-a");
    expect(compensation.compensated).toBe(1);
    expect(compensation.steps[0]?.compensationResult).toMatchObject({
      status: "applied",
      memoryRecordIds: [receiptA.memoryRecord!.id],
    });

    const held = (await memory.list()).map((record) => record.id);
    expect(held).not.toContain(receiptA.memoryRecord!.id);
    expect(held).toEqual(expect.arrayContaining([seed.id, receiptB.memoryRecord!.id, later.id]));
    expect(await contents(memory)).toEqual([
      "acme baseline",
      "globex invoices close on the 3rd",
      "initech plain write",
    ]);
    // The other tenant's journal entry still reads as succeeded, and its record is really there.
    await expect(
      journalB.list({ taskId: "task-b", epochId: "epoch-1", status: "succeeded" }),
    ).resolves.toHaveLength(1);
    await expect(
      rollbackStore.get(receiptA.rollbackRefs!.rollbackBundleId!),
    ).resolves.toMatchObject({ records: [] });
  });

  it("a step's receipt and its kept rollback bundle hold no record of another tenant", async () => {
    const { memory, rollbackStore, write } = await sharedStore();
    const roadmap = await memory.put({
      scope: "agent",
      agentId: "agent-a",
      orgId: "acme",
      kind: "semantic",
      content: "acme secret roadmap",
      tags: [],
      importance: 0.5,
    });
    const acme = await write(
      "agent-a",
      "task-a",
      new InMemoryOmegaDurableTaskJournalStore(),
      fact("agent-a", "acme", "acme invoices close on the 25th"),
    );
    const globex = await write(
      "agent-b",
      "task-b",
      new InMemoryOmegaDurableTaskJournalStore(),
      fact("agent-b", "globex", "globex invoices close on the 3rd"),
    );
    expect([acme.status, globex.status]).toEqual(["succeeded", "succeeded"]);

    expect(globex.rollbackBundle?.records).toEqual([]);
    expect(globex.rollbackBundle?.metadata).toMatchObject({ rollbackMode: "record_scoped" });
    expect(globex.rollbackRefs).toMatchObject({
      rollbackBundleId: globex.rollbackBundle!.id,
      rollbackSnapshotId: globex.rollbackBundle!.snapshot.id,
    });
    const kept = await rollbackStore.get(globex.rollbackRefs!.rollbackBundleId!);
    expect(kept?.records).toEqual([]);
    // The step's result, journaled and returned, includes the apply result: its diff names the step's own record only.
    for (const text of [
      JSON.stringify(omegaDurableTaskMemoryWriteReceiptToJson(globex)),
      JSON.stringify(kept),
    ]) {
      for (const other of [
        "acme secret roadmap",
        "acme invoices close on the 25th",
        roadmap.id,
        acme.memoryRecord!.id,
      ])
        expect(text).not.toContain(other);
    }
    const diff = (
      globex.result as
        | {
            readonly consolidation?: {
              readonly applyResult?: {
                readonly diff?: {
                  readonly records?: Record<string, ReadonlyArray<{ readonly id?: string }>>;
                };
              };
            };
          }
        | undefined
    )?.consolidation?.applyResult?.diff;
    expect(
      Object.values(diff?.records ?? {})
        .flat()
        .map((item) => item.id),
    ).toEqual([globex.memoryRecord!.id]);
  });

  const dirs: string[] = [];
  const closers: Array<() => void> = [];
  afterEach(async () => {
    for (const close of closers.splice(0)) close();
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
  });
  async function scratchFile(name: string): Promise<string> {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-durable-consolidated-undo-"));
    dirs.push(dir);
    return path.join(dir, name);
  }
  /** A step written once, then re-run with its journal lost: the re-run replaces the first record in place. */
  async function rerunInPlace(memory: MemoryConnector) {
    const { write, undo } = await sharedStore(memory);
    const first = await write("agent-a", "task-a", new InMemoryOmegaDurableTaskJournalStore(), {
      ...fact("agent-a", "acme", "invoices close on the 25th"),
      kind: "episodic",
      tags: ["first"],
      importance: 0.4,
    });
    const other = await write(
      "agent-b",
      "task-b",
      new InMemoryOmegaDurableTaskJournalStore(),
      fact("agent-b", "globex", "globex invoices close on the 3rd"),
    );
    const firstAsWritten = (await memory.list()).find(
      (record) => record.id === first.memoryRecord!.id,
    )!;
    const rerunJournal = new InMemoryOmegaDurableTaskJournalStore();
    const again = await write(
      "agent-a",
      "task-a",
      rerunJournal,
      fact("agent-a", "acme", "invoices close on the 26th now"),
    );
    expect(again.memoryRecord?.id).toBe(first.memoryRecord?.id);
    expect(
      again.rollbackBundle?.records.map((record: MemoryRecord) => [record.id, record.content]),
    ).toEqual([[first.memoryRecord!.id, "invoices close on the 25th"]]);
    return { first, other, firstAsWritten, undo: () => undo("task-a", rerunJournal, "agent-a") };
  }

  for (const [name, open] of [
    [
      "InMemoryMemoryStore",
      async () => new InMemoryMemoryStore({ embedder: null, selector: null }),
    ],
    [
      "FileMemoryStore",
      async () => new FileMemoryStore(await scratchFile("memory.json"), { embedder: null }),
    ],
  ] as const) {
    it(`${name}: a step re-run after its journal was lost replaces its record in place, and its undo puts the earlier record back under the same id`, async () => {
      const memory: MemoryConnector = await open();
      const { first, other, firstAsWritten, undo } = await rerunInPlace(memory);
      const compensation = await undo();
      expect(compensation.compensated).toBe(1);
      const held = await memory.list();
      expect(held.map((record) => record.id).sort()).toEqual(
        [first.memoryRecord!.id, other.memoryRecord!.id].sort(),
      );
      const restored = held.find((record) => record.id === first.memoryRecord!.id)!;
      expect({
        content: restored.content,
        kind: restored.kind,
        tags: restored.tags,
        importance: restored.importance,
        metadata: restored.metadata,
        orgId: restored.orgId,
      }).toEqual({
        content: "invoices close on the 25th",
        kind: "episodic",
        tags: ["first"],
        importance: 0.4,
        metadata: firstAsWritten.metadata,
        orgId: "acme",
      });
    });
  }

  it("SqliteMemoryStore (no update): the undo of a step that replaced its record in place is refused and changes nothing", async () => {
    const memory = await SqliteMemoryStore.open(await scratchFile("memory.sqlite"));
    closers.push(() => memory.close());
    const { undo } = await rerunInPlace(memory);
    const before = (await memory.list()).map((record) => [record.id, record.content]).sort();
    await expect(undo()).rejects.toThrow(
      /no update\(\) to put the earlier record back under its id/,
    );
    expect((await memory.list()).map((record) => [record.id, record.content]).sort()).toEqual(
      before,
    );
  });

  it("every bundle a consolidated step saves for its undo is record-scoped, also when its apply is held", async () => {
    const { memory } = await sharedStore();
    await memory.put({
      scope: "agent",
      agentId: "agent-b",
      orgId: "globex",
      kind: "semantic",
      content: "globex private note",
      tags: [],
      importance: 0.5,
    });
    const saved: MemorySnapshotBundle[] = [];
    const inner = new InMemoryOmegaDurableTaskMemoryRollbackBundleStore();
    const rollbackStore = {
      save: async (bundle: MemorySnapshotBundle) => {
        saved.push(bundle);
        return await inner.save(bundle);
      },
      get: (id: string) => inner.get(id),
    };
    const block = (await memory.listBlocks())[0]!;
    const step = (requireEvalEvidence: boolean, stepId: string) =>
      applyOmegaDurableTaskMemoryWriteStep({
        taskId: "task-a",
        epochId: "epoch-1",
        stepId,
        journal: new InMemoryOmegaDurableTaskJournalStore(),
        memory,
        rollbackStore,
        lease: {
          id: "lease-a",
          issuer: { id: "lead" },
          holder: { id: "agent-a", agentId: "agent-a" },
          refs: [{ kind: "memory", id: block.id }],
          permissions: ["write_back"],
          createdAt: AT,
        },
        actorAgentId: "agent-a",
        at: AT,
        consolidation: { ...consolidation(), requireEvalEvidence },
        record: fact("agent-a", "acme", `acme note ${stepId}`),
      });
    const held = await step(true, "held");
    const applied = await step(false, "applied");
    expect([held.status, applied.status]).toEqual(["failed", "succeeded"]);
    const globexId = (await memory.list()).find((record) => record.orgId === "globex")!.id;
    for (const receipt of [held, applied]) {
      const text = JSON.stringify(omegaDurableTaskMemoryWriteReceiptToJson(receipt));
      for (const other of ["globex private note", globexId]) expect(text).not.toContain(other);
    }
    expect(await contents(memory)).toEqual(["acme note applied", "globex private note"]);
    expect(saved).toHaveLength(2);
    for (const bundle of saved) {
      expect([
        bundle.records.length,
        bundle.blocks.length,
        bundle.links.length,
        bundle.operations.length,
      ]).toEqual([0, 0, 0, 0]);
      expect(bundle.metadata).toMatchObject({ rollbackMode: "record_scoped" });
    }
  });
});
