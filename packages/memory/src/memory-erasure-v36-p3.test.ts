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
import type { MemoryRecord } from "./types.js";

// v3.6 (RED), item "p3": the code P3s of review #17900 (thread t49372), REVIEW-17900-RESULT.txt and TASK.md item 7. Evidence class:
// deterministic fixtures through public entry points only (verifiablyDeleteMemory, createTenantScopedMemoryStore, the stores' own methods; no
// model, no network). Each item cell asserts the FIXED behaviour, so it fails at v3.5 (0b00050a) and passes once fixed; controls pass at both.
//
//   (L4R-1) the receipt's provenance pseudonym (stores/memory-audit-digests.ts, `orgId === undefined`) treats orgId "" and null as organizations,
//           while the store's own rule (memoryNamesOrganization) calls absent, null and "" "no org" and the TSDoc says such a record keeps the v3.2
//           value. On one keyed single-org File store, records with orgId absent, null and "" carrying the same provenance ids, each erased, give the
//           SAME pseudonym per field (the absent-org value). Control: a record with a real orgId gives another value.
//   (LC2-fp) erasureNamedMacCopy (stores/memory-audit-erasure.ts) MACs the erased record's own redacted entry strings: a record whose content equals
//           an envelope string ("record.put", "record.delete") gives a clean keyed File erase verified:false. Fixed: such a clean erase verifies true
//           (E1 and through a tenant view, multi-tenant and single-org). Controls: the same contents on unkeyed stores, and ordinary content, verify.
//   (L3-3)  an E1 erase of a PARKED target places its id and fact checks nowhere (memory-deletion.ts verifyParkedCopiesHeld, copy undefined; ownPlace
//           unused for them): a PARKED org-b, other-owner or other-scope record whose tag names the erased id flips the verdict to false. Fixed (the
//           checks placed by the parked target's own place): verified:true, and the parked record is not written. Control: a PARKED SAME-place
//           record whose tag names the id still gives verified:false and is not written. The same for the fact check: a PARKED other-owner
//           conversation fact naming the PARKED turn's id gives verified:true (fixed); a PARKED same-place one gives false (control).
// Synthetic canaries only. Writes stay positive-placement only (ruling A.1); counting never writes (A.3).

const owner = "owner-a";
const admin = { allTenants: true as const, actor: { userId: "fixture-administrator" } };
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const KEY = Buffer.alloc(32, 23).toString("base64");
type Store = InMemoryMemoryStore | FileMemoryStore;
type RecordInput = Parameters<MemoryStore["put"]>[0];
type Kind = "inmemory" | "file-keyed" | "file-plain";
const kinds: readonly Kind[] = ["inmemory", "file-keyed", "file-plain"];
type Mode = "MT" | "SINGLE";
const modes: readonly Mode[] = ["MT", "SINGLE"];
const optionsOf = (mode: Mode) => (mode === "MT" ? { tenancy: "multi-tenant" as const } : {});

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function open(kind: Kind, mode: Mode): Promise<Store> {
  const options = optionsOf(mode);
  if (kind === "inmemory") return new InMemoryMemoryStore(options);
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69v36-p3-"));
  dirs.push(dir);
  return new FileMemoryStore(path.join(dir, "memory.json"), {
    ...options,
    encryption: kind === "file-plain" ? (false as const) : { key: KEY },
  });
}

/** A raw store used by an administrator: it lists and deletes across tenants. */
function administrator(store: Store): MemoryStore {
  return new Proxy(store as MemoryStore, {
    get(inner, key) {
      if (key === "list")
        return (scope: Parameters<MemoryStore["list"]>[0]) =>
          inner.list(scope, { allTenants: true });
      if (key === "delete")
        return (id: string, opts: Parameters<MemoryStore["delete"]>[1]) =>
          inner.delete(id, { ...opts, ...admin });
      const value = Reflect.get(inner, key),
        own = Reflect.getOwnPropertyDescriptor(inner, key);
      return typeof value === "function" && own?.configurable !== false ? value.bind(inner) : value;
    },
  });
}
const e1 = (store: Store, id: string): Promise<MemoryDeletionReceipt> =>
  verifiablyDeleteMemory(administrator(store), id, FAST);

// ---- (L4R-1) ----

