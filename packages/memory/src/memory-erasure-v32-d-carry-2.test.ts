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
  type MemoryTombstoneStore,
} from "./stores/memory.js";

// v3.2 (RED), item d-carry-2: ONE org-bearing record or logged snapshot anywhere in a single-org-configured store must not turn the
// counting off (fi-security ruling A). Evidence class: deterministic fixtures through public entry points only (no model, no network).
//
// Fixture: a store with tenancy "single-org", an erased org-less record, and two live org-less same-scope (same owner, user scope) records whose
// op-log entries name the erased id or hold its text (seedPair). One record of another tenant (org-z, owner-z) is live, parked, or only a
// logged snapshot (the trigger).
// Expected at the v3.2 head: the erase WRITES nothing (positive placement, live to live only; a store with an org-bearing record does not place
// an org-less record), and the receipt of E1 reads verified:false with ONE fixed constant value-free reason (it names no entry, record,
// tenant or count). E2 returns no receipt: its no-write case passes at every commit, and its verify is the E1 re-run on the erased id.
// Positive controls (pass at the start head 77c016e0 and at the v3.2 head): a single-org store with no orgId anywhere scrubs the org-less live
// peer and verifies true; a clean erase beside an org-z record verifies true; an entry of a KNOWN DIFFERENT org is not counted (F2 RED (3));
// a same-org peer is scrubbed although an org-z record exists.
// Entry points: E1 verifiablyDeleteMemory(administrator(store), id), E2 store.delete(id, { redactContent, allTenants }) followed by
// store.redactMemoryOperations(id, { includeLinks: true }). "Byte-identical": JSON of the other record's op-log entries before and after.

const CONTENT = "Ana V32_D_CARRY_2_CANARY_1 private note";
const owner = "owner-a";
const admin = { allTenants: true as const, actor: { userId: "fixture-administrator" } };
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
type Store = InMemoryMemoryStore | FileMemoryStore;
type RecordInput = Parameters<MemoryStore["put"]>[0];

type Kind = "inmemory" | "file-keyed" | "file-plain";
const kinds: readonly Kind[] = ["inmemory", "file-keyed", "file-plain"];
type Entry = "E1 verifiablyDeleteMemory" | "E2 delete+redactMemoryOperations";
const entries: readonly Entry[] = ["E1 verifiablyDeleteMemory", "E2 delete+redactMemoryOperations"];
type Trigger = "one live org-z record" | "one parked org-z record" | "one org-z logged snapshot";
const triggers: readonly Trigger[] = [
  "one live org-z record",
  "one parked org-z record",
  "one org-z logged snapshot",
];

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

interface Opened {
  readonly store: Store;
  log(): Promise<MemoryOperation[]>;
  bytes(withRecords?: boolean): Promise<string>;
}

