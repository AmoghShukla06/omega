import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory, type MemoryDeletionReceipt } from "./memory-deletion.js";
import { createTenantScopedMemoryStore } from "./memory-tenant-scoped-store.js";
import { FileMemoryStore, InMemoryMemoryStore, type MemoryStore } from "./stores/memory.js";
import type { MemoryRecord } from "./types.js";

// v3.4 (RED), item "parked": P2 bar2-C2 together with fi-security's parked-copy item (STEER 2/3 PREFERRED route, STEER 4 item 3):
// the tag check and the fact check read PARKED records too (listTombstones with allTenants, the same scope rule as live records), and a
// PARKED erased target has its tag-TEXT check run from its parked copy's content, in-store. Evidence class: deterministic fixtures through
// public entry points only (no model, no network). SqliteMemoryStore has no tombstone layer (no tombstone/restore/listTombstones), so
// there is no core SQLite file for this item.
//
//   (A)  REQUIRED (STEER 3): a same-scope peer that is PARKED (tombstone, restorable) and whose tag holds the erased text makes the
//        erase receipt verified:false; after restoring that peer, the earlier receipt still reads verified:false and the restored tag
//        shows the copy existed (the verify wrote nothing to the parked copy).
//   (A2) the same with a tag that names the erased id and quotes its text; (A3) the same through a tenant view of the erased tenant.
//   (B)  a parked same-scope record holding a conversation fact that names the erased turn's id: verified:false, or the parked fact is
//        erased with the turn (no parked copy left, restore gives nothing) and verified:true.
//   (C)  bar2-C2: the erased TARGET is itself parked at erase time, a LIVE same-scope peer's tag holds the full erased text:
//        verified:false (base: found:true, verified:true), and the live peer is not written (A.1: placement is live-to-live only).
//   (D)  controls (pass at base and after the fix): a parked org-b record with the erased text in a tag does not flip the verdict and is
//        not written; a parked same-scope record with an unrelated tag does not flip the verdict and is not written.
// Writes stay positive-placement only (ruling A.1); counting never writes and the reason is a fixed constant (A.3): every reason checked
// here names no id, text, org or owner.

const CONTENT = "Ana ZZV34_PARKED_SYNTH_CANARY private note";
const owner = "owner-a";
const admin = { allTenants: true as const, actor: { userId: "fixture-administrator" } };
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
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69v34-parked-"));
  dirs.push(dir);
  return new FileMemoryStore(
    path.join(dir, "memory.json"),
    kind === "file-plain" ? { ...options, encryption: false as const } : { ...options },
  );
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
  verifiablyDeleteMemory(administrator(store), id, { verifyAttempts: 1 });
const org = (mode: Mode, name = "org-a") => (mode === "MT" ? { orgId: name } : {});
const user = (
  mode: Mode,
  content: string,
  tags: readonly string[] = [],
  orgName = "org-a",
  ownerId = owner,
): RecordInput =>
  ({
    ...org(mode, orgName),
    ownerId,
    scope: "user" as const,
    content,
    tags: [...tags],
    importance: 0.5,
  }) as RecordInput;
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
/** The fields of a record the erase must not change (the store sets the times). */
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
const liveJson = async (store: Store, id: string): Promise<string> =>
  body((await store.list(undefined, { allTenants: true })).find((record) => record.id === id));

const SECRETS = (ids: Readonly<Record<string, string>>) => ({
  ...ids,
  "the erased text": CONTENT,
  "the canary": "ZZV34_PARKED_SYNTH_CANARY",
  "org-a": "org-a",
  "org-b": "org-b",
  "the owner": owner,
});
function expectFalseValueFree(
  receipt: MemoryDeletionReceipt,
  ids: Readonly<Record<string, string>>,
  what: string,
): void {
  expect
    .soft(
      receipt.verified,
      `${what}: the receipt reads verified:true while a copy of the erased text or id is held`,
    )
    .toBe(false);
  const reason =
    typeof receipt.auditVerificationReason === "string" ? receipt.auditVerificationReason : "";
  expect
    .soft(
      Object.entries(SECRETS(ids))
        .filter(([, value]) => reason.includes(value))
        .map(([label]) => label),
      `${what}: the reason names a value`,
    )
    .toEqual([]);
}

/** A same-scope peer is put, then parked; its tag copy must survive the erase unwritten and come back with a restore. */
async function parkedPeer(
  store: Store,
  mode: Mode,
  tags: readonly string[],
): Promise<{ id: string; before: string; entry: string }> {
  const bo = await store.put(user(mode, "Bo's note", tags));
  const before = body(bo);
  await park(store, bo.id);
  return { id: bo.id, before, entry: await parkedEntry(store, bo.id) };
}
async function expectParkedUnwritten(
  store: Store,
  peer: { id: string; before: string; entry: string },
  what: string,
): Promise<MemoryRecord | undefined> {
  expect
    .soft(await parkedEntry(store, peer.id), `${what}: the erase wrote or removed the parked entry`)
    .toBe(peer.entry);
  const restored = await store.restore(peer.id, admin);
  expect
    .soft(
      body(restored),
      `${what}: the restored record differs from the record that was parked (the erase wrote the parked copy)`,
    )
    .toBe(peer.before);
  return restored;
}