const PROV_IDS = {
  writerAgentId: "agent-zzv36-p3-writer",
  sessionId: "session-zzv36-p3",
  reviewId: "review-zzv36-p3-gate",
} as const;
const FIELDS = Object.keys(PROV_IDS) as (keyof typeof PROV_IDS)[];
const provenance = {
  protocol: "omega-memory-provenance/v0",
  source: "learning",
  writtenAt: "2026-02-03T04:05:06.789Z",
  gateStatus: "admitted",
  ...PROV_IDS,
};

async function pseudonymsOf(
  store: Store,
  org: { orgId?: unknown },
): Promise<Record<string, unknown>> {
  const record = await store.put({
    ...org,
    ownerId: owner,
    workspaceId: "ws-zzv36",
    scope: "workspace",
    content: "ZZV36_P3_RCPT_SYNTH_CANARY note",
    tags: [],
    importance: 0.5,
    metadata: { provenance },
  } as unknown as RecordInput);
  expect(record.orgId, "fixture: the store kept the record's orgId as given").toBe(org.orgId);
  const receipt = await e1(store, record.id);
  expect(receipt.found, "fixture: the record was found").toBe(true);
  const kept = (memoryDeletionReceiptToJson(receipt).provenance ?? {}) as Record<string, unknown>;
  for (const field of FIELDS)
    expect(kept[field], `fixture: ${field} is a 64-hex pseudonym on a keyed store`).toMatch(
      /^[0-9a-f]{64}$/,
    );
  return kept;
}

describe("v3.6 p3 L4R-1: keyed single-org File store, orgId absent, null and \"\" are one 'no org' for the receipt pseudonym", () => {
  for (const [label, orgId] of [
    ["null", null],
    ['""', ""],
  ] as const) {
    it(`L4R-1 file-keyed SINGLE: a record with orgId ${label} gets the same pseudonyms as a record with no orgId (the v3.2 value)`, async () => {
      const store = await open("file-keyed", "SINGLE");
      const absent = await pseudonymsOf(store, {});
      const other = await pseudonymsOf(store, { orgId });
      for (const field of FIELDS)
        expect
          .soft(
            other[field],
            `${field}: orgId ${label} gave another pseudonym than an absent orgId (it is treated as an organization)`,
          )
          .toBe(absent[field]);
    });
  }
  it("L4R-1 control file-keyed SINGLE: a record with a real orgId gets another pseudonym than a record with no orgId", async () => {
    const store = await open("file-keyed", "SINGLE");
    const absent = await pseudonymsOf(store, {});
    const named = await pseudonymsOf(store, { orgId: "org-zzv36" });
    for (const field of FIELDS)
      expect
        .soft(named[field], `${field}: a named organization gave the no-org pseudonym`)
        .not.toBe(absent[field]);
  });
});

// ---- (LC2-fp) ----

describe("v3.6 p3 LC2-fp: a clean erase of a record whose content equals a log-entry envelope string verifies", () => {
  const eraseClean = async (
    kind: Kind,
    mode: Mode,
    content: string,
    via: "E1" | "view",
  ): Promise<MemoryDeletionReceipt> => {
    const store = await open(kind, mode);
    const identity = mode === "MT" ? { orgId: "org-a", ownerId: owner } : { ownerId: owner };
    const writer: MemoryStore =
      via === "E1"
        ? (store as MemoryStore)
        : createTenantScopedMemoryStore(store as MemoryStore, identity, optionsOf(mode));
    const record = await writer.put({
      ...(mode === "MT" ? { orgId: "org-a" } : {}),
      ownerId: owner,
      scope: "user",
      content,
      tags: [],
      importance: 0.5,
    } as RecordInput);
    const receipt = await verifiablyDeleteMemory(
      via === "E1" ? administrator(store) : writer,
      record.id,
      FAST,
    );
    expect(receipt.found, "fixture: the record was found").toBe(true);
    return receipt;
  };
  for (const mode of modes)
    for (const content of ["record.put", "record.delete"])
      for (const via of ["E1", "view"] as const) {
        it(`LC2-fp file-keyed ${mode} ${via}: content "${content}", nothing else in the store: verified:true`, async () => {
          const receipt = await eraseClean("file-keyed", mode, content, via);
          expect(
            receipt.verified,
            `a clean keyed erase of content "${content}" reads verified:false (reason: ${String(receipt.auditVerificationReason)})`,
          ).toBe(true);
        });
      }
  for (const kind of ["inmemory", "file-plain"] as const)
    for (const mode of modes) {
      it(`LC2-fp control ${kind} ${mode} E1: content "record.put" verifies (no MAC on an unkeyed store)`, async () => {
        expect((await eraseClean(kind, mode, "record.put", "E1")).verified).toBe(true);
      });
    }
  for (const mode of modes) {
    it(`LC2-fp control file-keyed ${mode} E1: ordinary content verifies`, async () => {
      expect(
        (await eraseClean("file-keyed", mode, "Ana ZZV36_P3_FP_SYNTH_CANARY note", "E1")).verified,
      ).toBe(true);
    });
  }
});