async function open(kind: Kind): Promise<Opened> {
  const options = { tenancy: "single-org" as const };
  if (kind === "inmemory") {
    const store = new InMemoryMemoryStore(options);
    return {
      store,
      log: () => store.listOperations(),
      bytes: async (withRecords = false) =>
        JSON.stringify(await store.listOperations()) +
        (withRecords ? JSON.stringify(await store.list(undefined, { allTenants: true })) : ""),
    };
  }
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69v32-dc2-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  const handle = () =>
    new FileMemoryStore(
      file,
      kind === "file-plain" ? { ...options, encryption: false as const } : { ...options },
    );
  const store = handle();
  const bytes = async (withRecords = false): Promise<string> => {
    let text = JSON.stringify(await handle().listOperations());
    for (const name of await readdir(dir)) {
      const raw = await readFile(path.join(dir, name), "utf8");
      if (name !== "memory.json" || kind === "file-keyed" || withRecords) {
        text += raw;
        continue;
      }
      const { records: _live, ...rest } = JSON.parse(raw) as Record<string, unknown>; // the live records are other records' own bodies
      text += JSON.stringify(rest);
    }
    return text;
  };
  return { store, log: () => handle().listOperations(), bytes };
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

async function erase(
  entry: Entry,
  store: Store,
  id: string,
): Promise<MemoryDeletionReceipt | undefined> {
  if (entry === "E1 verifiablyDeleteMemory")
    return verifiablyDeleteMemory(administrator(store), id, FAST);
  expect(await store.delete(id, { redactContent: true, ...admin }), "fixture: the E2 delete").toBe(
    true,
  );
  await store.redactMemoryOperations(id, { includeLinks: true });
  return undefined;
}

const entriesOf = (log: readonly MemoryOperation[], memoryId: string): string =>
  JSON.stringify(log.filter((op) => op.memoryId === memoryId));
const liveOf = async (store: Store, id: string): Promise<string> =>
  JSON.stringify(
    (await store.list(undefined, { allTenants: true })).filter((record) => record.id === id),
  );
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

/** The erased record and two live same-scope records of `otherOrg` whose op-log entries quote its text and name its id (the live bodies are cleaned). */
async function seedPair(store: Store, erasedOrg: string | undefined, otherOrg: string | undefined) {
  const ana = await store.put(user(erasedOrg, CONTENT));
  const quoter = await store.put(user(otherOrg, "Bo quotes Ana", quoting(ana.id)));
  const namer = await store.put(user(otherOrg, "Cy links Ana", naming(ana.id)));
  for (const record of [quoter, namer])
    await store.update(record.id, { metadata: { plain: true } }, { ...admin });
  return { ana, quoter, namer };
}

/** Puts ONE org-bearing item of another tenant into the store, as a live record, a parked record or a logged snapshot of a record that is not live. */
async function plantOrgZ(store: Store, trigger: Trigger): Promise<void> {
  const zedInput = {
    orgId: "org-z",
    ownerId: "owner-z",
    scope: "user" as const,
    content: "An unrelated org-z note",
    tags: [],
    importance: 0.5,
  };
  if (trigger === "one org-z logged snapshot") {
    const donor = new InMemoryMemoryStore();
    const zed = await donor.put(zedInput);
    const put = (await donor.listOperations()).find(
      (op) => op.memoryId === zed.id && op.kind === "record.put",
    )!;
    const forged = {
      ...put,
      after: { ...(put.after as object), orgId: "org-z" },
    } as MemoryOperation;
    await (store as InMemoryMemoryStore).importPortableState({
      records: [],
      blocks: [],
      links: [],
      operations: [forged],
    });
    expect(
      JSON.stringify(await store.listOperations()),
      "fixture: a logged snapshot carries org-z",
    ).toContain('"orgId":"org-z"');
    expect(await liveOf(store, zed.id), "fixture: the snapshot's record is not live").toBe("[]");
    return;
  }
  const zed = await store.put(zedInput);
  if (trigger === "one parked org-z record") {
    await (store as unknown as MemoryTombstoneStore).tombstone(zed.id, {
      reason: "evict",
      ...admin,
    });
    expect(
      JSON.stringify(
        await (store as unknown as MemoryTombstoneStore).listTombstones({ allTenants: true }),
      ),
      "fixture: the parked copy carries org-z",
    ).toContain("org-z");
  }
}

/** The receipt is value-free: no other record's id, no tenant name, no text of another record. */
function expectValueFree(receipt: MemoryDeletionReceipt, others: readonly string[]) {
  const text = JSON.stringify(receipt);
  for (const needle of [...others, "org-z", "owner-z", "Bo quotes Ana", "Cy links Ana"])
    expect
      .soft(text.includes(needle), "the receipt names another record, tenant or text")
      .toBe(false);
}

describe.each(kinds)(
  "%s store: one org-bearing record cannot turn the counting off (v3.2 d-carry-2)",
  (kind) => {
    for (const trigger of triggers) {
      it(`[d-carry-2] ${kind}, ${trigger}, E1 verifiablyDeleteMemory: an org-less same-scope peer's entry that holds the erased id and text is not written and the receipt reads verified:false`, async () => {
        const opened = await open(kind);
        await plantOrgZ(opened.store, trigger);
        const { ana, quoter, namer } = await seedPair(opened.store, undefined, undefined);
        const before = await opened.log();
        for (const [id, needle] of [
          [quoter.id, CONTENT],
          [namer.id, ana.id],
        ] as const)
          expect(
            entriesOf(before, id),
            "fixture: the peer's entry holds the erased text or id",
          ).toContain(needle);
        const receipt = (await erase("E1 verifiablyDeleteMemory", opened.store, ana.id))!;
        const after = await opened.log();
        for (const id of [quoter.id, namer.id])
          expect
            .soft(
              entriesOf(after, id) === entriesOf(before, id),
              "the erase wrote another record's entry",
            )
            .toBe(true);
        expect
          .soft(receipt, "an unscrubbed same-scope org-less entry did not withhold verified")
          .toMatchObject({ found: true, verified: false });
        expectValueFree(receipt, [quoter.id, namer.id]);
      });

      it(`[d-carry-2] ${kind}, ${trigger}, E2 delete+redactMemoryOperations: no write to the org-less same-scope peer's entry (no receipt; passes at every commit)`, async () => {
        const opened = await open(kind);
        await plantOrgZ(opened.store, trigger);
        const { ana, quoter, namer } = await seedPair(opened.store, undefined, undefined);
        const before = await opened.log();
        await erase("E2 delete+redactMemoryOperations", opened.store, ana.id);
        const after = await opened.log();
        for (const id of [quoter.id, namer.id])
          expect
            .soft(
              entriesOf(after, id) === entriesOf(before, id),
              "the erase wrote another record's entry",
            )
            .toBe(true);
      });
    }

    it(`[d-carry-2] ${kind}, one live org-z record, E2 then the verifying E1 re-run on the erased id: the receipt reads verified:false and no entry is written`, async () => {
      const opened = await open(kind);
      await plantOrgZ(opened.store, "one live org-z record");
      const { ana, quoter, namer } = await seedPair(opened.store, undefined, undefined);
      await erase("E2 delete+redactMemoryOperations", opened.store, ana.id);
      const before = await opened.log();
      expect(
        entriesOf(before, quoter.id) + entriesOf(before, namer.id),
        "fixture: the E2 erase left the peers' entries as they were",
      ).toContain(CONTENT);
      const receipt = (await erase("E1 verifiablyDeleteMemory", opened.store, ana.id))!;
      const after = await opened.log();
      for (const id of [quoter.id, namer.id])
        expect
          .soft(
            entriesOf(after, id) === entriesOf(before, id),
            "the verifying re-run wrote another record's entry",
          )
          .toBe(true);
      expect
        .soft(receipt.verified, "the re-run read verified:true over an unscrubbed same-scope entry")
        .toBe(false);
    });

    it(`[d-carry-2] ${kind}, one live org-z record, E1: the reason is ONE fixed constant (the same text for one residual peer and for two peers of other ids)`, async () => {
      const reasons: (string | undefined)[] = [];
      for (const peers of [1, 2]) {
        const opened = await open(kind);
        await plantOrgZ(opened.store, "one live org-z record");
        const ana = await opened.store.put(user(undefined, CONTENT));
        for (let n = 0; n < peers; n += 1) {
          const peer = await opened.store.put(
            user(undefined, `Peer ${n} quotes Ana`, quoting(ana.id)),
          );
          await opened.store.update(peer.id, { metadata: { plain: true } }, { ...admin });
        }
        const receipt = (await erase("E1 verifiablyDeleteMemory", opened.store, ana.id))!;
        expect
          .soft(receipt.verified, "the receipt reads verified:true over a residual")
          .toBe(false);
        reasons.push(receipt.auditVerificationReason);
      }
      expect
        .soft(
          typeof reasons[0] === "string" && reasons[0].length > 0,
          "the receipt carries no reason",
        )
        .toBe(true);
      expect
        .soft(reasons[0] === reasons[1], "the reason differs between one and two residual entries")
        .toBe(true);
    });

    // Positive controls.
    for (const entry of entries) {
      it(`(pc1) ${kind}, single-org with no orgId anywhere, ${entry}: an org-less live same-scope peer's entry is scrubbed and a clean erase verifies true`, async () => {
        const opened = await open(kind);
        const { ana, quoter, namer } = await seedPair(opened.store, undefined, undefined);
        const receipt = await erase(entry, opened.store, ana.id);
        const log = await opened.log();
        expect(
          entriesOf(log, quoter.id).includes(CONTENT),
          "a live org-less peer's entry keeps the erased text",
        ).toBe(false);
        expect(
          entriesOf(log, namer.id).includes(ana.id),
          "a live org-less peer's entry keeps the erased id",
        ).toBe(false);
        expect(
          (await opened.bytes(true)).includes(CONTENT),
          "the stored bytes keep the erased text",
        ).toBe(false);
        if (receipt !== undefined)
          expect(receipt, "a complete erase did not verify").toMatchObject({
            found: true,
            verified: true,
            auditContentResidual: false,
          });
      });
    }

    for (const trigger of triggers) {
      it(`(pc2) ${kind}, ${trigger}, E1: a clean erase of an org-less record with no peer verifies true`, async () => {
        const opened = await open(kind);
        await plantOrgZ(opened.store, trigger);
        const ana = await opened.store.put(user(undefined, CONTENT));
        const receipt = await erase("E1 verifiablyDeleteMemory", opened.store, ana.id);
        expect(receipt, "a clean erase did not verify").toMatchObject({
          found: true,
          deleted: true,
          verified: true,
          auditContentResidual: false,
        });
      });
    }

    for (const entry of entries) {
      it(`(pc3) ${kind}, ${entry}: an entry of a live record of a KNOWN DIFFERENT org (org-z peer, org-a erased) is not written and not counted`, async () => {
        const opened = await open(kind);
        const { ana, quoter, namer } = await seedPair(opened.store, "org-a", "org-z");
        const before = await opened.log();
        const receipt = await erase(entry, opened.store, ana.id);
        const after = await opened.log();
        for (const id of [quoter.id, namer.id])
          expect(
            entriesOf(after, id) === entriesOf(before, id),
            "the erase wrote another tenant's entry",
          ).toBe(true);
        if (receipt !== undefined)
          expect(receipt, "a known different org's entry was counted").toMatchObject({
            found: true,
            verified: true,
          });
      });

      it(`(pc4) ${kind}, ${entry}: a same-org (org-a) same-scope peer is scrubbed although an org-z record exists, and the receipt verifies`, async () => {
        const opened = await open(kind);
        await plantOrgZ(opened.store, "one live org-z record");
        const { ana, quoter, namer } = await seedPair(opened.store, "org-a", "org-a");
        const receipt = await erase(entry, opened.store, ana.id);
        const log = await opened.log();
        expect(
          entriesOf(log, quoter.id).includes(CONTENT),
          "a same-org peer's entry keeps the erased text",
        ).toBe(false);
        expect(
          entriesOf(log, namer.id).includes(ana.id),
          "a same-org peer's entry keeps the erased id",
        ).toBe(false);
        if (receipt !== undefined)
          expect(receipt, "the same-org erase did not verify").toMatchObject({
            found: true,
            verified: true,
            auditContentResidual: false,
          });
      });
    }
  },
);
