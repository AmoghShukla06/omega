import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, describe, expect, it } from "vitest";
import {
  verifiablyDeleteMemory,
  type MemoryOperation,
  type MemoryDeletionReceipt,
  type MemoryStore,
} from "@omega/memory";
import { SqliteMemoryStore } from "./index.js";

// v3.2 (RED) on SQLite, item d-carry-4 / R6 (fi-security ruling A, all stores): a crash between the delete and the redaction, then a retry of
// the erase on the same handle or on a fresh handle, and a fresh handle with no prior crash, in a store that does NOT pass the single-org gate.
// Evidence class: deterministic fixtures through public entry points (no model, no network); every store API used exists at REL (1cc1eca8), at v3
// (be1c7dd6) and at the v3.1 head. The byte check reads every table of the database file with node:sqlite, as a raw document read would.
// Cases as in packages/memory/src/memory-erasure-v32-crash-retry.test.ts:
//   - Gates that fail the single-org condition: MIXED (one live org-z record, store configured single-org) and CONFIGURED MULTI-TENANT (records
//     with no orgId, written through a single-org handle; the erase runs on a handle opened with tenancy "multi-tenant").
//   - Crash simulations: (c1) store.delete(id, { redactContent: true }) and no redaction after it; (c2) verifiablyDeleteMemory whose redaction
//     throws. Retry on the same handle or on a fresh handle. (c3) no crash, a fresh handle (no in-process place mark).
//   - Expected at the fixed head: verified:false with one fixed value-free reason, and the peer's op-log entries byte-identical (no write).
//   - Positive controls (pass at every commit): no residual verifies; an entry of a record of a different org is not counted or written; a single-org
//     store with no org anywhere still scrubs a live org-less peer on a fresh handle and verifies.
// SQLite has no record update, so the peer keeps the quote in its live body; the byte check skips the live records (omega_memory and its full-text
// index), and the SQLite verify does not count a live body (at REL either). Messages are value-free: comparisons are booleans.

const CONTENT = "Ana V32_CRASH_RETRY_CANARY_1 private note";
const owner = "owner-a";
const admin = { allTenants: true as const, actor: { userId: "fixture-administrator" } };
type Tenancy = { tenancy?: "single-org" | "multi-tenant" };
type Gate = "MIXED (one live org-z record)" | "configured multi-tenant, records org-less";
const gates: readonly Gate[] = [
  "MIXED (one live org-z record)",
  "configured multi-tenant, records org-less",
];
type PeerKind = "names the id" | "quotes the id and text";
const peerKinds: readonly PeerKind[] = ["names the id", "quotes the id and text"];
type Scenario =
  | "c1 plain delete, retry on the same handle"
  | "c1 plain delete, retry on a fresh handle"
  | "c2 throwing redaction, retry on the same handle"
  | "c2 throwing redaction, retry on a fresh handle"
  | "c3 no crash, fresh handle";
const scenarios: readonly Scenario[] = [
  "c1 plain delete, retry on the same handle",
  "c1 plain delete, retry on a fresh handle",
  "c2 throwing redaction, retry on the same handle",
  "c2 throwing redaction, retry on a fresh handle",
  "c3 no crash, fresh handle",
];
const T = { timeout: 60_000 };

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

async function open(tenancy: Tenancy = {}) {
  const dir = await mkdtemp(join(tmpdir(), "omega-ome69v32-crash-sqlite-"));
  dirs.push(dir);
  const path = join(dir, "mem.db");
  const handle = async (options: Tenancy = tenancy) => {
    const store = await SqliteMemoryStore.open(path, options);
    stores.push(store);
    return store;
  };
  const store = await handle();
  /** The operation log as stored, read back through a fresh handle. */
  const log = async (): Promise<MemoryOperation[]> => {
    const fresh = await SqliteMemoryStore.open(path, tenancy);
    try {
      return await fresh.listOperations();
    } finally {
      fresh.close();
    }
  };
  /** Every row of every table except the live records (omega_memory and its full-text index), as text. */
  const bytes = (): string => {
    const db = new DatabaseSync(path);
    try {
      const tables = (
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
          name: string;
        }[]
      )
        .map((row) => row.name)
        .filter((name) => name !== "omega_memory" && !name.startsWith("omega_memory_fts"));
      return tables
        .map((name) =>
          JSON.stringify(
            db.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all(),
            (_key, value: unknown) =>
              value instanceof Uint8Array ? Buffer.from(value).toString("latin1") : value,
          ),
        )
        .join("\n");
    } finally {
      db.close();
    }
  };
  return { path, store, handle, log, bytes };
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

/** The administrator whose redaction throws: the process dies between the delete (memory-deletion.ts:162) and the redaction (:174). */
function crashingAdministrator(store: SqliteMemoryStore): MemoryStore {
  const inner = administrator(store);
  return new Proxy(inner, {
    get(target, key) {
      if (key === "redactMemoryOperations")
        return async () => {
          throw new Error("simulated crash before the redaction");
        };
      return Reflect.get(target, key);
    },
  });
}

