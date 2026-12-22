import { createHash, createHmac } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  memoryDeletionReceiptToJson,
  verifiablyDeleteMemory,
  type MemoryDeletionReceipt,
} from "./memory-deletion.js";
import { createTenantScopedMemoryStore } from "./memory-tenant-scoped-store.js";
import { FileMemoryStore, InMemoryMemoryStore, type MemoryStore } from "./stores/memory.js";

// v3.2 (RED agent, item RCPT-1; fi-security ruling C). Evidence class: deterministic fixtures through the public entry point
// verifiablyDeleteMemory (no model, no network). The APIs used exist at REL, v3, v3.1 and the start head.
//
// Rule under test: the receipt's provenance names the writer, the session and the review of the erased record only by a PSEUDONYM that a
// dictionary cannot reverse.
//   - KEYED store (FileMemoryStore with a data key): writerAgentId, sessionId and reviewId are an HMAC-SHA256 (64 lower-case hex) under an
//     erasure SUBKEY of the data key. A plain SHA-256 of the id is not the value, and neither is an HMAC under the raw data key. A dictionary of
//     guesses hashed with plain SHA-256 (a 'dob:YYYY-MM-DD' session id) matches nothing. Two stores with different keys give different digests
//     for one id; one key and one id give one digest; two ids give two digests.
//   - UNKEYED store (InMemory, File with encryption off, SqliteMemoryStore in the core file): the three ids are DROPPED from the receipt
//     provenance (the properties are absent). source, writtenAt and gateStatus stay.
// At the start head every store carries the plain SHA-256 of each id, so the keyed cases and the unkeyed cases all fail there.
// Existing expectations that change with this rule (named in the report, not edited here): memory-deletion-receipt-provenance-hf-f3.test.ts
// "keeps a legitimate source, writtenAt and gateStatus, and carries a digest of each id in place of the id" (expects sha256(id) on an InMemory store)
// and packages/cli/src/memory-command-hf-f3.test.ts "writes the source, time and gate status of a legitimate provenance and a digest of each id"
// (expects sha256(id) from the default keyed file store).

const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const NAMES = ["writerAgentId", "sessionId", "reviewId"] as const;
type IdName = (typeof NAMES)[number];
const sha256 = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex");
const KEY_A = Buffer.alloc(32, 7),
  KEY_B = Buffer.alloc(32, 11);
const IDS: Record<IdName, string> = {
  writerAgentId: "agent-v32-rcpt1-writer",
  sessionId: "dob:1987-06-23",
  reviewId: "review-v32-rcpt1-gate",
};

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

type Kind = "inmemory" | "file-keyed" | "file-plain";
async function open(
  kind: Kind,
  key: Buffer = KEY_A,
): Promise<InMemoryMemoryStore | FileMemoryStore> {
  if (kind === "inmemory") return new InMemoryMemoryStore();
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69v32-rcpt1-"));
  dirs.push(dir);
  return new FileMemoryStore(
    path.join(dir, "memory.json"),
    kind === "file-plain" ? { encryption: false } : { encryption: { key: key.toString("base64") } },
  );
}

const provenanceOf = (ids: Partial<Record<IdName, string>>) => ({
  protocol: "omega-memory-provenance/v0",
  source: "learning",
  writtenAt: "2026-02-03T04:05:06.789Z",
  gateStatus: "admitted",
  ...ids,
});

async function eraseWith(
  store: MemoryStore,
  ids: Partial<Record<IdName, string>>,
  extra: Record<string, unknown> = {},
): Promise<MemoryDeletionReceipt> {
  const record = await store.put({
    scope: "workspace",
    workspaceId: "ws-v32",
    content: "Ana-v32 keeps a spare key under the third pot",
    importance: 0.5,
    tags: [],
    metadata: { provenance: provenanceOf(ids) },
    ...extra,
  } as Parameters<MemoryStore["put"]>[0]);
  const receipt = await verifiablyDeleteMemory(store, record.id, FAST);
  expect(receipt.found, "fixture: the record was found").toBe(true);
  return receipt;
}

