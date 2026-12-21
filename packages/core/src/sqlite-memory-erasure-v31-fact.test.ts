/**
 * v3.1 STEER 2 item 5, SQLite: (s1) a derived conversation fact the erase could not reach keeps the receipt at verified:false with
 * its value-free reason; (s2) a fact that names the erased turn ONLY in metadata.fact.sourceSpans[].recordId is found and erased.
 * Default single-org tenancy and a configured multi-tenant store with orgId on every record. Synthetic fixtures; no network.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory, type MemoryStore } from "@omega/memory";
import { SqliteMemoryStore } from "./index.js";

const CANARY = "OME69V31_FACT_CANARY_ana_contact_5521";
const dirs: string[] = [];
const stores: { close(): void }[] = [];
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

type Mode = "single-org" | "multi-tenant";
const binding = (mode: Mode) => ({
  ...(mode === "multi-tenant" ? { orgId: "org-a" } : {}),
  ownerId: "owner-a",
  agentId: "agent-a",
  sessionId: "session-a",
});

async function open(mode: Mode): Promise<SqliteMemoryStore> {
  const dir = await mkdtemp(join(tmpdir(), "omega-ome69v31-fact-"));
  dirs.push(dir);
  const store = await SqliteMemoryStore.open(
    join(dir, "mem.db"),
    mode === "multi-tenant" ? { tenancy: "multi-tenant" } : {},
  );
  stores.push(store);
  return store;
}

function administrator(store: SqliteMemoryStore): MemoryStore {
  return new Proxy(store as unknown as MemoryStore, {
    get(inner, key) {
      if (key === "list")
        return (scope: Parameters<MemoryStore["list"]>[0]) =>
          inner.list(scope, { allTenants: true });
      if (key === "delete")
        return (id: string, opts: Parameters<MemoryStore["delete"]>[1]) =>
          inner.delete(id, {
            ...opts,
            allTenants: true,
            actor: { userId: "fixture-administrator" },
          });
      const held = Reflect.get(inner, key);
      return typeof held === "function" ? held.bind(inner) : held;
    },
  });
}

const turn = (mode: Mode) => ({
  ...binding(mode),
  scope: "session" as const,
  kind: "episodic" as const,
  content: "Ana shared her contact detail for the trip",
  tags: ["conversation"],
  importance: 0.3,
});
function fact(mode: Mode, turnId: string, spansOnly: boolean) {
  return {
    ...binding(mode),
    scope: "session" as const,
    kind: "semantic" as const,
    content: "Ana shared a contact detail",
    tags: ["conversation", "conversation-fact"],
    importance: 0.5,
    metadata: {
      fact: {
        version: "omega-conversation-fact/v1",
        subject: "Ana",
        relation: "shared",
        object: CANARY,
        assertionStatus: "asserted",
        negated: false,
        event: false,
        sourceRecordIds: spansOnly ? [] : [turnId],
        sourceTurnIds: ["t1"],
        sourceSpans: [{ recordId: turnId, turnId: "t1", start: 0, end: 10, quote: "Ana shared" }],
      },
    },
  };
}

describe("v3.1: SQLite derived-fact erase", () => {
  for (const mode of ["single-org", "multi-tenant"] as const) {
    it(`(s1) ${mode}: a surviving derived fact keeps verified:false with the value-free reason`, async () => {
      const store = await open(mode);
      const t1 = await store.put(turn(mode) as never);
      const f1 = await store.put(fact(mode, t1.id, false) as never);
      const admin = administrator(store);
      const guarded = new Proxy(admin, {
        get(inner, key) {
          if (key === "delete")
            return async (id: string, opts: Parameters<MemoryStore["delete"]>[1]) =>
              id === f1.id ? false : inner.delete(id, opts);
          const held = Reflect.get(inner, key);
          return typeof held === "function" ? held.bind(inner) : held;
        },
      });
      const receipt = await verifiablyDeleteMemory(guarded, t1.id, {
        verifyAttempts: 1,
        verifyRetryDelayMs: 0,
      });
      expect(
        (await store.list(undefined, { allTenants: true } as never)).some(
          (record) => record.id === f1.id,
        ),
        "fixture: the fact's delete was refused",
      ).toBe(true);
      expect(
        {
          verified: receipt.verified,
          reason: /conversation fact derived from the erased record/.test(
            String(receipt.auditVerificationReason ?? ""),
          ),
        },
        "a receipt read verified:true over a surviving SQLite fact that names the erased turn",
      ).toEqual({ verified: false, reason: true });
      expect(JSON.stringify(receipt)).not.toContain(CANARY);
      expect(JSON.stringify(receipt)).not.toContain(f1.id);
    });

    it(`(s2) ${mode}: a fact that names the turn only in sourceSpans[].recordId is found and erased`, async () => {
      const store = await open(mode);
      const t1 = await store.put(turn(mode) as never);
      const f1 = await store.put(fact(mode, t1.id, true) as never);
      const receipt = await verifiablyDeleteMemory(administrator(store), t1.id, {
        verifyAttempts: 1,
        verifyRetryDelayMs: 0,
      });
      const ids = new Set(
        (await store.list(undefined, { allTenants: true } as never)).map((record) => record.id),
      );
      expect(
        { factLive: ids.has(f1.id), verified: receipt.verified },
        "a fact naming the turn only in sourceSpans was not reached",
      ).toEqual({ factLive: false, verified: true });
    });
  }
});