const entriesOf = (log: readonly MemoryOperation[], memoryId: string): string =>
  JSON.stringify(log.filter((op) => op.memoryId === memoryId));
const user = (
  org: string | undefined,
  content: string,
  metadata?: Record<string, unknown>,
): Parameters<MemoryStore["put"]>[0] =>
  ({
    ...(org === undefined ? {} : { orgId: org }),
    ownerId: owner,
    scope: "user" as const,
    content,
    tags: [],
    importance: 0.5,
    ...(metadata === undefined ? {} : { metadata }),
  }) as Parameters<MemoryStore["put"]>[0];
const quoting = (id: string) => ({ quote: { memoryId: id, field: "content", text: CONTENT } });
const naming = (id: string) => ({ edge: { sourceId: id, kind: "supports" } });

/** Puts the erased record and one live same-scope peer whose op-log entries hold the id (and the text). */
async function seed(
  store: SqliteMemoryStore,
  erasedOrg: string | undefined,
  peerOrg: string | undefined,
  peerKind: PeerKind,
) {
  const ana = await store.put(user(erasedOrg, CONTENT));
  const peer = await store.put(
    user(peerOrg, "Bo note", peerKind === "names the id" ? naming(ana.id) : quoting(ana.id)),
  );
  return { ana, peer };
}

interface Prepared {
  readonly ana: { id: string };
  readonly peer: { id: string };
  readonly first: SqliteMemoryStore;
  fresh(): Promise<SqliteMemoryStore>;
  log(): Promise<MemoryOperation[]>;
  bytes(): string;
}

/** A store that fails the single-org gate, holding the erased record and one org-less live peer (an org-z record is live in the MIXED gate). */
async function prepare(gate: Gate, peerKind: PeerKind): Promise<Prepared> {
  const opened = await open();
  if (gate === "MIXED (one live org-z record)") {
    await opened.store.put({
      orgId: "org-z",
      ownerId: "owner-z",
      scope: "user",
      content: "An unrelated org-z note",
      tags: [],
      importance: 0.5,
    });
    const { ana, peer } = await seed(opened.store, undefined, undefined, peerKind);
    return {
      ana,
      peer,
      first: opened.store,
      fresh: () => opened.handle(),
      log: opened.log,
      bytes: opened.bytes,
    };
  }
  const { ana, peer } = await seed(opened.store, undefined, undefined, peerKind);
  opened.store.close();
  const multi = await opened.handle({ tenancy: "multi-tenant" });
  return {
    ana,
    peer,
    first: multi,
    fresh: () => opened.handle({ tenancy: "multi-tenant" }),
    log: opened.log,
    bytes: opened.bytes,
  };
}

interface Run {
  readonly receipt: MemoryDeletionReceipt;
  readonly before: string;
  readonly after: string;
  readonly bytesAfter: string;
}

/** Drives the crash (when the scenario has one) and then the retry E1 on the chosen handle; reads the peer's entries around the retry. */
async function retry(p: Prepared, scenario: Scenario): Promise<Run> {
  if (scenario.startsWith("c1"))
    expect(
      await p.first.delete(p.ana.id, { redactContent: true, ...admin }),
      "fixture: the plain delete",
    ).toBe(true);
  if (scenario.startsWith("c2"))
    await expect(
      verifiablyDeleteMemory(crashingAdministrator(p.first), p.ana.id, { verifyAttempts: 1 }),
      "fixture: the crash",
    ).rejects.toThrow();
  const sameHandle = scenario.includes("same handle");
  const handle = sameHandle ? p.first : await p.fresh();
  expect(handle === p.first, "fixture: the handle of the retry").toBe(sameHandle);
  const before = entriesOf(await p.log(), p.peer.id);
  expect(before.includes(p.ana.id), "fixture: the peer's entries name the erased id").toBe(true);
  const receipt = await verifiablyDeleteMemory(administrator(handle), p.ana.id, {
    verifyAttempts: 1,
  });
  return { receipt, before, after: entriesOf(await p.log(), p.peer.id), bytesAfter: p.bytes() };
}

const isValueFree = (reason: unknown, ...values: readonly string[]): boolean =>
  typeof reason === "string" &&
  reason.length > 0 &&
  values.every((value) => !reason.includes(value)) &&
  !/org-|owner-|\bmem/i.test(reason);

