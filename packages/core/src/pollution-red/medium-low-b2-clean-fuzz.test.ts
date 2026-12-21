/**
 * P-POLL B2.4: on a clean Object.prototype the MEDIUM and LOW fixes change nothing in @omega/core. A seeded fuzz drives
 * every function the B2.4 fix touched here (core SqliteMemoryStore's tenancy columns, operation log, block JSON and
 * snapshot / export / projection filters; the SharedMemoryPlane fences; the runtime memory write screen; the embodied
 * slot key; the delegated-work artifact store's filter, record JSON, validator, session column and the team-optimization
 * reuse gate; the verified-memory promotion subject; the verified-tree input hash; the Vertex Vector Search stored-record
 * check) and hashes every outcome, refusals and their messages included, into one SHA-256 per family. The expected
 * digests were printed by this file at 92d890d09 (P-POLL B2.3), before the fix. Date is faked to one instant where the
 * family allows, and minted ids count up from zero in each family.
 */
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { assertObjectPrototypeClean } from "../../../../scripts/lib/pollution-harness.mjs";
import { createAgentSociety } from "../agent-communication.js";
import { omegaDelegatedWorkTeamOptimizationMemoryReuseRefusal } from "../delegated-work.js";
import {
  createOmegaDelegatedWorkArtifactRecord,
  filterOmegaDelegatedWorkArtifactRecords,
  isOmegaDelegatedWorkArtifactRecord,
  omegaDelegatedWorkArtifactRecordToJson
} from "../delegated-work-store.js";
import { EmbodiedLayeredMemory } from "../embodied-layered-memory.js";
import { buildMemoryPromotionSubject } from "../harness-os/promotion/adapters.js";
import { createAgentEndpoint, createOmegaWorktreeLease, SqliteOmegaDelegatedWorkArtifactStore } from "../index.js";
import { createVertexVectorSearchFakeService } from "../memory-vertex-vector-search-fake.js";
import { VertexVectorSearchMemoryStore } from "../memory-vertex-vector-search.js";
import { screenMemoryRecordForWrite } from "../runtime-memory-write-screen.js";
import { createSharedMemoryPlane } from "../shared-memory-plane.js";
import { SqliteMemoryStore } from "../sqlite.js";
import { inputHashOf } from "../verified-tree-memory.js";

/** The digests this file printed at 92d890d09 (P_POLL_B2_PRINT=1 prints the current ones). */
const EXPECTED: Readonly<Record<string, string>> = {
  sqliteStore: "bb9d2524ea6ea6055254dda78aac0ba3b139a965fa525969d86ce565d80fdcc3",
  // Re-recorded at port round 4b: 30 of 90 lines differ from 92d890d09's, all in screenMemoryRecordForWrite's result,
  // which R1-memory-b (eff58e7fb) routes through memory's screenMemoryRecordWrite: 29 lose `findings: 0`, and one screened
  // scope id is the record's orgId before its scope name (memory-store-write-gate.ts:101). Before: 3a05eb99.
  // Re-recorded for's untrusted recall header: 30 of 90 lines differ, every one EmbodiedLayeredMemory.recall's
  // context block, which now opens with the untrusted-data notice and gives each entry's text as one JSON string
  // (embodied-layered-memory.ts). The shared-plane and screen lines are byte-equal. Before: 5f4d654c.
  planesAndScreens: "f1dda82f2edfa42a489d85c14267ce9f5d6d1e6e2724627717a9d62c8443f428",
  delegatedWork: "859974d25693de2976eef5bb95bc549de5e1458c4499c448fc8233221aa8fe36",
  subjectsAndKeys: "82cb28c16f9dd50c9e7ad3e829a173f81a578ae85aed748257982a8461a5ebf0"
};

