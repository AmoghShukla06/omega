import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import {
  OMEGA_MEMORY_DELETION_PROTOCOL,
  summarizeMemoryDeletionReceipt,
  verifiablyDeleteMemory
} from "./memory-deletion.js";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileMemoryStore, InMemoryMemoryStore } from "./stores/memory.js";
import { createProvenanceStampingMemoryStore } from "./memory-provenance.js";

const sha256 = (t: string) => createHash("sha256").update(t).digest("hex");

describe("verifiablyDeleteMemory", () => {
  it("erases the record, hashes the content for proof, and verifies it is gone", async () => {
    const store = new InMemoryMemoryStore();
    const rec = await store.put({ scope: "user", ownerId: "user-fixture", content: "the user's home address is 12 Elm St", tags: ["pii"], importance: 0.9 });

    const receipt = await verifiablyDeleteMemory(store, rec.id, { reason: "GDPR erasure", requestedBy: "dpo", now: () => "2026-06-17T00:00:00.000Z" });

    expect(receipt.protocol).toBe(OMEGA_MEMORY_DELETION_PROTOCOL);
    expect(receipt.found).toBe(true);
    expect(receipt.deleted).toBe(true);
    expect(receipt.verified).toBe(true);
    expect(receipt.contentSha256, "an in-memory store has no data key to key a digest with, so the receipt carries none").toBeUndefined();
    expect(receipt.reason).toBe("GDPR erasure");
    expect(receipt.requestedBy).toBe("dpo");
    expect((await store.list()).some((r) => r.id === rec.id)).toBe(false);
  });

  it("redacts the deleted content from the operation audit (keeps a hash, not the content)", async () => {
    const store = new InMemoryMemoryStore();
    const rec = await store.put({ scope: "user", ownerId: "user-fixture", content: "SECRET-CONTENT-XYZ", tags: [], importance: 0.5 });
    await verifiablyDeleteMemory(store, rec.id);

    const ops = await store.listOperations({ kind: "record.delete" });
    const op = ops.find((o) => o.memoryId === rec.id);
    expect(op).toBeDefined();
    // Right-to-be-forgotten: the content must NOT survive in the audit; only its hash may.
    expect(JSON.stringify(op)).not.toContain("SECRET-CONTENT-XYZ");
    expect(op!.before).toBeUndefined();
    expect(op!.metadata?.redacted).toBe(true);
    expect(op!.metadata, "no data key: the erased record's digest is not kept").toEqual({ redacted: true });
  });

  it("scrubs content from the ORIGINAL put operation too (true erasure, not just the delete op)", async () => {
    const store = new InMemoryMemoryStore();
    const rec = await store.put({ scope: "user", ownerId: "user-fixture", content: "ERASE-ME-EVERYWHERE", tags: [], importance: 0.5 });
    const receipt = await verifiablyDeleteMemory(store, rec.id);
    expect(receipt.auditEntriesRedacted).toBeGreaterThanOrEqual(1); // the put's `after` was scrubbed
    expect(receipt.auditContentResidual).toBe(false);
    // The content must be gone from the ENTIRE operation log, not just the delete entry.
    const allOps = await store.listOperations();
    expect(JSON.stringify(allOps)).not.toContain("ERASE-ME-EVERYWHERE");
    const putOp = allOps.find((o) => o.kind === "record.put" && o.memoryId === rec.id);
    expect(putOp?.after).toBeUndefined();
    expect(putOp?.metadata, "no data key: the erased record's digest is not kept").toEqual({ redacted: true });
  });

  it("cascades links that reference the record so no dangling endpoint remains", async () => {
    const store = new InMemoryMemoryStore();
    const a = await store.put({ scope: "workspace", workspaceId: "ws-fixture", content: "fact A", tags: [], importance: 0.6 });
    const b = await store.put({ scope: "workspace", workspaceId: "ws-fixture", content: "fact B", tags: [], importance: 0.6 });
    const link = await store.createLink({ sourceId: a.id, targetId: b.id, kind: "contradicts" });

    const receipt = await verifiablyDeleteMemory(store, a.id);
    expect(receipt.cascadedLinkIds).toContain(link.id);
    expect(receipt.danglingLinkIds).toHaveLength(0);
    expect(receipt.verified).toBe(true);
    expect((await store.listLinks()).some((l) => l.sourceId === a.id || l.targetId === a.id)).toBe(false);
  });

  it("reports dangling links honestly when cascade is disabled", async () => {
    const store = new InMemoryMemoryStore();
    const a = await store.put({ scope: "workspace", workspaceId: "ws-fixture", content: "fact A", tags: [], importance: 0.6 });
    const b = await store.put({ scope: "workspace", workspaceId: "ws-fixture", content: "fact B", tags: [], importance: 0.6 });
    const link = await store.createLink({ sourceId: a.id, targetId: b.id, kind: "contradicts" });

    const receipt = await verifiablyDeleteMemory(store, a.id, { cascadeLinks: false });
    expect(receipt.cascadedLinkIds).toHaveLength(0);
    expect(receipt.danglingLinkIds).toContain(link.id);
    // The record is gone, but a dangling link remains → not fully verified.
    expect(receipt.verified).toBe(false);
  });

  it("captures the provenance of the erased record (who had written it)", async () => {
    const store = createProvenanceStampingMemoryStore(new InMemoryMemoryStore(), { source: "learning", writerAgentId: "agent_x" });
    const rec = await store.put({ scope: "user", ownerId: "user-fixture", content: "learned preference", tags: [], importance: 0.5 });
    const receipt = await verifiablyDeleteMemory(store, rec.id);
    expect(receipt.provenance?.source).toBe("learning");
    expect(receipt.provenance?.writerAgentId).toBeUndefined(); // an in-memory store has no data key: the receipt drops the id (v3.2 RCPT-1)
    expect(JSON.stringify(receipt).includes(createHash("sha256").update("agent_x", "utf8").digest("hex"))).toBe(false);
  });

  it("treats an absent record as already-erased (found:false, verified:true)", async () => {
    const store = new InMemoryMemoryStore();
    const receipt = await verifiablyDeleteMemory(store, "mem_does_not_exist");
    expect(receipt.found).toBe(false);
    expect(receipt.deleted).toBe(false);
    expect(receipt.verified).toBe(true);
    expect(summarizeMemoryDeletionReceipt(receipt)).toContain("not found");
  });
});

