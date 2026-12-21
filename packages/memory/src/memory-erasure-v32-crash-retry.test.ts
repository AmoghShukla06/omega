import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory, type MemoryDeletionReceipt } from "./memory-deletion.js";
import {
  FileMemoryStore,
  InMemoryMemoryStore,
  type MemoryOperation,
  type MemoryStore,
} from "./stores/memory.js";

// v3.2 (RED), item d-carry-4 / R6 (fi-security ruling A, all stores): a crash between the delete and the redaction, then a retry of the
// erase on a fresh handle (or on the same object), and a fresh handle with no prior crash, in a store that does NOT pass the single-org gate.
// Evidence class: deterministic fixtures through public entry points only (no model, no network); every API used here exists at REL (1cc1eca8),
// at v3 (be1c7dd6) and at the v3.1 head, so the same file runs at all of them.
//
// Rule under test: an entry in the caller's own scope by ids (org unknown or equal) that names the erased id or holds its text and that the erase
// did not scrub makes the receipt verified:false with a fixed constant reason, and the erase writes nothing there. Writes stay live-to-live.
//   - Gates that fail the single-org condition: MIXED (one live org-z record in a store configured single-org) and CONFIGURED MULTI-TENANT (the
//     records carry no orgId, written through a single-org handle, and the erase runs on a multi-tenant handle).
//   - Crash simulations: (c1) store.delete(id, { redactContent: true }) with no redaction after it; (c2) verifiablyDeleteMemory whose redaction
//     throws. Retry: on the same handle (the in-memory store: the same object) or on a fresh handle (file stores: a new store object over the same
//     file; the in-memory store: a new object holding the old one's state). (c3) no crash at all, a fresh handle (no in-process place mark).
//   - Positive controls (pass at every commit): with no residual the retry verifies; an entry of a record of a DIFFERENT org is not counted and not
//     written; a single-org store with no org anywhere still scrubs a live org-less peer on a fresh handle and verifies.
// The peer record's op-log entries hold the erased id and text; the peer's live body is updated to a clean metadata so the id and text sit in
// its op-log entries only. "No write": the JSON of the peer's op-log entries is byte-identical before and after the retry (read back through a
// fresh handle on a file). Messages are value-free.

const CONTENT = "Ana V32_CRASH_RETRY_CANARY_1 private note";
const owner = "owner-a";
const admin = { allTenants: true as const, actor: { userId: "fixture-administrator" } };
type Store = InMemoryMemoryStore | FileMemoryStore;
type RecordInput = Parameters<MemoryStore["put"]>[0];
type Tenancy = { tenancy?: "single-org" | "multi-tenant" };
type Kind = "inmemory" | "file-keyed" | "file-plain";
const kinds: readonly Kind[] = ["inmemory", "file-keyed", "file-plain"];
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

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

interface Opened {
  readonly store: Store;
  /** A new handle on the same storage (file stores) or, for the in-memory store, a new object holding the state of `from`. */
  fresh(options?: Tenancy, from?: Store): Promise<Store>;
  /** The operation log as stored (read back through a fresh handle on a file). */
  log(over?: Store): Promise<MemoryOperation[]>;
  /** The stored op log and the stored document (without its live `records` list), as text (raw sealed bytes too on a keyed file). */
  bytes(over?: Store): Promise<string>;
}

async function open(kind: Kind, tenancy: Tenancy = {}): Promise<Opened> {
  if (kind === "inmemory") {
    const store = new InMemoryMemoryStore(tenancy);
    const fresh = async (options: Tenancy = tenancy, from: Store = store) => {
      const next = new InMemoryMemoryStore(options);
      await next.importPortableState({
        records: await from.list(undefined, { allTenants: true }),
        blocks: await from.listBlocks(),
        links: await from.listLinks(),
        operations: await from.listOperations(),
      });
      return next;
    };
    return {
      store,
      fresh,
      log: (over = store) => over.listOperations(),
      bytes: async (over = store) => JSON.stringify(await over.listOperations()),
    };
  }
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69v32-crash-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  const withEncryption = (options: Tenancy) =>
    kind === "file-plain" ? { ...options, encryption: false as const } : { ...options };
  const handle = (options: Tenancy = tenancy) => new FileMemoryStore(file, withEncryption(options));
  const bytes = async (): Promise<string> => {
    let text = JSON.stringify(await handle().listOperations());
    for (const name of await readdir(dir)) {
      const raw = await readFile(path.join(dir, name), "utf8");
      if (name !== "memory.json" || kind === "file-keyed") {
        text += raw;
        continue;
      }
      const { records: _live, ...rest } = JSON.parse(raw) as Record<string, unknown>; // the live records are other records' own bodies
      text += JSON.stringify(rest);
    }
    return text;
  };
  return {
    store: handle(),
    fresh: async (options) => handle(options),
    log: () => handle().listOperations(),
    bytes,
  };
}