describe.each(kinds)(
  "%s store: the tag and fact checks read parked records (v3.4 parked, bar2-C2)",
  (kind) => {
    describe.each(modes)("%s", (mode) => {
      for (const [label, tagOf] of [
        ["the erased text", () => [`quote: ${CONTENT}`]],
        ["the erased id and text", (id: string) => [`see ${id}: ${CONTENT}`]],
      ] as const) {
        it(`[A${label === "the erased text" ? "" : "2"} ${kind} ${mode}] a PARKED same-scope peer whose tag holds ${label} gives verified:false; after its restore the receipt still reads false and the tag holds the copy`, async () => {
          const store = await open(kind, mode);
          const ana = await store.put(user(mode, CONTENT));
          const peer = await parkedPeer(store, mode, tagOf(ana.id));
          const receipt = await e1(store, ana.id);
          const frozen = JSON.stringify(receipt);
          expect(receipt.found, "fixture: the erase found the live target").toBe(true);
          expectFalseValueFree(
            receipt,
            { "the erased id": ana.id, "the peer id": peer.id },
            `parked peer, ${label}`,
          );
          const restored = await expectParkedUnwritten(store, peer, `parked peer, ${label}`);
          expect
            .soft(
              restored?.tags.some((tag: string) => tag.includes(CONTENT)),
              "the restored tag does not hold the erased text (the copy existed)",
            )
            .toBe(true);
          expect
            .soft(JSON.stringify(receipt), "the receipt changed after the restore")
            .toBe(frozen);
          expect
            .soft(
              receipt.verified,
              "after the restore brought the copy back, the earlier receipt reads verified:true",
            )
            .toBe(false);
        });
      }

      it(`[A3 ${kind} ${mode}] tenant view of the erased tenant: a PARKED same-scope peer whose tag holds the erased text gives verified:false`, async () => {
        const store = await open(kind, mode);
        const view = createTenantScopedMemoryStore(
          store as MemoryStore,
          mode === "MT" ? { orgId: "org-a", ownerId: owner } : { ownerId: owner },
          optionsOf(mode),
        );
        const ana = await view.put(user(mode, CONTENT));
        const peer = await parkedPeer(store, mode, [`quote: ${CONTENT}`]);
        const receipt = await verifiablyDeleteMemory(view, ana.id, { verifyAttempts: 1 });
        expect(receipt.found, "fixture: the view's erase found its live target").toBe(true);
        expectFalseValueFree(
          receipt,
          { "the erased id": ana.id, "the peer id": peer.id },
          "view, parked peer",
        );
        await expectParkedUnwritten(store, peer, "view, parked peer");
      });

      const binding = { ownerId: owner, agentId: "agent-a", sessionId: "session-a" };
      const source = (turnId: string) => ({
        version: "omega-conversation-raw/v1",
        conversationId: "conv-1",
        sessionId: binding.sessionId,
        turnIndex: 0,
        turnId,
        speaker: "ana",
        role: "user",
        coordinateSystem: "stored-record",
        originalSpan: { start: 0, end: 30 },
        participants: [{ id: "ana", name: "Ana" }],
      });
      const turn = {
        ...org(mode),
        ...binding,
        scope: "session" as const,
        kind: "episodic" as const,
        content: CONTENT,
        tags: ["conversation"],
        importance: 0.3,
        metadata: { source: source("t1") },
      };
      const fact = (turnId: string) => ({
        ...org(mode),
        ...binding,
        scope: "session" as const,
        kind: "semantic" as const,
        content: "Ana shared a contact detail",
        tags: ["conversation", "conversation-fact"],
        importance: 0.5,
        metadata: {
          source: source("t1"),
          fact: {
            version: "omega-conversation-fact/v1",
            canonicalKey: JSON.stringify([
              "omega-conversation-fact/v1",
              "ana",
              "shared",
              "ZZV34_OBJ",
            ]),
            subjectId: JSON.stringify(["conv-1", "participant", "ana"]),
            subject: "Ana",
            relation: "shared",
            object: "ZZV34_OBJ",
            assertionStatus: "asserted",
            negated: false,
            event: false,
            sourceRecordIds: [turnId],
            sourceTurnIds: ["t1"],
            sourceSpans: [
              { recordId: turnId, turnId: "t1", start: 0, end: 10, quote: "Ana shared" },
            ],
            participants: [{ id: "ana", name: "Ana" }],
          },
        },
      });
      it(`[B ${kind} ${mode}] a PARKED same-scope conversation fact naming the erased turn gives verified:false, or is erased with it and then verified:true`, async () => {
        const store = await open(kind, mode);
        const t1 = await store.put(turn as unknown as RecordInput),
          f1 = await store.put(fact(t1.id) as unknown as RecordInput);
        const before = body(f1);
        await park(store, f1.id);
        const receipt = await e1(store, t1.id);
        expect(receipt.found, "fixture: the erase found the live turn").toBe(true);
        if (receipt.verified === false) {
          expectFalseValueFree(
            receipt,
            { "the erased id": t1.id, "the fact id": f1.id, "the fact object": "ZZV34_OBJ" },
            "parked fact",
          );
          expect
            .soft(
              body(await store.restore(f1.id, admin)),
              "parked fact: the verify wrote the parked fact",
            )
            .toBe(before);
        } else {
          expect
            .soft(
              await parkedEntry(store, f1.id),
              "parked fact: verified:true while the parked fact naming the erased turn is still parked",
            )
            .toBe("null");
          const back = await store.restore(f1.id, admin).catch(() => undefined);
          expect
            .soft(
              JSON.stringify(back ?? null).includes(t1.id),
              "parked fact: verified:true and a restore brings back a fact naming the erased turn",
            )
            .toBe(false);
        }
      });

      it(`[C ${kind} ${mode}] bar2-C2: the erased target is PARKED, a LIVE same-scope peer tag holds the full erased text: verified:false and the peer is not written`, async () => {
        const store = await open(kind, mode);
        const ana = await store.put(user(mode, CONTENT));
        const bo = await store.put(user(mode, "Bo's note", [`quote: ${CONTENT}`]));
        await park(store, ana.id);
        const before = await liveJson(store, bo.id);
        const receipt = await e1(store, ana.id);
        expect(receipt.found, "fixture: the erase found the parked target").toBe(true);
        expectFalseValueFree(
          receipt,
          { "the erased id": ana.id, "the peer id": bo.id },
          "parked target, live tag text",
        );
        expect
          .soft(
            await liveJson(store, bo.id),
            "parked target: the erase wrote the live peer (placement is live-to-live only)",
          )
          .toBe(before);
      });

      it(`[C2 ${kind} ${mode}] bar2-C2 through a tenant view: the view's PARKED target, a LIVE same-scope peer tag holds the full erased text: verified:false`, async () => {
        const store = await open(kind, mode);
        const view = createTenantScopedMemoryStore(
          store as MemoryStore,
          mode === "MT" ? { orgId: "org-a", ownerId: owner } : { ownerId: owner },
          optionsOf(mode),
        );
        const ana = await view.put(user(mode, CONTENT));
        const bo = await view.put(user(mode, "Bo's note", [`quote: ${CONTENT}`]));
        await park(store, ana.id);
        const before = await liveJson(store, bo.id);
        const receipt = await verifiablyDeleteMemory(view, ana.id, { verifyAttempts: 1 });
        expectFalseValueFree(
          receipt,
          { "the erased id": ana.id, "the peer id": bo.id },
          "view, parked target",
        );
        expect
          .soft(await liveJson(store, bo.id), "view, parked target: the erase wrote the live peer")
          .toBe(before);
      });

      if (mode === "MT") {
        it(`[D1 control ${kind} ${mode}] a PARKED org-b record whose tag holds the erased text does not flip the verdict and is not written`, async () => {
          const store = await open(kind, mode);
          const ana = await store.put(user(mode, CONTENT));
          const zed = await store.put(
            user(mode, "Zed's note", [`quote: ${CONTENT}`], "org-b", "owner-b"),
          );
          const peer = { id: zed.id, before: body(zed), entry: "" };
          await park(store, zed.id);
          peer.entry = await parkedEntry(store, zed.id);
          const receipt = await e1(store, ana.id);
          expect
            .soft(
              receipt.verified,
              "org-b control: a parked record of a known different org flipped the verdict",
            )
            .toBe(true);
          await expectParkedUnwritten(store, peer, "org-b control");
        });
      }

      it(`[D2 control ${kind} ${mode}] a PARKED same-scope record with an unrelated tag does not flip the verdict and is not written`, async () => {
        const store = await open(kind, mode);
        const ana = await store.put(user(mode, CONTENT));
        const peer = await parkedPeer(store, mode, ["groceries"]);
        const receipt = await e1(store, ana.id);
        expect
          .soft(
            receipt.verified,
            "unrelated control: a clean erase with an unrelated parked peer is not verified",
          )
          .toBe(true);
        await expectParkedUnwritten(store, peer, "unrelated control");
      });
    });
  },
);
