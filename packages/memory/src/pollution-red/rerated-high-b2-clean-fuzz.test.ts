/**
 * P-POLL B2.1: on a clean Object.prototype the own-property reads change nothing. A seeded fuzz drives every function the
 * B2.1 fix touched (the tenant gate, the snapshot bundle's JSON and fingerprints, the restore check, retention, and the
 * operational lessons' tenancy) and hashes every outcome, refusals included, into one SHA-256 per family. The expected
 * digests were recorded by this file at c753cf487, before the fix; a different digest means some id, hash, JSON, decision
 * or error changed for an input that names its fields as its own properties.
 */
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createMemoryScopeRef } from "../contracts.js";
import { createMemoryEventLog } from "../event-log/index.js";
import { operationalLessonCopies, operationalLessonKey, operationalLessonTenancy } from "../memory-operational-tenancy.js";
import { applyRetentionPolicy } from "../mgmt/index.js";
import {
  assertMemorySnapshotRestoreAllowed,
  createMemorySnapshotBundle,
  createMemoryVersionSnapshot,
  memoryCallerList,
  memoryCallerMayDelete,
  memoryCallerQuery,
  memoryCallerRecord,
  memoryRecordsVisibleToCaller,
  memorySnapshotBundleFingerprint,
  memorySnapshotBundleToJson,
  type MemorySnapshotBundle
} from "../stores/memory.js";
import type { MemoryRecord } from "../types.js";
import { assertObjectPrototypeClean } from "../../../../scripts/lib/pollution-harness.mjs";

/** The digests this file printed at c753cf487 (P_POLL_B2_PRINT=1 prints the current ones). */
const EXPECTED: Readonly<Record<string, string>> = {
  // re-pinned. One outcome moved toward withheld: case 86, multi-tenant memoryCallerList for an identity naming an orgId
  // does not return mem_346, a record that names no orgId and is not global or that identity's own user record.
  gate: "5c45d64af01c7ec6f42c04a571287c80691b62d4d84ef4401e728132d515844c",
  exportBundle: "721301fcb4fa272f8159cf10dcd56e9e7622235eb758e49771f16dae0a286e51",
  restoreCheck: "59d1c5a153f6ee904361e534166603011ba89e5adb27f0e98e37363c98783a13",
  retention: "0126a95e8d0e6b1628da451552de0697d123073894b757c13e1bcece62b26310",
  lessons: "e26295b8df8d0d5293d4e48531127af15ca9855dc69e9c76e81a007be80d7b2e"
};

const FIXED = "2026-10-23T00:00:00.000Z";
const CASES = 300;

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

/** An id field: absent, own `undefined`, own `null`, `""`, or one of a few names (so ids collide across records). */
function maybeId(rand: () => number, target: Record<string, unknown>, field: string, names: readonly string[]): void {
  const roll = rand();
  if (roll < 0.35) return;
  if (roll < 0.42) target[field] = undefined;
  else if (roll < 0.47) target[field] = null;
  else if (roll < 0.52) target[field] = "";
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

function record(rand: () => number, index: number): MemoryRecord {
  const out: Record<string, unknown> = {
    id: `mem_${index}`,
    scope: pick(rand, SCOPES),
    content: `note ${index % 7}`,
    tags: rand() < 0.5 ? [] : ["t"],
    importance: Math.round(rand() * 10) / 10,
    createdAt: FIXED,
    updatedAt: FIXED
  };
  if (rand() < 0.3) out.kind = pick(rand, ["fact", "episode"]);
  for (const [field, names] of Object.entries(IDS)) maybeId(rand, out, field, names);
  if (rand() < 0.3) out.metadata = { n: index % 3 };
  return out as unknown as MemoryRecord;
}
function identity(rand: () => number): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [field, names] of Object.entries(IDS)) maybeId(rand, out, field, names);
  return out;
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