/** A raw store used by an administrator: it lists and deletes across tenants. */
function administrator(store: Store): MemoryStore {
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

/** The administrator whose redaction throws: the process dies between the delete (memory-deletion.ts:162) and the redaction (:174). */
function crashingAdministrator(store: Store): MemoryStore {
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
): RecordInput =>
  ({
    ...(org === undefined ? {} : { orgId: org }),
    ownerId: owner,
    scope: "user" as const,
    content,
    tags: [],
    importance: 0.5,
    ...(metadata === undefined ? {} : { metadata }),
  }) as RecordInput;
const quoting = (id: string) => ({ quote: { memoryId: id, field: "content", text: CONTENT } });
const naming = (id: string) => ({ edge: { sourceId: id, kind: "supports" } });

/** Puts the erased record and one live same-scope peer whose op-log entries hold the id (and the text); the peer's live body is then cleaned. */
async function seed(
  store: Store,
  erasedOrg: string | undefined,
  peerOrg: string | undefined,
  peerKind: PeerKind,
) {
  const ana = await store.put(user(erasedOrg, CONTENT));
  const peer = await store.put(
    user(peerOrg, "Bo note", peerKind === "names the id" ? naming(ana.id) : quoting(ana.id)),
  );
  await store.update(peer.id, { metadata: { plain: true } }, { ...admin });
  return { ana, peer };
}

interface Prepared {
  readonly ana: { id: string };
  readonly peer: { id: string };
  /** The handle the first erase attempt (the crash) runs on. */
  readonly first: Store;
  fresh(): Promise<Store>;
  log(over: Store): Promise<MemoryOperation[]>;
  bytes(over: Store): Promise<string>;
}

/** A store that fails the single-org gate, holding the erased record and one org-less live peer (an org-z record is live in the MIXED gate). */
async function prepare(kind: Kind, gate: Gate, peerKind: PeerKind): Promise<Prepared> {
  const opened = await open(kind);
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
      fresh: () => opened.fresh(undefined, opened.store),
      log: opened.log,
      bytes: opened.bytes,
    };
  }
  const { ana, peer } = await seed(opened.store, undefined, undefined, peerKind);
  const multi = await opened.fresh({ tenancy: "multi-tenant" }, opened.store);
  return {
    ana,
    peer,
    first: multi,
    fresh: () => opened.fresh({ tenancy: "multi-tenant" }, multi),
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
  const before = entriesOf(await p.log(handle), p.peer.id);
  expect(before.includes(p.ana.id), "fixture: the peer's entries name the erased id").toBe(true);
  const receipt = await verifiablyDeleteMemory(administrator(handle), p.ana.id, {
    verifyAttempts: 1,
  });
  return {
    receipt,
    before,
    after: entriesOf(await p.log(handle), p.peer.id),
    bytesAfter: await p.bytes(handle),
  };
}

const isValueFree = (reason: unknown, ...values: readonly string[]): boolean =>
  typeof reason === "string" &&
  reason.length > 0 &&
  values.every((value) => !reason.includes(value)) &&
  !/org-|owner-|\bmem/i.test(reason);

