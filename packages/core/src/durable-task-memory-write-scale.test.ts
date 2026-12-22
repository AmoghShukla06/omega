import { describe, expect, it } from "vitest";
import { InMemoryMemoryConsolidationReceiptStore, InMemoryMemoryStore } from "@omega/memory/stores";
import {
  InMemoryOmegaDurableTaskJournalStore,
  InMemoryOmegaDurableTaskMemoryRollbackBundleStore,
  applyOmegaDurableTaskMemoryWriteStep,
  compensateOmegaDurableTaskEpoch,
  createContextLease,
  createOmegaDurableTaskMemoryWriteCompensator,
  type MemoryConnector,
  type MemoryRecord,
  type MemorySnapshotBundle,
  type OmegaDurableTaskMemoryRecordInput
} from "./index.js";

describe("durable memory_write scoped rollback and scaling", () => {
  it("compensating one agent's durable memory_write removes only that write and preserves other agents' writes", async () => {
    const memory = new InMemoryMemoryStore({ embedder: null, selector: null });
    const journalA = new InMemoryOmegaDurableTaskJournalStore();
    const journalB = new InMemoryOmegaDurableTaskJournalStore();
    const rollbackStore = new InMemoryOmegaDurableTaskMemoryRollbackBundleStore();

    const seed = await memory.put({
      scope: "workspace",
      kind: "semantic",
      workspaceId: "ws-shared",
      orgId: "org-a",
      content: "baseline shared fact",
      tags: ["seed"],
      importance: 0.8
    });

    const leaseA = createContextLease({
      id: "lease-a",
      issuer: { id: "lead", kind: "agent", name: "lead" },
      holder: { id: "agent-a", agentId: "agent-a", kind: "agent", name: "agent-a" },
      purpose: "write fact a",
      scope: "workspace",
      refs: [{ kind: "memory", id: seed.id }],
      permissions: ["read", "write_back"],
      createdAt: "2026-12-13T09:00:00.000Z",
      expiresAt: "2027-01-01T00:00:00.000Z"
    });
    const leaseB = createContextLease({
      id: "lease-b",
      issuer: { id: "lead", kind: "agent", name: "lead" },
      holder: { id: "agent-b", agentId: "agent-b", kind: "agent", name: "agent-b" },
      purpose: "write fact b",
      scope: "workspace",
      refs: [{ kind: "memory", id: seed.id }],
      permissions: ["read", "write_back"],
      createdAt: "2026-12-13T09:00:00.000Z",
      expiresAt: "2027-01-01T00:00:00.000Z"
    });

    const receiptA = await applyOmegaDurableTaskMemoryWriteStep({
      taskId: "task-a",
      epochId: "epoch-a",
      stepId: "step-a",
      journal: journalA,
      memory,
      rollbackStore,
      lease: leaseA,
      actorAgentId: "agent-a",
      at: "2026-12-13T10:00:00.000Z",
      record: {
        scope: "workspace",
        kind: "semantic",
        workspaceId: "ws-shared",
        orgId: "org-a",
        content: "agent-a durable record",
        tags: ["a"],
        importance: 0.7
      }
    });
    const receiptB = await applyOmegaDurableTaskMemoryWriteStep({
      taskId: "task-b",
      epochId: "epoch-b",
      stepId: "step-b",
      journal: journalB,
      memory,
      rollbackStore,
      lease: leaseB,
      actorAgentId: "agent-b",
      at: "2026-12-13T10:00:01.000Z",
      record: {
        scope: "workspace",
        kind: "semantic",
        workspaceId: "ws-shared",
        orgId: "org-b",
        content: "agent-b durable record",
        tags: ["b"],
        importance: 0.7
      }
    });

    expect(receiptA.status).toBe("succeeded");
    expect(receiptB.status).toBe("succeeded");
    // Tenant B's receipt never carries Tenant A's records.
    expect(receiptB.rollbackBundle?.records ?? []).toEqual([]);

    const plain = await memory.put({
      scope: "workspace",
      kind: "semantic",
      workspaceId: "ws-shared",
      orgId: "org-c",
      content: "plain concurrent write",
      tags: ["plain"],
      importance: 0.6
    });

    // Compensate ONLY agent-a's step.
    const comp = await compensateOmegaDurableTaskEpoch({
      taskId: "task-a",
      epochId: "epoch-a",
      journal: journalA,
      compensate: createOmegaDurableTaskMemoryWriteCompensator({
        memory,
        rollbackStore,
        actorAgentId: "agent-a"
      })
    });
    expect(comp.compensated).toBe(1);

    // Agent-a's write is gone, while seed, agent-b, and plain remain intact.
    const remainingIds = (await memory.list()).map((r) => r.id);
    expect(remainingIds).not.toContain(receiptA.memoryRecord!.id);
    expect(remainingIds).toContain(seed.id);
    expect(remainingIds).toContain(receiptB.memoryRecord!.id);
    expect(remainingIds).toContain(plain.id);
  });

  it("keeps per-write latency flat and operation log linear across 2,000 sequential durable writes", async () => {
    const memory = new InMemoryMemoryStore({ embedder: null, selector: null });
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const rollbackStore = new InMemoryOmegaDurableTaskMemoryRollbackBundleStore();

    const seed = await memory.put({
      scope: "workspace",
      kind: "semantic",
      workspaceId: "ws-scale",
      content: "seed",
      tags: ["seed"],
      importance: 0.5
    });
    const lease = createContextLease({
      id: "lease-scale",
      issuer: { id: "lead", kind: "agent", name: "lead" },
      holder: { id: "worker", agentId: "worker", kind: "agent", name: "worker" },
      purpose: "scale writes",
      scope: "workspace",
      refs: [{ kind: "memory", id: seed.id }],
      permissions: ["read", "write_back"],
      createdAt: "2026-12-13T09:00:00.000Z",
      expiresAt: "2027-01-01T00:00:00.000Z"
    });

    const runBatch = async (start: number, count: number): Promise<number> => {
      const t0 = performance.now();
      for (let i = start; i < start + count; i += 1) {
        const res = await applyOmegaDurableTaskMemoryWriteStep({
          taskId: "task-scale",
          epochId: "epoch-scale",
          stepId: "step-" + i,
          journal,
          memory,
          rollbackStore,
          lease,
          actorAgentId: "worker",
          at: "2026-12-13T10:00:00.000Z",
          record: {
            scope: "workspace",
            kind: "semantic",
            workspaceId: "ws-scale",
            content: "fact " + i,
            tags: ["scale"],
            importance: 0.5
          }
        });
        expect(res.status).toBe("succeeded");
      }
      return (performance.now() - t0) / count;
    };

    const msFirst50 = await runBatch(0, 50);
    await runBatch(50, 1900);
    const msLast50 = await runBatch(1950, 50);

    // Per-write time stays flat (within 2x of first 50, with small floor for sub-ms fast runs).
    expect(msLast50).toBeLessThanOrEqual(Math.max(msFirst50 * 2, msFirst50 + 2.0));

    // Operation log grows strictly linearly (~1 put op per write, no O(W^2) snapshot.create ops).
    const ops = await memory.listOperations({ limit: 10_000 });
    expect(ops.length).toBeLessThanOrEqual(2050);
  }, 60_000);

  it("keeps per-write latency flat and operation log linear across 2,000 sequential consolidated durable writes", async () => {
    const memory = new InMemoryMemoryStore({ embedder: null, selector: null });
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const rollbackStore = new InMemoryOmegaDurableTaskMemoryRollbackBundleStore();
    const receiptStore = new InMemoryMemoryConsolidationReceiptStore();

    const seed = await memory.put({
      scope: "workspace",
      kind: "semantic",
      workspaceId: "ws-scale-consolidated",
      content: "seed",
      tags: ["seed"],
      importance: 0.5
    });
    const lease = createContextLease({
      id: "lease-scale-consolidated",
      issuer: { id: "lead", kind: "agent", name: "lead" },
      holder: { id: "worker", agentId: "worker", kind: "agent", name: "worker" },
      purpose: "scale consolidated writes",
      scope: "workspace",
      refs: [{ kind: "memory", id: seed.id }],
      permissions: ["read", "write_back"],
      createdAt: "2026-12-13T09:00:00.000Z",
      expiresAt: "2027-01-01T00:00:00.000Z"
    });

    const runBatch = async (start: number, count: number): Promise<number> => {
      const t0 = performance.now();
      for (let i = start; i < start + count; i += 1) {
        const res = await applyOmegaDurableTaskMemoryWriteStep({
          taskId: "task-scale-consolidated",
          epochId: "epoch-scale-consolidated",
          stepId: "step-" + i,
          journal,
          memory,
          rollbackStore,
          lease,
          actorAgentId: "worker",
          at: "2026-12-13T10:00:00.000Z",
          consolidation: {
            receiptStore,
            reviewerId: "lead",
            reviewEvidenceRefs: ["lease-review:lead-approved"]
          },
          record: {
            scope: "workspace",
            kind: "semantic",
            workspaceId: "ws-scale-consolidated",
            content: "fact " + i,
            tags: ["scale"],
            importance: 0.5
          }
        });
        expect(res.status).toBe("succeeded");
      }
      return (performance.now() - t0) / count;
    };

    const msFirst50 = await runBatch(0, 50);
    await runBatch(50, 1900);
    const msLast50 = await runBatch(1950, 50);

    // Per-write time stays flat (within 2x of first 50, with small floor for sub-ms fast runs).
    expect(msLast50).toBeLessThanOrEqual(Math.max(msFirst50 * 2, msFirst50 + 2.0));

    // Operation log grows strictly linearly (~1 put op per write, zero whole-store snapshot.create / snapshot.restore ops).
    const ops = await memory.listOperations({ limit: 10_000 });
    expect(ops.length).toBeLessThanOrEqual(2050);
    expect(ops.some((op) => op.kind === "snapshot.create" || op.kind === "snapshot.restore")).toBe(false);
    // Internal planning, apply and post-write readback use unlogged single-record reads (only the 1 lease-review list() per write is logged).
    const readLog = await memory.readAccessLog({ allTenants: true });
    expect(readLog.length).toBe(2000);
  }, 60_000);

  /** One durable write whose record names `seed`'s id, then its undo; returns the store's records as [id, content]. */
  async function writeOverSeedThenUndo(memory: MemoryConnector, seed: MemoryRecord) {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const rollbackStore = new InMemoryOmegaDurableTaskMemoryRollbackBundleStore();
    const lease = createContextLease({
      id: "lease-over",
      issuer: { id: "lead", kind: "agent", name: "lead" },
      holder: { id: "agent-a", agentId: "agent-a", kind: "agent", name: "agent-a" },
      purpose: "overwrite a fact",
      scope: "workspace",
      refs: [{ kind: "memory", id: seed.id }],
      permissions: ["read", "write_back"],
      createdAt: "2026-12-13T09:00:00.000Z",
      expiresAt: "2027-01-01T00:00:00.000Z"
    });
    const receipt = await applyOmegaDurableTaskMemoryWriteStep({
      taskId: "task-over",
      epochId: "epoch-over",
      stepId: "overwrite",
      journal,
      memory,
      rollbackStore,
      lease,
      actorAgentId: "agent-a",
      at: "2026-12-13T10:00:00.000Z",
      record: {
        id: seed.id,
        scope: "workspace",
        kind: "semantic",
        workspaceId: "ws-over",
        content: "the overwritten fact",
        tags: ["seed"],
        importance: 0.8
      } as unknown as OmegaDurableTaskMemoryRecordInput
    });
    expect(receipt.status).toBe("succeeded");
    const written = receipt.memoryRecord!;
    const comp = await compensateOmegaDurableTaskEpoch({
      taskId: "task-over",
      epochId: "epoch-over",
      journal,
      compensate: createOmegaDurableTaskMemoryWriteCompensator({ memory, rollbackStore, actorAgentId: "agent-a" })
    });
    expect(comp.compensated).toBe(1);
    return { written, after: (await memory.list()).map((record) => [record.id, record.content]) };
  }

  const seedFact = { scope: "workspace", kind: "semantic", workspaceId: "ws-over", content: "the original fact", tags: ["seed"], importance: 0.8 } as const;

  it("a store that gives the write a new id: the undo deletes only that record and does not copy the existing one", async () => {
    const memory = new InMemoryMemoryStore({ embedder: null, selector: null });
    const seed = await memory.put({ ...seedFact, tags: [...seedFact.tags] });
    const { written, after } = await writeOverSeedThenUndo(memory, seed);
    expect(written.id).not.toBe(seed.id);
    expect(after).toEqual([[seed.id, "the original fact"]]);
  });

  it("a store that writes over the existing id: the undo puts the replaced record back instead of deleting it", async () => {
    const inner = new InMemoryMemoryStore({ embedder: null, selector: null });
    // A connector whose put keeps a caller's id, replacing the record that holds it.
    const memory = new Proxy(inner, {
      get(target, prop) {
        if (prop === "put") {
          return async (record: MemoryRecord, opts?: { readonly actor?: unknown }) => {
            const id = (record as { readonly id?: unknown }).id;
            if (typeof id === "string" && (await target.get(id)) !== undefined) {
              return await target.update(id, { content: record.content, tags: [...record.tags], importance: record.importance }, opts as never);
            }
            return await target.put(record, opts as never);
          };
        }
        const value: unknown = Reflect.get(target, prop, target);
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      }
    }) as MemoryConnector;
    const seed = await inner.put({ ...seedFact, tags: [...seedFact.tags] });
    const { written, after } = await writeOverSeedThenUndo(memory, seed);
    expect(written.id).toBe(seed.id);
    expect(after).toEqual([[seed.id, "the original fact"]]);
  });

  it("keeps every step's rollback bundle, so an old step can still be compensated", async () => {
    const rollbackStore = new InMemoryOmegaDurableTaskMemoryRollbackBundleStore();
    for (let i = 0; i < 5000; i += 1) {
      await rollbackStore.save({ id: `memb_step_${i}` } as unknown as MemorySnapshotBundle);
    }
    expect(await rollbackStore.get("memb_step_0")).toBeDefined();
    expect(await rollbackStore.get("memb_step_4999")).toBeDefined();
  });
});
