/**
 * The society store and the promotion-ledger store, SQLite and Postgres, held to ONE contract.
 *
 * - SQLite runs against a real file, with rows corrupted behind the store's back.
 * - Postgres runs through the DEFAULT psql bridge against a REAL throwaway postgres:16 (skips loudly without
 *   Docker): the SQL the stores render is accepted by a server, round-trips awkward text, and a corrupted row
 *   is reported. The injected-client tests pin the rendered SQL (identifier quoting, literal escaping,
 *   parameter binding) that a server would otherwise silently accept.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { postgresStartupFailure } from "../../../test/postgres-startup-diagnostics.js";
import { createPromotionDecision, type PromotionDecision } from "../../harness-os-contracts.js";
import { createAgentProcessKernel } from "../../harness-os-process-kernel.js";
import { createSocietyScheduler, type SocietyEvent, type SocietyScheduler } from "../../harness-os-society-scheduler.js";
import {
  createAgentProcessKernelPostgresSnapshotStore,
  createAgentProcessKernelSqliteSnapshotStore,
  loadProcessKernel,
  type AgentProcessKernelSnapshotStore
} from "./durable-process-kernel.js";
import { createPromotionLedger, type PromotionLedgerStore } from "./promotion-ledger.js";
import {
  createPromotionLedgerPostgresStore,
  PromotionLedgerPostgresStoreError,
  type PromotionLedgerPostgresQueryClient
} from "./promotion-ledger-postgres-store.js";
import { createPromotionLedgerSqliteStore } from "./promotion-ledger-sqlite-store.js";
import { createDurableSociety, loadDurableSociety, type SocietyPersistenceStore } from "./society-persistence.js";
import {
  createSocietyPostgresStore,
  SocietyPostgresStoreError,
  type SocietyPostgresQueryClient
} from "./society-postgres-store.js";
import { createSocietySqliteStore } from "./society-sqlite-store.js";

const require = createRequire(import.meta.url);
const roots: string[] = [];
const tmp = (): string => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "omega-durable-stores-"));
  roots.push(dir);
  return dir;
};

let tick = 0;
const iso = (): string => new Date(1_800_000_000_000 + (tick += 1000)).toISOString();

function society(id: string, store?: SocietyPersistenceStore): SocietyScheduler {
  let n = 0;
  const inner = createSocietyScheduler({ societyId: id, nowIso: iso, idGen: () => `${id}-e${(n += 1)}` });
  return store === undefined ? inner : createDurableSociety(inner, store);
}

function drive(s: SocietyScheduler, note: string): void {
  s.scaleUp(2, (i) => ({ process: { id: `m${i}` }, capacity: 2 }));
  s.assign({ id: "w1", description: note }, { memberId: "m0" });
  s.recordMessage({ sender: { id: "m0" }, summary: note, payload: { text: note } });
}

const refusal = (n: number, reason = `refused-${n}`): PromotionDecision =>
  createPromotionDecision({ decision: "reject", subject: { kind: "tool", id: `tool-${n}` }, reason });

const TRICKY = "it's $1 and $$ \\ \"q\" ' -- ; 日本語 \n second line";

/** Behaviour every society store must have, whatever it persists into. */
function societyContract(name: string, open: () => SocietyPersistenceStore, corrupt: (kind: "snapshot" | "event") => void) {
  describe(`society store contract: ${name}`, () => {
    it("persists a society's ledger and snapshot and a fresh handle restores both, byte for byte", () => {
      const id = `soc-${randomBytes(3).toString("hex")}`;
      const store = open();
      const live = society(id, store);
      drive(live, TRICKY);
      const ledger = live.getLedger();
      store.close?.();

      const reopened = open();
      try {
        expect(reopened.loadLedger(id)).toEqual(ledger);
        const snapshot = reopened.loadSnapshot(id)!;
        expect(snapshot.societyId).toBe(id);
        expect(snapshot.ledger).toEqual(ledger);
        expect(snapshot.members.map((m) => m.process.id).sort()).toEqual(["m0", "m1"]);
        expect(JSON.stringify(reopened.loadLedger(id))).toContain("second line");
        expect(reopened.loadSnapshot("nobody")).toBeUndefined();
        expect(reopened.loadLedger("nobody")).toEqual([]);
        const summary = reopened.listSummaries?.().find((s) => s.id === id);
        expect(summary).toMatchObject({ id, events: ledger.length, lastEventAt: ledger.at(-1)!.at });
      } finally {
        reopened.close?.();
      }
    });

    it("keeps societies apart and lists each with its own event count", () => {
      const a = `a-${randomBytes(3).toString("hex")}`;
      const b = `b-${randomBytes(3).toString("hex")}`;
      const store = open();
      try {
        const sa = society(a, store);
        const sb = society(b, store);
        drive(sa, "alpha");
        sb.scaleUp(1);
        expect(store.loadLedger(a)).toHaveLength(sa.getLedger().length);
        expect(store.loadLedger(b)).toHaveLength(sb.getLedger().length);
        const ids = (store.listSummaries?.() ?? []).map((s) => s.id);
        expect(ids.indexOf(a)).toBeGreaterThanOrEqual(0);
        expect(ids.indexOf(b)).toBeGreaterThan(ids.indexOf(a));
      } finally {
        store.close?.();
      }
    });

    it("refuses a snapshot for a different society and an event row that is not a ledger-recorded event", () => {
      const id = `soc-${randomBytes(3).toString("hex")}`;
      const store = open();
      try {
        const live = society(id);
        live.scaleUp(1);
        const snapshot = live.snapshot();
        expect(() => store.persist("some-other-society", live.getLedger(), snapshot)).toThrow(/snapshot must match/u);
        const unsequenced = { ...live.getLedger()[0]!, seq: undefined } as unknown as SocietyEvent;
        expect(() => store.persist(id, [unsequenced], snapshot)).toThrow(/ledger-recorded/u);
        expect(() => store.persist(id, [{ ...live.getLedger()[0]!, societyId: "x" }], snapshot)).toThrow(/ledger-recorded/u);
        expect(() => store.loadSnapshot("   ")).toThrow(/non-empty/u);
        expect(store.loadLedger(id)).toEqual([]);
      } finally {
        store.close?.();
      }
    });

    it("a replayed event (same seq) is rejected whole: neither the event nor the snapshot half-lands", () => {
      const id = `soc-${randomBytes(3).toString("hex")}`;
      const store = open();
      try {
        const live = society(id);
        live.scaleUp(1);
        store.persist(id, live.getLedger(), live.snapshot());
        const before = store.loadLedger(id).length;
        live.scaleUp(1, () => ({ process: { id: "late" } }));
        expect(() => store.persist(id, live.getLedger(), live.snapshot())).toThrow();
        expect(store.loadLedger(id)).toHaveLength(before);
        expect(store.loadSnapshot(id)!.members.map((m) => m.process.id)).not.toContain("late");
      } finally {
        store.close?.();
      }
    });

    it("reports a corrupted snapshot and a corrupted event instead of restoring from them", () => {
      const id = `soc-${randomBytes(3).toString("hex")}`;
      const store = open();
      try {
        drive(society(id, store), "x");
        corrupt("snapshot");
        expect(() => store.loadSnapshot(id)).toThrow(/corrupt/u);
        corrupt("event");
        expect(() => store.loadLedger(id)).toThrow(/corrupt/u);
      } finally {
        store.close?.();
      }
    });
  });
}

