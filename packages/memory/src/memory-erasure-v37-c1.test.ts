import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  memoryDeletionReceiptToJson,
  summarizeMemoryDeletionReceipt,
  verifiablyDeleteMemory,
} from "./memory-deletion.js";
import { createTenantScopedMemoryStore } from "./memory-tenant-scoped-store.js";
import { FileMemoryStore, InMemoryMemoryStore, type MemoryStore } from "./stores/memory.js";

// v3.7 item 1 (C1, addendum candidate 1). Evidence class: deterministic fixtures through public entry points
// (verifiablyDeleteMemory over createTenantScopedMemoryStore; the stores' own put). No model, no network. Synthetic canary only.
//
// A multi-tenant org-a tenant view lists a legacy org-less record in its own workspace/agent/session but may not delete it, so it gets a
// refused receipt. A HIDDEN org-b record in the same place (a fact naming the target as a source, or a tag quoting the target's text)
// must not change that receipt: the org-a caller's receipt bytes (JSON and the CLI summary line) are identical with and without it.
// Control: two erases with no change in between give the same bytes (so a difference is the org-b record's).
// (docs/public-docs/memory/scopes-and-tenancy.md:1069) withholds that legacy record from the org-a view's list, so the cells assert it
// is withheld; its erase is still refused, and the receipt-bytes check is kept.

const CANARY = "ZZV37_C1_SYNTH_CANARY quoted target text";
const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});
type Kind = "inmemory" | "file-keyed" | "file-plain";
const kinds: readonly Kind[] = ["inmemory", "file-keyed", "file-plain"];
type Scope = "workspace" | "agent" | "session";
const scopes: readonly Scope[] = ["workspace", "agent", "session"];
type Hidden = "fact" | "tag" | "tag-id" | "parked-tag" | "parked-fact";
const hiddens: readonly Hidden[] = ["fact", "tag", "tag-id", "parked-tag", "parked-fact"]; // review #18081: all five shapes of the hidden org-b record
const viewer = {
  orgId: "org-a",
  ownerId: "owner-a",
  workspaceId: "ws-a",
  agentId: "agent-a",
  sessionId: "session-a",
};
const { orgId: _org, ...legacy } = viewer;
void _org;
const foreign = { ...viewer, orgId: "org-zz-b", ownerId: "owner-zz-b" };

// The legacy record is written by the platform administrator on a single-org handle to the same data (a multi-tenant put refuses a record
// with no orgId); the view then wraps a multi-tenant handle (file stores) or the in-memory store itself (its default tenancy).
async function open(kind: Kind): Promise<{ legacy: MemoryStore; shared: () => MemoryStore }> {
  if (kind === "inmemory") {
    const store = new InMemoryMemoryStore();
    return { legacy: store, shared: () => store };
  }
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69v37-c1-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json"),
    plain = kind === "file-plain" ? { encryption: false as const } : {};
  return {
    legacy: new FileMemoryStore(file, { ...plain, tenancy: "single-org" }),
    shared: () => new FileMemoryStore(file, { ...plain, tenancy: "multi-tenant" }),
  };
}
const source = (turnId: string) => ({
  version: "omega-conversation-raw/v1",
  conversationId: "conv-1",
  sessionId: "session-a",
  turnIndex: 0,
  turnId,
  speaker: "ana",
  role: "user",
  coordinateSystem: "stored-record",
  originalSpan: { start: 0, end: 10 },
  participants: [{ id: "ana", name: "Ana" }],
});
const hiddenOf = (hidden: Hidden, scope: Scope, targetId: string) =>
  hidden === "tag-id"
    ? {
        ...foreign,
        scope,
        kind: "semantic" as const,
        content: "org-b note",
        tags: [`see ${targetId}`],
        importance: 0.5,
      }
    : hidden === "tag" || hidden === "parked-tag"
      ? {
          ...foreign,
          scope,
          kind: "semantic" as const,
          content: "org-b note",
          tags: [`quote: ${CANARY}`],
          importance: 0.5,
        }
      : {
          ...foreign,
          scope,
          kind: "semantic" as const,
          content: "org-b fact",
          tags: ["conversation", "conversation-fact"],
          importance: 0.5,
          metadata: {
            source: source("t1"),
            fact: {
              version: "omega-conversation-fact/v1",
              canonicalKey: JSON.stringify(["omega-conversation-fact/v1", "ana", "shared", "x"]),
              subjectId: JSON.stringify(["conv-1", "participant", "ana"]),
              subject: "Ana",
              relation: "shared",
              object: "x",
              assertionStatus: "asserted",
              negated: false,
              event: false,
              sourceRecordIds: [targetId],
              sourceTurnIds: ["t1"],
              sourceSpans: [{ recordId: targetId, turnId: "t1", start: 0, end: 3, quote: "Ana" }],
              participants: [{ id: "ana", name: "Ana" }],
            },
          },
        };