const views = (receipt: MemoryDeletionReceipt): Array<Record<string, unknown>> => [
  receipt.provenance as unknown as Record<string, unknown>,
  memoryDeletionReceiptToJson(receipt).provenance as Record<string, unknown>,
];

describe("RCPT-1 keyed store (File keyed): provenance ids are an HMAC under an erasure subkey of the data key", () => {
  it("RCPT-1 File keyed E1: each id is 64 hex that is not the plain SHA-256 of the id, nor an HMAC under the raw data key", async () => {
    const receipt = await eraseWith(await open("file-keyed"), IDS);
    for (const view of views(receipt))
      for (const name of NAMES) {
        expect(view[name], `${name} is present as a pseudonym on a keyed store`).toMatch(
          /^[0-9a-f]{64}$/,
        );
        expect
          .soft(view[name] === sha256(IDS[name]), `${name} is the plain SHA-256 of the id`)
          .toBe(false);
        expect
          .soft(
            view[name] === createHmac("sha256", KEY_A).update(IDS[name], "utf8").digest("hex"),
            `${name} is an HMAC under the raw data key (a subkey is required)`,
          )
          .toBe(false);
      }
  });

  it("RCPT-1 File keyed E1: a dictionary of plain SHA-256 guesses (dob:YYYY-MM-DD) recovers no id from the receipt", async () => {
    const receipt = await eraseWith(await open("file-keyed"), IDS);
    const bytes = JSON.stringify(memoryDeletionReceiptToJson(receipt)) + JSON.stringify(receipt);
    const guesses = new Set<string>();
    for (let year = 1985; year <= 1990; year += 1)
      for (let month = 1; month <= 12; month += 1)
        for (let day = 1; day <= 31; day += 1) {
          guesses.add(
            sha256(`dob:${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`),
          );
        }
    for (const id of Object.values(IDS)) guesses.add(sha256(id));
    expect
      .soft(
        [...guesses].some((digest) => bytes.includes(digest)),
        "a guessed SHA-256 matches a digest in the receipt",
      )
      .toBe(false);
    for (const id of Object.values(IDS))
      expect(bytes.includes(id), "an id reached the receipt in clear").toBe(false);
  });

  it("RCPT-1 File keyed E1: two stores with different keys give different digests for the same ids", async () => {
    const one = await eraseWith(await open("file-keyed", KEY_A), IDS),
      two = await eraseWith(await open("file-keyed", KEY_B), IDS);
    const [a, b] = [views(one)[0]!, views(two)[0]!];
    for (const name of NAMES) {
      expect(a[name], `${name} is present under key A`).toMatch(/^[0-9a-f]{64}$/);
      expect(b[name], `${name} is present under key B`).toMatch(/^[0-9a-f]{64}$/);
      expect
        .soft(a[name] === b[name], `${name} is equal under two different data keys`)
        .toBe(false);
    }
  });

  it("v32 positive control RCPT-1 File keyed E1: the same key and the same id give the same digest, in two stores and for two records; another id gives another digest", async () => {
    const one = await eraseWith(await open("file-keyed", KEY_A), IDS),
      two = await eraseWith(await open("file-keyed", KEY_A), IDS);
    const other = await eraseWith(await open("file-keyed", KEY_A), {
      ...IDS,
      sessionId: "dob:1987-06-24",
    });
    const [a, b, c] = [views(one)[0]!, views(two)[0]!, views(other)[0]!];
    for (const name of NAMES) expect(a[name], `${name} is present`).toMatch(/^[0-9a-f]{64}$/);
    for (const name of NAMES)
      expect.soft(a[name] === b[name], `${name}: one key and one id gave two digests`).toBe(true);
    expect.soft(c.sessionId === a.sessionId, "two session ids gave one digest").toBe(false);
    expect
      .soft(c.writerAgentId === a.writerAgentId, "the same writer id gave another digest")
      .toBe(true);
  });

  it("RCPT-1 File keyed E1 through a tenant view: the view's receipt carries the same keyed digest as the store's own, not a plain SHA-256", async () => {
    const store = (await open("file-keyed")) as FileMemoryStore;
    const view = createTenantScopedMemoryStore(store as unknown as MemoryStore, {
      orgId: "org-a",
      ownerId: "owner-a",
      workspaceId: "ws-v32",
    });
    const viaView = await eraseWith(view, IDS, {
      orgId: "org-a",
      ownerId: "owner-a",
      workspaceId: "ws-v32",
    });
    const direct = await eraseWith(store, IDS, {
      orgId: "org-a",
      ownerId: "owner-a",
      workspaceId: "ws-v32",
    }); // v3.4 bar5-C1: the pseudonym is bound to the record's own organization, so the store's own erase of an org-a record is the comparison
    const [v, d] = [views(viaView)[0]!, views(direct)[0]!];
    for (const name of NAMES) {
      expect(v[name], `${name} through the view is present on a keyed store`).toMatch(
        /^[0-9a-f]{64}$/,
      );
      expect
        .soft(
          v[name] === sha256(IDS[name]),
          `${name} through the view is the plain SHA-256 of the id`,
        )
        .toBe(false);
      expect
        .soft(
          v[name] === d[name],
          `${name} through the view differs from the store's own digest of the same id`,
        )
        .toBe(true);
    }
  });
});