// ---- (L3-3) ----

const CONTENT = "Ana ZZV36_P3_PARKED_SYNTH_CANARY private note";
type Peer = "org-b" | "other-owner" | "other-scope" | "same-place";
const recordOf = (
  mode: Mode,
  content: string,
  tags: readonly string[],
  place: { orgId?: string; ownerId?: string; scope?: "user" | "agent" } = {},
): RecordInput => {
  const scope = place.scope ?? "user";
  return {
    ...(mode === "MT" ? { orgId: place.orgId ?? "org-a" } : {}),
    ownerId: place.ownerId ?? owner,
    ...(scope === "agent" ? { agentId: "agent-a" } : {}),
    scope,
    content,
    tags: [...tags],
    importance: 0.5,
  } as RecordInput;
};
const placeOf: Record<Peer, { orgId?: string; ownerId?: string; scope?: "user" | "agent" }> = {
  "org-b": { orgId: "org-b", ownerId: "owner-b" },
  "other-owner": { ownerId: "owner-b" },
  "other-scope": { scope: "agent" },
  "same-place": {},
};
const park = async (store: Store, id: string): Promise<void> => {
  expect(
    await store.tombstone(id, { reason: "evict", ...admin }),
    "fixture: the record is parked",
  ).toBeDefined();
  expect(
    (await store.list(undefined, { allTenants: true })).some((record) => record.id === id),
    "fixture: the parked record is not live",
  ).toBe(false);
};
const parkedEntry = async (store: Store, id: string): Promise<string> =>
  JSON.stringify(
    (await store.listTombstones({ allTenants: true })).find((t) => t.id === id) ?? null,
  );
const body = (record: MemoryRecord | undefined) =>
  JSON.stringify(
    record === undefined
      ? null
      : {
          id: record.id,
          scope: record.scope,
          ownerId: record.ownerId,
          orgId: record.orgId,
          content: record.content,
          tags: record.tags,
          metadata: record.metadata,
        },
  );

const source = (turnId: string) => ({
  version: "omega-conversation-raw/v1",
  conversationId: "conv-1",
  sessionId: "session-a",
  turnIndex: 0,
  turnId,
  speaker: "ana",
  role: "user",
  coordinateSystem: "stored-record",
  originalSpan: { start: 0, end: 30 },
  participants: [{ id: "ana", name: "Ana" }],
});
const sessionOf = (mode: Mode, ownerId: string) => ({
  ...(mode === "MT" ? { orgId: "org-a" } : {}),
  ownerId,
  agentId: "agent-a",
  sessionId: "session-a",
  scope: "session" as const,
});
const turnOf = (mode: Mode) => ({
  ...sessionOf(mode, owner),
  kind: "episodic" as const,
  content: CONTENT,
  tags: ["conversation"],
  importance: 0.3,
  metadata: { source: source("t1") },
});
const factOf = (mode: Mode, turnId: string, ownerId: string) => ({
  ...sessionOf(mode, ownerId),
  kind: "semantic" as const,
  content: "Ana shared a contact detail",
  tags: ["conversation", "conversation-fact"],
  importance: 0.5,
  metadata: {
    source: source("t1"),
    fact: {
      version: "omega-conversation-fact/v1",
      canonicalKey: JSON.stringify(["omega-conversation-fact/v1", "ana", "shared", "ZZV36_P3_OBJ"]),
      subjectId: JSON.stringify(["conv-1", "participant", "ana"]),
      subject: "Ana",
      relation: "shared",
      object: "ZZV36_P3_OBJ",
      assertionStatus: "asserted",
      negated: false,
      event: false,
      sourceRecordIds: [turnId],
      sourceTurnIds: ["t1"],
      sourceSpans: [{ recordId: turnId, turnId: "t1", start: 0, end: 10, quote: "Ana shared" }],
      participants: [{ id: "ana", name: "Ana" }],
    },
  },
});