describe("verifiablyDeleteMemory — auditContentResidual tells the truth about the operation log (W-029)", () => {
  const PHONE = "Phone +351 912 345 678";

  async function withFileStore<T>(run: (store: FileMemoryStore, filePath: string) => Promise<T>): Promise<T> {
    const dir = await mkdtemp(join(tmpdir(), "omega-memory-deletion-"));
    try {
      const filePath = join(dir, "memory.json");
      return await run(new FileMemoryStore(filePath, { encryption: false, writeGate: { redactPii: false } }), filePath);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  it("reports a residual when redactAuditContent:false left the content in the operation log", async () => {
    await withFileStore(async (store, filePath) => {
      const rec = await store.put({ scope: "user", ownerId: "user-fixture", content: PHONE, tags: [], importance: 0.5 });
      const receipt = await verifiablyDeleteMemory(store, rec.id, { redactAuditContent: false });
      // The record is gone, but audit residue must prevent a complete-erasure certificate.
      expect(receipt.verified).toBe(false);
      expect(receipt.auditEntriesRedacted).toBe(0);
      // ...but the op log was not scrubbed, and the file on disk still holds the number.
      expect(await readFile(filePath, "utf8")).toContain("912 345 678");
      expect(receipt.auditContentResidual).toBe(true);
      expect(summarizeMemoryDeletionReceipt(receipt)).toContain("AUDIT RESIDUAL");
    });
  });

  it("reports no residual when redaction ran on a store that supports it", async () => {
    await withFileStore(async (store, filePath) => {
      const rec = await store.put({ scope: "user", ownerId: "user-fixture", content: PHONE, tags: [], importance: 0.5 });
      const receipt = await verifiablyDeleteMemory(store, rec.id);
      expect(receipt.verified).toBe(true);
      expect(receipt.auditEntriesRedacted).toBeGreaterThanOrEqual(1);
      expect(await readFile(filePath, "utf8")).not.toContain("912 345 678");
      expect(receipt.auditContentResidual).toBe(false);
    });
  });
});
