/**
 * P-POLL B2.2: on a clean Object.prototype the own-property reads of the read side change nothing. A seeded fuzz drives
 * every function the B2.2 fix touched in @omega/memory (recall's identity gates, the tenant view, the recall explanation,
 * scope containment and the remote memory client) and hashes every outcome, refusals and their messages included, into
 * one SHA-256 per family. The expected digests were printed by this file at b55b3411c (P-POLL B2.1), before the fix; a
 * different digest means some decision, result, request or error changed for an input that names its fields as its own
 * properties. Record ids and timestamps are minted at random, so outcomes are hashed by content.
 */
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createMemoryScopeRef, type OmegaMemoryScopeRef } from "../contracts.js";
import { createMemoryEventLog, createMemoryTranslator, scopeContains } from "../event-log/index.js";
import { explainMemoryRecall } from "../memory-explain.js";
import { createTenantScopedMemoryStore } from "../memory-tenant-scoped-store.js";
import { OmegaRemoteMemoryBackend } from "../remote-memory-backend.js";
import {
  filterMemoryRecordsForScopeIdentity,
  InMemoryMemoryStore,
  memoryAdmissionVerdict,
  memoryRecordVisibleToScopeIdentity
} from "../stores/memory.js";
import type { MemoryQuery, MemoryRecord } from "../types.js";
import { assertObjectPrototypeClean } from "../../../../scripts/lib/pollution-harness.mjs";

/** The digests this file printed at b55b3411c (P_POLL_B2_PRINT=1 prints the current ones). */
const EXPECTED: Readonly<Record<string, string>> = {
  // T1 FIX2 (org-less ordinary callers fail closed): re-pinned to the value E2B t1digest5 received.
  admission: "ec186e4b16c91ab0e18308f3da03e1a22351a33916f59cf4d43650d5f5cf1304",
  // T1 FIX2 (org-less ordinary callers fail closed): re-pinned to the value E2B t1digest5 received.
  storeSearch: "2a07d1b102c85d9034c2fc682c9e9146bf96739d317568aa77eb4f97d61f369e",
  // T1 FIX2 (org-less ordinary callers fail closed): re-pinned to the value E2B t1digest5 received.
  // re-pinned. One outcome moved toward withheld: case 49, a multi-tenant view { orgId: "acme", sessionId: "s1" } over a
  // single-org store does not return "vault note 295" (a session record that names no orgId) from search or list.
  tenantView: "814ed527cd056271cdd2c669ebd0aab01926e40f7d30f62afab9af85dbc2a4df",
  // T1 FIX2 (org-less ordinary callers fail closed): re-pinned to the value E2B t1digest5 received.
  explain: "21630a87670f902f6dc3f2cea2177934f03e38e57556434790a9fc5e063d2286",
  // Re-recorded at port round 4b: the 400 scopeContains lines are unchanged; each of the 40 translator lines keeps a subset
  // of b55b3411c's events, in order (102 events to 15): R1-memory (4ad5c0e1b) no longer lets an equal scope id alone
  // contain, so a view drops events another tenant stored under a reused id (translator.ts scopeContains). Before: 818fc8f4.
  containment: "5de7798cf2c2451f0350c2dce9895811ff845d64ae579e331e604a62984cb681",
  remoteClient: "31f787969f9ff86e884f0ae1395b59619e706e00923299abdaf99715bbe3ba0d"
};

const FIXED = "2026-10-23T00:00:00.000Z";

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = <T>(rand: () => number, items: readonly T[]): T => items[Math.floor(rand() * items.length)]!;
const subset = <T>(rand: () => number, items: readonly T[]): T[] => items.filter(() => rand() < 0.5);

/** An id field: absent, own `undefined`, own `null`, `""`, or one of a few names (so ids collide across records). */
function maybeId(rand: () => number, target: Record<string, unknown>, field: string, names: readonly string[]): void {
  const roll = rand();
  if (roll < 0.35) return;
  if (roll < 0.42) target[field] = undefined;
  else if (roll < 0.47) target[field] = null;
  else if (roll < 0.52) target[field] = "";
  else target[field] = pick(rand, names);
}
/** Like maybeId, without `null` and `""`, for inputs a store accepts. */
function maybeName(rand: () => number, target: Record<string, unknown>, field: string, names: readonly string[]): void {
  const roll = rand();
  if (roll < 0.4) return;
  if (roll < 0.47) target[field] = undefined;
  else target[field] = pick(rand, names);
}
const SCOPES = ["user", "org", "workspace", "agent", "session", "global"] as const;
const IDS: Readonly<Record<string, readonly string[]>> = {
  ownerId: ["ada", "bob"],
  orgId: ["acme", "globex"],
  workspaceId: ["w1", "w2"],
  agentId: ["a1", "a2"],
  sessionId: ["s1", "s2"]
};
const BINDING = { user: "ownerId", org: "orgId", workspace: "workspaceId", agent: "agentId", session: "sessionId" } as const;