async function parkedTargetErase(
  kind: Kind,
  mode: Mode,
  peer: Peer,
): Promise<{ receipt: MemoryDeletionReceipt; unwritten: () => Promise<void> }> {
  const store = await open(kind, mode);
  const ana = await store.put(recordOf(mode, CONTENT, []));
  const bo = await store.put(recordOf(mode, "Bo's note", [`see ${ana.id}`], placeOf[peer]));
  await park(store, ana.id);
  await park(store, bo.id);
  const before = body(bo),
    entry = await parkedEntry(store, bo.id);
  const receipt = await e1(store, ana.id);
  expect(receipt.found, "fixture: the erase found the parked target").toBe(true);
  return {
    receipt,
    unwritten: async () => {
      expect
        .soft(
          await parkedEntry(store, bo.id),
          `${peer}: the erase wrote or removed the parked record's entry`,
        )
        .toBe(entry);
      expect
        .soft(
          body(await store.restore(bo.id, admin)),
          `${peer}: the restored record differs (the erase wrote the parked copy)`,
        )
        .toBe(before);
    },
  };
}

describe.each(kinds)(
  "v3.6 p3 L3-3 %s store: an E1 erase of a PARKED target places its id check by the target's own place",
  (kind) => {
    describe.each(modes)("%s", (mode) => {
      const peers: readonly Peer[] =
        mode === "MT" ? ["org-b", "other-owner", "other-scope"] : ["other-owner", "other-scope"];
      for (const peer of peers) {
        it(`L3-3 ${kind} ${mode}: a PARKED ${peer} record whose tag names the parked target's id does not flip the verdict and is not written`, async () => {
          const run = await parkedTargetErase(kind, mode, peer);
          expect
            .soft(
              run.receipt.verified,
              `${peer}: a parked record outside the parked target's place flipped the verdict (reason: ${String(run.receipt.auditVerificationReason)})`,
            )
            .toBe(true);
          await run.unwritten();
        });
      }
      for (const factOwner of ["owner-b", owner] as const) {
        const other = factOwner !== owner;
        it(`L3-3${other ? "" : " control"} ${kind} ${mode} fact: a PARKED ${other ? "other-owner" : "same-place"} conversation fact naming the PARKED turn's id gives verified:false and is not written (an other-owner fact in the erased record's scope by ids is counted: fi-security V36 #2, b1w-V1)`, async () => {
          const store = await open(kind, mode);
          const t1 = await store.put(turnOf(mode) as unknown as RecordInput);
          const f1 = await store.put(factOf(mode, t1.id, factOwner) as unknown as RecordInput);
          await park(store, t1.id);
          await park(store, f1.id);
          const before = body(f1),
            entry = await parkedEntry(store, f1.id);
          const receipt = await e1(store, t1.id);
          expect(receipt.found, "fixture: the erase found the parked turn").toBe(true);
          expect
            .soft(
              receipt.verified,
              other
                ? "a parked other-owner fact in the erased record's scope by ids did not count"
                : "a parked same-place fact naming the erased turn did not count",
            )
            .toBe(false);
          expect
            .soft(
              await parkedEntry(store, f1.id),
              "the erase wrote or removed the parked fact's entry",
            )
            .toBe(entry);
          expect
            .soft(
              body(await store.restore(f1.id, admin)),
              "the restored fact differs (the erase wrote the parked copy)",
            )
            .toBe(before);
        });
      }
      it(`L3-3 control ${kind} ${mode}: a PARKED same-place record whose tag names the parked target's id gives verified:false and is not written`, async () => {
        const run = await parkedTargetErase(kind, mode, "same-place");
        expect
          .soft(
            run.receipt.verified,
            "same-place: a parked record naming the erased id in its own place did not count",
          )
          .toBe(false);
        await run.unwritten();
      });
    });
  },
);
