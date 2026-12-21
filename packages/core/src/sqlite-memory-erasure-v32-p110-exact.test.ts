import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory, type MemoryOperation, type MemoryStore } from "@omega/memory";
import { SqliteMemoryStore } from "./index.js";

// v3.2 (RED agent, item resid-P110-exact) on SQLite: the same cases as packages/memory/src/memory-erasure-v32-p110-exact.test.ts for
// SqliteMemoryStore (multi-tenant). Evidence class: deterministic fixtures through the public entry point E1, verifiablyDeleteMemory(administrator(store), id).
//
// Rule under test: the P1-10 fact rule compares BOUND ids only. A scope binds one id (user: ownerId, workspace: workspaceId, agent: agentId,
// session: sessionId; org and global bind none). A conversation fact of the erased record's own organization and scope kind, whose BOUND id
// equals the erased record's, is derived from the erased record's tenant whatever it holds in the ids the scope does not bind (a workspaceId or
// an agentId on a user-scope record). At the start head the exact rule compares all six parts, so such a fact survives the erase and the receipt
// reads verified:true (REVIEW resid-P110-exact).
//
// DECISION STATED HERE: the expected outcome is that the fact IS ERASED (not live after the erase, receipt verified:true). A second case per
// row states the floor that holds under any fix: a receipt does not read verified:true while that fact is still live (if a fact cannot be placed
// it must fail closed). A fact whose BOUND id differs (another owner on a user-scope record, another workspace on a workspace-scope record, ...)
// is not erased and is byte-identical afterwards; per Q3 (fi-security 2ae5774b) a same-org other owner's user-scope fact is counted (verified:false), in the other scopes such a fact is not counted (verified:true). A fact of another organization is untouched too.
// Messages are value-free (booleans only).

const OBJECT_CANARY = "V32_P110_EXACT_fact_object_ana_private_4471";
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
const T = { timeout: 60_000 };
const admin = { allTenants: true as const, actor: { userId: "fixture-administrator" } };
const options = { tenancy: "multi-tenant" as const };
type Scope = "user" | "workspace" | "agent" | "session";
type IdName = "ownerId" | "workspaceId" | "agentId" | "sessionId";
type Binding = {
  orgId: string;
  ownerId: string;
  workspaceId: string;
  agentId: string;
  sessionId: string;
};
const BOUND: Record<Scope, IdName> = {
  user: "ownerId",
  workspace: "workspaceId",
  agent: "agentId",
  session: "sessionId",
};
const ALL_IDS: readonly IdName[] = ["ownerId", "workspaceId", "agentId", "sessionId"];
const base: Binding = {
  orgId: "org-a",
  ownerId: "owner-a",
  workspaceId: "ws-a",
  agentId: "agent-a",
  sessionId: "session-a",
};

type Opened = { store: SqliteMemoryStore; log(): Promise<MemoryOperation[]> };
async function open(): Promise<Opened> {
  const dir = await mkdtemp(join(tmpdir(), "omega-ome69v32-p110-sqlite-"));
  dirs.push(dir);
  const path = join(dir, "mem.db");
  const store = await SqliteMemoryStore.open(path, options);
  stores.push(store);
  const log = async (): Promise<MemoryOperation[]> => {
    const fresh = await SqliteMemoryStore.open(path, options);
    try {
      return await fresh.listOperations();
    } finally {
      fresh.close();
    }
  };
  return { store, log };
}