const bytes = async (
  tenant: MemoryStore,
  id: string,
): Promise<{ json: string; cli: string; verified: boolean }> => {
  const receipt = await verifiablyDeleteMemory(tenant, id, {
    now: () => "2026-11-27T00:00:00.000Z",
    verifyAttempts: 1,
    verifyRetryDelayMs: 0,
  });
  return {
    json: JSON.stringify(memoryDeletionReceiptToJson(receipt)),
    cli: summarizeMemoryDeletionReceipt(receipt),
    verified: receipt.verified,
  };
};

describe.each(kinds)(
  "C1 %s store: a hidden org-b record does not change an org-a view's refused receipt of a legacy org-less record",
  (kind) => {
    for (const scope of scopes)
      for (const hidden of hiddens) {
        it(`c1 RED ${kind} ${scope} ${hidden}: receipt JSON and CLI bytes identical with and without the org-b record`, async () => {
          const opened = await open(kind);
          const target = await opened.legacy.put({
            ...legacy,
            scope,
            kind: "episodic",
            content: CANARY,
            tags: [],
            importance: 0.3,
          });
          const store = opened.shared(),
            tenant = createTenantScopedMemoryStore(
              store,
              { ...viewer },
              { tenancy: "multi-tenant" },
            );
          // Fixture moved: withholds an org-less record that is not a `user` record of the caller's owner from an
          // identity naming an orgId ("An identity naming an `orgId` does not list or search it, whatever workspace, agent or session id
          // it names", docs/public-docs/memory/scopes-and-tenancy.md:1069; packages/memory/src/stores/memory-org-less-records.ts:7-9).
          expect(
            (await tenant.list()).map((record) => record.id),
            "fixture: the view withholds the legacy org-less target",
          ).not.toContain(target.id);
          const first = await bytes(tenant, target.id),
            again = await bytes(tenant, target.id);
          expect(
            first.verified,
            "fixture: the view may not erase the legacy record (refused)",
          ).toBe(false);
          expect(again, "control: no change, same bytes").toEqual(first);
          const put = await store.put(hiddenOf(hidden, scope, target.id));
          if (hidden.startsWith("parked"))
            expect(
              await (
                store as unknown as { tombstone(id: string, options: object): Promise<unknown> }
              ).tombstone(put.id, {
                reason: "evict",
                allTenants: true,
                actor: { userId: "fixture-administrator" },
              }),
              "fixture: the org-b record is parked",
            ).toBeDefined();
          expect(
            (await tenant.list()).map((record) => record.id).sort(),
            "fixture: the org-b record is hidden from the view (the target is withheld)",
          ).toEqual([]);
          // With the target withheld the receipt compares no tag text, so a leak of the org-b record through the view's parked list is checked here.
          const parked = await (
            tenant as unknown as { listTombstones(): Promise<readonly { readonly id: string }[]> }
          ).listTombstones();
          expect(
            parked.map((entry) => entry.id),
            "fixture: the org-b record is not among the view's parked records",
          ).not.toContain(put.id);
          const after = await bytes(tenant, target.id);
          expect(after.json, "receipt JSON bytes").toBe(first.json);
          expect(after.cli, "CLI summary bytes").toBe(first.cli);
        });
      }
  },
);

describe("C1 control: an org-b record in ANOTHER workspace does not change the receipt either", () => {
  it("c1 control inmemory workspace: org-b fact in ws-zz-other: receipt bytes identical", async () => {
    const opened = await open("inmemory");
    const target = await opened.legacy.put({
      ...legacy,
      scope: "workspace",
      kind: "episodic",
      content: CANARY,
      tags: [],
      importance: 0.3,
    });
    const store = opened.shared(),
      tenant = createTenantScopedMemoryStore(store, { ...viewer }, { tenancy: "multi-tenant" });
    const first = await bytes(tenant, target.id);
    await store.put({ ...hiddenOf("fact", "workspace", target.id), workspaceId: "ws-zz-other" });
    expect(await bytes(tenant, target.id)).toEqual(first);
  });
});
