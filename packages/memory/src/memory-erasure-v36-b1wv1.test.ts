import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { createTenantScopedMemoryStore } from "./memory-tenant-scoped-store.js";
import {
  FileMemoryStore,
  InMemoryMemoryStore,
  type MemoryOperation,
  type MemoryStore,
} from "./stores/memory.js";

// v3.6 (RED agent, item b1wv1 = P2 b1w-V1, review #17887 post 49429; fi-security ruling V36 item 2: PREFERRED code fix).
// Evidence class: deterministic fixtures through public entry points (verifiablyDeleteMemory over createTenantScopedMemoryStore, the stores'
// own put/list/listOperations). No model, no network. Synthetic canary only. The APIs used exist at BASE 0b00050a, V34 ce7a7c4d and REL 1cc1eca8.
//
// Defect at BASE (= V34 = REL): through a tenant view (org-a/owner-a/ws-a/agent-a/session-a, multi-tenant), a same-org conversation fact that
// names the erased turn as a source (P1-10 derived fact) but belongs to ANOTHER OWNER, or to the same owner with ANOTHER UNBOUND id, is left
// byte-identical and the receipt reads verified:true. Cause: memory-deletion.ts verifyDerivedFactHeld runs over the caller's list(), which on a
// view hides those records. docs/public-docs/memory/erasure-and-retention.md :868 and :516 say such a fact is counted (verified:false), also
// for a tenant view.
//
// Expected once fixed (review fix direction (a)): the verify counts the fact in-store from the erased place (value-free, no write), so the
// receipt reads verified:false; the fact and its op-log entries stay BYTE-IDENTICAL; nothing new is readable through the view (view.list()
// is unchanged and the receipt names no id, owner or text of the hidden fact).
//
// Cell choice: the "another unbound id" variant sets an id the scope does NOT bind (session and agent scope: workspaceId; workspace scope:
// agentId), matching docs :868 ("one with another agent or session"). The review's matrix used workspaceId 'zz-other' on all three scopes; on
// workspace scope that changes the BOUND id (another place, not counted by the own-scope-by-ids rule even for an administrator, the review's
// 3 admin-control cells), so that one cell is replaced by the unbound agentId variant here.
// Controls (pass at BASE and must keep passing): the view's own-owner fact is erased and verifies; an org-b fact naming the erased id is NOT
// counted through an org-a view (no cross-tenant oracle) and stays byte-identical.

const CANARY = "ZZV36_B1WV1_SYNTH_CANARY";
const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});
const options = { tenancy: "multi-tenant" as const };
type Kind = "inmemory" | "file-keyed" | "file-plain";
const kinds: readonly Kind[] = ["inmemory", "file-keyed", "file-plain"];
type Scope = "session" | "agent" | "workspace";
const scopes: readonly Scope[] = ["session", "agent", "workspace"];
type Binding = {
  orgId: string;
  ownerId: string;
  workspaceId: string;
  agentId: string;
  sessionId: string;
};
const viewer: Binding = {
  orgId: "org-a",
  ownerId: "owner-a",
  workspaceId: "ws-a",
  agentId: "agent-a",
  sessionId: "session-a",
};
type Variant = "other-owner" | "other-unbound-id";
const variants: readonly Variant[] = ["other-owner", "other-unbound-id"];
const foreignOf = (variant: Variant, scope: Scope): Binding =>
  variant === "other-owner"
    ? { ...viewer, ownerId: "owner-zz-b" }
    : scope === "workspace"
      ? { ...viewer, agentId: "agent-zz-other" }
      : { ...viewer, workspaceId: "ws-zz-other" };
const FOREIGN_MARKERS = ["owner-zz-b", "agent-zz-other", "ws-zz-other", "org-zz-b"];

type Opened = {
  store: InMemoryMemoryStore | FileMemoryStore;
  log(): Promise<MemoryOperation[]>;
  records(): Promise<unknown[]>;
};
async function open(kind: Kind): Promise<Opened> {
  if (kind === "inmemory") {
    const store = new InMemoryMemoryStore(options);
    return {
      store,
      log: () => store.listOperations(),
      records: () => store.list(undefined, { allTenants: true }),
    };
  }
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69v36-b1wv1-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  const handle = () =>
    new FileMemoryStore(
      file,
      kind === "file-plain" ? { ...options, encryption: false as const } : { ...options },
    );
  return {
    store: handle(),
    log: () => handle().listOperations(),
    records: () => handle().list(undefined, { allTenants: true }),
  };
}

