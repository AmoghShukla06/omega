import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory, type MemoryDeletionReceipt } from "./memory-deletion.js";
import { createTenantScopedMemoryStore } from "./memory-tenant-scoped-store.js";
import { FileMemoryStore, type MemoryStore } from "./stores/memory.js";
import type { MemoryRecord } from "./types.js";

// v3.6 (RED), item "l31": P2 L3-1 of review #17900 (board thread t49372, msg 49466). Evidence class: deterministic fixtures through
// public entry points only (FileMemoryStore, createTenantScopedMemoryStore, verifiablyDeleteMemory); synthetic canaries, no model, no network.
// On a multi-tenant File store (keyed and encryption:false), an org-a tenant view's erase counts a LIVE org-less (unknown-org) peer in the
// erased record's own scope by ids (user/owner-a) that holds a tag copy (text or id) or a conversation fact naming the erased id, but at BASE
// does not count the same peer once it is PARKED: the view's listTombstones is filtered by `deletable` (needs a named org in multi-tenant),
// while live records come from list() through `visible`. The fix places parked entries for the verify-only read by the view's `visible` rule.
//
//   (A)  RED: a PARKED org-less same-place peer holding the erased text in a tag, the erased id in a tag, or a fact naming the erased id makes
//        the org-a view's receipt verified:false (BASE: verified:true, 6/6); the parked entry is byte-identical after the erase and a restore
//        brings back the peer as it was parked (the verify writes nothing). The reason names no id, text, org or owner.
//   (B)  control: the same peer LIVE gives verified:false through the view (passes at BASE).
//   (C)  cross-tenant control: an org-b PARKED peer with the same text/id/fact never changes the org-a view's verdict (verified:true), and its
//        parked entry is byte-identical after the erase.
//   (D)  cross-tenant control: the view's public listTombstones()/list() output is unchanged by the fix: listTombstones lists the view's own
//        org-a parked record only (not the org-less or org-b parked peers, and no content), list() returns no org-b and no parked record;
//        the same before and after the erase.

const CONTENT = "Ana ZZV36_L31_SYNTH_CANARY private note";
const owner = "owner-a";
const MT = { tenancy: "multi-tenant" as const };
const admin = { allTenants: true as const, actor: { userId: "fixture-administrator" } };
type Kind = "file-keyed" | "file-plain";
const kinds: readonly Kind[] = ["file-keyed", "file-plain"];
type Copy = "tagText" | "tagId" | "fact";
const copies: readonly Copy[] = ["tagText", "tagId", "fact"];
type RecordInput = Parameters<MemoryStore["put"]>[0];

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

interface Fixture {
  readonly kind: Kind;
  readonly file: string;
}
async function fixture(kind: Kind): Promise<Fixture> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69v36-l31-"));
  dirs.push(dir);
  return { kind, file: path.join(dir, "memory.json") };
}
const enc = (kind: Kind) => (kind === "file-plain" ? { encryption: false as const } : {});
/** A fresh multi-tenant handle on the fixture file. */
const multi = (f: Fixture): FileMemoryStore =>
  new FileMemoryStore(f.file, { ...MT, ...enc(f.kind) });
/** A fresh single-org handle on the same file: it can put a record with no orgId (an unknown-org record for the multi-tenant handles). */
const single = (f: Fixture): FileMemoryStore => new FileMemoryStore(f.file, { ...enc(f.kind) });
const viewOf = (f: Fixture): MemoryStore =>
  createTenantScopedMemoryStore(multi(f) as MemoryStore, { orgId: "org-a", ownerId: owner }, MT);

const peerShape = (
  copy: Copy,
  erasedId: string,
): { tags: string[]; metadata: Record<string, unknown> } => {
  if (copy === "tagText") return { tags: [`q: ${CONTENT}`], metadata: {} };
  if (copy === "tagId") return { tags: [`see ${erasedId}`], metadata: {} };
  return {
    tags: ["conversation", "conversation-fact"],
    metadata: {
      fact: {
        version: "omega-conversation-fact/v1",
        subject: "Ana",
        relation: "shared",
        object: "ZZV36_L31_OBJ",
        sourceRecordIds: [erasedId],
      },
    },
  };
};
const peerInput = (copy: Copy, erasedId: string, orgId?: string): RecordInput =>
  ({
    ...(orgId === undefined ? {} : { orgId }),
    ownerId: owner,
    scope: "user" as const,
    content: "Bo's note",
    importance: 0.5,
    ...peerShape(copy, erasedId),
  }) as RecordInput;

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
const parkedEntry = async (f: Fixture, id: string): Promise<string> =>
  JSON.stringify(
    (await multi(f).listTombstones({ allTenants: true })).find((t) => t.id === id) ?? null,
  );

