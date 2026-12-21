import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  createTenantScopedMemoryStore,
  memoryDeletionReceiptToJson,
  verifiablyDeleteMemory,
  type MemoryDeletionReceipt,
  type MemoryStore,
} from "@omega/memory";
import { SqliteMemoryStore } from "./index.js";

// v3.2 (RED agent, item RCPT-1; fi-security ruling C) on SqliteMemoryStore, an UNKEYED store: the three provenance ids of the erased record
// (writerAgentId, sessionId, reviewId) are DROPPED from the receipt provenance (absent, not a digest); source, writtenAt and gateStatus stay.
// The keyed cases are in packages/memory/src/memory-erasure-v32-rcpt1.test.ts. At the start head the receipt carries the plain SHA-256 of each id.
// Evidence class: deterministic fixtures through the public entry point verifiablyDeleteMemory (no model, no network).
// The existing expectation that changes with this rule: none in core (the existing receipt-provenance tests are in memory and cli).

const NAMES = ["writerAgentId", "sessionId", "reviewId"] as const;
const IDS = {
  writerAgentId: "agent-v32-rcpt1-writer",
  sessionId: "dob:1987-06-23",
  reviewId: "review-v32-rcpt1-gate",
};
const sha256 = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex");
const T = { timeout: 60_000 };
const dirs: string[] = [];
const stores: SqliteMemoryStore[] = [];
afterAll(async () => {
  for (const store of stores) {
    try {
      store.close();
    } catch {
      /* closed */
    }
  }
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function open(): Promise<SqliteMemoryStore> {
  const dir = await mkdtemp(join(tmpdir(), "omega-ome69v32-rcpt1-sqlite-"));
  dirs.push(dir);
  const store = await SqliteMemoryStore.open(join(dir, "mem.db"));
  stores.push(store);
  return store;
}

async function eraseWith(
  store: MemoryStore,
  ids: Partial<Record<(typeof NAMES)[number], string>>,
  extra: Record<string, unknown> = {},
): Promise<MemoryDeletionReceipt> {
  const record = await store.put({
    scope: "workspace",
    workspaceId: "ws-v32",
    content: "Ana-v32 keeps a spare key under the third pot",
    importance: 0.5,
    tags: [],
    metadata: {
      provenance: {
        protocol: "omega-memory-provenance/v0",
        source: "learning",
        writtenAt: "2026-02-03T04:05:06.789Z",
        gateStatus: "admitted",
        ...ids,
      },
    },
    ...extra,
  } as Parameters<MemoryStore["put"]>[0]);
  const receipt = await verifiablyDeleteMemory(store, record.id, {
    verifyAttempts: 1,
    verifyRetryDelayMs: 0,
  });
  expect(receipt.found, "fixture: the record was found").toBe(true);
  return receipt;
}
const views = (receipt: MemoryDeletionReceipt): Array<Record<string, unknown>> => [
  receipt.provenance as unknown as Record<string, unknown>,
  memoryDeletionReceiptToJson(receipt).provenance as Record<string, unknown>,
];

describe("RCPT-1 SqliteMemoryStore (unkeyed): provenance ids are dropped from the receipt", () => {
  it(
    "RCPT-1 sqlite E1: writerAgentId, sessionId and reviewId are absent from receipt.provenance and from its JSON projection; source, writtenAt and gateStatus stay",
    T,
    async () => {
      const receipt = await eraseWith((await open()) as unknown as MemoryStore, IDS);
      for (const view of views(receipt)) {
        for (const name of NAMES)
          expect
            .soft(
              Object.hasOwn(view, name),
              `${name} is on the receipt provenance of an unkeyed store`,
            )
            .toBe(false);
        expect(view.protocol).toBe("omega-memory-provenance/v0");
        expect(view.source).toBe("learning");
        expect(view.writtenAt).toBe("2026-02-03T04:05:06.789Z");
        expect(view.gateStatus).toBe("admitted");
      }
    },
  );

  it(
    "RCPT-1 sqlite E1: no digest of an id (plain SHA-256) and no id reaches the receipt bytes",
    T,
    async () => {
      const receipt = await eraseWith((await open()) as unknown as MemoryStore, IDS);
      const bytes = JSON.stringify(memoryDeletionReceiptToJson(receipt)) + JSON.stringify(receipt);
      for (const id of Object.values(IDS)) {
        expect
          .soft(bytes.includes(sha256(id)), "the plain SHA-256 of an id is in the receipt")
          .toBe(false);
        expect.soft(bytes.includes(id), "an id is in the receipt in clear").toBe(false);
      }
    },
  );

  it("RCPT-1 sqlite E1 through a tenant view: the ids are dropped there too", T, async () => {
    const view = createTenantScopedMemoryStore((await open()) as unknown as MemoryStore, {
      orgId: "org-a",
      ownerId: "owner-a",
      workspaceId: "ws-v32",
    });
    const receipt = await eraseWith(view, IDS, { orgId: "org-a", ownerId: "owner-a" });
    for (const provenance of views(receipt))
      for (const name of NAMES)
        expect
          .soft(
            Object.hasOwn(provenance, name),
            `${name} is on the receipt provenance through a view of an unkeyed store`,
          )
          .toBe(false);
  });

  it(
    "v32 positive control RCPT-1 sqlite E1: a record with no provenance ids gives a receipt provenance with source and gateStatus and no id fields",
    T,
    async () => {
      const receipt = await eraseWith((await open()) as unknown as MemoryStore, {});
      for (const view of views(receipt)) {
        expect(view.source).toBe("learning");
        expect(view.gateStatus).toBe("admitted");
        for (const name of NAMES) expect(Object.hasOwn(view, name)).toBe(false);
      }
    },
  );
});
