/**
 * v3 (fi-security F3 P3): the deletion receipt holds no free string of the erased record's provenance.
 *
 * The receipt is what an auditor archives. A provenance header is writer-supplied: a `source`, a `writtenAt`, a
 * `gateStatus`, a `writerAgentId`, a `sessionId` and a `reviewId` can each hold any text. The receipt keeps `source`
 * only as one of the write sources, `writtenAt` only as an ISO-8601 timestamp, `gateStatus` only as admitted or ungated,
 * and carries no id on a store without a data key (v3.2 RCPT-1: a keyed store carries a keyed pseudonym, see memory-erasure-v32-rcpt1.test.ts). Synthetic fixtures; canaries OME69HF_F3_*; no network.
 */
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

import { memoryDeletionReceiptToJson, verifiablyDeleteMemory } from "./memory-deletion.js";
import { InMemoryMemoryStore } from "./stores/memory.js";

const PLANTS = {
  source: "OME69HF_F3_SOURCE planted in the source",
  writtenAt: "OME69HF_F3_WRITTEN_AT planted in the time",
  gateStatus: "OME69HF_F3_GATE planted in the gate status",
  writerAgentId: "OME69HF_F3_WRITER planted in the writer id",
  sessionId: "OME69HF_F3_SESSION planted in the session id",
  reviewId: "OME69HF_F3_REVIEW planted in the review id",
  note: "OME69HF_F3_NOTE planted in the note",
};
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const sha256 = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex");

async function eraseWithProvenance(provenance: Record<string, string>) {
  const store = new InMemoryMemoryStore();
  const record = await store.put({
    scope: "workspace",
    workspaceId: "ws-f3",
    content: "Ana-f3 keeps a spare key under the third pot",
    importance: 0.5,
    tags: [],
    metadata: { provenance: { protocol: "omega-memory-provenance/v0", ...provenance } },
  });
  return verifiablyDeleteMemory(store, record.id, FAST);
}

describe("v3 F3: the deletion receipt's provenance is content-free", () => {
  it("holds no planted text in the JSON projection or in JSON.stringify of the receipt", async () => {
    const receipt = await eraseWithProvenance({ ...PLANTS });
    expect(receipt.found, "fixture: the record was found").toBe(true);
    const projected = JSON.stringify(memoryDeletionReceiptToJson(receipt));
    const direct = JSON.stringify(receipt);
    for (const [name, text] of Object.entries(PLANTS)) {
      expect(projected.includes(text), `the receipt JSON holds the planted ${name}`).toBe(false);
      expect(direct.includes(text), `JSON.stringify(receipt) holds the planted ${name}`).toBe(
        false,
      );
    }
  });

  it("drops a source, a writtenAt and a gateStatus that are outside their value sets", async () => {
    const receipt = await eraseWithProvenance({
      source: PLANTS.source,
      writtenAt: PLANTS.writtenAt,
      gateStatus: PLANTS.gateStatus,
    });
    const provenance =
      (memoryDeletionReceiptToJson(receipt) as { provenance?: Record<string, unknown> })
        .provenance ?? {};
    expect(provenance.protocol).toBe("omega-memory-provenance/v0");
    expect(provenance).not.toHaveProperty("source");
    expect(provenance).not.toHaveProperty("writtenAt");
    expect(provenance).not.toHaveProperty("gateStatus");
  });

  it("drops a writtenAt that only looks like a timestamp at its start or that Date.parse cannot read", async () => {
    for (const writtenAt of [
      "2026-01-01T00:00:00Z and a planted tail",
      "2026-13-45T99:99:99Z",
      "2026-01-01",
      "Jan 1 2026",
    ]) {
      const receipt = await eraseWithProvenance({ source: "user", writtenAt });
      const provenance =
        (memoryDeletionReceiptToJson(receipt) as { provenance?: Record<string, unknown> })
          .provenance ?? {};
      expect(
        provenance,
        `writtenAt ${JSON.stringify(writtenAt)} reached the receipt`,
      ).not.toHaveProperty("writtenAt");
      expect(JSON.stringify(receipt).includes(writtenAt)).toBe(false);
    }
  });

  it("keeps a legitimate source, writtenAt and gateStatus, and drops each id on a store without a data key", async () => {
    const ids = {
      writerAgentId: "agent-f3-writer",
      sessionId: "session-f3-run",
      reviewId: "review-f3-gate",
    };
    const receipt = await eraseWithProvenance({
      source: "learning",
      writtenAt: "2026-02-03T04:05:06.789Z",
      gateStatus: "admitted",
      ...ids,
      note: PLANTS.note,
    });
    for (const view of [
      memoryDeletionReceiptToJson(receipt).provenance,
      receipt.provenance,
    ] as Array<Record<string, unknown>>) {
      expect(view.protocol).toBe("omega-memory-provenance/v0");
      expect(view.source).toBe("learning");
      expect(view.writtenAt).toBe("2026-02-03T04:05:06.789Z");
      expect(view.gateStatus).toBe("admitted");
      for (const [name, id] of Object.entries(ids)) {
        expect(
          Object.hasOwn(view, name),
          `${name} is on the receipt of a store without a data key`,
        ).toBe(false);
        expect(
          JSON.stringify(view).includes(sha256(id)),
          `the SHA-256 digest of ${name} is on the receipt`,
        ).toBe(false);
      }
      expect(view).not.toHaveProperty("note");
    }
    const bytes = JSON.stringify(memoryDeletionReceiptToJson(receipt)) + JSON.stringify(receipt);
    for (const id of Object.values(ids))
      expect(bytes.includes(id), "an id reached the receipt in clear").toBe(false);
  });

  it("accepts every write source and an ungated status", async () => {
    for (const source of [
      "runtime",
      "learning",
      "tool",
      "conversation",
      "user",
      "unified-mind",
      "import",
      "society",
      "unknown",
    ]) {
      const receipt = await eraseWithProvenance({
        source,
        writtenAt: "2026-02-03T04:05:06Z",
        gateStatus: "ungated",
      });
      const provenance = memoryDeletionReceiptToJson(receipt).provenance as Record<string, unknown>;
      expect(provenance.source).toBe(source);
      expect(provenance.gateStatus).toBe("ungated");
    }
  });

  it("keeps a receipt without provenance free of a provenance key", async () => {
    const store = new InMemoryMemoryStore();
    const record = await store.put({
      scope: "workspace",
      workspaceId: "ws-f3",
      content: "plain note f3",
      importance: 0.5,
      tags: [],
    });
    const receipt = await verifiablyDeleteMemory(store, record.id, FAST);
    expect(memoryDeletionReceiptToJson(receipt)).not.toHaveProperty("provenance");
  });
});