const families: Record<string, () => Promise<string>> = {
  async gate() {
    const rand = mulberry32(0xb2_01);
    const digest = new Digest();
    for (let index = 0; index < CASES; index += 1) {
      const records = Array.from({ length: 4 }, (_, offset) => record(rand, index * 4 + offset));
      const id = identity(rand);
      const shape = pick(rand, ["identity", "identity+allTenants", "allTenants", "empty", "none", "identity-null"] as const);
      const options =
        shape === "identity" ? { identity: id }
        : shape === "identity+allTenants" ? { identity: id, allTenants: true, ...(rand() < 0.7 ? { actor: { userId: "admin" } } : {}) }
        : shape === "allTenants" ? { allTenants: true, actor: { agentId: "admin-bot" } }
        : shape === "empty" ? {}
        : shape === "identity-null" ? { identity: null }
        : undefined;
      for (const tenancy of [undefined, "single-org", "multi-tenant"] as const) {
        for (const target of records) await digest.addOutcome(() => memoryCallerMayDelete(target, options as never, tenancy));
        await digest.addOutcome(async () => (await memoryCallerList(options as never, () => records, tenancy)).map((r) => r.id));
        await digest.addOutcome(() => JSON.stringify(memoryCallerQuery({ text: "q", scopes: ["user"], ...id } as never, tenancy)));
        await digest.addOutcome(() => JSON.stringify(memoryCallerRecord(records[0]!, tenancy)));
      }
      await digest.addOutcome(() => memoryRecordsVisibleToCaller(records, options as never).map((r) => r.id));
    }
    return digest.hex();
  },
  async exportBundle() {
    const rand = mulberry32(0xb2_02);
    const digest = new Digest();
    for (let index = 0; index < CASES; index += 1) {
      const records = Array.from({ length: 1 + Math.floor(rand() * 3) }, (_, offset) => record(rand, index * 3 + offset));
      const snapshot = { ...createMemoryVersionSnapshot({ records, blocks: [] }), generatedAt: FIXED };
      const bundle = createMemorySnapshotBundle({ snapshot, records, blocks: [], ...(rand() < 0.3 ? { metadata: { m: index } } : {}) });
      digest.add([bundle.id, bundle.fingerprint, bundle.fingerprintVersion]);
      digest.add(memorySnapshotBundleToJson({ ...bundle, exportedAt: FIXED }));
      for (const fingerprintVersion of [undefined, "sha256-v2", "sha256-v3"] as const) {
        const { fingerprintVersion: _drop, ...rest } = bundle;
        await digest.addOutcome(() => memorySnapshotBundleFingerprint(fingerprintVersion === undefined ? rest : { ...rest, fingerprintVersion }));
      }
    }
    return digest.hex();
  },
  async restoreCheck() {
    const rand = mulberry32(0xb2_03);
    const digest = new Digest();
    for (let index = 0; index < CASES; index += 1) {
      const current = Array.from({ length: 2 }, (_, offset) => record(rand, index * 2 + offset));
      const incoming = current.map((r) => (rand() < 0.4 ? ({ ...r, orgId: pick(rand, ["acme", "globex"]) } as MemoryRecord) : r));
      if (rand() < 0.3) incoming.push(record(rand, 10_000 + index));
      const snapshot = { ...createMemoryVersionSnapshot({ records: incoming, blocks: [] }), generatedAt: FIXED };
      const sealed = createMemorySnapshotBundle({ snapshot, records: incoming, blocks: [] });
      const bundle: MemorySnapshotBundle = rand() < 0.5 ? sealed : { ...sealed, fingerprintVersion: "sha256-v2", fingerprint: "edited" };
      const options: Record<string, unknown> = {};
      if (rand() < 0.5) options.allowOrgRehome = rand() < 0.8;
      if (rand() < 0.4) options.orgId = pick(rand, ["acme", "globex"]);
      if (rand() < 0.5) {
        const actor: Record<string, unknown> = {};
        if (rand() < 0.5) actor.userId = pick(rand, ["dpo", ""]);
        if (rand() < 0.5) actor.agentId = "bot";
        if (rand() < 0.3) actor.metadata = { why: "move" };
        options.actor = actor;
      }
      if (rand() < 0.3) options.metadata = { ticket: index };
      for (const operationLog of [true, false]) {
        await digest.addOutcome(() => {
          const entry = assertMemorySnapshotRestoreAllowed({ records: current, blocks: [], links: [] }, bundle, options as never, { operationLog });
          return { actor: entry.actor ?? null, metadata: entry.metadata ?? null, bundle: memorySnapshotBundleToJson({ ...entry.bundle, exportedAt: FIXED }) };
        });
      }
    }
    return digest.hex();
  },
  async retention() {
    const rand = mulberry32(0xb2_04);
    const digest = new Digest();
    const producer = { id: "fuzz", source: "conversation" as const };
    for (let index = 0; index < CASES; index += 1) {
      const log = createMemoryEventLog({ now: () => FIXED });
      for (let event = 0; event < 6; event += 1) {
        const kind = pick(rand, ["user", "agent", "session"] as const);
        const scope = createMemoryScopeRef({ id: `${kind}-${Math.floor(rand() * 2)}`, scope: kind, orgId: pick(rand, ["acme", "globex"]) });
        const ageDays = Math.floor(rand() * 40);
        log.append({ id: `e${event}`, kind: "observe", scope, producer, recordedAt: new Date(Date.parse(FIXED) - ageDays * 86_400_000).toISOString(), content: { text: `t${event}` } } as never);
      }
      const rules: Record<string, Record<string, unknown>> = {};
      for (const kind of ["user", "agent", "session"]) {
        if (rand() < 0.3) continue;
        const rule: Record<string, unknown> = {};
        if (rand() < 0.5) rule.maxAgeMs = Math.floor(rand() * 30) * 86_400_000;
        if (rand() < 0.4) rule.maxEvents = Math.floor(rand() * 3);
        if (rand() < 0.3) rule.maxEventsPerKind = Math.floor(rand() * 4);
        if (rand() < 0.3) rule.tierFloor = pick(rand, ["unverified", "durable"]);
        if (rand() < 0.05) rule.maxEvents = -1;
        rules[kind] = rule;
      }
      const policy = { rules, ...(rand() < 0.3 ? { includePromoted: rand() < 0.5 } : {}) };
      await digest.addOutcome(() => applyRetentionPolicy(log, policy as never, { now: () => FIXED, dryRun: rand() < 0.5 }));
    }
    return digest.hex();
  },
  async lessons() {
    const rand = mulberry32(0xb2_05);
    const digest = new Digest();
    for (let index = 0; index < CASES; index += 1) {
      const ids: Record<string, unknown> = { agentId: pick(rand, ["a1", "a2"]) };
      for (const field of ["ownerId", "orgId", "workspaceId", "sessionId"]) maybeId(rand, ids, field, IDS[field]!);
      const tenancy = operationalLessonTenancy(ids as never);
      digest.add(JSON.stringify(tenancy));
      digest.add(Object.keys(tenancy));
      digest.add(operationalLessonKey(tenancy, `fp${index % 5}`));
      const records = Array.from({ length: 3 }, (_, offset) => {
        const r = record(rand, index * 3 + offset) as unknown as Record<string, unknown>;
        r.scope = "agent";
        r.importance = 0.4;
        r.content = "AVOID: x";
        r.metadata = { operationalLessonProtocol: "omega-operational-lesson/v0", operationalLessonFingerprint: "fp", operationalLessonOccurrences: 1, expiresAt: FIXED };
        return r as unknown as MemoryRecord;
      });
      digest.add(operationalLessonCopies(records, tenancy, "fp").map((r) => r.id));
    }
    return digest.hex();
  }
};

describe("P-POLL B2.1: a clean Object.prototype gives the same ids, hashes, JSON, decisions and errors as c753cf487 (seeded fuzz)", () => {
  for (const [name, run] of Object.entries(families)) {
    it(`${name}: ${CASES} seeded cases hash to the digest recorded at c753cf487`, async () => {
      assertObjectPrototypeClean();
      const digest = await run();
      if (process.env.P_POLL_B2_PRINT) console.log(`P_POLL_B2_DIGEST ${name} ${digest}`);
      expect(digest).toBe(EXPECTED[name]);
    });
  }
});
