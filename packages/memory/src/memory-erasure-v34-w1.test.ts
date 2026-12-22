import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import {
  FileMemoryStore,
  InMemoryMemoryStore,
  type MemoryOperation,
  type MemoryStore,
} from "./stores/memory.js";

// v3.4 (RED agent, item w1 = P2 bar3-W1, STEER 1 (b)). Evidence class: deterministic fixtures through the public entry point E1,
// verifiablyDeleteMemory(administrator(store), id) (no model, no network). The APIs used exist at REL and at the start head 42771515.
//
// Defect at the start head: the erasurePositivelyPlaced `exact` branch (memory-audit-erasure-copy.ts:211) compares only the id the scope
// binds, so the P1-10 fact erase (memory-deletion.ts:348-361) DELETES a same-org conversation fact of ANOTHER OWNER on a session, agent or
// workspace scope (where ownerId is not the bound id) when that fact names the erased record as a source. That is a new write vs V31 and REL
// (ruling A.1: positive placement only; ruling D). The receipt then reads verified:true.
//
// Expected once fixed (STEER 1 (b), binding): the WRITE stays on the V31 full compare (scope + org + every id + owner), so the other owner's
// record and its op-log entries stay BYTE-IDENTICAL; resid-P110-exact is closed by COUNTING, so the receipt reads verified:false with a
// value-free reason. Positive control: the erased record's OWN-owner same-scope fact (all ids equal) is still erased, receipt verified:true.
// Messages are value-free (booleans only). Synthetic canary only.

const OBJECT_CANARY = "ZZV34_W1_SYNTH_CANARY";
const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});
const admin = { allTenants: true as const, actor: { userId: "fixture-administrator" } };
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
const base: Binding = {
  orgId: "org-a",
  ownerId: "owner-a",
  workspaceId: "ws-a",
  agentId: "agent-a",
  sessionId: "session-a",
};
const otherOwner: Binding = { ...base, ownerId: "owner-b" };

async function open(
  kind: Kind,
): Promise<{ store: InMemoryMemoryStore | FileMemoryStore; log(): Promise<MemoryOperation[]> }> {
  if (kind === "inmemory") {
    const store = new InMemoryMemoryStore(options);
    return { store, log: () => store.listOperations() };
  }
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69v34-w1-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  const handle = () =>
    new FileMemoryStore(
      file,
      kind === "file-plain" ? { ...options, encryption: false as const } : { ...options },
    );
  return { store: handle(), log: () => handle().listOperations() };
}

function administrator(store: InMemoryMemoryStore | FileMemoryStore): MemoryStore {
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
      canonicalKey: JSON.stringify(["omega-conversation-fact/v1", "ana", "shared", OBJECT_CANARY]),
      subjectId: JSON.stringify(["conv-1", "participant", "ana"]),
      subject: "Ana",
      relation: "shared",
      object: OBJECT_CANARY,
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

const liveJson = async (
  store: InMemoryMemoryStore | FileMemoryStore,
  id: string,
): Promise<string> =>
  JSON.stringify(
    (await store.list(undefined, { allTenants: true })).filter((record) => record.id === id),
  );
const entriesOf = (log: readonly MemoryOperation[], id: string): string =>
  JSON.stringify(log.filter((op) => op.memoryId === id));
const reasonOf = (receipt: unknown): string => {
  const reason = (receipt as { auditVerificationReason?: unknown }).auditVerificationReason;
  return typeof reason === "string" ? reason : "";
};

describe.each(kinds)(
  "%s store (multi-tenant) E1: the P1-10 fact erase never removes another owner's same-org fact (bar3-W1)",
  (kind) => {
    for (const scope of scopes) {
      it(`w1 RED ${kind} ${scope} scope E1: a same-org fact of ANOTHER OWNER naming the erased id stays byte-identical, the own-owner fact is erased, receipt verified:false`, async () => {
        const opened = await open(kind);
        const t1 = await opened.store.put(turnOf(scope, base));
        const own = await opened.store.put(factOf(scope, base, t1.id));
        const foreign = await opened.store.put(factOf(scope, otherOwner, t1.id));
        const before = {
          record: await liveJson(opened.store, foreign.id),
          entries: entriesOf(await opened.log(), foreign.id),
        };
        expect(
          before.record,
          "fixture: the other owner's fact is live and names the erased turn",
        ).toContain(t1.id);
        const receipt = await verifiablyDeleteMemory(administrator(opened.store), t1.id, {
          verifyAttempts: 1,
        });
        const after = {
          record: await liveJson(opened.store, foreign.id),
          entries: entriesOf(await opened.log(), foreign.id),
        };
        expect
          .soft(
            after.record === before.record,
            "DEFECT bar3-W1: the erase removed or rewrote another owner's same-org fact",
          )
          .toBe(true);
        expect
          .soft(
            after.entries === before.entries,
            "DEFECT bar3-W1: the erase wrote another owner's op-log entries",
          )
          .toBe(true);
        expect
          .soft(
            (await liveJson(opened.store, own.id)) === "[]",
            "positive control: the erased record's own-owner fact survived",
          )
          .toBe(true);
        expect.soft(receipt.found, "the erase did not find the target").toBe(true);
        expect
          .soft(
            receipt.verified,
            "resid-P110-exact: verified:true while another owner's same-scope fact naming the erased id is live (must be counted)",
          )
          .toBe(false);
        expect.soft(reasonOf(receipt).length > 0, "the receipt gives no reason").toBe(true);
        expect
          .soft(
            [OBJECT_CANARY, t1.id, foreign.id, "owner-b"].some((value) =>
              reasonOf(receipt).includes(value),
            ),
            "the reason names a value",
          )
          .toBe(false);
      });

      it(`w1 positive control ${kind} ${scope} scope E1: the own-owner same-scope fact (every id equal) is erased, receipt verified:true`, async () => {
        const opened = await open(kind);
        const t1 = await opened.store.put(turnOf(scope, base)),
          own = await opened.store.put(factOf(scope, base, t1.id));
        const receipt = await verifiablyDeleteMemory(administrator(opened.store), t1.id, {
          verifyAttempts: 1,
        });
        expect
          .soft(
            (await liveJson(opened.store, own.id)) === "[]",
            "the own-owner derived fact survived the erase",
          )
          .toBe(true);
        expect
          .soft(receipt, "the receipt did not verify")
          .toMatchObject({ found: true, verified: true });
      });
    }
  },
);