function ledgerContract(name: string, open: () => PromotionLedgerStore, tamper: (sql: "invalid" | "shape") => void) {
  describe(`promotion ledger store contract: ${name}`, () => {
    it("persists the sealed chain in order; a restart extends it and the chain still verifies", () => {
      const first = createPromotionLedger(iso, { entryStore: open() });
      first.record(refusal(0, TRICKY));
      first.record(refusal(1));
      const before = first.list();
      first.close?.();

      const second = createPromotionLedger(iso, { entryStore: open() });
      expect(second.list()).toEqual(before);
      second.record(refusal(2));
      expect(second.verifyChain()).toEqual({ valid: true, checkedEntries: 3, legacyPrefix: 0 });
      const entries = second.list();
      expect(entries.map((e) => e.seq)).toEqual([0, 1, 2]);
      expect(entries[2]!.prevHash).toBe(entries[1]!.hash);
      expect(entries[0]!.decision.reason).toBe(TRICKY);
      second.close?.();
    });

    it("reports a malformed stored entry rather than loading around it", () => {
      const ledger = createPromotionLedger(iso, { entryStore: open() });
      ledger.record(refusal(0));
      ledger.close?.();
      tamper("invalid");
      expect(() => createPromotionLedger(iso, { entryStore: open() })).toThrow(/corrupt row at index 0|corrupt/u);
      tamper("shape");
      expect(() => createPromotionLedger(iso, { entryStore: open() })).toThrow(/corrupt/u);
    });
  });
}

