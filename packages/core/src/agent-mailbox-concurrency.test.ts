import { appendFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  FileAgentMailboxStore,
  InMemoryAgentMailboxStore,
  createAgentEndpoint,
  createAgentMailboxSession,
  isAgentMailboxGuardError,
  type AgentMailboxStore,
} from "./index.js";

/**
 * The mailbox as a bus with many workers: claims are exclusive, sequences never repeat, expiry and
 * availability windows are honoured, and the same holds for both stores. Written against the
 * AgentMailboxStore interface, so each case runs on the in-memory and the file store.
 */
const lead = createAgentEndpoint({
  id: "agent:lead",
  kind: "agent",
  agentId: "lead",
  name: "Lead",
});
const workers = Array.from({ length: 6 }, (_, i) =>
  createAgentEndpoint({
    id: `agent:w${i}`,
    kind: "subagent",
    agentId: `w${i}`,
    name: `Worker ${i}`,
  }),
);
const T0 = "2026-06-01T10:00:00.000Z";
const at = (seconds: number): string => new Date(Date.parse(T0) + seconds * 1000).toISOString();

async function open(store: AgentMailboxStore, id = "s1") {
  return store.saveSession(
    createAgentMailboxSession({
      id,
      objective: "Fan out work.",
      createdAt: T0,
      participants: [
        { endpoint: lead, role: "main" },
        ...workers.map((endpoint) => ({ endpoint, role: "worker" as const })),
      ],
    }),
  );
}
function send(
  store: AgentMailboxStore,
  n: number,
  extra: Record<string, unknown> = {},
  sessionId = "s1",
) {
  return store.appendDelivery({
    id: `d${n}`,
    sessionId,
    createdAt: at(n),
    message: {
      id: `m${n}`,
      conversationId: "c",
      from: lead,
      to: workers[0]!,
      intent: "delegation",
      content: `job ${n}`,
      timestamp: at(n),
    },
    ...extra,
  });
}

const dirs: string[] = [];
const factories: Array<[string, () => Promise<AgentMailboxStore>]> = [
  ["in-memory store", async () => new InMemoryAgentMailboxStore()],
  [
    "file store",
    async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "omega-mailbox-"));
      dirs.push(dir);
      return new FileAgentMailboxStore(path.join(dir, "mailbox.json"));
    },
  ],
];