function administrator(store: SqliteMemoryStore): MemoryStore {
  return new Proxy(store as unknown as MemoryStore, {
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

const liveJson = async (store: SqliteMemoryStore, id: string): Promise<string> =>
  JSON.stringify(
    (await store.list(undefined, { allTenants: true })).filter((record) => record.id === id),
  );
const entriesOf = (log: readonly MemoryOperation[], id: string): string =>
  JSON.stringify(log.filter((op) => op.memoryId === id));

describe("SqliteMemoryStore (multi-tenant): the P1-10 fact rule compares bound ids only (resid-P110-exact)", () => {
  const kind = "sqlite";
  for (const scope of Object.keys(BOUND) as Scope[]) {
    const bound = BOUND[scope];
    const unbound = ALL_IDS.filter((name) => name !== bound);

    // Positive control: every id equal (the exact rule's one accepted shape) is erased at every commit, and the receipt verifies.
    it(
      `v32 positive control P1-10 ${kind} ${scope} scope E1: a fact whose six parts equal the erased record's is erased, receipt verified:true`,
      T,
      async () => {
        const opened = await open();
        const t1 = await opened.store.put(turnOf(scope, base)),
          f1 = await opened.store.put(factOf(scope, base, t1.id));
        const receipt = await verifiablyDeleteMemory(administrator(opened.store), t1.id, {
          verifyAttempts: 1,
        });
        expect
          .soft(
            (await liveJson(opened.store, f1.id)) === "[]",
            "the identical-binding derived fact survived the erase",
          )
          .toBe(true);
        expect
          .soft(receipt, "the receipt did not verify")
          .toMatchObject({ found: true, verified: true });
      },
    );

    for (const id of unbound) {
      const differing: Binding = { ...base, [id]: `${base[id]}-other` };
      it(
        `resid-P110-exact ${kind} ${scope} scope E1 verifiablyDeleteMemory: a same-org same-scope fact that differs only in the unbound ${id} IS NOT ERASED and is counted, receipt verified:false (v3.4 W1)`,
        T,
        async () => {
          const opened = await open();
          const t1 = await opened.store.put(turnOf(scope, base)),
            f1 = await opened.store.put(factOf(scope, differing, t1.id));
          expect(
            await liveJson(opened.store, f1.id),
            "fixture: the fact is live and names the erased turn as a source",
          ).toContain(t1.id);
          const receipt = await verifiablyDeleteMemory(administrator(opened.store), t1.id, {
            verifyAttempts: 1,
          });
          expect
            .soft(
              (await liveJson(opened.store, f1.id)) === "[]",
              `v3.4 W1: the erase removed a fact that differs in the unbound ${id} (the write is the full V31 compare)`,
            )
            .toBe(false);
          expect
            .soft(
              receipt,
              "v3.4 W1: the unerased fact in the caller's scope by ids was not counted",
            )
            .toMatchObject({ found: true, verified: false });
        },
      );

      it(
        `resid-P110-exact floor ${kind} ${scope} scope E1: a fact that differs only in the unbound ${id} does not leave the receipt at verified:true while it is live`,
        T,
        async () => {
          const opened = await open();
          const t1 = await opened.store.put(turnOf(scope, base)),
            f1 = await opened.store.put(factOf(scope, differing, t1.id));
          const receipt = await verifiablyDeleteMemory(administrator(opened.store), t1.id, {
            verifyAttempts: 1,
          });
          const factLive = (await liveJson(opened.store, f1.id)) !== "[]";
          expect
            .soft(
              { factLive, verified: receipt.verified },
              "verified:true over a live derived fact of the erased record's own tenant and scope",
            )
            .not.toEqual({ factLive: true, verified: true });
        },
      );
    }

    // A fact whose BOUND id differs belongs to another owner, workspace, agent or session: not erased; counted in user scope only (Q3: another owner's fact in the same organization).
    it(
      `v32 positive control P1-10 ${kind} ${scope} scope E1: a same-org fact whose bound ${bound} differs is untouched, and counted in user scope only (Q3)`,
      T,
      async () => {
        const opened = await open();
        const t1 = await opened.store.put(turnOf(scope, base));
        const foreign = await opened.store.put(
          factOf(scope, { ...base, [bound]: `${base[bound]}-other` }, t1.id),
        );
        const before = [
          await liveJson(opened.store, foreign.id),
          entriesOf(await opened.log(), foreign.id),
        ];
        const receipt = await verifiablyDeleteMemory(administrator(opened.store), t1.id, {
          verifyAttempts: 1,
        });
        expect
          .soft(
            [
              await liveJson(opened.store, foreign.id),
              entriesOf(await opened.log(), foreign.id),
            ] as const,
            "the erase wrote or removed another tenant's fact",
          )
          .toEqual(before);
        expect
          .soft(
            receipt,
            "a fact of another bound id: the receipt does not follow Q3 (counted in user scope only)",
          )
          .toMatchObject({ found: true, verified: scope !== "user" }); // v3.7 item 4 (b2wn1-user-scope-count, lead steer): in user scope the bound id is the owner, and a same-org other owner's fact is counted (verified:false), never written
      },
    );

    it(
      `v32 positive control P1-10 ${kind} ${scope} scope E1: a fact of another organization (same ids) is untouched and not counted`,
      T,
      async () => {
        const opened = await open();
        const t1 = await opened.store.put(turnOf(scope, base));
        const foreign = await opened.store.put(factOf(scope, { ...base, orgId: "org-b" }, t1.id));
        const before = [
          await liveJson(opened.store, foreign.id),
          entriesOf(await opened.log(), foreign.id),
        ];
        const receipt = await verifiablyDeleteMemory(administrator(opened.store), t1.id, {
          verifyAttempts: 1,
        });
        expect
          .soft(
            [
              await liveJson(opened.store, foreign.id),
              entriesOf(await opened.log(), foreign.id),
            ] as const,
            "the erase wrote or removed another organization's fact",
          )
          .toEqual(before);
        expect
          .soft(receipt, "another organization's fact was counted against the receipt")
          .toMatchObject({ found: true, verified: true });
      },
    );
  }

  // The user-scope shape the review names: a different workspaceId or agentId on a user-scope record with the same owner, plus a different owner on the same scope kind.
  it(
    `resid-P110-exact ${kind} user scope E1 (review shape): a user-scope fact of owner-a with another workspace and another agent is not erased and is counted (v3.4 W1), a user-scope fact of owner-b is untouched and counted (Q3)`,
    T,
    async () => {
      const opened = await open();
      const t1 = await opened.store.put(turnOf("user", base));
      const sameOwner = await opened.store.put(
        factOf("user", { ...base, workspaceId: "ws-z", agentId: "agent-z" }, t1.id),
      );
      const otherOwner = await opened.store.put(
        factOf("user", { ...base, ownerId: "owner-b" }, t1.id),
      );
      const otherBefore = [
        await liveJson(opened.store, otherOwner.id),
        entriesOf(await opened.log(), otherOwner.id),
      ];
      const receipt = await verifiablyDeleteMemory(administrator(opened.store), t1.id, {
        verifyAttempts: 1,
      });
      expect
        .soft(
          (await liveJson(opened.store, sameOwner.id)) === "[]",
          "v3.4 W1: the erase removed a same-owner fact with another workspace and agent (the write is the full V31 compare)",
        )
        .toBe(false);
      expect
        .soft(
          [
            await liveJson(opened.store, otherOwner.id),
            entriesOf(await opened.log(), otherOwner.id),
          ] as const,
          "the erase touched another owner's fact",
        )
        .toEqual(otherBefore);
      expect
        .soft(receipt, "v3.4 W1: the unerased same-owner fact was not counted")
        .toMatchObject({ found: true, verified: false });
    },
  );
});