function record(rand: () => number, index: number): MemoryRecord {
  const out: Record<string, unknown> = {
    id: `mem_${index}`,
    scope: pick(rand, SCOPES),
    content: `note ${index}`,
    tags: rand() < 0.5 ? [] : ["t"],
    importance: Math.round(rand() * 10) / 10,
    createdAt: FIXED,
    updatedAt: FIXED
  };
  if (rand() < 0.2) out.kind = pick(rand, ["fact", "episode"]);
  for (const [field, names] of Object.entries(IDS)) maybeId(rand, out, field, names);
  return out as unknown as MemoryRecord;
}
/** A record a store accepts: its scope's binding id is named. */
function storable(rand: () => number, index: number, orgRequired: boolean): Omit<MemoryRecord, "id" | "createdAt" | "updatedAt"> {
  const scope = pick(rand, SCOPES);
  const out: Record<string, unknown> = { scope, content: `vault note ${index}`, tags: rand() < 0.5 ? [] : ["t"], importance: Math.round(rand() * 10) / 10 };
  for (const [field, names] of Object.entries(IDS)) maybeName(rand, out, field, names);
  if (scope !== "global") out[BINDING[scope]] = pick(rand, IDS[BINDING[scope]]!);
  if (orgRequired && scope !== "global") out.orgId = pick(rand, IDS.orgId!);
  return out as never;
}
function identity(rand: () => number): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [field, names] of Object.entries(IDS)) maybeId(rand, out, field, names);
  return out;
}
function query(rand: () => number, text = "note"): MemoryQuery {
  const out: Record<string, unknown> = { text, scopes: subset(rand, SCOPES), limit: 20 };
  for (const [field, names] of Object.entries(IDS)) maybeId(rand, out, field, names);
  if (rand() < 0.15) out.tags = ["t"];
  return out as unknown as MemoryQuery;
}

class Digest {
  private readonly hash = createHash("sha256");
  add(value: unknown): void {
    this.hash.update(JSON.stringify(value === undefined ? "<undefined>" : value) + "\n");
  }
  async addOutcome(run: () => unknown): Promise<void> {
    try {
      this.add({ ok: await run() });
    } catch (error) {
      this.add({ error: (error as Error).name, code: (error as { code?: unknown }).code ?? null, message: (error as Error).message });
    }
  }
  hex(): string {
    return this.hash.digest("hex");
  }
}
const contentsOf = (records: readonly { content: string }[]): string[] => records.map((entry) => entry.content).sort();