const FIXED = "2026-10-23T00:00:00.000Z";
const dirs: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});
async function scratch(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "p-poll-b2-4-core-fuzz-"));
  dirs.push(dir);
  return dir;
}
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
function maybe(rand: () => number, target: Record<string, unknown>, field: string, values: readonly unknown[], absent = 0.45): void {
  const roll = rand();
  if (roll < absent) return;
  if (roll < absent + 0.07) target[field] = undefined;
  else target[field] = pick(rand, values);
}
const SCOPES = ["user", "org", "workspace", "agent", "session", "global"] as const;
const IDS: Readonly<Record<string, readonly string[]>> = {
  ownerId: ["ada", "bob"], orgId: ["acme", "globex"], workspaceId: ["w1", "w2"], agentId: ["a1", "a2"], sessionId: ["s1", "s2"]
};
const BINDING = { user: "ownerId", org: "orgId", workspace: "workspaceId", agent: "agentId", session: "sessionId" } as const;

class Digest {
  private readonly hash = createHash("sha256");
  readonly tally = new Map<string, number>();
  add(value: unknown): void {
    this.hash.update(JSON.stringify(value === undefined ? "<undefined>" : value) + "\n");
  }
  async addOutcome(run: () => unknown): Promise<void> {
    try {
      this.add({ ok: await run() });
      this.tally.set("ok", (this.tally.get("ok") ?? 0) + 1);
    } catch (error) {
      this.add({ error: (error as Error).name, code: (error as { code?: unknown }).code ?? null, message: (error as Error).message });
      const key = `${(error as Error).name}: ${String((error as Error).message).slice(0, 90)}`;
      this.tally.set(key, (this.tally.get(key) ?? 0) + 1);
    }
  }
  hex(): string {
    if (process.env.P_POLL_B2_PRINT) console.log(`P_POLL_B2_TALLY ${JSON.stringify([...this.tally])}`);
    return this.hash.digest("hex");
  }
}
function fakeDate(): void {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(FIXED));
}
/** Minted ids (crypto.randomUUID) count up from zero in each family. */
function countedUuids(): void {
  let next = 0;
  vi.spyOn(globalThis.crypto, "randomUUID").mockImplementation(() => `00000000-0000-4000-8000-${(next++).toString(16).padStart(12, "0")}` as ReturnType<Crypto["randomUUID"]>);
}
function recordInput(rand: () => number, index: number): Record<string, unknown> {
  const scope = pick(rand, SCOPES);
  const out: Record<string, unknown> = { scope, content: pick(rand, ["deploy on fridays", "refunds need two approvers"]) + ` ${index}`, tags: rand() < 0.5 ? [] : ["t"], importance: Math.round(rand() * 10) / 10 };
  for (const [field, names] of Object.entries(IDS)) maybe(rand, out, field, names);
  if (scope !== "global") out[BINDING[scope]] = pick(rand, IDS[BINDING[scope]]!);
  return out;
}
function blockInput(rand: () => number, index: number): Record<string, unknown> {
  const out: Record<string, unknown> = { label: `block ${index}`, content: `content ${index}`, scope: pick(rand, ["agent", "workspace", "global"]), agentIds: rand() < 0.5 ? [] : [pick(rand, ["a1", "a2"])], tags: [] };
  maybe(rand, out, "ownerId", IDS.ownerId!);
  maybe(rand, out, "workspaceId", IDS.workspaceId!);
  maybe(rand, out, "namespace", ["ns1", "ns2"]);
  return out;
}
function projectionOptions(rand: () => number): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  maybe(rand, out, "scope", SCOPES, 0.6);
  maybe(rand, out, "agentId", IDS.agentId!, 0.6);
  maybe(rand, out, "ownerId", IDS.ownerId!, 0.6);
  maybe(rand, out, "workspaceId", IDS.workspaceId!, 0.6);
  maybe(rand, out, "namespace", ["ns1", "ns2"], 0.7);
  return out;
}

