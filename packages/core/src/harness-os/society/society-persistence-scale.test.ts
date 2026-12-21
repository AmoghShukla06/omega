import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadDurableSociety, readSocietyLedger } from "../runtime/society-persistence.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("durable society snapshot scaling", () => {
  it("trims redundant snapshot ledger while preserving all finished assignments/commitments and crash recovery across 400 items", () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-society-scale-"));
    roots.push(root);
    const ledgerPath = path.join(root, "society.jsonl");
    const snapshotPath = path.join(root, "society.json");

    const society = loadDurableSociety({ societyId: "scale-soc", ledgerPath, snapshotPath });
    society.scaleUp(100);

    const runBlock = (start: number, count: number): number => {
      const t0 = performance.now();
      for (let i = start; i < start + count; i += 1) {
        const workId = `w-${i}`;
        const assignment = society.assign({ id: workId, kind: "task", description: `item ${i}` });
        society.acceptAssignment(assignment.workItem.id);
        society.startAssignment(assignment.workItem.id);
        society.completeAssignment(assignment.workItem.id);
      }
      return (performance.now() - t0) / (count * 4);
    };

    const msPerMove100 = runBlock(0, 100);
    const snapshotSize100 = statSync(snapshotPath).size;

    runBlock(100, 200);

    const msPerMove400 = runBlock(300, 100);
    const snapshotSize400 = statSync(snapshotPath).size;

    // Durable file snapshot keeps only live state (no terminal assignments or closed commitments) and <= 64 ledger entries.
    const rawSnapshot = JSON.parse(readFileSync(snapshotPath, "utf8")) as {
      assignments?: unknown[];
      commitments?: unknown[];
      ledger?: unknown[];
    };
    expect(rawSnapshot.ledger?.length ?? 0).toBeLessThanOrEqual(64);
    expect(rawSnapshot.assignments ?? []).toEqual([]);
    expect(rawSnapshot.commitments ?? []).toEqual([]);
    expect(snapshotSize400).toBeLessThanOrEqual(Math.max(Math.ceil(snapshotSize100 * 1.15), snapshotSize100 + 4096));
    // Per-move latency stays bounded.
    expect(msPerMove400).toBeLessThanOrEqual(Math.max(msPerMove100 * 5, msPerMove100 + 2.0));

    // Leave one open assignment and verify crash recovery restores live + completed state and full ledger.
    const open = society.assign({ id: "w-open", kind: "task", description: "still open" });
    society.acceptAssignment(open.workItem.id);

    const liveCommitments = society.listCommitments().map((c) => [c.receipt.id, c.status]);
    expect(liveCommitments.length).toBeGreaterThanOrEqual(400);

    const recovered = loadDurableSociety({ societyId: "scale-soc", ledgerPath, snapshotPath });
    expect(recovered.listMembers().length).toBe(100);
    expect(recovered.listCommitments().map((c) => [c.receipt.id, c.status])).toEqual(liveCommitments);
    const openAssignments = recovered.listAssignments({ status: "accepted" });
    expect(openAssignments.map((a) => a.workItem.id)).toEqual(["w-open"]);
    expect(recovered.listAssignments({ status: "completed" }).length).toBe(400);
    expect(recovered.getLedger().length).toBe(readSocietyLedger(ledgerPath).length);
  }, 60_000);

  it("preserves metadata and commitment receipts across upgrades and multiple restarts for legacy ledgers lacking payload.workItem/newCommitment", () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-society-upgrade-"));
    roots.push(root);
    const ledgerPath = path.join(root, "society.jsonl");
    const snapshotPath = path.join(root, "society.json");

    // Seed a realistic pre-PR ledger + full snapshot (including completed, handed-off via rebalance,
    // breached, force-dropped, and still-open work), then strip post-PR fields from the ledger lines.
    const preUpgrade = loadDurableSociety({ societyId: "upgrade-soc", ledgerPath, snapshotPath });
    for (const id of ["m1", "m2", "m-drop", "m-rebalance"]) {
      preUpgrade.spawn({ process: { id }, role: "worker", capacity: 4 });
      preUpgrade.admit(id);
    }

    // 1. Completed work with rich metadata
    preUpgrade.assign({ id: "w-done", kind: "task", description: "Done task", metadata: { team: "alpha", n: 1 } }, { memberId: "m1" });
    preUpgrade.acceptAssignment("w-done");
    preUpgrade.startAssignment("w-done");
    preUpgrade.completeAssignment("w-done");

    // 2. Handed-off work via graceful member removal (creates handoff event + successor assignment/commitment)
    preUpgrade.assign({ id: "w-handoff", kind: "task", description: "Handoff task", metadata: { team: "beta", step: 1 } }, { memberId: "m-rebalance" });
    preUpgrade.remove("m-rebalance", { force: false });
    preUpgrade.acceptAssignment("w-handoff");
    preUpgrade.startAssignment("w-handoff");
    preUpgrade.completeAssignment("w-handoff");

    // 3. Breached work
    preUpgrade.assign(
      { id: "w-breach", kind: "task", description: "Overdue task", metadata: { tier: "critical" } },
      { memberId: "m2", dueBy: "2020-01-01T00:00:00.000Z" }
    );
    preUpgrade.detectBreaches({ asOf: "2025-01-01T00:00:00.000Z" });

    // 4. Force-dropped work via member removal
    preUpgrade.assign({ id: "w-drop", kind: "task", description: "Dropped task", metadata: { reason: "keep-me" } }, { memberId: "m-drop" });
    preUpgrade.remove("m-drop", { force: true });

    // 5. Open assignment at upgrade time that will complete AFTER upgrade
    preUpgrade.assign({ id: "w-open-pre", kind: "task", description: "Open across upgrade", metadata: { kept: "across-complete" } }, { memberId: "m1" });

    // Rewrite snapshot with pre-PR full state and strip workItem/newCommitment/successorMetadata from ledger JSONL.
    const stripPrePrEvent = <T extends { payload?: Record<string, unknown> }>(ev: T): T => {
      if (!ev.payload) return ev;
      const { workItem: _w, newCommitment: _nc, successorMetadata: _sm, ...restPayload } = ev.payload;
      return { ...ev, payload: restPayload };
    };
    const rawPre = preUpgrade.snapshot();
    const fullPreSnapshot = {
      ...rawPre,
      assignments: rawPre.assignments.map((a) =>
        a.workItem.id === "w-handoff" && a.status === "completed"
          ? { ...a, workItem: { ...a.workItem, metadata: { ...(a.workItem.metadata ?? {}), successorStep: 2 } } }
          : a
      ),
      ledger: rawPre.ledger.map((ev) => stripPrePrEvent(ev as unknown as { payload?: Record<string, unknown> })),
    };
    writeFileSync(snapshotPath, JSON.stringify(fullPreSnapshot), "utf8");
    const strippedLedger = readSocietyLedger(ledgerPath).map((ev) =>
      stripPrePrEvent(ev as unknown as { payload?: Record<string, unknown> })
    );
    writeFileSync(ledgerPath, `${strippedLedger.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf8");

    // Boot 1 after upgrade + complete legacy open item + write a brand-new post-upgrade completed item
    const boot1 = loadDurableSociety({ societyId: "upgrade-soc", ledgerPath, snapshotPath });
    boot1.acceptAssignment("w-open-pre");
    boot1.startAssignment("w-open-pre");
    boot1.completeAssignment("w-open-pre");
    boot1.assign({ id: "w-post", kind: "task", description: "Post-upgrade task", metadata: { env: "new" } }, { memberId: "m2" });
    boot1.acceptAssignment("w-post");
    boot1.startAssignment("w-post");
    boot1.completeAssignment("w-post");

    // Boot 2 + extra write + Boot 3 to verify persistence across multiple reboots and writes
    const boot2 = loadDurableSociety({ societyId: "upgrade-soc", ledgerPath, snapshotPath });
    boot2.assign({ id: "w-post-2", kind: "task", description: "Second post-upgrade task", metadata: { seq: 2 } }, { memberId: "m1" });
    boot2.acceptAssignment("w-post-2");
    boot2.startAssignment("w-post-2");
    boot2.completeAssignment("w-post-2");
    // Write enough post-upgrade events (>64) so disk snapshot.ledger rolls past all legacy events.
    for (let i = 0; i < 20; i += 1) {
      const wid = `w-roll-${i}`;
      boot2.assign({ id: wid, kind: "task", description: `roll ${i}`, metadata: { idx: i } }, { memberId: "m2" });
      boot2.acceptAssignment(wid);
      boot2.startAssignment(wid);
      boot2.completeAssignment(wid);
    }

    // Inspect raw snapshot.json: legacy terminal items must remain in snapshot.json while post-upgrade terminal items are pruned
    const diskSnap = JSON.parse(readFileSync(snapshotPath, "utf8")) as { assignments: Array<{ workItem: { id: string } }> };
    const snapIds = new Set(diskSnap.assignments.map((a) => a.workItem.id));
    expect(snapIds.has("w-done")).toBe(true);
    expect(snapIds.has("w-handoff")).toBe(true);
    expect(snapIds.has("w-breach")).toBe(true);
    expect(snapIds.has("w-drop")).toBe(true);
    expect(snapIds.has("w-open-pre")).toBe(true);
    expect(snapIds.has("w-post")).toBe(false);
    expect(snapIds.has("w-post-2")).toBe(false);

    const boot3 = loadDurableSociety({ societyId: "upgrade-soc", ledgerPath, snapshotPath });
    const all = boot3.listAssignments();
    const byWork = new Map<string, (typeof all)[number][]>();
    for (const a of all) {
      const arr = byWork.get(a.workItem.id) ?? [];
      arr.push(a);
      byWork.set(a.workItem.id, arr);
    }

    expect(byWork.get("w-done")?.[0]?.workItem.metadata).toEqual({ team: "alpha", n: 1 });
    const handoffs = byWork.get("w-handoff") ?? [];
    expect(handoffs).toHaveLength(2);
    expect(handoffs.find((a) => a.status === "handed_off")?.workItem.metadata).toEqual({ team: "beta", step: 1 });
    expect(handoffs.find((a) => a.status === "completed")?.workItem.metadata).toEqual({ team: "beta", step: 1, successorStep: 2 });
    expect(byWork.get("w-drop")?.[0]?.workItem.metadata).toEqual({ reason: "keep-me" });
    expect(byWork.get("w-open-pre")?.[0]?.workItem.metadata).toEqual({ kept: "across-complete" });
    expect(byWork.get("w-post")?.[0]?.workItem.metadata).toEqual({ env: "new" });
    expect(byWork.get("w-post-2")?.[0]?.workItem.metadata).toEqual({ seq: 2 });

    const breached = boot3.listCommitments().filter((c) => c.receipt.workItem === "w-breach");
    expect(breached[0]?.status).toBe("breached");

    boot3.assign({ id: "w-post-3", kind: "task", description: "Post-boot3 task" }, { memberId: "m1" });
    boot3.acceptAssignment("w-post-3");
    boot3.startAssignment("w-post-3");
    boot3.completeAssignment("w-post-3");
    const boot4 = loadDurableSociety({ societyId: "upgrade-soc", ledgerPath, snapshotPath });
    expect(boot4.listAssignments().find((a) => a.workItem.id === "w-done")?.workItem.metadata).toEqual({ team: "alpha", n: 1 });
  });
});