const source = (turnId: string, sessionId: string) => ({
  version: "omega-conversation-raw/v1",
  conversationId: "conv-1",
  sessionId,
  turnIndex: 0,
  turnId,
  speaker: "ana",
  role: "user",
  coordinateSystem: "stored-record",
  originalSpan: { start: 0, end: 30 },
  participants: [{ id: "ana", name: "Ana" }],
});
const turnOf = (scope: Scope, binding: Binding) => ({
  ...binding,
  scope,
  kind: "episodic" as const,
  content: "Ana shared her contact detail for the trip",
  tags: ["conversation"],
  importance: 0.3,
  metadata: { source: source("t1", binding.sessionId) },
});
const factOf = (scope: Scope, binding: Binding, turnId: string) => ({
  ...binding,
  scope,
  kind: "semantic" as const,
  content: "Ana shared a contact detail",
  tags: ["conversation", "conversation-fact"],
  importance: 0.5,
  metadata: {
    source: source("t1", binding.sessionId),
    fact: {
      version: "omega-conversation-fact/v1",
      canonicalKey: JSON.stringify(["omega-conversation-fact/v1", "ana", "shared", CANARY]),
      subjectId: JSON.stringify(["conv-1", "participant", "ana"]),
      subject: "Ana",
      relation: "shared",
      object: CANARY,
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

const view = (store: MemoryStore): MemoryStore =>
  createTenantScopedMemoryStore(store, { ...viewer }, { tenancy: "multi-tenant" });
const bytesOf = async (opened: Opened, id: string) => ({
  record: JSON.stringify(
    (await opened.records()).filter((record) => (record as { id?: unknown }).id === id),
  ),
  entries: JSON.stringify((await opened.log()).filter((op) => op.memoryId === id)),
});
const viewIds = async (store: MemoryStore): Promise<string> =>
  JSON.stringify((await store.list()).map((record) => record.id).sort());
const reasonOf = (receipt: unknown): string => {
  const reason = (receipt as { auditVerificationReason?: unknown }).auditVerificationReason;
  return typeof reason === "string" ? reason : "";
};

describe.each(kinds)(
  "b1w-V1 %s store (multi-tenant), erase through an org-a/owner-a tenant view: another owner's or another unbound id's same-org fact naming the erased turn is COUNTED",
  (kind) => {
    for (const scope of scopes)
      for (const variant of variants) {
        it(`b1wv1 RED ${kind} ${scope} ${variant}: verified:false, the hidden fact stays byte-identical, nothing new readable through the view`, async () => {
          const opened = await open(kind);
          const t1 = await opened.store.put(turnOf(scope, viewer));
          const foreign = await opened.store.put(factOf(scope, foreignOf(variant, scope), t1.id));
          const tenant = view(opened.store as MemoryStore);
          const before = await bytesOf(opened, foreign.id);
          const viewBefore = await viewIds(tenant);
          expect(
            before.record,
            "fixture: the hidden fact is live and names the erased turn",
          ).toContain(t1.id);
          expect(
            viewBefore.includes(foreign.id),
            "fixture: the view does not list the hidden fact",
          ).toBe(false);
          const receipt = await verifiablyDeleteMemory(tenant, t1.id, { verifyAttempts: 1 });
          const after = await bytesOf(opened, foreign.id);
          expect.soft(receipt.found, "the erase did not find the target").toBe(true);
          expect
            .soft(
              receipt.verified,
              "DEFECT b1w-V1: verified:true through the view while a same-org fact of another owner / another unbound id names the erased turn (docs :868/:516 say it is counted)",
            )
            .toBe(false);
          expect
            .soft(
              after.record === before.record,
              "the erase removed or rewrote the hidden fact (a write beyond the view)",
            )
            .toBe(true);
          expect
            .soft(
              after.entries === before.entries,
              "the erase wrote the hidden fact's op-log entries",
            )
            .toBe(true);
          expect
            .soft(
              (await viewIds(tenant)).includes(foreign.id),
              "the hidden fact became readable through the view",
            )
            .toBe(false);
          const text = JSON.stringify(receipt);
          expect
            .soft(
              [foreign.id, CANARY, ...FOREIGN_MARKERS].some((value) => text.includes(value)),
              "the receipt names a value of the hidden fact",
            )
            .toBe(false);
          expect.soft(reasonOf(receipt).length > 0, "the receipt gives no reason").toBe(true);
          expect
            .soft(
              [foreign.id, t1.id, CANARY, ...FOREIGN_MARKERS].some((value) =>
                reasonOf(receipt).includes(value),
              ),
              "the reason names a value",
            )
            .toBe(false);
        });
      }

    for (const scope of scopes) {
      it(`b1wv1 control ${kind} ${scope}: through the view, the own-owner same-place fact is erased and the receipt verifies`, async () => {
        const opened = await open(kind);
        const t1 = await opened.store.put(turnOf(scope, viewer));
        const own = await opened.store.put(factOf(scope, viewer, t1.id));
        const receipt = await verifiablyDeleteMemory(view(opened.store as MemoryStore), t1.id, {
          verifyAttempts: 1,
        });
        expect
          .soft(
            (await bytesOf(opened, own.id)).record,
            "the own-owner derived fact survived the erase",
          )
          .toBe("[]");
        expect
          .soft(receipt, "the receipt did not verify")
          .toMatchObject({ found: true, verified: true });
      });

      it(`b1wv1 control ${kind} ${scope}: an ORG-B fact naming the erased turn is not counted through the org-a view (no cross-tenant oracle) and stays byte-identical`, async () => {
        const opened = await open(kind);
        const t1 = await opened.store.put(turnOf(scope, viewer));
        const foreign = await opened.store.put(
          factOf(scope, { ...viewer, orgId: "org-zz-b" }, t1.id),
        );
        const tenant = view(opened.store as MemoryStore);
        const before = await bytesOf(opened, foreign.id);
        const receipt = await verifiablyDeleteMemory(tenant, t1.id, { verifyAttempts: 1 });
        const after = await bytesOf(opened, foreign.id);
        expect
          .soft(receipt, "the org-a view's receipt changed because of an org-b record")
          .toMatchObject({ found: true, verified: true });
        expect.soft(after, "the erase wrote another org's fact").toEqual(before);
        expect
          .soft(
            JSON.stringify(receipt).includes(foreign.id) ||
              JSON.stringify(receipt).includes(CANARY),
            "the receipt names the org-b fact",
          )
          .toBe(false);
      });
    }
  },
);