/** Behaviour every process-kernel snapshot store must have: a restarted kernel is the kernel that was saved. */
function kernelContract(name: string, open: () => AgentProcessKernelSnapshotStore) {
  describe(`process kernel snapshot store contract: ${name}`, () => {
    it("an empty store boots a fresh kernel; every mutation persists; a restart restores processes, status and events", () => {
      expect(open().loadSnapshot()).toBeUndefined();
      const first = loadProcessKernel({ snapshotStore: open() });
      const a = first.spawn({ id: `proc-a-${randomBytes(2).toString("hex")}`, identity: { role: "worker", duty: TRICKY } });
      const b = first.spawn({ id: `proc-b-${randomBytes(2).toString("hex")}`, identity: { role: "reviewer" } });
      first.start(a.ref.id);
      first.start(b.ref.id);
      first.pause(b.ref.id, { reason: "operator pause" });
      first.preempt(a.ref.id, "slot reclaimed");
      const saved = first.snapshotKernel();

      const second = loadProcessKernel({ snapshotStore: open() });
      expect(second.snapshotKernel().processes.map((p) => [p.ref.id, p.status])).toEqual(saved.processes.map((p) => [p.ref.id, p.status]));
      expect(second.getProcess(a.ref.id)!.identity.duty).toBe(TRICKY);
      expect(second.getProcess(a.ref.id)!.status).toBe("paused");
      expect(second.getProcess(b.ref.id)!.events.map((e) => e.type)).toEqual(first.getProcess(b.ref.id)!.events.map((e) => e.type));
      // the restored kernel keeps persisting: a third boot sees the resume
      second.resume(a.ref.id);
      const third = loadProcessKernel({ snapshotStore: open() });
      expect(third.getProcess(a.ref.id)!.status).toBe("running");
    });

    it("an illegal transition throws and leaves the stored snapshot untouched", () => {
      const kernel = loadProcessKernel({ snapshotStore: open() });
      const p = kernel.spawn({ id: `proc-x-${randomBytes(2).toString("hex")}`, identity: { role: "w" } });
      const before = JSON.stringify(open().loadSnapshot());
      expect(() => kernel.resume(p.ref.id)).toThrow();
      expect(JSON.stringify(open().loadSnapshot())).toBe(before);
    });
  });
}