describe.each(["inmemory", "file-plain"] as const)(
  "RCPT-1 unkeyed store (%s): provenance ids are dropped from the receipt",
  (kind) => {
    it(`RCPT-1 ${kind} E1: writerAgentId, sessionId and reviewId are absent from receipt.provenance and from its JSON projection; source, writtenAt and gateStatus stay`, async () => {
      const receipt = await eraseWith(await open(kind), IDS);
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
    });

    it(`RCPT-1 ${kind} E1: no digest of an id (plain SHA-256 or any 64-hex value in the id fields) reaches the receipt bytes`, async () => {
      const receipt = await eraseWith(await open(kind), IDS);
      const bytes = JSON.stringify(memoryDeletionReceiptToJson(receipt)) + JSON.stringify(receipt);
      for (const id of Object.values(IDS)) {
        expect
          .soft(bytes.includes(sha256(id)), "the plain SHA-256 of an id is in the receipt")
          .toBe(false);
        expect.soft(bytes.includes(id), "an id is in the receipt in clear").toBe(false);
      }
    });

    it(`RCPT-1 ${kind} E1 through a tenant view: the ids are dropped there too`, async () => {
      const store = await open(kind);
      const view = createTenantScopedMemoryStore(store as unknown as MemoryStore, {
        orgId: "org-a",
        ownerId: "owner-a",
        workspaceId: "ws-v32",
      });
      const receipt = await eraseWith(view, IDS, {
        orgId: "org-a",
        ownerId: "owner-a",
        workspaceId: "ws-v32",
      });
      for (const provenance of views(receipt))
        for (const name of NAMES)
          expect
            .soft(
              Object.hasOwn(provenance, name),
              `${name} is on the receipt provenance through a view of an unkeyed store`,
            )
            .toBe(false);
    });

    it(`v32 positive control RCPT-1 ${kind} E1: a record with no provenance ids gives a receipt provenance with source, writtenAt and gateStatus and no id fields`, async () => {
      const receipt = await eraseWith(await open(kind), {});
      for (const view of views(receipt)) {
        expect(view.source).toBe("learning");
        expect(view.gateStatus).toBe("admitted");
        for (const name of NAMES) expect(Object.hasOwn(view, name)).toBe(false);
      }
    });
  },
);