async function putErased(f: Fixture): Promise<MemoryRecord> {
  return multi(f).put({
    orgId: "org-a",
    ownerId: owner,
    scope: "user",
    content: CONTENT,
    tags: [],
    importance: 0.5,
  } as RecordInput);
}
/** Puts a peer (org-less through the single-org handle, or with `orgId` through the multi-tenant one); parks it when `parked`. */
async function putPeer(
  f: Fixture,
  copy: Copy,
  erasedId: string,
  parked: boolean,
  orgId?: string,
): Promise<{ id: string; before: string; entry: string }> {
  const handle = orgId === undefined ? single(f) : multi(f);
  const peer = await handle.put(peerInput(copy, erasedId, orgId));
  expect(peer.orgId, "fixture: the peer's org").toBe(orgId);
  const before = body(peer);
  if (parked) {
    expect(
      await handle.tombstone(peer.id, { reason: "evict", ...admin }),
      "fixture: the peer is parked",
    ).toBeDefined();
    expect(
      (await multi(f).list(undefined, { allTenants: true })).some((r) => r.id === peer.id),
      "fixture: the parked peer is not live",
    ).toBe(false);
  }
  return { id: peer.id, before, entry: await parkedEntry(f, peer.id) };
}

const SECRETS = (ids: Readonly<Record<string, string>>) => ({
  ...ids,
  "the erased text": CONTENT,
  "the canary": "ZZV36_L31_SYNTH_CANARY",
  "org-a": "org-a",
  "org-b": "org-b",
  "the owner": owner,
});
function reasonValues(
  receipt: MemoryDeletionReceipt,
  ids: Readonly<Record<string, string>>,
): string[] {
  const reason =
    typeof receipt.auditVerificationReason === "string" ? receipt.auditVerificationReason : "";
  return Object.entries(SECRETS(ids))
    .filter(([, value]) => reason.includes(value))
    .map(([label]) => label);
}