// ---------------------------------------------------------------- SQLite (real files)
{
  const dir = tmp();
  const societyDb = path.join(dir, "society.sqlite");
  const rawSql = (file: string, sql: string): void => {
    const { DatabaseSync } = require("node:sqlite") as { DatabaseSync: new (p: string) => { exec(s: string): void; close(): void } };
    const db = new DatabaseSync(file);
    try {
      db.exec(sql);
    } finally {
      db.close();
    }
  };
  societyContract(
    "sqlite",
    () => createSocietySqliteStore({ databasePath: societyDb }),
    (kind) =>
      rawSql(
        societyDb,
        kind === "snapshot"
          ? "UPDATE omega_society_snapshots SET payload_json = '{broken'"
          : "UPDATE omega_society_events SET payload_json = '{\"not\":\"an event\"}'"
      )
  );
  kernelContract("sqlite", () => createAgentProcessKernelSqliteSnapshotStore({ databasePath: path.join(dir, "kernel.sqlite") }));
  const ledgerDb = path.join(dir, "ledger.sqlite");
  ledgerContract("sqlite", () => createPromotionLedgerSqliteStore({ databasePath: ledgerDb }), (kind) => {
    const { DatabaseSync } = require("node:sqlite") as { DatabaseSync: new (p: string) => { exec(s: string): void; prepare(s: string): { all(): unknown[] }; close(): void } };
    const db = new DatabaseSync(ledgerDb);
    try {
      const table = (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE '%promotion%'").all()[0] as { name: string }).name;
      db.exec(kind === "invalid" ? `UPDATE ${table} SET payload_json = '{broken'` : `UPDATE ${table} SET payload_json = '{"not":"an entry"}'`);
    } finally {
      db.close();
    }
  });

  describe("sqlite store construction", () => {
    it("blank paths are refused and an in-memory society store works", () => {
      expect(() => createSocietySqliteStore({ databasePath: "  " })).toThrow(/non-empty/u);
      expect(() => createPromotionLedgerSqliteStore({ databasePath: "" })).toThrow();
      const store = createSocietySqliteStore({ databasePath: ":memory:" });
      drive(society("mem", store), "m");
      expect(store.loadLedger("mem").length).toBeGreaterThan(0);
      store.close?.();
      store.close?.();
    });
  });
}

// ---------------------------------------------------------------- durable kernel staging
describe("durable process kernel: a refused save publishes nothing", () => {
  it("leaves the live record and its keyed spend index as they were, so the retry with the same key still counts", () => {
    let refuse = false;
    let saved: ReturnType<AgentProcessKernelSnapshotStore["loadSnapshot"]>;
    const store: AgentProcessKernelSnapshotStore = {
      loadSnapshot: () => saved,
      saveSnapshot: (snapshot) => {
        if (refuse) throw new Error("disk full");
        saved = structuredClone(snapshot);
      }
    };
    const kernel = loadProcessKernel({ snapshotStore: store });
    kernel.spawn({ id: "p-spend", identity: { role: "worker" } });
    kernel.start("p-spend");
    const before = kernel.getProcess("p-spend");
    refuse = true;
    expect(() => kernel.recordSpend("p-spend", { sourceId: "call-1", costUsd: 1 })).toThrow(/disk full/u);
    expect(kernel.getProcess("p-spend")).toBe(before);
    refuse = false;
    kernel.recordSpend("p-spend", { sourceId: "call-1", costUsd: 1 });
    expect(kernel.getProcess("p-spend")!.spend.costUsd).toBe(1);
    kernel.recordSpend("p-spend", { sourceId: "call-1", costUsd: 1 });
    expect(kernel.getProcess("p-spend")!.spend.costUsd).toBe(1);
    expect(saved?.processes[0]?.spend.costUsd).toBe(1);
  });
});

// ---------------------------------------------------------------- rendered SQL (injected clients)
describe("postgres stores: the SQL they render", () => {
  const recorder = () => {
    const calls: Array<{ sql: string; params: readonly unknown[] | undefined }> = [];
    const client: SocietyPostgresQueryClient & PromotionLedgerPostgresQueryClient = {
      query(sql, params) {
        calls.push({ sql, params });
        return [];
      }
    };
    return { calls, client };
  };

  it.each(["bad name", "1abc", "a;drop table x", "a\"b", "", "  "])("refuses the unsafe identifier %j", (ident) => {
    const { client } = recorder();
    expect(() => createSocietyPostgresStore({ client, schema: ident })).toThrow(SocietyPostgresStoreError);
    expect(() => createSocietyPostgresStore({ client, eventsTable: ident })).toThrow(SocietyPostgresStoreError);
    expect(() => createPromotionLedgerPostgresStore({ client, table: ident })).toThrow(PromotionLedgerPostgresStoreError);
    expect(() => createPromotionLedgerPostgresStore({ client, schema: ident })).toThrow(PromotionLedgerPostgresStoreError);
  });

  it("requires a connection string when no client is injected", () => {
    expect(() => createSocietyPostgresStore({})).toThrow(/connectionString/u);
    expect(() => createPromotionLedgerPostgresStore({ connectionString: "   " })).toThrow(/connectionString/u);
  });

  it("creates its schema and tables with every identifier quoted, and uses bound parameters for data", () => {
    const { calls, client } = recorder();
    const store = createSocietyPostgresStore({ client, schema: "omega_s", eventsTable: "ev", snapshotsTable: "snap" });
    expect(calls[0]!.sql).toContain('CREATE SCHEMA IF NOT EXISTS "omega_s"');
    expect(calls[0]!.sql).toContain('CREATE TABLE IF NOT EXISTS "omega_s"."ev"');
    expect(calls[0]!.sql).toContain('CREATE TABLE IF NOT EXISTS "omega_s"."snap"');
    store.loadSnapshot("  soc-1  ");
    const select = calls.at(-1)!;
    expect(select.sql).toContain('FROM "omega_s"."snap" WHERE society_id = $1');
    expect(select.params).toEqual(["soc-1"]);
    store.loadLedger("soc-1");
    expect(calls.at(-1)!.sql).toContain('ORDER BY event_seq ASC');
  });

  it("persist is ONE BEGIN..COMMIT batch whose parameters line up with its placeholders", () => {
    const { calls, client } = recorder();
    const store = createSocietyPostgresStore({ client });
    const live = society("soc-sql");
    drive(live, "x");
    const snapshot = live.snapshot();
    store.persist("soc-sql", live.getLedger(), snapshot);
    const batch = calls.at(-1)!;
    expect(batch.sql.startsWith("BEGIN;")).toBe(true);
    expect(batch.sql.trimEnd().endsWith("COMMIT;")).toBe(true);
    const placeholders = [...batch.sql.matchAll(/\$(\d+)/gu)].map((m) => Number(m[1]));
    expect(Math.max(...placeholders)).toBe(batch.params!.length);
    expect(new Set(placeholders).size).toBe(batch.params!.length);
    // 8 per event, 4 per members/assignments/commitments entry (a new handle writes them all), 3 per stale-tail
    // delete (one per part on a new handle), 4 for the snapshot row.
    const entries = snapshot.members.length + snapshot.assignments.length + snapshot.commitments.length;
    expect(batch.params!.length).toBe(live.getLedger().length * 8 + entries * 4 + 3 * 3 + 4);
    // The snapshot row keeps the counts and the last ledger event; the rest is the rows above.
    const { members, assignments, commitments, ...header } = snapshot;
    expect(JSON.parse(String(batch.params!.at(-1)))).toEqual({
      ...header,
      parts: { members: members.length, assignments: assignments.length, commitments: commitments.length },
      ledger: [snapshot.ledger.at(-1)]
    });
  });

  it("society: a later persist on the same handle writes only the entries that changed", () => {
    const { calls, client } = recorder();
    const store = createSocietyPostgresStore({ client });
    const live = society("soc-diff");
    drive(live, "x");
    store.persist("soc-diff", live.getLedger(), live.snapshot());
    const before = live.getLedger().length;
    live.recordMessage({ sender: { id: "m0" }, summary: "only a message" });
    store.persist("soc-diff", live.getLedger(before - 1), live.snapshot());
    const second = calls.at(-1)!;
    expect(second.sql.match(/INSERT INTO "public"\."omega_society_snapshots_parts"/gu) ?? []).toHaveLength(0);
    expect(second.sql).not.toContain("DELETE FROM");
    live.scaleUp(1, () => ({ process: { id: "late" } }));
    store.persist("soc-diff", live.getLedger(before), live.snapshot());
    expect(calls.at(-1)!.sql.match(/INSERT INTO "public"\."omega_society_snapshots_parts"/gu)).toHaveLength(1);
  });

  it("society: after a read-back or a failed save, the next persist on the handle writes every entry again", () => {
    // Another handle may have saved the society in between, and a failed save may still have committed:
    // what this handle last committed is then no base for a diff.
    let fail = false;
    const statements: string[] = [];
    const client: SocietyPostgresQueryClient = {
      query(sql) {
        statements.push(sql);
        if (fail && sql.startsWith("BEGIN;")) throw new Error("connection reset");
        return [];
      }
    };
    const store = createSocietyPostgresStore({ client });
    const live = society("soc-reread");
    drive(live, "x");
    const snapshot = live.snapshot();
    const entries = snapshot.members.length + snapshot.assignments.length + snapshot.commitments.length;
    const partInserts = () => statements.at(-1)!.match(/INSERT INTO "public"\."omega_society_snapshots_parts"/gu) ?? [];
    const tailDeletes = () => statements.at(-1)!.match(/DELETE FROM "public"\."omega_society_snapshots_parts"/gu) ?? [];
    store.persist("soc-reread", live.getLedger(), snapshot);
    expect(partInserts()).toHaveLength(entries);
    store.persist("soc-reread", [], snapshot);
    expect(partInserts()).toHaveLength(0);

    expect(store.loadSnapshot("soc-reread")).toBeUndefined();
    store.persist("soc-reread", [], snapshot);
    expect(partInserts()).toHaveLength(entries);
    expect(tailDeletes()).toHaveLength(3);

    fail = true;
    expect(() => store.persist("soc-reread", [], snapshot)).toThrow(/connection reset/u);
    fail = false;
    store.persist("soc-reread", [], snapshot);
    expect(partInserts()).toHaveLength(entries);
    expect(tailDeletes()).toHaveLength(3);
  });

  it("society: the first persist on a handle also writes the ledger events it was not given, once, without overwriting", () => {
    const { calls, client } = recorder();
    const store = createSocietyPostgresStore({ client });
    const live = society("soc-backfill");
    drive(live, "x");
    const ledger = live.getLedger();
    const last = ledger.at(-1)!;
    store.persist("soc-backfill", [last], live.snapshot());
    const first = calls.at(-1)!;
    const eventInserts = (sql: string) => sql.match(/INSERT INTO "public"\."omega_society_events"/gu) ?? [];
    expect(eventInserts(first.sql)).toHaveLength(ledger.length);
    expect(first.sql.match(/ON CONFLICT DO NOTHING/gu)).toHaveLength(ledger.length - 1);
    live.recordMessage({ sender: { id: "m0" }, summary: "later" });
    store.persist("soc-backfill", live.getLedger(ledger.length - 1), live.snapshot());
    const second = calls.at(-1)!;
    expect(eventInserts(second.sql)).toHaveLength(1);
    expect(second.sql).not.toContain("ON CONFLICT DO NOTHING");
  });

  it("society: loadSnapshot takes the ledger from the events table for a compact row, and a legacy whole-ledger row as stored", () => {
    const live = society("soc-load");
    drive(live, "x");
    const full = live.snapshot();
    const compact = { ...full, ledger: [full.ledger.at(-1)] };
    const answering = (document: unknown) =>
      createSocietyPostgresStore({ client: { query: (sql: string) => (/^\s*SELECT jsonb_build_object/u.test(sql) ? [{ payload_json: JSON.stringify(document) }] : []) } });
    expect(answering({ snapshot: compact, ledger: full.ledger }).loadSnapshot("soc-load")).toEqual(full);
    const { members, assignments, commitments, ...header } = compact;
    const counts = { members: members.length, assignments: assignments.length, commitments: commitments.length };
    expect(answering({ snapshot: { ...header, parts: counts }, ledger: full.ledger, parts: { members, assignments, commitments } }).loadSnapshot("soc-load")).toEqual(full);
    expect(() =>
      answering({ snapshot: { ...header, parts: counts }, ledger: full.ledger, parts: { members: members.slice(1), assignments, commitments } }).loadSnapshot("soc-load")
    ).toThrow(/rows do not match the stored count/u);
    expect(answering({ snapshot: full, ledger: null }).loadSnapshot("soc-load")).toEqual(full);
    // A shorter events-table answer never replaces a longer stored ledger.
    expect(answering({ snapshot: full, ledger: full.ledger.slice(0, 1) }).loadSnapshot("soc-load")).toEqual(full);
    expect(() => answering({ snapshot: { nope: 1 }, ledger: null }).loadSnapshot("soc-load")).toThrow(/not a well-formed/u);
  });

  it("process kernel: a save writes a header with the process ids, and a load rebuilds it (or reads a legacy whole row)", () => {
    const { calls, client } = recorder();
    const store = createAgentProcessKernelPostgresSnapshotStore({ client });
    const kernel = createAgentProcessKernel({ now: () => 1_800_000_000_000 });
    kernel.spawn({ id: "p-b", identity: { role: "worker" } });
    kernel.spawn({ id: "p-a", identity: { role: "worker" } });
    const snapshot = kernel.snapshotKernel();
    store.saveSnapshot(snapshot);
    const save = calls.at(-1)!;
    expect(JSON.parse(String(save.params![2]))).toEqual({
      protocol: snapshot.protocol,
      version: snapshot.version,
      capturedAt: snapshot.capturedAt,
      processIds: ["p-b", "p-a"]
    });

    const answering = (document: unknown) =>
      createAgentProcessKernelPostgresSnapshotStore({
        client: { query: (sql: string) => (/^\s*SELECT jsonb_build_object/u.test(sql) ? [{ payload_json: JSON.stringify(document) }] : []) }
      });
    const header = JSON.parse(String(save.params![2])) as Record<string, unknown>;
    const records = Object.fromEntries(snapshot.processes.map((record) => [record.ref.id, record]));
    expect(answering({ snapshot: header, records }).loadSnapshot()).toEqual(snapshot);
    expect(answering({ snapshot, records: null }).loadSnapshot()).toEqual(snapshot);
    expect(() => answering({ snapshot: header, records: { "p-b": records["p-b"] } }).loadSnapshot()).toThrow(/no row for it/u);
  });

  it("the ledger store appends one row per sealed entry with the typed columns duplicated from the payload", () => {
    const { calls, client } = recorder();
    const store = createPromotionLedgerPostgresStore({ client, schema: "led", table: "entries" });
    expect(calls[0]!.sql).toContain('CREATE TABLE IF NOT EXISTS "led"."entries"');
    expect(calls[0]!.sql).toContain("WHERE chain_seq IS NOT NULL");
    const ledger = createPromotionLedger(iso, { entryStore: store });
    ledger.record(refusal(7, "it's"));
    const insert = calls.at(-1)!;
    const entry = ledger.list()[0]!;
    expect(insert.sql).toContain('INSERT INTO "led"."entries"');
    expect(insert.params).toEqual([
      entry.seq, 2, entry.prevHash, entry.hash, entry.recordedAt, entry.decision.id, "reject", "tool", "tool-7", entry.decision.decidedAt, entry.decision.decidedBy ?? null, JSON.stringify(entry)
    ]);
  });

  it("a legacy (unchained) stored entry loads as-is while a half-chained one is refused", () => {
    const decision = refusal(1);
    const legacy = { decision, recordedAt: "2026-01-01T00:00:00.000Z" };
    const rows = (payloads: unknown[]) => ({
      query: (sql: string) => (/^\s*SELECT/iu.test(sql) ? payloads.map((p) => ({ payload_json: JSON.stringify(p) })) : [])
    });
    expect(createPromotionLedgerPostgresStore({ client: rows([legacy]) }).load()).toEqual([legacy]);
    const half = { ...legacy, v: 2, seq: 0 };
    expect(() => createPromotionLedgerPostgresStore({ client: rows([half]) }).load()).toThrow(/corrupt row at index 0/u);
    for (const bad of ["not json", JSON.stringify([1]), JSON.stringify({ decision: { id: 1 }, recordedAt: "x" })]) {
      const client = { query: (sql: string) => (/^\s*SELECT/iu.test(sql) ? [{ payload_json: bad }] : []) };
      expect(() => createPromotionLedgerPostgresStore({ client }).load()).toThrow(PromotionLedgerPostgresStoreError);
    }
  });

  it("society rows that are not valid JSON or not events are corrupt_store; summaries skip junk rows", () => {
    const make = (payload: string) => createSocietyPostgresStore({ client: { query: (sql: string) => (/^\s*SELECT/iu.test(sql) ? [{ payload_json: payload }] : []) } });
    expect(() => make("{").loadLedger("s")).toThrow(/not valid JSON/u);
    expect(() => make("{}").loadLedger("s")).toThrow(/not a well-formed/u);
    expect(() => make("{}").loadSnapshot("s")).toThrow(/not a well-formed/u);
    const summaries = createSocietyPostgresStore({
      client: {
        query: (sql: string) =>
          /^\s*SELECT/iu.test(sql)
            ? [
                { payload_json: JSON.stringify({ societyId: "good", events: 3, lastEventAt: "t" }) },
                { payload_json: JSON.stringify({ societyId: "", events: 3 }) },
                { payload_json: JSON.stringify({ societyId: "zero", events: 0 }) },
                { payload_json: JSON.stringify([]) },
                { payload_json: JSON.stringify({ societyId: "nolast", events: 1 }) }
              ]
            : []
      }
    }).listSummaries();
    expect(summaries).toEqual([{ id: "good", events: 3, lastEventAt: "t" }, { id: "nolast", events: 1 }]);
  });
});

// ---------------------------------------------------------------- Postgres (real server via psql)
const IMAGE = "postgres:16";
const RUN_ID = randomBytes(6).toString("hex");
const CONTAINER = `omega-durable-stores-pg-${RUN_ID}`;
const DB = "omega_stores_test";
const CONNECTION = `postgresql://postgres:omega-test@127.0.0.1:5432/${DB}`;

function dockerAvailable(): boolean {
  if (process.env["OMEGA_DURABLE_STORES_PG_TEST"] === "0") return false;
  try {
    execFileSync("docker", ["version", "--format", "{{.Server.Version}}"], { stdio: ["ignore", "pipe", "pipe"], timeout: 15_000 });
    return true;
  } catch {
    return false;
  }
}

function containerSql(statement: string): string {
  return execFileSync(
    "docker",
    ["exec", "-i", CONTAINER, "psql", "--no-psqlrc", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", DB, "-t", "-A", "-c", statement],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 }
  ).trim();
}

const pgEnabled = dockerAvailable();
let booted = false;
let bootFailure: string | undefined;
let psqlCommand = "psql";

// every statement is a `docker exec psql`; on a loaded host a contract case needs far more than the 5 s default
describe.skipIf(!pgEnabled)("durable stores against a LIVE Postgres (default psql bridge)", { timeout: 180_000 }, () => {
  beforeAll(() => {
    let lastReadinessError: unknown;
    try {
      execFileSync(
        "docker",
        ["run", "-d", "--name", CONTAINER, "--label", "omega.multinode.demo=1", "--tmpfs", "/var/lib/postgresql/data:rw,size=512m", "-e", "POSTGRES_PASSWORD=omega-test", "-e", `POSTGRES_DB=${DB}`, IMAGE],
        { stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 }
      );
      const deadline = Date.now() + 90_000;
      while (Date.now() < deadline) {
        try {
          execFileSync("docker", ["exec", CONTAINER, "pg_isready", "-h", "127.0.0.1", "-U", "postgres", "-d", DB], { stdio: ["ignore", "pipe", "pipe"], timeout: 10_000 });
          containerSql("SELECT 1");
          booted = true;
          break;
        } catch (error) {
          lastReadinessError = error;
          execFileSync("sh", ["-c", "sleep 1"], { stdio: "ignore" });
        }
      }
      if (!booted) throw new Error(`postgres container ${CONTAINER} never became ready`);
      const dir = tmp();
      psqlCommand = path.join(dir, "psql-in-container.sh");
      writeFileSync(psqlCommand, `#!/bin/sh\nexec docker exec -i ${CONTAINER} psql "$@"\n`, { mode: 0o755 });
    } catch (error) {
      bootFailure = postgresStartupFailure(CONTAINER, error, lastReadinessError);
    }
  }, 180_000);

  afterAll(() => {
    try {
      execFileSync("docker", ["rm", "-f", "-v", CONTAINER], { stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 });
    } catch {
      // best effort
    }
  }, 90_000);

  it("boots a real Postgres for the proof", () => {
    expect(bootFailure, `live Postgres boot failed: ${bootFailure ?? ""}`).toBeUndefined();
    expect(booted).toBe(true);
  });

  societyContract(
    "postgres (live)",
    () => createSocietyPostgresStore({ connectionString: CONNECTION, psqlCommand, schema: "soc_live" }),
    (kind) =>
      void containerSql(
        kind === "snapshot"
          ? "UPDATE soc_live.omega_society_snapshots SET payload_json = '{\"nope\":1}'::jsonb"
          : "UPDATE soc_live.omega_society_events SET payload_json = '{\"nope\":1}'::jsonb"
      )
  );

  it("a society that moves from handle A to handle B and back to A restores as A last saved it", () => {
    const open = () => createSocietyPostgresStore({ connectionString: CONNECTION, psqlCommand, schema: "soc_handoff" });
    const id = `soc-${randomBytes(3).toString("hex")}`;
    const a = open();
    const b = open();
    try {
      loadDurableSociety({ societyId: id, store: a, nowIso: iso }).scaleUp(2, (i) => ({ process: { id: `a${i}` }, capacity: 2 }));
      const onB = loadDurableSociety({ societyId: id, store: b, nowIso: iso });
      onB.scaleUp(2, (i) => ({ process: { id: `b${i}` }, capacity: 2 }));
      expect(onB.snapshot().members).toHaveLength(4);
      const backOnA = loadDurableSociety({ societyId: id, store: a, nowIso: iso });
      backOnA.scaleDown(1);
      const expected = backOnA.snapshot();
      expect(expected.members).toHaveLength(3);
      const fresh = open();
      try {
        const restored = fresh.loadSnapshot(id)!;
        expect(restored.members).toEqual(expected.members);
        expect(restored.ledger).toEqual(expected.ledger);
      } finally {
        fresh.close?.();
      }
    } finally {
      a.close?.();
      b.close?.();
    }
  });

  kernelContract("postgres (live)", () => createAgentProcessKernelPostgresSnapshotStore({ connectionString: CONNECTION, psqlCommand, schema: "kern_live" }));

  it("the process-kernel Postgres store also keeps queryable current-state tables in step with the snapshot", () => {
    const kernel = loadProcessKernel({ snapshotStore: createAgentProcessKernelPostgresSnapshotStore({ connectionString: CONNECTION, psqlCommand, schema: "kern_tables" }) });
    const p = kernel.spawn({ id: "proc-table-1", identity: { role: "worker" } });
    kernel.start(p.ref.id);
    expect(containerSql("SELECT status FROM kern_tables.omega_agent_processes_current WHERE process_id = 'proc-table-1'")).toBe("running");
    expect(Number(containerSql("SELECT count(*) FROM kern_tables.omega_agent_process_events_current WHERE process_id = 'proc-table-1'"))).toBe(kernel.getProcess(p.ref.id)!.events.length);
    expect(Number(containerSql("SELECT count(*) FROM kern_tables.omega_process_kernel_snapshots"))).toBeGreaterThanOrEqual(2);
  });

  ledgerContract(
    "postgres (live)",
    () => createPromotionLedgerPostgresStore({ connectionString: CONNECTION, psqlCommand, schema: "led_live" }),
    (kind) =>
      void containerSql(
        kind === "invalid"
          ? "UPDATE led_live.omega_promotion_ledger_entries SET payload_json = '[1,2]'::jsonb"
          : "UPDATE led_live.omega_promotion_ledger_entries SET payload_json = '{\"decision\":{},\"recordedAt\":\"x\"}'::jsonb"
      )
  );

  it("the tamper is also caught when the stored payload is valid but the chain fields are edited", () => {
    const open = () => createPromotionLedgerPostgresStore({ connectionString: CONNECTION, psqlCommand, schema: "led_chain", table: "chain_entries" });
    const ledger = createPromotionLedger(iso, { entryStore: open() });
    ledger.record(refusal(0));
    ledger.record(refusal(1));
    ledger.record(refusal(2));
    ledger.close?.();
    containerSql(`UPDATE led_chain.chain_entries SET payload_json = jsonb_set(payload_json, '{decision,reason}', '"edited later"') WHERE chain_seq = 1`);
    const reloaded = createPromotionLedger(iso, { entryStore: open() });
    const verdict = reloaded.verifyChain();
    expect(verdict.valid).toBe(false);
    expect(JSON.stringify(verdict)).toContain("1");
    expect(containerSql("SELECT count(*) FROM led_chain.chain_entries")).toBe("3");
  });

  it("a second insert of the same chain position is refused by the server's unique index", () => {
    const store = createPromotionLedgerPostgresStore({ connectionString: CONNECTION, psqlCommand, schema: "led_dup", table: "dup" });
    const ledger = createPromotionLedger(iso, { entryStore: store });
    ledger.record(refusal(0));
    const entry = ledger.list()[0]! as Parameters<PromotionLedgerStore["append"]>[0];
    expect(() => store.append(entry)).toThrow(PromotionLedgerPostgresStoreError);
    expect(containerSql("SELECT count(*) FROM led_dup.dup")).toBe("1");
  });

  it("a wrong password surfaces as a store error that never contains the secret", () => {
    const bad = "postgresql://postgres:hunter2-secret@127.0.0.1:5432/nonexistent_db";
    try {
      createSocietyPostgresStore({ connectionString: bad, psqlCommand, schema: "x" });
      throw new Error("expected failure");
    } catch (error) {
      expect(error).toBeInstanceOf(SocietyPostgresStoreError);
      expect(String((error as Error).message)).not.toContain("hunter2-secret");
    }
  });
});

describe.skipIf(pgEnabled)("durable stores against a LIVE Postgres (skipped)", () => {
  it("reports loudly that no real Postgres was used in this run", () => {
    // eslint-disable-next-line no-console
    console.warn("[durable-stores] LIVE POSTGRES PROOF SKIPPED: Docker unavailable (or OMEGA_DURABLE_STORES_PG_TEST=0).");
    expect(pgEnabled).toBe(false);
  });
});

afterAll(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});