describe.each(kinds)(
  "%s store: a crash then a retry on a store that fails the single-org gate (v3.2, d-carry-4 / R6)",
  (kind) => {
    for (const gate of gates) {
      for (const peerKind of peerKinds) {
        for (const scenario of scenarios) {
          it(`d-carry-4 [${kind}] [${gate}] [peer ${peerKind}] [${scenario}] E1: an org-less live same-scope peer entry left unscrubbed gives verified:false and is not written`, async () => {
            const p = await prepare(kind, gate, peerKind);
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
          });
        }
      }
    }

    // The reason is one fixed constant: it names no entry, record, tenant or count, and is the same for two different ids and peers.
    for (const gate of gates) {
      it(`d-carry-4 reason [${kind}] [${gate}] [c1 plain delete, retry on a fresh handle] E1: the receipt names the residual by one fixed value-free reason`, async () => {
        const reasons: unknown[] = [];
        for (const peerKind of peerKinds) {
          const p = await prepare(kind, gate, peerKind);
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
      });
    }

    // Positive controls (they pass at every commit).
    for (const gate of gates) {
      it(`d-carry-4 control [${kind}] [${gate}] [c1 plain delete, retry on a fresh handle] E1: with no peer residual the retry verifies`, async () => {
        const opened = await open(kind);
        let first: Store = opened.store;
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
        if (gate !== "MIXED (one live org-z record)")
          first = await opened.fresh({ tenancy: "multi-tenant" }, opened.store);
        expect(
          await first.delete(ana.id, { redactContent: true, ...admin }),
          "fixture: the plain delete",
        ).toBe(true);
        const handle = await (gate === "MIXED (one live org-z record)"
          ? opened.fresh(undefined, first)
          : opened.fresh({ tenancy: "multi-tenant" }, first));
        const before = entriesOf(await opened.log(handle), other.id);
        const receipt = await verifiablyDeleteMemory(administrator(handle), ana.id, {
          verifyAttempts: 1,
        });
        expect(
          entriesOf(await opened.log(handle), other.id) === before,
          "the retry wrote an unrelated record's entry",
        ).toBe(true);
        // 0537f419 V3 + f3235d83: an in-memory store's fresh handle holds no place for Ana's id, so the retry writes none of her own entries (counted, never written): verified:false.
        expect(receipt, "the retry did not verify with no residual").toMatchObject(
          kind === "inmemory"
            ? { verified: false }
            : { verified: true, auditContentResidual: false },
        );
      });
    }

    for (const peerKind of peerKinds) {
      it(`d-carry-4 control [${kind}] [multi-tenant, peer of org-b] [peer ${peerKind}] [c1 plain delete, retry on a fresh handle] E1: an entry of a record of a different org is not counted and not written`, async () => {
        const opened = await open(kind, { tenancy: "multi-tenant" });
        const { ana, peer } = await seed(opened.store, "org-a", "org-b", peerKind);
        expect(
          await opened.store.delete(ana.id, { redactContent: true, ...admin }),
          "fixture: the plain delete",
        ).toBe(true);
        const handle = kind === "inmemory" ? opened.store : await opened.fresh();
        const before = entriesOf(await opened.log(handle), peer.id);
        expect(before.includes(ana.id), "fixture: the peer's entries name the erased id").toBe(
          true,
        );
        const receipt = await verifiablyDeleteMemory(administrator(handle), ana.id, {
          verifyAttempts: 1,
        });
        expect(
          entriesOf(await opened.log(handle), peer.id) === before,
          "the retry wrote another org's entry",
        ).toBe(true);
        expect(
          receipt.verified,
          "an entry of a different org was counted against the receipt",
        ).toBe(true);
      });
    }

    for (const peerKind of peerKinds) {
      it(`d-carry-4 control [${kind}] [single-org, no org anywhere] [peer ${peerKind}] [c3 no crash, fresh handle] E1: a live org-less peer entry is scrubbed and the receipt verifies`, async () => {
        const opened = await open(kind);
        const { ana, peer } = await seed(opened.store, undefined, undefined, peerKind);
        const handle = await opened.fresh(undefined, opened.store);
        const receipt = await verifiablyDeleteMemory(administrator(handle), ana.id, {
          verifyAttempts: 1,
        });
        const entries = entriesOf(await opened.log(handle), peer.id);
        expect(
          peerKind === "names the id" ? entries.includes(ana.id) : entries.includes(CONTENT),
          "the erase left the id or text in a live org-less peer's entry",
        ).toBe(false);
        expect(receipt, "the clean single-org erase did not verify").toMatchObject({
          found: true,
          verified: true,
          auditContentResidual: false,
        });
      });
    }
  },
);