const families: Record<string, () => Promise<string>> = {
  // PP-45, PP-46, PP-47: the row's tenancy columns, the operation log, block JSON, and snapshot / export / projection.
  async sqliteStore() {
    fakeDate();
    const rand = mulberry32(0xb2411);
    const digest = new Digest();
    const { DatabaseSync } = await import("node:sqlite");
    const dir = await scratch();
    const actors = [undefined, {}, { agentId: "a1" }, { userId: "ada", metadata: { via: "fuzz" } }];
    for (let run = 0; run < 25; run += 1) {
      const file = path.join(dir, `memory-${run}.db`);
      const store = await SqliteMemoryStore.open(file);
      try {
        for (let index = 0; index < 5; index += 1) {
          const actor = pick(rand, actors);
          await digest.addOutcome(async () => (await store.put(recordInput(rand, index) as never, (actor === undefined ? undefined : { actor }) as never)).id);
        }
        for (let index = 0; index < 3; index += 1) {
          await digest.addOutcome(async () => {
            const block = await store.createBlock(blockInput(rand, index) as never, pick(rand, actors) as never);
            const patch: Record<string, unknown> = { content: "patched" };
            maybe(rand, patch, "ownerId", IDS.ownerId!);
            maybe(rand, patch, "namespace", ["ns3"]);
            return (await store.updateBlock(block.id, patch as never, pick(rand, actors) as never)).id;
          });
        }
        for (let query = 0; query < 3; query += 1) {
          const options = projectionOptions(rand);
          await digest.addOutcome(async () => {
            const projection = await store.project(options as never);
            const bundle = await store.exportSnapshot({ ...options, label: "fuzz" } as never);
            return [projection.nodes, projection.edges, bundle.records, bundle.blocks, (await store.listBlocks(options as never)).map((block) => block.id)];
          });
        }
        await digest.addOutcome(async () => (await store.listOperations()).map(({ id: _id, createdAt: _at, ...rest }) => rest));
      } finally {
        store.close?.();
      }
      await digest.addOutcome(() => {
        const db = new DatabaseSync(file);
        try {
          const rows = db.prepare("SELECT * FROM omega_memory ORDER BY rowid").all() as Record<string, unknown>[];
          const blocks = db.prepare("SELECT * FROM omega_memory_blocks ORDER BY rowid").all() as Record<string, unknown>[];
          return [rows.map(({ created_at: _c, updated_at: _u, ...rest }) => rest), blocks.map(({ created_at: _c, updated_at: _u, ...rest }) => rest)];
        } finally {
          db.close();
        }
      });
    }
    return digest.hex();
  },

  // PP-55, PP-57, PP-42: the shared plane's fences, the write screen's scope id, the embodied slot key.
  async planesAndScreens() {
    // EmbodiedLayeredMemory's recall ranks by recency on Date.now(): one frozen instant keeps the digest off the wall clock
    // (P-POLL B2 verify H5; the frozen-clock digest is the one printed at 92d890d09).
    fakeDate();
    const rand = mulberry32(0xb2412);
    const digest = new Digest();
    for (let run = 0; run < 30; run += 1) {
      let tick = 0;
      let id = 0;
      await digest.addOutcome(async () => {
        const plane = createSharedMemoryPlane({
          society: createAgentSociety({ id: "soc-a", purpose: "fuzz society", members: [{ endpoint: { id: "ep_agent-1", kind: "agent", agentId: "agent-1" }, role: "member" }, { endpoint: { id: "agent-2", kind: "agent" }, role: "member" }], createdAt: FIXED }),
          policy: { scopes: { private: { read: true, write: true }, society: { read: true, write: rand() < 0.8 }, shared: { read: true, write: true } }, societyId: "soc-a", tenantId: pick(rand, ["tenant-a", " tenant-a "]) },
          clock: () => tick++,
          idGen: (prefix: string) => `${prefix}_${id++}`
        } as never);
        const out: unknown[] = [];
        for (let step = 0; step < 4; step += 1) {
          const ctx: Record<string, unknown> = { agentId: pick(rand, ["agent-1", "agent-2", "agent-3"]) };
          maybe(rand, ctx, "societyId", ["soc-a", "soc-b"], 0.25);
          maybe(rand, ctx, "tenantId", ["tenant-a", "tenant-b"], 0.25);
          try {
            out.push(await plane.appendShared({ content: `discovery ${step}`, tags: ["d"], importance: 0.5 }, ctx as never));
          } catch (error) {
            out.push([(error as Error).name, (error as { code?: unknown }).code ?? null, (error as Error).message]);
          }
          out.push(await plane.retrieve("discovery", ctx as never, 10));
        }
        return out;
      });
      const record: Record<string, unknown> = { scope: pick(rand, SCOPES), content: "note", tags: [], importance: 0.5 };
      for (const [field, names] of Object.entries(IDS)) maybe(rand, record, field, names);
      await digest.addOutcome(() => {
        const seen: unknown[] = [];
        const gate = { screen(candidate: unknown) { seen.push(candidate); return { blocked: false, blockedBy: [], findings: [], content: (candidate as { content: unknown }).content, guardMetadata: {} }; } };
        return [screenMemoryRecordForWrite(gate as never, record as never), seen];
      });
      await digest.addOutcome(async () => {
        const memory = new EmbodiedLayeredMemory({} as never);
        const out: unknown[] = [];
        for (let step = 0; step < 3; step += 1) {
          const ctx: Record<string, unknown> = {};
          maybe(rand, ctx, "agentId", ["agent-a", "agent-b"], 0.2);
          maybe(rand, ctx, "tenantId", ["t1", "t2"]);
          await memory.remember({ content: `private ${step}: vault ${step}`, tags: ["vault"] } as never, ctx as never).catch((error: Error) => out.push(error.message));
          out.push(await memory.recall("vault", ctx as never, 10));
        }
        return out;
      });
    }
    return digest.hex();
  },

  // PP-56, PP-58, PP-60: the artifact filter, record JSON, validator and session column; the reuse gate.
  async delegatedWork() {
    const rand = mulberry32(0xb2413);
    const digest = new Digest();
    const { DatabaseSync } = await import("node:sqlite");
    const dir = await scratch();
    const lease = (id: string) => {
      const integrator = createAgentEndpoint({ id: "agent:integrator", kind: "agent", agentId: "integrator" });
      const worker = createAgentEndpoint({ id: "agent:worker", kind: "agent", agentId: "worker" });
      const reviewer = createAgentEndpoint({ id: "agent:reviewer", kind: "agent", agentId: "reviewer" });
      return createOmegaWorktreeLease({ leaseId: id, createdAt: FIXED, owner: worker, reviewer, mergeOwner: integrator, paths: ["packages/core/src/sqlite.ts"], rollbackRef: "rollback:fuzz" });
    };
    for (let run = 0; run < 40; run += 1) {
      const records = Array.from({ length: 3 }, (_, index) => {
        const input: Record<string, unknown> = { id: `rec-${index}`, artifact: lease(`lease-${run}-${index}`), source: "unit", tags: ["lease"], createdAt: FIXED };
        maybe(rand, input, "sessionId", ["s1", "s2"]);
        try {
          return createOmegaDelegatedWorkArtifactRecord(input as never);
        } catch {
          return undefined;
        }
      }).filter((record) => record !== undefined);
      const filter: Record<string, unknown> = {};
      maybe(rand, filter, "status", ["active", "released"]);
      maybe(rand, filter, "sessionId", ["s1", "s2"]);
      await digest.addOutcome(() => [records.map((record) => omegaDelegatedWorkArtifactRecordToJson(record)), filterOmegaDelegatedWorkArtifactRecords(records, filter as never).map((record) => record.id),
        records.map((record) => isOmegaDelegatedWorkArtifactRecord(JSON.parse(JSON.stringify(record))))]);
      const metadata: Record<string, unknown> = {};
      maybe(rand, metadata, "status", ["ready", "needs_review", "blocked"]);
      await digest.addOutcome(() => omegaDelegatedWorkTeamOptimizationMemoryReuseRefusal({ metadata } as never) ?? null);
      if (run < 10) {
        await digest.addOutcome(async () => {
          const file = path.join(dir, `dw-${run}.db`);
          const store = await SqliteOmegaDelegatedWorkArtifactStore.open(file);
          for (const record of records) await store.save(record as never);
          store.close();
          const db = new DatabaseSync(file);
          try {
            return db.prepare("SELECT id, session_id FROM omega_delegated_work_artifacts ORDER BY id").all();
          } finally {
            db.close();
          }
        });
      }
    }
    return digest.hex();
  },

  // PP-53 (the subject builder), PP-36b (the verified-tree input hash), PP-54 (the Vertex stored-record check).
  async subjectsAndKeys() {
    const rand = mulberry32(0xb2414);
    const digest = new Digest();
    for (let index = 0; index < 300; index += 1) {
      const input: Record<string, unknown> = { id: pick(rand, ["m1", "m2", ""]) };
      for (const field of ["tenantId", "orgId", "workspaceId", "userId", "processId", "societyId", "sessionId", "lineageId", "writerAgentId", "source"]) maybe(rand, input, field, ["x", "y", 3], 0.6);
      maybe(rand, input, "scope", ["session", "agent", "org"], 0.6);
      await digest.addOutcome(() => buildMemoryPromotionSubject(input as never));
      const value = rand() < 0.1 ? undefined : JSON.parse(JSON.stringify({ goal: `refund order ${index % 7}`, steps: [index % 3, { a: [1, "b"] }], nested: { z: 1, a: [null, true] } }));
      await digest.addOutcome(() => inputHashOf(value as never));
    }
    for (let run = 0; run < 6; run += 1) {
      await digest.addOutcome(async () => {
        const fake = createVertexVectorSearchFakeService();
        const open = () => VertexVectorSearchMemoryStore.open({
          indexName: fake.indexName, endpointName: fake.endpointName, deployedIndexId: fake.deployedIndexId, queryBaseUrl: fake.queryBaseUrl,
          vectorDimensions: fake.dimensions, transport: fake.transport, embedder: null
        } as never);
        const writer = await open();
        for (let index = 0; index < 3; index += 1) {
          await writer.putExact({ id: `doc-${index}`, scope: "agent", agentId: "a1", content: `document ${index}`, tags: [], importance: 0.5, createdAt: FIXED, updatedAt: FIXED } as never);
        }
        for (const point of fake.datapoints.values()) {
          const metadata = point.embeddingMetadata as Record<string, unknown>;
          if (typeof metadata.record !== "string" || rand() < 0.5) continue;
          const { scope: _dropped, ...rest } = JSON.parse(metadata.record) as Record<string, unknown>;
          metadata.record = JSON.stringify(rand() < 0.5 ? rest : { ...rest, scope: 7 });
        }
        return (await (await open()).list()).map((record) => [record.id, record.scope]).sort();
      });
    }
    return digest.hex();
  }
};

describe("P-POLL B2.4: a clean Object.prototype gives the same rows, records, keys and errors as 92d890d09 in @omega/core (seeded fuzz)", () => {
  for (const [name, run] of Object.entries(families)) {
    it(`${name}: seeded cases hash to the digest recorded at 92d890d09`, async () => {
      assertObjectPrototypeClean();
      countedUuids();
      const digest = await run();
      if (process.env.P_POLL_B2_PRINT) console.log(`P_POLL_B2_DIGEST ${name} ${digest}`);
      expect(digest).toBe(EXPECTED[name]);
      assertObjectPrototypeClean();
    }, 120_000);
  }
});