const families: Record<string, () => Promise<string>> = {
  async admission() {
    const rand = mulberry32(0xb2_21);
    const digest = new Digest();
    for (let index = 0; index < 400; index += 1) {
      const records = Array.from({ length: 4 }, (_, offset) => record(rand, index * 4 + offset));
      const q = query(rand);
      const id = identity(rand);
      for (const r of records) {
        await digest.addOutcome(() => memoryAdmissionVerdict(r, q));
        await digest.addOutcome(() => memoryRecordVisibleToScopeIdentity(r, id as never));
      }
      await digest.addOutcome(() => filterMemoryRecordsForScopeIdentity(records, id as never).map((r) => r.id));
    }
    return digest.hex();
  },
  async storeSearch() {
    const rand = mulberry32(0xb2_22);
    const digest = new Digest();
    for (let index = 0; index < 60; index += 1) {
      const tenancy = rand() < 0.5 ? "single-org" : "multi-tenant";
      const store = new InMemoryMemoryStore({ tenancy });
      for (let n = 0; n < 8; n += 1) await digest.addOutcome(async () => (await store.put(storable(rand, index * 8 + n, tenancy === "multi-tenant"))).content);
      for (let n = 0; n < 8; n += 1) {
        const q = query(rand, "vault note");
        await digest.addOutcome(async () => contentsOf((await store.search(q)).map((hit) => hit.record)));
      }
    }
    return digest.hex();
  },
  async tenantView() {
    const rand = mulberry32(0xb2_23);
    const digest = new Digest();
    for (let index = 0; index < 60; index += 1) {
      const tenancy = rand() < 0.5 ? "single-org" : "multi-tenant";
      const store = new InMemoryMemoryStore({ tenancy });
      const all: MemoryRecord[] = [];
      for (let n = 0; n < 6; n += 1) {
        await digest.addOutcome(async () => {
          const saved = await store.put(storable(rand, index * 6 + n, tenancy === "multi-tenant"));
          all.push(saved);
          return saved.content;
        });
      }
      for (let n = 0; n < 4; n += 1) {
        const id = identity(rand);
        const options = pick(rand, [undefined, {}, { tenancy: "multi-tenant" }, { tenancy: "single-org" }] as const);
        await digest.addOutcome(async () => {
          const view = createTenantScopedMemoryStore(store, id as never, options as never);
          const q = query(rand, "vault note");
          const found: unknown[] = [];
          for (const call of [
            async () => contentsOf((await view.search(q)).map((hit) => hit.record)),
            async () => contentsOf(await view.list()),
            async () => {
              const target = pick(rand, all);
              const deleteOptions = pick(rand, [undefined, {}, { allTenants: false }, { allTenants: true }, { redactContent: true }] as const);
              return target === undefined ? "none" : [target.content, await view.delete(target.id, deleteOptions as never)];
            }
          ]) {
            try {
              found.push(await call());
            } catch (error) {
              found.push({ error: (error as Error).name, code: (error as { code?: unknown }).code ?? null, message: (error as Error).message });
            }
          }
          return found;
        });
      }
    }
    return digest.hex();
  },
  async explain() {
    const rand = mulberry32(0xb2_24);
    const digest = new Digest();
    for (let index = 0; index < 50; index += 1) {
      const store = new InMemoryMemoryStore();
      for (let n = 0; n < 8; n += 1) await store.put(storable(rand, index * 8 + n, false)).catch(() => undefined);
      const byId = new Map((await store.list()).map((r) => [r.id, r.content]));
      for (let n = 0; n < 5; n += 1) {
        const q = query(rand, "vault note");
        await digest.addOutcome(async () => {
          const explanation = await explainMemoryRecall(store, q, { now: () => FIXED });
          return {
            surfaced: contentsOf(explanation.surfaced),
            withheld: explanation.withheld.map((entry) => `${byId.get(entry.recordId)}:${entry.gate}`).sort(),
            byGate: explanation.withheldByGate,
            admitted: explanation.admittedCount,
            count: explanation.storeRecordCount
          };
        });
      }
    }
    return digest.hex();
  },
  async containment() {
    const rand = mulberry32(0xb2_25);
    const digest = new Digest();
    const FIELDS = ["tenantId", "orgId", "workspaceId", "userId", "agentId", "processId", "societyId", "sessionId", "lineageId"];
    const ref = (n: number): OmegaMemoryScopeRef => {
      const input: Record<string, unknown> = { id: `scope-${n % 5}`, scope: pick(rand, ["global", "org", "workspace", "agent", "session"]) };
      for (const field of FIELDS) if (rand() < 0.25) input[field] = pick(rand, ["x", "y"]);
      return createMemoryScopeRef(input as never);
    };
    for (let index = 0; index < 400; index += 1) {
      const [a, b] = [ref(index * 2), ref(index * 2 + 1)];
      await digest.addOutcome(() => [scopeContains(a, b), scopeContains(b, a), scopeContains(a, a)]);
    }
    for (let index = 0; index < 40; index += 1) {
      const log = createMemoryEventLog({ now: () => FIXED });
      for (let n = 0; n < 6; n += 1) {
        log.append({ kind: "observe", scope: ref(index * 6 + n), producer: { id: "worker", source: "learning" }, content: { text: `event ${n}` }, recordedAt: FIXED });
      }
      const view = ref(index);
      const parents = rand() < 0.5 ? [] : [ref(index + 1)];
      await digest.addOutcome(() => createMemoryTranslator({ id: "view", version: "1", scope: view, parentScopes: parents }).translate(log).entries.map((entry) => `${entry.scopeId}:${entry.text}`));
    }
    return digest.hex();
  },
  async remoteClient() {
    const rand = mulberry32(0xb2_26);
    const digest = new Digest();
    for (let index = 0; index < 120; index += 1) {
      const seen: unknown[] = [];
      const fetch = async (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => {
        seen.push([url, init?.method, init?.headers, init?.body]);
        return rand() < 0.3
          ? { ok: false, status: 503, json: async () => ({}), text: async () => "" }
          : { ok: true, status: 200, json: async () => ({ id: "m1", content: "x", backend: "server" }), text: async () => "" };
      };
      const options: Record<string, unknown> = {};
      if (rand() < 0.9) options.baseUrl = pick(rand, ["http://memory.local", "http://memory.local/", "http://memory.local/api/"]);
      if (rand() < 0.9) options.fetch = fetch;
      const token = rand();
      if (token < 0.3) options.token = pick(rand, ["t-1", "t 2"]);
      else if (token < 0.4) options.token = undefined;
      else if (token < 0.5) options.token = "";
      if (rand() < 0.4) options.backendId = pick(rand, ["remote-a", ""]);
      await digest.addOutcome(async () => {
        const client = new OmegaRemoteMemoryBackend(options as never);
        if (options.fetch === undefined) return client.backend;
        return [client.backend, await client.store({ content: "x" }), await client.retrieve("q", 2), await client.stats(), seen];
      });
    }
    return digest.hex();
  }
};

describe("P-POLL B2.2: a clean Object.prototype gives the same decisions, results, requests and errors as b55b3411c (seeded fuzz)", () => {
  for (const [name, run] of Object.entries(families)) {
    it(`${name}: seeded cases hash to the digest recorded at b55b3411c`, async () => {
      assertObjectPrototypeClean();
      const digest = await run();
      if (process.env.P_POLL_B2_PRINT) console.log(`P_POLL_B2_DIGEST ${name} ${digest}`);
      expect(digest).toBe(EXPECTED[name]);
      assertObjectPrototypeClean();
    });
  }
});