describe.each(factories)("agent mailbox under concurrency (%s)", (_name, make) => {
  it("hands each of 12 queued deliveries to exactly one of 6 racing workers", async () => {
    const store = await make();
    await open(store);
    for (let n = 1; n <= 12; n++) await send(store, n);
    const claimed: Array<{ worker: string; id: string }> = [];
    await Promise.all(
      workers.map(async (worker) => {
        for (let turn = 0; turn < 20; turn++) {
          // bounded: a lease regression must fail, not spin
          const got = await store.claimNextDelivery({ sessionId: "s1" }, worker, {
            now: at(100),
            leaseMs: 60_000,
          });
          if (got === undefined) return;
          claimed.push({ worker: worker.id, id: got.id });
        }
      }),
    );
    expect(claimed).toHaveLength(12);
    expect(claimed.map((c) => c.id).sort()).toEqual(
      Array.from({ length: 12 }, (_, i) => `d${i + 1}`).sort(),
    );
    for (const d of await store.listDeliveries({ sessionId: "s1" })) {
      expect(d.status).toBe("claimed");
      expect(d.attempts).toBe(1);
      expect(d.claimedBy?.id).toBe(claimed.find((c) => c.id === d.id)!.worker);
    }
  }, 60_000); // file-backed stores race on disk: slow under coverage or a loaded host

  it("gives concurrent appends distinct, gap-free sequence numbers", async () => {
    const store = await make();
    await open(store);
    await Promise.all(Array.from({ length: 10 }, (_, i) => send(store, i + 1)));
    const seqs = (await store.listDeliveries({ sessionId: "s1" }))
      .map((d) => d.sequence)
      .sort((a, b) => a - b);
    expect(seqs).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it("does not claim a delivery before availableAt, after expiresAt, or while the lease is live", async () => {
    const store = await make();
    await open(store);
    await send(store, 1, { availableAt: at(500) });
    await send(store, 2, { expiresAt: at(50) });
    expect(
      await store.claimNextDelivery({ sessionId: "s1" }, workers[0]!, { now: at(100) }),
    ).toBeUndefined();
    expect(
      (await store.claimNextDelivery({ sessionId: "s1" }, workers[0]!, { now: at(600) }))?.id,
    ).toBe("d1");
    // lease (default 300 s) still live at +100 s: nobody else may take it
    expect(
      await store.claimNextDelivery({ sessionId: "s1" }, workers[1]!, { now: at(700) }),
    ).toBeUndefined();
  });

  it("re-delivers after the lease ends, counting attempts, and then only the new holder may acknowledge", async () => {
    const store = await make();
    await open(store);
    await send(store, 1);
    await store.claimNextDelivery({ sessionId: "s1" }, workers[0]!, {
      now: at(10),
      leaseMs: 5_000,
    });
    const second = await store.claimNextDelivery({ sessionId: "s1" }, workers[1]!, {
      now: at(20),
      leaseMs: 5_000,
    });
    expect(second).toMatchObject({ attempts: 2, claimedBy: { id: workers[1]!.id } });
    const stale = store.acknowledgeDelivery("d1", {
      by: workers[0]!,
      status: "handled",
      at: at(21),
      summary: "late",
    });
    await expect(stale).rejects.toSatisfy(isAgentMailboxGuardError);
    expect((await store.getDelivery("d1"))?.status).toBe("claimed");
    const ok = await store.acknowledgeDelivery("d1", {
      by: workers[1]!,
      status: "handled",
      at: at(22),
      summary: "done",
    });
    expect(ok.status).toBe("acknowledged");
    // acknowledged work is never claimable again
    expect(
      await store.claimNextDelivery({ sessionId: "s1" }, workers[2]!, { now: at(9999) }),
    ).toBeUndefined();
  });

  it("refuses deliveries to an unknown or closed session, and a closed one stays refused", async () => {
    const store = await make();
    await expect(send(store, 1, {}, "nope")).rejects.toThrow(/not found/);
    await open(store);
    await store.closeSession("s1");
    await expect(send(store, 2)).rejects.toSatisfy(isAgentMailboxGuardError);
    await expect(
      store.acknowledgeDelivery("missing", {
        by: lead,
        status: "handled",
        at: at(1),
        summary: "x",
      }),
    ).rejects.toThrow(/not found/);
  });

  it("keeps two sessions apart: a claim filtered on one never takes the other's work", async () => {
    const store = await make();
    await open(store, "s1");
    await open(store, "s2");
    await send(store, 1, {}, "s2");
    expect(
      await store.claimNextDelivery({ sessionId: "s1" }, workers[0]!, { now: at(5) }),
    ).toBeUndefined();
    expect(
      (await store.claimNextDelivery({ sessionId: "s2" }, workers[0]!, { now: at(5) }))?.id,
    ).toBe("d1");
  });

  it("a retry of an append must repeat the sequence and createdAt: the same id alone is an identity conflict", async () => {
    const store = await make();
    await open(store);
    await send(store, 1);
    // documented contract (agent-mailbox-options.md): a pinned id does not replace the other identity fields
    await expect(send(store, 1)).rejects.toThrow(/identity conflict/);
    expect(await store.listDeliveries({ sessionId: "s1" })).toHaveLength(1);
  });

  it("the same id with different content is refused and leaves the stored delivery untouched", async () => {
    const store = await make();
    await open(store);
    const first = await send(store, 1);
    await expect(
      store.appendDelivery({
        id: "d1",
        sessionId: "s1",
        createdAt: first.createdAt,
        sequence: first.sequence,
        message: { ...first.message, content: "tampered" },
      }),
    ).rejects.toThrow(/identity conflict/);
    expect((await store.getDelivery("d1"))?.message.content).toBe("job 1");
  });

  it("a re-append of the identical delivery after a claim returns the claimed record, not a reset one", async () => {
    const store = await make();
    await open(store);
    const first = await send(store, 1);
    await store.claimNextDelivery({ sessionId: "s1" }, workers[0]!, {
      now: at(5),
      leaseMs: 60_000,
    });
    const again = await store.appendDelivery({
      id: "d1",
      sessionId: "s1",
      createdAt: first.createdAt,
      sequence: first.sequence,
      message: first.message,
    });
    expect(again).toMatchObject({ status: "claimed", attempts: 1 });
    expect(await store.listDeliveries({ sessionId: "s1" })).toHaveLength(1);
    expect(await store.getDelivery("d1")).toMatchObject({
      status: "claimed",
      attempts: 1,
      claimedBy: { id: workers[0]!.id },
    });
  });

  it("an append with no id is never deduplicated: two identical sends make two rows", async () => {
    const store = await make();
    await open(store);
    const m = {
      id: "m",
      conversationId: "c",
      from: lead,
      to: workers[0]!,
      intent: "delegation" as const,
      content: "same",
      timestamp: at(1),
    };
    await store.appendDelivery({ sessionId: "s1", createdAt: at(1), message: m });
    await store.appendDelivery({ sessionId: "s1", createdAt: at(1), message: m });
    expect(await store.listDeliveries({ sessionId: "s1" })).toHaveLength(2);
  });

  it("a lease ends exactly at leaseMs: one second before it nobody else may claim, at it another worker may", async () => {
    const store = await make();
    await open(store);
    await send(store, 1);
    await store.claimNextDelivery({ sessionId: "s1" }, workers[0]!, {
      now: at(10),
      leaseMs: 5_000,
    });
    expect(
      await store.claimNextDelivery({ sessionId: "s1" }, workers[1]!, { now: at(14) }),
    ).toBeUndefined();
    expect(
      (
        await store.claimNextDelivery({ sessionId: "s1" }, workers[1]!, {
          now: at(15),
          leaseMs: 5_000,
        })
      )?.id,
    ).toBe("d1");
  });
});

describe("agent mailbox file persistence", () => {
  it("a claim made by one store instance is seen, and respected, by another on the same file", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-mailbox-"));
    dirs.push(dir);
    const file = path.join(dir, "m.json");
    const a = new FileAgentMailboxStore(file);
    const b = new FileAgentMailboxStore(file);
    await open(a);
    await send(a, 1);
    expect(
      (await a.claimNextDelivery({ sessionId: "s1" }, workers[0]!, { now: at(5), leaseMs: 60_000 }))
        ?.id,
    ).toBe("d1");
    expect(
      await b.claimNextDelivery({ sessionId: "s1" }, workers[1]!, { now: at(6) }),
    ).toBeUndefined();
    expect((await b.getDelivery("d1"))?.claimedBy?.id).toBe(workers[0]!.id);
  });

  it("handles 50 concurrent agents sending, claiming, and acknowledging 2,000 deliveries via WAL with zero drops or re-deliveries", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-mailbox-50-"));
    dirs.push(dir);
    const file = path.join(dir, "mailbox.json");
    const agents = Array.from({ length: 50 }, (_, i) =>
      createAgentEndpoint({
        id: `agent:swarm-${i}`,
        kind: "subagent",
        agentId: `swarm-${i}`,
        name: `Swarm ${i}`,
      }),
    );
    const setupStore = new FileAgentMailboxStore(file);
    await setupStore.saveSession(
      createAgentMailboxSession({
        id: "s-50",
        objective: "50-agent fan-out stress",
        createdAt: T0,
        participants: [
          { endpoint: lead, role: "main" },
          ...agents.map((endpoint) => ({ endpoint, role: "worker" as const })),
        ],
      }),
    );

    await Promise.all(
      agents.map(async (sender, aIdx) => {
        const handle = new FileAgentMailboxStore(file);
        for (let k = 0; k < 40; k++) {
          const idx = aIdx * 40 + k + 1;
          await handle.appendDelivery({
            id: `msg-${idx}`,
            sessionId: "s-50",
            createdAt: at(idx),
            message: {
              id: `body-${idx}`,
              conversationId: "c-50",
              from: lead,
              to: sender,
              intent: "delegation",
              content: `work-${idx}`,
              timestamp: at(idx),
            },
          });
        }
      }),
    );

    const walStats = await stat(`${file}.wal.jsonl`);
    expect(walStats.size).toBeGreaterThan(0);

    const handledIds: string[] = [];
    await Promise.all(
      agents.map(async (worker) => {
        const handle = new FileAgentMailboxStore(file);
        for (;;) {
          const claimed = await handle.claimNextDelivery({ sessionId: "s-50" }, worker, {
            now: at(5000),
            leaseMs: 600_000,
          });
          if (claimed === undefined) return;
          await handle.acknowledgeDelivery(claimed.id, {
            by: worker,
            status: "handled",
            at: at(5001),
            summary: `done by ${worker.id}`,
          });
          handledIds.push(claimed.id);
        }
      }),
    );

    expect(handledIds).toHaveLength(2000);
    expect(new Set(handledIds).size).toBe(2000);

    const verifier = new FileAgentMailboxStore(file);
    const stored = await verifier.listDeliveries({ sessionId: "s-50" });
    expect(stored).toHaveLength(2000);
    expect(stored.map((d) => d.sequence)).toEqual(Array.from({ length: 2000 }, (_, i) => i + 1));
    expect(stored.every((d) => d.status === "acknowledged" && d.attempts === 1)).toBe(true);
    const snap = await verifier.snapshot("s-50");
    expect(snap.summary.deliveryCount).toBe(2000);
    expect(snap.summary.acknowledgedCount).toBe(2000);
    expect(snap.summary.pendingCount).toBe(0);
    expect(snap.summary.claimedCount).toBe(0);
  }, 120_000);

  it("compacts WAL past threshold and recovers cleanly from torn tails and already-compacted epoch lines", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-mailbox-wal-"));
    dirs.push(dir);
    const file = path.join(dir, "compact.json");
    const store = new FileAgentMailboxStore(file);
    await open(store, "s-compact");

    // 520 deliveries claimed + acked (~1,528 WAL mutations > max(1000, 520*2) = 1,040) triggers WAL compaction.
    for (let i = 1; i <= 520; i++) {
      await send(store, i, {}, "s-compact");
    }
    for (let i = 1; i <= 520; i++) {
      const claimed = await store.claimNextDelivery({ sessionId: "s-compact" }, workers[0]!, {
        now: at(1000 + i),
        leaseMs: 600_000,
      });
      expect(claimed).toBeDefined();
      await store.acknowledgeDelivery(claimed!.id, {
        by: workers[0]!,
        status: "handled",
        at: at(1000 + i),
        summary: "ok",
      });
    }
    const baseJson = JSON.parse(await readFile(file, "utf8")) as {
      walEpoch?: string;
      archivedDeliveryCount?: number;
      deliveries?: unknown[];
    };
    expect(typeof baseJson.walEpoch).toBe("string");
    expect((baseJson.archivedDeliveryCount ?? 0)).toBeGreaterThan(0);
    expect((baseJson.deliveries ?? []).length).toBeLessThan(520);
    const archiveStat = await stat(`${file}.archive.jsonl`);
    expect(archiveStat.size).toBeGreaterThan(0);
    expect(await store.listDeliveries({ sessionId: "s-compact" })).toHaveLength(520);
    expect(await store.listDeliveries({ sessionId: "s-compact", status: "queued" })).toHaveLength(0);

    // Append a torn incomplete line to simulate an interrupted WAL write, then ensure recovery + self-healing compaction.
    await send(store, 521, {}, "s-compact");
    const walPath = `${file}.wal.jsonl`;
    await appendFile(walPath, `{"kind":"mutation","epoch":"torn-tail"`, "utf8");

    const reader = new FileAgentMailboxStore(file);
    expect(await reader.listDeliveries({ sessionId: "s-compact" })).toHaveLength(521);

    await reader.appendDelivery({
      id: "d522",
      sessionId: "s-compact",
      createdAt: at(522),
      message: {
        id: "m522",
        conversationId: "c",
        from: lead,
        to: workers[0]!,
        intent: "delegation",
        content: "job 522",
        timestamp: at(522),
      },
    });
    expect(
      await stat(walPath).then(
        () => true,
        () => false,
      ),
    ).toBe(false);
    expect(
      await new FileAgentMailboxStore(file).listDeliveries({ sessionId: "s-compact" }),
    ).toHaveLength(522);

    const quarantineText = await readFile(`${file}.wal.quarantine.jsonl`, "utf8");
    expect(quarantineText).toContain("torn_tail");
    expect(quarantineText).toContain("torn-tail");

    // Simulate crash after compacted base write when WAL still carries lines matching baseWalEpoch.
    const compactedRaw = JSON.parse(await readFile(file, "utf8")) as {
      walEpoch?: string;
      sessions: unknown[];
      deliveries: unknown[];
    };
    const staleEpoch = compactedRaw.walEpoch ?? "ep-test";
    const sampleDelivery = compactedRaw.deliveries[0] ?? (await new FileAgentMailboxStore(file).listDeliveries({ sessionId: "s-compact" }))[0];
    await writeFile(
      walPath,
      `${JSON.stringify({ kind: "mutation", epoch: staleEpoch, sessions: compactedRaw.sessions, deliveries: [sampleDelivery] })}\n`,
      "utf8",
    );
    const postCrash = new FileAgentMailboxStore(file);
    expect(await postCrash.listDeliveries({ sessionId: "s-compact" })).toHaveLength(522);
    await postCrash.appendDelivery({
      id: "d523",
      sessionId: "s-compact",
      createdAt: at(523),
      message: {
        id: "m523",
        conversationId: "c",
        from: lead,
        to: workers[0]!,
        intent: "delegation",
        content: "job 523",
        timestamp: at(523),
      },
    });
    expect(
      await new FileAgentMailboxStore(file).listDeliveries({ sessionId: "s-compact" }),
    ).toHaveLength(523);
  }, 60_000);

  it("quarantines corrupt complete WAL lines during compaction without dropping valid records", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-mailbox-corrupt-wal-"));
    dirs.push(dir);
    const file = path.join(dir, "corrupt.json");
    const store = new FileAgentMailboxStore(file);
    await open(store, "s-corrupt");
    for (let i = 1; i <= 35; i++) {
      await send(store, i, {}, "s-corrupt");
    }
    const walPath = `${file}.wal.jsonl`;
    await appendFile(walPath, "{corrupt-wal-line-without-valid-json\n", "utf8");

    // Pre-compaction read preserves all 35 valid deliveries despite corrupt WAL line.
    const reader = new FileAgentMailboxStore(file);
    expect(await reader.listDeliveries({ sessionId: "s-corrupt" })).toHaveLength(35);

    // Next write triggers self-healing compaction: WAL is removed and corrupt line is quarantined.
    await reader.appendDelivery({
      id: "d36",
      sessionId: "s-corrupt",
      createdAt: at(36),
      message: {
        id: "m36",
        conversationId: "c",
        from: lead,
        to: workers[0]!,
        intent: "delegation",
        content: "job 36",
        timestamp: at(36),
      },
    });
    expect(await stat(walPath).then(() => true, () => false)).toBe(false);
    const quarantine = await readFile(`${file}.wal.quarantine.jsonl`, "utf8");
    expect(quarantine).toContain("corrupt_record");
    expect(quarantine).toContain("{corrupt-wal-line-without-valid-json");

    // Subsequent writes remain healthy and all valid deliveries persist across cold reload.
    await send(reader, 37, {}, "s-corrupt");
    const verified = await new FileAgentMailboxStore(file).listDeliveries({ sessionId: "s-corrupt" });
    expect(verified).toHaveLength(37);
    expect(verified.map((d) => d.id)).toContain("d36");
    expect(verified.map((d) => d.id)).toContain("d37");
  });

  it("prunes acknowledged deliveries to archive while keeping monotonic sequences, duplicate checks, and snapshot parity", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-mailbox-archive-seq-"));
    dirs.push(dir);
    const file = path.join(dir, "archive-seq.json");
    const store = new FileAgentMailboxStore(file);
    await open(store, "s-arch");

    let firstDelivery = await send(store, 1, {}, "s-arch");
    for (let i = 2; i <= 270; i++) {
      await send(store, i, {}, "s-arch");
    }
    for (let i = 1; i <= 270; i++) {
      const claimed = await store.claimNextDelivery({ sessionId: "s-arch" }, workers[0]!, {
        now: at(1000 + i),
        leaseMs: 600_000,
      });
      expect(claimed).toBeDefined();
      await store.acknowledgeDelivery(claimed!.id, {
        by: workers[0]!,
        status: "handled",
        at: at(1000 + i),
        summary: "ok",
      });
    }

    const baseJson = JSON.parse(await readFile(file, "utf8")) as {
      archivedDeliveryCount?: number;
      deliveries?: unknown[];
      sessionMaxSeq?: Record<string, number>;
    };
    expect((baseJson.archivedDeliveryCount ?? 0)).toBeGreaterThan(0);
    expect((baseJson.deliveries ?? []).length).toBeLessThan(270);
    expect(baseJson.sessionMaxSeq?.["s-arch"]).toBe(270);

    const cold = new FileAgentMailboxStore(file);
    const next = await cold.appendDelivery({
      id: "d271",
      sessionId: "s-arch",
      createdAt: at(271),
      message: {
        id: "m271",
        conversationId: "c",
        from: lead,
        to: workers[0]!,
        intent: "delegation",
        content: "job 271",
        timestamp: at(271),
      },
    });
    expect(next.sequence).toBe(271);

    // Lookups and idempotent duplicate append still resolve archived deliveries cleanly.
    const fetchedFirst = await cold.getDelivery(firstDelivery.id);
    expect(fetchedFirst).toMatchObject({ id: firstDelivery.id, status: "acknowledged", attempts: 1 });
    const dedup = await cold.appendDelivery({
      id: firstDelivery.id,
      sessionId: "s-arch",
      sequence: firstDelivery.sequence,
      createdAt: firstDelivery.createdAt,
      message: firstDelivery.message,
    });
    expect(dedup).toMatchObject({ id: firstDelivery.id, status: "acknowledged", attempts: 1 });
    await expect(
      cold.appendDelivery({
        id: firstDelivery.id,
        sessionId: "s-arch",
        sequence: firstDelivery.sequence,
        createdAt: firstDelivery.createdAt,
        message: { ...firstDelivery.message, content: "tampered-archived" },
      }),
    ).rejects.toThrow(/identity conflict/);

    const snap = await cold.snapshot("s-arch");
    expect(snap.summary.deliveryCount).toBe(271);
    expect(snap.summary.acknowledgedCount).toBe(270);
    expect(snap.summary.pendingCount).toBe(1);
  }, 60_000);

  it("retries acknowledgeDelivery with bounded jitter on transient lock timeout, replaces repeated holder acks like InMemoryAgentMailboxStore, and rethrows when budget exhausted", async () => {
    const prevTimeout = process.env.OMEGA_FILE_STORE_LOCK_TIMEOUT_MS;
    process.env.OMEGA_FILE_STORE_LOCK_TIMEOUT_MS = "120";
    try {
      const dir = await mkdtemp(path.join(tmpdir(), "omega-mailbox-ack-retry-"));
      dirs.push(dir);
      const file = path.join(dir, "retry.json");
      const lockPath = `${path.resolve(file)}.lock`;
      const store = new FileAgentMailboxStore(file);
      await open(store, "s-retry");
      const sent = await send(store, 1, {}, "s-retry");
      await store.claimNextDelivery({ sessionId: "s-retry" }, workers[0]!, {
        now: at(10),
        leaseMs: 60_000,
      });

      // Hold the directory lock with a live pid for ~180ms so attempt 0 times out (~120ms) and retry succeeds.
      await mkdir(lockPath);
      await writeFile(
        path.join(lockPath, "owner.json"),
        JSON.stringify({ pid: process.pid, token: "ext-1", createdAt: new Date().toISOString(), storePath: path.resolve(file) }),
        "utf8",
      );
      setTimeout(() => {
        void rm(lockPath, { recursive: true, force: true });
      }, 180);

      const acked = await new FileAgentMailboxStore(file).acknowledgeDelivery(sent.id, {
        by: workers[0]!,
        status: "handled",
        at: at(11),
        summary: "summary v1",
        evidenceRefs: ["ref-1"],
      });
      expect(acked.status).toBe("acknowledged");
      expect(acked.acknowledgement?.summary).toBe("summary v1");
      expect(acked.evidenceRefs).toEqual(["ref-1"]);

      // A second acknowledgement from the same holder with the same status updates summary/at and appends refs.
      const secondFile = await new FileAgentMailboxStore(file).acknowledgeDelivery(sent.id, {
        by: workers[0]!,
        status: "handled",
        at: at(12),
        summary: "summary v2",
        evidenceRefs: ["ref-2"],
      });
      expect(secondFile.id).toBe(acked.id);
      expect(secondFile.status).toBe("acknowledged");
      expect(secondFile.acknowledgement?.at).toBe(at(12));
      expect(secondFile.updatedAt).toBe(at(12));
      expect(secondFile.acknowledgement?.summary).toBe("summary v2");
      expect(secondFile.evidenceRefs).toEqual(["ref-1", "ref-2"]);

      // Parity check: InMemoryAgentMailboxStore produces the same summary, timestamp, and accumulated refs.
      const memory = new InMemoryAgentMailboxStore();
      await open(memory, "s-retry");
      const memSent = await send(memory, 1, {}, "s-retry");
      await memory.claimNextDelivery({ sessionId: "s-retry" }, workers[0]!, {
        now: at(10),
        leaseMs: 60_000,
      });
      await memory.acknowledgeDelivery(memSent.id, {
        by: workers[0]!,
        status: "handled",
        at: at(11),
        summary: "summary v1",
        evidenceRefs: ["ref-1"],
      });
      const secondMem = await memory.acknowledgeDelivery(memSent.id, {
        by: workers[0]!,
        status: "handled",
        at: at(12),
        summary: "summary v2",
        evidenceRefs: ["ref-2"],
      });
      expect(secondMem.status).toBe("acknowledged");
      expect(secondMem.acknowledgement?.at).toBe(at(12));
      expect(secondMem.updatedAt).toBe(at(12));
      expect(secondMem.acknowledgement?.summary).toBe("summary v2");
      expect(secondMem.evidenceRefs).toEqual(["ref-1", "ref-2"]);

      // Permanently held lock exhausts retries and preserves the original lock timeout error semantics.
      const sent2 = await send(store, 2, {}, "s-retry");
      await store.claimNextDelivery({ sessionId: "s-retry" }, workers[0]!, {
        now: at(13),
        leaseMs: 60_000,
      });
      await mkdir(lockPath);
      await writeFile(
        path.join(lockPath, "owner.json"),
        JSON.stringify({ pid: process.pid, token: "ext-2", createdAt: new Date().toISOString(), storePath: path.resolve(file) }),
        "utf8",
      );
      await expect(
        new FileAgentMailboxStore(file).acknowledgeDelivery(sent2.id, {
          by: workers[0]!,
          status: "handled",
          at: at(14),
          summary: "exhausted",
        }),
      ).rejects.toThrow(/Timed out acquiring agent mailbox store lock/);
      await rm(lockPath, { recursive: true, force: true });
    } finally {
      if (prevTimeout === undefined) delete process.env.OMEGA_FILE_STORE_LOCK_TIMEOUT_MS;
      else process.env.OMEGA_FILE_STORE_LOCK_TIMEOUT_MS = prevTimeout;
    }
  }, 30_000);
});

import { afterAll } from "vitest";
afterAll(async () => {
  await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true })));
});