describe.each(kinds)(
  "%s multi-tenant store, org-a tenant view erase (v3.6 l31, review #17900 L3-1)",
  (kind) => {
    describe.each(copies)("%s copy", (copy) => {
      it(`[A ${kind} ${copy}] a PARKED org-less peer in the erased record's own scope by ids gives verified:false, as its live twin does; the parked entry is byte-identical and restores as parked`, async () => {
        const f = await fixture(kind);
        const ana = await putErased(f);
        const peer = await putPeer(f, copy, ana.id, true);
        const receipt = await verifiablyDeleteMemory(viewOf(f), ana.id, { verifyAttempts: 1 });
        expect(receipt.found, "fixture: the view's erase found its live target").toBe(true);
        expect
          .soft(
            receipt.verified,
            "L3-1: the view's receipt reads verified:true while a parked org-less same-place peer holds a copy of the erased record",
          )
          .toBe(false);
        expect
          .soft(
            reasonValues(receipt, { "the erased id": ana.id, "the peer id": peer.id }),
            "the reason names a value",
          )
          .toEqual([]);
        expect
          .soft(await parkedEntry(f, peer.id), "the erase wrote or removed the parked peer's entry")
          .toBe(peer.entry);
        expect
          .soft(
            body(await single(f).restore(peer.id, admin)),
            "the restored peer differs from the peer that was parked",
          )
          .toBe(peer.before);
      });

      it(`[B ${kind} ${copy}] control: the same org-less peer LIVE gives verified:false through the view`, async () => {
        const f = await fixture(kind);
        const ana = await putErased(f);
        const peer = await putPeer(f, copy, ana.id, false);
        const receipt = await verifiablyDeleteMemory(viewOf(f), ana.id, { verifyAttempts: 1 });
        expect(receipt.found, "fixture: the view's erase found its live target").toBe(true);
        expect
          .soft(receipt.verified, "the live org-less same-place peer is not counted")
          .toBe(false);
        expect
          .soft(
            reasonValues(receipt, { "the erased id": ana.id, "the peer id": peer.id }),
            "the reason names a value",
          )
          .toEqual([]);
      });

      it(`[C ${kind} ${copy}] cross-tenant control: an org-b PARKED peer with the same copy never changes the org-a view's verdict, and its parked entry is byte-identical`, async () => {
        const f = await fixture(kind);
        const ana = await putErased(f);
        const peer = await putPeer(f, copy, ana.id, true, "org-b");
        const receipt = await verifiablyDeleteMemory(viewOf(f), ana.id, { verifyAttempts: 1 });
        expect(receipt.found, "fixture: the view's erase found its live target").toBe(true);
        expect
          .soft(receipt.verified, "an org-b parked record changed the org-a view's verdict")
          .toBe(true);
        expect
          .soft(
            await parkedEntry(f, peer.id),
            "the org-a erase wrote or removed org-b's parked entry",
          )
          .toBe(peer.entry);
        expect
          .soft(
            body(await multi(f).restore(peer.id, admin)),
            "the restored org-b peer differs from the peer that was parked",
          )
          .toBe(peer.before);
      });
    });

    it(`[D ${kind}] cross-tenant control: the view's public listTombstones()/list() expose nothing new (own org-a parked record only, no content), before and after the erase`, async () => {
      const f = await fixture(kind);
      const ana = await putErased(f);
      const own = await multi(f).put({
        orgId: "org-a",
        ownerId: owner,
        scope: "user",
        content: "own parked ZZV36_L31_OWN",
        tags: [],
        importance: 0.5,
      } as RecordInput);
      expect(
        await multi(f).tombstone(own.id, { reason: "evict", ...admin }),
        "fixture: the own record is parked",
      ).toBeDefined();
      const orgless = await putPeer(f, "tagText", ana.id, true);
      const orgB = await putPeer(f, "tagId", ana.id, true, "org-b");
      const orgBLive = await multi(f).put({
        orgId: "org-b",
        ownerId: owner,
        scope: "user",
        content: "org-b live ZZV36_L31_B",
        tags: [],
        importance: 0.5,
      } as RecordInput);
      const hidden = [orgless.id, orgB.id, orgBLive.id, own.id];
      const publicView = async (): Promise<{
        tombstones: string[];
        contentFree: boolean;
        listed: string[];
      }> => {
        const view = viewOf(f) as MemoryStore & {
          listTombstones?: () => Promise<readonly Record<string, unknown>[]>;
        };
        expect(typeof view.listTombstones, "fixture: the view exposes listTombstones").toBe(
          "function",
        );
        const tombstones = await view.listTombstones!();
        const listed = await view.list(undefined);
        return {
          tombstones: tombstones.map((t) => String(t["id"])).sort(),
          contentFree: tombstones.every(
            (t) => !("content" in t) && !("tags" in t) && !("metadata" in t),
          ),
          listed: listed
            .map((r) => r.id)
            .filter((id) => hidden.includes(id))
            .sort(),
        };
      };
      const expected = { tombstones: [own.id], contentFree: true, listed: [] as string[] };
      expect
        .soft(
          await publicView(),
          "before the erase: the view's public listTombstones()/list() output",
        )
        .toEqual(expected);
      const receipt = await verifiablyDeleteMemory(viewOf(f), ana.id, { verifyAttempts: 1 });
      expect(receipt.found, "fixture: the view's erase found its live target").toBe(true);
      const after = await publicView();
      expect
        .soft(
          after.tombstones.filter((id) => id !== ana.id),
          "after the erase: the view's listTombstones lists another tenant's or an unknown-org parked record",
        )
        .toEqual([own.id]);
      expect
        .soft(after.contentFree, "after the erase: a listed tombstone carries content")
        .toBe(true);
      expect
        .soft(
          after.listed,
          "after the erase: the view's list() returns another tenant's or a parked record",
        )
        .toEqual([]);
      expect
        .soft(await parkedEntry(f, orgB.id), "the org-a erase wrote org-b's parked entry")
        .toBe(orgB.entry);
      expect
        .soft(
          await parkedEntry(f, orgless.id),
          "the org-a erase wrote the unknown-org parked entry",
        )
        .toBe(orgless.entry);
    });
  },
);