describe("SqliteMemoryStore: a crash then a retry on a store that fails the single-org gate (v3.2, d-carry-4 / R6)", () => {
  const kind = "sqlite";
  for (const gate of gates) {
    for (const peerKind of peerKinds) {
      for (const scenario of scenarios) {
        it(
          `d-carry-4 [${kind}] [${gate}] [peer ${peerKind}] [${scenario}] E1: an org-less live same-scope peer entry left unscrubbed gives verified:false and is not written`,
          T,
          async () => {
            const p = await prepare(gate, peerKind);
            const run = await retry(p, scenario);
            expect.soft(run.after === run.before, "the retry wrote the peer's entry").toBe(true);
            expect
              .soft(
                run.receipt.verified,
                "R6: the receipt reads verified:true while the peer's entry keeps the erased id",
              )
              .toBe(false);
            if (peerKind === "quotes the id and text")
              expect
                .soft(
                  run.bytesAfter.includes(CONTENT),
                  "fixture: the peer's entry keeps the erased text, so the receipt cannot read verified",
                )
                .toBe(true);
          },
        );
      }
    }
  }

  // The reason is one fixed constant: it names no entry, record, tenant or count, and is the same for two different ids and peers.
  for (const gate of gates) {
    it(
      `d-carry-4 reason [${kind}] [${gate}] [c1 plain delete, retry on a fresh handle] E1: the receipt names the residual by one fixed value-free reason`,
      T,
      async () => {
        const reasons: unknown[] = [];
        for (const peerKind of peerKinds) {
          const p = await prepare(gate, peerKind);
          const run = await retry(p, "c1 plain delete, retry on a fresh handle");
          expect.soft(run.receipt.verified, "R6: the receipt reads verified:true").toBe(false);
          expect
            .soft(
              isValueFree(run.receipt.auditVerificationReason, p.ana.id, p.peer.id, CONTENT),
              "the receipt carries no value-free reason",
            )
            .toBe(true);
          reasons.push(run.receipt.auditVerificationReason);
        }
        expect
          .soft(
            reasons[0] === reasons[1],
            "the reason differs between two erases, so it is not one fixed constant",
          )
          .toBe(true);
      },
    );
  }

  // Positive controls (they pass at every commit).
  for (const gate of gates) {
    it(
      `d-carry-4 control [${kind}] [${gate}] [c1 plain delete, retry on a fresh handle] E1: with no peer residual the retry verifies`,
      T,
      async () => {
        const opened = await open();
        let first = opened.store;
        if (gate === "MIXED (one live org-z record)")
          await opened.store.put({
            orgId: "org-z",
            ownerId: "owner-z",
            scope: "user",
            content: "An unrelated org-z note",
            tags: [],
            importance: 0.5,
          });
        const ana = await opened.store.put(user(undefined, CONTENT)),
          other = await opened.store.put(user(undefined, "Bo note, no reference to Ana"));
        if (gate !== "MIXED (one live org-z record)") {
          opened.store.close();
          first = await opened.handle({ tenancy: "multi-tenant" });
        }
        expect(
          await first.delete(ana.id, { redactContent: true, ...admin }),
          "fixture: the plain delete",
        ).toBe(true);
        const handle = await opened.handle(
          gate === "MIXED (one live org-z record)" ? undefined : { tenancy: "multi-tenant" },
        );
        const before = entriesOf(await opened.log(), other.id);
        const receipt = await verifiablyDeleteMemory(administrator(handle), ana.id, {
          verifyAttempts: 1,
        });
        expect(
          entriesOf(await opened.log(), other.id) === before,
          "the retry wrote an unrelated record's entry",
        ).toBe(true);
        expect(receipt, "the retry did not verify with no residual").toMatchObject({
          verified: true,
          auditContentResidual: false,
        });
      },
    );
  }

  for (const peerKind of peerKinds) {
    it(
      `d-carry-4 control [${kind}] [multi-tenant, peer of org-b] [peer ${peerKind}] [c1 plain delete, retry on a fresh handle] E1: an entry of a record of a different org is not counted and not written`,
      T,
      async () => {
        const opened = await open({ tenancy: "multi-tenant" });
        const { ana, peer } = await seed(opened.store, "org-a", "org-b", peerKind);
        expect(
          await opened.store.delete(ana.id, { redactContent: true, ...admin }),
          "fixture: the plain delete",
        ).toBe(true);
        const handle = await opened.handle();
        const before = entriesOf(await opened.log(), peer.id);
        expect(before.includes(ana.id), "fixture: the peer's entries name the erased id").toBe(
          true,
        );
        const receipt = await verifiablyDeleteMemory(administrator(handle), ana.id, {
          verifyAttempts: 1,
        });
        expect(
          entriesOf(await opened.log(), peer.id) === before,
          "the retry wrote another org's entry",
        ).toBe(true);
        expect(
          receipt.verified,
          "an entry of a different org was counted against the receipt",
        ).toBe(true);
      },
    );
  }

  for (const peerKind of peerKinds) {
    it(
      `d-carry-4 control [${kind}] [single-org, no org anywhere] [peer ${peerKind}] [c3 no crash, fresh handle] E1: a live org-less peer entry is scrubbed and the receipt verifies`,
      T,
      async () => {
        const opened = await open();
        const { ana, peer } = await seed(opened.store, undefined, undefined, peerKind);
        const handle = await opened.handle();
        const receipt = await verifiablyDeleteMemory(administrator(handle), ana.id, {
          verifyAttempts: 1,
        });
        const entries = entriesOf(await opened.log(), peer.id);
        expect(
          peerKind === "names the id" ? entries.includes(ana.id) : entries.includes(CONTENT),
          "the erase left the id or text in a live org-less peer's entry",
        ).toBe(false);
        expect(receipt, "the clean single-org erase did not verify").toMatchObject({
          found: true,
          verified: true,
          auditContentResidual: false,
        });
      },
    );
  }
});
