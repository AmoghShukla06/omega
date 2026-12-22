import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  createTenantScopedMemoryStore,
  verifiablyDeleteMemory,
  type MemoryOperation,
  type MemoryStore,
} from "@omega/memory";
import { SqliteMemoryStore } from "./index.js";

// v3.6 (RED agent, item b1wv1 = P2 b1w-V1, review #17887 post 49429; fi-security ruling V36 item 2: PREFERRED code fix). SQLite twin
// of packages/memory/src/memory-erasure-v36-b1wv1.test.ts.
// Evidence class: deterministic fixtures through public entry points (verifiablyDeleteMemory over createTenantScopedMemoryStore on a
// SqliteMemoryStore, the store's own put/list/listOperations through a fresh handle). No model, no network. Synthetic canary only.
//
// Defect at BASE (= V34 = REL per the review): through a multi-tenant tenant view (org-a/owner-a/ws-a/agent-a/session-a), a same-org
// conversation fact that names the erased turn as a source but belongs to ANOTHER OWNER, or to the same owner with ANOTHER UNBOUND id, is left
// byte-identical and the receipt reads verified:true (the fact check runs over the view's list(), which hides it). Docs
// erasure-and-retention.md :868/:516 say it is counted.
// Expected once fixed: verified:false (counted in-store from the erased place, value-free, no write); the fact and its op-log entries stay
// BYTE-IDENTICAL; nothing new is readable through the view. Unbound-id variant: session/agent scope -> another workspaceId, workspace scope ->
// another agentId (the scope does not bind it; see the memory twin's header). Controls: own-owner fact erased + verified:true; an org-b fact
// is not counted through the org-a view and stays byte-identical.

const CANARY = "ZZV36_B1WV1_SQL_SYNTH_CANARY";
const T = { timeout: 60_000 };
const tenancy = { tenancy: "multi-tenant" as const };
const dirs: string[] = [];
const stores: SqliteMemoryStore[] = [];
afterAll(async () => {
  for (const store of stores) {
    try {
      store.close();
    } catch {
      /* closed by the test */
    }
  }
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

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

async function open() {
  const dir = await mkdtemp(join(tmpdir(), "omega-ome69v36-b1wv1-sqlite-"));
  dirs.push(dir);
  const path = join(dir, "mem.db");
  const store = await SqliteMemoryStore.open(path, tenancy);
  stores.push(store);
  const fresh = async <R>(read: (handle: SqliteMemoryStore) => Promise<R>): Promise<R> => {
    const handle = await SqliteMemoryStore.open(path, tenancy);
    try {
      return await read(handle);
    } finally {
      handle.close();
    }
  };
  return {
    store,
    log: () => fresh((handle) => handle.listOperations()),
    records: () => fresh((handle) => handle.list(undefined, { allTenants: true })),
  };
}
type Opened = Awaited<ReturnType<typeof open>>;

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

const view = (store: SqliteMemoryStore): MemoryStore =>
  createTenantScopedMemoryStore(store as unknown as MemoryStore, { ...viewer }, tenancy);
const bytesOf = async (opened: Opened, id: string) => ({
  record: JSON.stringify((await opened.records()).filter((record) => record.id === id)),
  entries: JSON.stringify((await opened.log()).filter((op: MemoryOperation) => op.memoryId === id)),
});
const viewIds = async (store: MemoryStore): Promise<string> =>
  JSON.stringify((await store.list()).map((record) => record.id).sort());
const reasonOf = (receipt: unknown): string => {
  const reason = (receipt as { auditVerificationReason?: unknown }).auditVerificationReason;
  return typeof reason === "string" ? reason : "";
};

describe("b1w-V1 sqlite store (multi-tenant), erase through an org-a/owner-a tenant view: another owner's or another unbound id's same-org fact naming the erased turn is COUNTED", () => {
  for (const scope of scopes)
    for (const variant of variants) {
      it(
        `b1wv1 RED sqlite ${scope} ${variant}: verified:false, the hidden fact stays byte-identical, nothing new readable through the view`,
        T,
        async () => {
          const opened = await open();
          const t1 = await opened.store.put(turnOf(scope, viewer));
          const foreign = await opened.store.put(factOf(scope, foreignOf(variant, scope), t1.id));
          const tenant = view(opened.store);
          const before = await bytesOf(opened, foreign.id);
          expect(
            before.record,
            "fixture: the hidden fact is live and names the erased turn",
          ).toContain(t1.id);
          expect(
            (await viewIds(tenant)).includes(foreign.id),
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
        },
      );
    }

  for (const scope of scopes) {
    it(
      `b1wv1 control sqlite ${scope}: through the view, the own-owner same-place fact is erased and the receipt verifies`,
      T,
      async () => {
        const opened = await open();
        const t1 = await opened.store.put(turnOf(scope, viewer));
        const own = await opened.store.put(factOf(scope, viewer, t1.id));
        const receipt = await verifiablyDeleteMemory(view(opened.store), t1.id, {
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
      },
    );

    it(
      `b1wv1 control sqlite ${scope}: an ORG-B fact naming the erased turn is not counted through the org-a view and stays byte-identical`,
      T,
      async () => {
        const opened = await open();
        const t1 = await opened.store.put(turnOf(scope, viewer));
        const foreign = await opened.store.put(
          factOf(scope, { ...viewer, orgId: "org-zz-b" }, t1.id),
        );
        const before = await bytesOf(opened, foreign.id);
        const receipt = await verifiablyDeleteMemory(view(opened.store), t1.id, {
          verifyAttempts: 1,
        });
        expect
          .soft(receipt, "the org-a view's receipt changed because of an org-b record")
          .toMatchObject({ found: true, verified: true });
        expect
          .soft(await bytesOf(opened, foreign.id), "the erase wrote another org's fact")
          .toEqual(before);
        expect
          .soft(
            JSON.stringify(receipt).includes(foreign.id) ||
              JSON.stringify(receipt).includes(CANARY),
            "the receipt names the org-b fact",
          )
          .toBe(false);
      },
    );
  }
});
