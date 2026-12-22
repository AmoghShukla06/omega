import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory, type MemoryDeletionReceipt } from "./memory-deletion.js";
import { createTenantScopedMemoryStore } from "./memory-tenant-scoped-store.js";
import {
  FileMemoryStore,
  InMemoryMemoryStore,
  type MemoryOperation,
  type MemoryStore,
  type MemoryTombstoneStore,
} from "./stores/memory.js";

// v3.1 (RED): the single-organization rule of an administrator's erase (lead + fi-security ruling 7d30adbf, STEER 1).
// Evidence class: deterministic fixtures through public entry points only (no model, no network); every API used here exists at REL
// (1cc1eca8), at v3 (be1c7dd6) and at the v3.1 head, so the same file runs at all three.
//
// Rule under test:
//   - A store whose own configuration is single-org AND whose records and logged snapshots carry no orgId: an empty org on both sides is the
//     one tenant, for LIVE-to-LIVE placement only. An erase scrubs a live same-scope org-less record's entry that names the erased id or holds
//     its text, the op log keeps none of the erased text, and the receipt reads verified:true (case a); P1-10 erases a same-scope org-less
//     derived fact (case p1-10).
//   - Fail-closed (v3.2 ruling A: an org-less record is not written, and an unscrubbed entry withholds verified, so the receipt reads verified:false) in a MIXED store (case b), in a store configured multi-tenant whose
//     records all lack an org (case d), in a single-org store where one unrelated record or one logged snapshot carries an org (case e),
//     on a fresh handle whose only place of the erased record is the durable place book (case f), and through a tenant view (case g).
//   - Positive control: a same-org (org-a on both sides) same-scope live record is scrubbed in single-org and multi-tenant stores (case h).
// Entry points: E1 verifiablyDeleteMemory(administrator(store), id) and E2 store.delete(id, { redactContent, allTenants }) followed by
// store.redactMemoryOperations(id, { includeLinks: true }) (E2 returns no receipt). "Byte-identical": JSON of the other record's op-log entries,
// read back through a fresh handle on the same file (file stores), before and after the erase. Messages are value-free.
//
// Why the other record's entry holds the erased text by a `quote: { memoryId, field, text }`: the erase's scrub finds another record's entry by
// an id reference (sourceId / targetId / memoryId with a payload / { id, content }); free text alone with no id is not found at any of the
// three commits, so it is not the regression. A scrub of such an entry replaces it with digests, so the text leaves the op log with it.
// The other records are updated to a clean metadata after they quote or name the erased record (seedPair), so the erased text and id sit in
// their op-log entries only and a complete erase leaves none in the stored bytes, live records included. Where a live body keeps the quote
// (the "live body" variant of case a), an erase does not edit another live record, so that byte check skips the document's `records` list and
// the receipt is not asserted (a file store's verify counts a live body that names the erased id, at REL too).

const CONTENT = "Ana V31_SINGLE_ORG_CANARY_1 private note";
const owner = "owner-a";
const admin = { allTenants: true as const, actor: { userId: "fixture-administrator" } };
type Store = InMemoryMemoryStore | FileMemoryStore;
type RecordInput = Parameters<MemoryStore["put"]>[0];

type Kind = "inmemory" | "file-keyed" | "file-plain";
const kinds: readonly Kind[] = ["inmemory", "file-keyed", "file-plain"];
type Entry = "E1 verifiablyDeleteMemory" | "E2 delete+redactMemoryOperations";
const entries: readonly Entry[] = ["E1 verifiablyDeleteMemory", "E2 delete+redactMemoryOperations"];
type Tenancy = { tenancy?: "single-org" | "multi-tenant" };
const tenancies: readonly [string, Tenancy][] = [
  ["tenancy omitted", {}],
  ['tenancy "single-org"', { tenancy: "single-org" }],
];

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

interface Opened {
  readonly store: Store;
  /** A new handle on the same storage (file stores) or, for the in-memory store, a new store object holding the old one's state. */
  fresh(options?: Tenancy): Promise<Store>;
  /** The operation log as stored (read back through a fresh handle on a file). */
  log(): Promise<MemoryOperation[]>;
  /** The stored op log and the stored document (without its live `records` list unless `withRecords`), as text (raw sealed bytes too on a keyed file). */
  bytes(withRecords?: boolean): Promise<string>;
}

async function open(kind: Kind, tenancy: Tenancy = {}): Promise<Opened> {
  if (kind === "inmemory") {
    const store = new InMemoryMemoryStore(tenancy);
    const fresh = async (options: Tenancy = tenancy) => {
      const next = new InMemoryMemoryStore(options);
      await next.importPortableState({
        records: await store.list(undefined, { allTenants: true }),
        blocks: await store.listBlocks(),
        links: await store.listLinks(),
        operations: await store.listOperations(),
      });
      return next;
    };
    return {
      store,
      fresh,
      log: () => store.listOperations(),
      bytes: async (withRecords = false) =>
        JSON.stringify(await store.listOperations()) +
        (withRecords ? JSON.stringify(await store.list(undefined, { allTenants: true })) : ""),
    };
  }
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69v31-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  const withEncryption = (options: Tenancy) =>
    kind === "file-plain" ? { ...options, encryption: false as const } : { ...options };
  const handle = (options: Tenancy = tenancy) => new FileMemoryStore(file, withEncryption(options));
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
  return {
    store,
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

/** `alreadyDeleted`: the record was deleted (redactContent, no redaction yet) before this run, so the delete itself reports false. */
async function erase(
  entry: Entry,
  store: Store,
  id: string,
  alreadyDeleted = false,
): Promise<MemoryDeletionReceipt | undefined> {
  if (entry === "E1 verifiablyDeleteMemory")
    return verifiablyDeleteMemory(administrator(store), id, { verifyAttempts: 1 });
  expect(await store.delete(id, { redactContent: true, ...admin }), "fixture: the E2 delete").toBe(
    !alreadyDeleted,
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
/** Another record's metadata that names the erased id and holds the erased text (a quote with a payload). */
const quoting = (id: string) => ({ quote: { memoryId: id, field: "content", text: CONTENT } });
/** Another record's metadata that names the erased id only. */
const naming = (id: string) => ({ edge: { sourceId: id, kind: "supports" } });

/**
 * Puts the erased record and two live same-scope records of `otherOrg`: one quotes its text (a quote that names its id), one names its id.
 * Unless `liveBody`, both are then updated to a metadata that holds neither, so the text and the id sit in their op-log entries only (the
 * `record.put` after and the `record.update` before snapshots): the live body is clean, and a receipt can be complete with no residual.
 * With `liveBody` the live records keep the quote (an erase does not edit another live record's body).
 */
async function seedPair(
  store: Store,
  erasedOrg: string | undefined,
  otherOrg: string | undefined,
  liveBody = false,
) {
  const ana = await store.put(user(erasedOrg, CONTENT));
  const quoter = await store.put(user(otherOrg, "Bo quotes Ana", quoting(ana.id)));
  const namer = await store.put(user(otherOrg, "Cy links Ana", naming(ana.id)));
  if (!liveBody)
    for (const record of [quoter, namer])
      await store.update(record.id, { metadata: { plain: true } }, { ...admin });
  return { ana, quoter, namer };
}

/** Asserts that the erase left the other records' entries byte-identical and did not count them (fail-closed). */
async function expectUntouched(
  opened: Opened,
  ids: readonly string[],
  run: () => Promise<MemoryDeletionReceipt | undefined>,
  what: string,
) {
  const before = await opened.log();
  for (const id of ids)
    expect(
      entriesOf(before, id),
      "fixture: the other record's entry names the erased record",
    ).not.toBe("[]");
  const receipt = await run();
  const after = await opened.log();
  for (const id of ids)
    expect
      .soft(
        entriesOf(after, id) === entriesOf(before, id),
        `${what}: the erase wrote another record's entry`,
      )
      .toBe(true);
  if (receipt !== undefined)
    expect
      .soft(
        receipt,
        `${what}: an unscrubbed reference in the caller's own scope did not withhold verified`,
      )
      .toMatchObject({ found: true, verified: false }); // v3.2 ruling A: an entry the erase did not scrub, in the caller's own scope by ids with an unknown org, makes the receipt verified:false
}

describe.each(kinds)("%s store: the single-organization rule of an erase (v3.1)", (kind) => {
  // (a) The regression guard: a default single-org store with no orgId anywhere scrubs a live same-scope record's entry. The live records'
  // bodies are clean (see seedPair), so the erase can be complete: no erased text anywhere in the stored bytes, records included.
  for (const [label, tenancy] of tenancies) {
    for (const entry of entries) {
      it(`[single-org regression] (a) ${label}, ${entry}: a live same-scope org-less record whose entry quotes the erased text or names the id is scrubbed, and the receipt verifies over no residual`, async () => {
        const opened = await open(kind, tenancy);
        const { ana, quoter, namer } = await seedPair(opened.store, undefined, undefined);
        for (const record of [ana, quoter, namer])
          expect(JSON.stringify(record), "fixture: the record names no orgId").not.toContain(
            "orgId",
          );
        expect(
          await liveOf(opened.store, quoter.id),
          "fixture: the quoting record is live",
        ).toContain(quoter.id);
        expect(
          entriesOf(await opened.log(), quoter.id),
          "fixture: the quoting record's entry holds the erased text",
        ).toContain(CONTENT);
        expect(
          entriesOf(await opened.log(), namer.id),
          "fixture: the naming record's entry names the erased id",
        ).toContain(ana.id);

        const receipt = await erase(entry, opened.store, ana.id);
        const log = await opened.log();
        expect
          .soft(
            entriesOf(log, quoter.id).includes(CONTENT),
            "REGRESSION: a live same-scope org-less record's entry keeps the erased text",
          )
          .toBe(false);
        expect
          .soft(
            entriesOf(log, namer.id).includes(ana.id),
            "REGRESSION: a live same-scope org-less record's entry still names the erased id",
          )
          .toBe(false);
        expect
          .soft(
            (await opened.bytes(true)).includes(CONTENT),
            "REGRESSION: the stored op log or document still holds the erased text",
          )
          .toBe(false);
        if (receipt !== undefined)
          expect
            .soft(receipt, "the receipt does not read verified:true after a complete erase")
            .toMatchObject({ found: true, verified: true, auditContentResidual: false });
      });

      it(`[single-org regression] (a) ${label}, ${entry}, live body keeps the quote: the live record's own entries are scrubbed of the erased text and id`, async () => {
        const opened = await open(kind, tenancy);
        const { ana, quoter, namer } = await seedPair(opened.store, undefined, undefined, true);
        await erase(entry, opened.store, ana.id); // no receipt check: the live body still holds the quote (a file store counts that, at REL too)
        const log = await opened.log();
        expect
          .soft(
            entriesOf(log, quoter.id).includes(CONTENT),
            "REGRESSION: a live same-scope org-less record's entry keeps the erased text",
          )
          .toBe(false);
        expect
          .soft(
            entriesOf(log, namer.id).includes(ana.id),
            "REGRESSION: a live same-scope org-less record's entry still names the erased id",
          )
          .toBe(false);
        expect
          .soft(
            (await opened.bytes()).includes(CONTENT),
            "REGRESSION: the stored op log or the document outside its live records holds the erased text",
          )
          .toBe(false);
      });
    }
  }

  // (p1-10) A same-scope org-less derived fact of the erased turn is erased with it (E1 only: E2 has no fact erase by design).
  // At REL there is no P1-10 fact erase at all, so this fails there; at v3 the exact mode needs a known org, so it fails there too.
  const binding = { agentId: "agent-a", sessionId: "session-a" };
  const source = (turnId: string) => ({
    version: "omega-conversation-raw/v1",
    conversationId: "conv-1",
    sessionId: binding.sessionId,
    turnIndex: 0,
    turnId,
    speaker: "ana",
    role: "user",
    coordinateSystem: "stored-record",
    originalSpan: { start: 0, end: 30 },
    participants: [{ id: "ana", name: "Ana" }],
  });
  const turn = {
    ...binding,
    scope: "session" as const,
    kind: "episodic" as const,
    content: CONTENT,
    tags: ["conversation"],
    importance: 0.3,
    metadata: { source: source("t1") },
  };
  const fact = (turnId: string) => ({
    ...binding,
    scope: "session" as const,
    kind: "semantic" as const,
    content: "Ana shared a contact detail",
    tags: ["conversation", "conversation-fact"],
    importance: 0.5,
    metadata: {
      source: source("t1"),
      fact: {
        version: "omega-conversation-fact/v1",
        canonicalKey: JSON.stringify(["omega-conversation-fact/v1", "ana", "shared", "V31_obj"]),
        subjectId: JSON.stringify(["conv-1", "participant", "ana"]),
        subject: "Ana",
        relation: "shared",
        object: "V31_obj",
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
  for (const [label, tenancy] of tenancies) {
    it(`(p1-10) ${label}, E1 verifiablyDeleteMemory: a same-scope org-less derived fact of the erased org-less turn is erased, and the receipt verifies`, async () => {
      const opened = await open(kind, tenancy);
      const t1 = await opened.store.put(turn),
        f1 = await opened.store.put(fact(t1.id));
      for (const record of [t1, f1])
        expect(JSON.stringify(record), "fixture: the record names no orgId").not.toContain("orgId");
      expect(await liveOf(opened.store, f1.id), "fixture: the fact is live").toContain(f1.id);
      const receipt = await erase("E1 verifiablyDeleteMemory", opened.store, t1.id);
      expect
        .soft(
          (await liveOf(opened.store, f1.id)) === "[]",
          "DEFECT P1-10 (single-org): the same-scope org-less derived fact survived the erase",
        )
        .toBe(true);
      expect
        .soft(receipt, "the receipt did not verify")
        .toMatchObject({ found: true, verified: true });
    });
  }

  // (b) MIXED store: single-org configured, some records carry org-a and some none. Fail-closed throughout: an org-less record and an org-a
  // record do not match (no write, not counted), and with an org-bearing record in the store two org-less records do not match either.
  for (const entry of entries) {
    it(`(b) MIXED store, ${entry}: erasing an org-a record leaves a live org-less same-scope record that quotes or names it as it was, and the receipt reads verified:false`, async () => {
      const opened = await open(kind);
      const { ana, quoter, namer } = await seedPair(opened.store, "org-a", undefined);
      await expectUntouched(
        opened,
        [quoter.id, namer.id],
        () => erase(entry, opened.store, ana.id),
        "MIXED, org-a erased",
      );
    });

    it(`(b) MIXED store, ${entry}: erasing an org-less record leaves a live org-a same-scope record that quotes or names it as it was, and the receipt reads verified:false`, async () => {
      const opened = await open(kind);
      const { ana, quoter, namer } = await seedPair(opened.store, undefined, "org-a");
      await expectUntouched(
        opened,
        [quoter.id, namer.id],
        () => erase(entry, opened.store, ana.id),
        "MIXED, org-less erased",
      );
    });

    it(`(b) MIXED store, ${entry}: with org-a records present, erasing an org-less record leaves another live org-less same-scope record as it was, and the receipt reads verified:false`, async () => {
      const opened = await open(kind);
      await opened.store.put(user("org-a", "An org-a note"));
      const { ana, quoter, namer } = await seedPair(opened.store, undefined, undefined);
      await opened.store.put(user("org-a", "An org-a note naming the erased id", naming(ana.id)));
      await expectUntouched(
        opened,
        [quoter.id, namer.id],
        () => erase(entry, opened.store, ana.id),
        "MIXED, org-less to org-less",
      );
    });
  }

  // (d) A store CONFIGURED multi-tenant whose records all lack an orgId. A multi-tenant put refuses a record with no orgId, so the records
  // are written through a single-org handle and the erase runs on a multi-tenant one: the file store is reopened with tenancy
  // "multi-tenant"; the in-memory store's state is carried into a new multi-tenant store by importPortableState (which accepts them).
  for (const entry of entries) {
    it(`(d) configured multi-tenant, records all org-less, ${entry}: a live org-less same-scope record is not written, and the receipt reads verified:false`, async () => {
      const opened = await open(kind);
      const { ana, quoter, namer } = await seedPair(opened.store, undefined, undefined);
      const multi = await opened.fresh({ tenancy: "multi-tenant" });
      const view: Opened =
        kind === "inmemory"
          ? { ...opened, store: multi, log: () => multi.listOperations() }
          : opened;
      expect(
        await liveOf(multi, quoter.id),
        "fixture: the multi-tenant handle reads the org-less record",
      ).toContain(quoter.id);
      await expectUntouched(
        view,
        [quoter.id, namer.id],
        () => erase(entry, multi, ana.id),
        "multi-tenant, all org-less",
      );
    });
  }

  // (e) Single-org configured, every relevant record org-less, and ONE org-bearing record (e1) or ONE logged snapshot carrying an orgId (e2):
  // the exception is off. The snapshot is seeded with importPortableState of one record.put entry whose `after` carries orgId "org-z" (a
  // store's own logged snapshot omits the orgId, so the public import of an op log is the route); the entry belongs to no live record.
  for (const entry of entries) {
    it(`(e1) single-org, one unrelated record carries an orgId, ${entry}: a live org-less same-scope record is not written`, async () => {
      const opened = await open(kind);
      await opened.store.put({
        orgId: "org-z",
        ownerId: "owner-z",
        scope: "user",
        content: "An unrelated org-z note",
        tags: [],
        importance: 0.5,
      });
      const { ana, quoter, namer } = await seedPair(opened.store, undefined, undefined);
      await expectUntouched(
        opened,
        [quoter.id, namer.id],
        () => erase(entry, opened.store, ana.id),
        "one org-bearing record",
      );
    });

    it(`(e2) single-org, one logged snapshot carries an orgId, ${entry}: a live org-less same-scope record is not written`, async () => {
      const opened = await open(kind);
      const donor = new InMemoryMemoryStore();
      const zed = await donor.put({
        orgId: "org-z",
        ownerId: "owner-z",
        scope: "user",
        content: "An unrelated org-z note",
        tags: [],
        importance: 0.5,
      });
      const put = (await donor.listOperations()).find(
        (op) => op.memoryId === zed.id && op.kind === "record.put",
      )!;
      const forged = {
        ...put,
        after: { ...(put.after as object), orgId: "org-z" },
      } as MemoryOperation;
      await (opened.store as InMemoryMemoryStore).importPortableState({
        records: [],
        blocks: [],
        links: [],
        operations: [forged],
      });
      expect(
        entriesOf(await opened.log(), zed.id),
        "fixture: the stored log holds a snapshot carrying an orgId",
      ).toContain('"orgId":"org-z"');
      expect(await liveOf(opened.store, zed.id), "fixture: the snapshot's record is not live").toBe(
        "[]",
      );
      const { ana, quoter, namer } = await seedPair(opened.store, undefined, undefined);
      await expectUntouched(
        opened,
        [quoter.id, namer.id],
        () => erase(entry, opened.store, ana.id),
        "one org-bearing snapshot",
      );
    });
  }

  // (f) Fresh-handle fallback: the delete (redactContent) runs on handle 1, the redaction on a fresh handle 2 that reads the erased record's
  // place from the durable place book only (in-memory: a new store object built from the old one's state, which holds no place). The durable
  // place alone is not live, so the org-less live record is not written.
  for (const entry of entries) {
    it(`(f) single-org fresh handle, ${entry}: a re-run after a delete-without-redaction leaves a live org-less same-scope record as it was`, async () => {
      const opened = await open(kind);
      const { ana, quoter, namer } = await seedPair(opened.store, undefined, undefined);
      expect(
        await opened.store.delete(ana.id, { redactContent: true, ...admin }),
        "fixture: the delete on handle 1",
      ).toBe(true);
      const fresh = await opened.fresh();
      expect(
        await liveOf(fresh, ana.id),
        "fixture: the erased record is not live on the fresh handle",
      ).toBe("[]");
      expect(
        await liveOf(fresh, quoter.id),
        "fixture: the quoting record is live on the fresh handle",
      ).toContain(quoter.id);
      const view: Opened =
        kind === "inmemory"
          ? { ...opened, store: fresh, log: () => fresh.listOperations() }
          : opened;
      const before = await view.log();
      const receipt = await erase(entry, fresh, ana.id, true);
      const after = await view.log();
      if (receipt !== undefined)
        expect
          .soft(
            receipt,
            "fresh handle: an unscrubbed reference in the caller's own scope did not withhold verified",
          )
          .toMatchObject({ verified: false }); // v3.2 ruling A
      for (const id of [quoter.id, namer.id])
        expect
          .soft(
            entriesOf(after, id) === entriesOf(before, id),
            "fresh handle: the erase wrote a live org-less record's entry from the durable place alone",
          )
          .toBe(true);
    });
  }

  // (g) A tenant view over a single-org store counts as multi-tenant: an erase through the view writes no other org-less record's entry.
  it("(g) tenant view over a single-org store, E1 and E2 through the view: no other org-less record's entry is written", async () => {
    for (const entry of entries) {
      const opened = await open(kind);
      const view = createTenantScopedMemoryStore(opened.store, { ownerId: owner });
      const ana = await view.put(user(undefined, CONTENT));
      const quoter = await view.put(user(undefined, "Bo quotes Ana", quoting(ana.id)));
      const namer = await view.put(user(undefined, "Cy links Ana", naming(ana.id)));
      const before = await opened.log();
      if (entry === "E1 verifiablyDeleteMemory")
        await verifiablyDeleteMemory(view, ana.id, { verifyAttempts: 1 });
      else {
        expect(
          await view.delete(ana.id, { redactContent: true }),
          "fixture: the view's delete",
        ).toBe(true);
        await (view as unknown as Store).redactMemoryOperations(ana.id, { includeLinks: true });
      }
      const after = await opened.log();
      for (const id of [quoter.id, namer.id])
        expect
          .soft(
            entriesOf(after, id) === entriesOf(before, id),
            `tenant view ${entry}: the erase wrote another org-less record's entry`,
          )
          .toBe(true);
    }
  });

  // (h) Positive controls: org-a on both sides, same scope, live: scrubbed in a single-org and a multi-tenant store (pass at all three).
  for (const [label, tenancy] of [
    ["single-org", {}],
    ["multi-tenant", { tenancy: "multi-tenant" }],
  ] as const) {
    for (const entry of entries) {
      it(`(h) positive control, ${label} store, ${entry}: a live org-a same-scope record that quotes or names an org-a erased record is scrubbed`, async () => {
        const opened = await open(kind, tenancy);
        const { ana, quoter, namer } = await seedPair(opened.store, "org-a", "org-a");
        const receipt = await erase(entry, opened.store, ana.id);
        const log = await opened.log();
        expect(
          entriesOf(log, quoter.id).includes(CONTENT),
          "the erase left the erased text in a same-org record's entry",
        ).toBe(false);
        expect(
          entriesOf(log, namer.id).includes(ana.id),
          "the erase left the erased id in a same-org record's entry",
        ).toBe(false);
        expect(
          (await opened.bytes(true)).includes(CONTENT),
          "the stored op log or document still holds the erased text",
        ).toBe(false);
        if (receipt !== undefined)
          expect(receipt, "the same-org erase did not verify").toMatchObject({
            found: true,
            verified: true,
            auditContentResidual: false,
          });
      });
    }
  }

  // (i) v3.1 repair round. A MIXED store whose only org-bearing record is PARKED (tombstoned): a store's own logged snapshots omit the orgId,
  // so the parked copy is the only data that names an organization. The write guard reads parked records too, so the erase fails closed (no
  // write, not counted), in agreement with the verify side and with P1-10 in the same erase.
  const parkOrgZ = async (store: Store) => {
    const zed = await store.put({
      orgId: "org-z",
      ownerId: "owner-z",
      scope: "user",
      content: "An unrelated org-z note",
      tags: [],
      importance: 0.5,
    });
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
    expect(
      JSON.stringify(await store.list(undefined, { allTenants: true })) +
        JSON.stringify(await store.listOperations()),
      "fixture: no live record and no log entry names org-z",
    ).not.toContain("org-z");
  };
  for (const entry of entries) {
    it(`(i) MIXED by a parked record, ${entry}: with an org-z record parked, erasing an org-less record leaves a live org-less same-scope record as it was, and the receipt reads verified:false`, async () => {
      const opened = await open(kind);
      await parkOrgZ(opened.store);
      const { ana, quoter, namer } = await seedPair(opened.store, undefined, undefined);
      await expectUntouched(
        opened,
        [quoter.id, namer.id],
        () => erase(entry, opened.store, ana.id),
        "MIXED by a parked record",
      );
    });
  }
  it("(i) MIXED by a parked record, E1: the write guard and P1-10 agree in one erase (the org-less entry is not written and the org-less fact is not erased)", async () => {
    const opened = await open(kind);
    await parkOrgZ(opened.store);
    const t1 = await opened.store.put(turn),
      f1 = await opened.store.put(fact(t1.id));
    const quoter = await opened.store.put({
      ...binding,
      scope: "session",
      content: "Bo quotes Ana",
      tags: [],
      importance: 0.5,
      metadata: quoting(t1.id),
    });
    await opened.store.update(quoter.id, { metadata: { plain: true } }, { ...admin });
    const before = await opened.log();
    expect(
      entriesOf(before, quoter.id),
      "fixture: the quoting record's entry holds the erased text",
    ).toContain(CONTENT);
    const receipt = await erase("E1 verifiablyDeleteMemory", opened.store, t1.id);
    const written = entriesOf(await opened.log(), quoter.id) !== entriesOf(before, quoter.id),
      factLive = (await liveOf(opened.store, f1.id)) !== "[]";
    expect
      .soft(
        { written, factLive },
        "MIXED: the write guard and P1-10 took different single-organization decisions, or the erase placed an org-less record",
      )
      .toEqual({ written: false, factLive: true });
    expect
      .soft(
        receipt,
        "MIXED: an unscrubbed org-less entry in the caller's own scope did not withhold verified",
      )
      .toMatchObject({ found: true, verified: false }); // v3.2 ruling A: verified:false, and the write side places live to live only
  });

  // (j) Positive control for (i): a single-org store whose parked record carries no orgId keeps the exception: the live org-less record's entry
  // is scrubbed and the receipt verifies over no residual (the write guard reads the parked layer of a keyed file store too).
  for (const entry of entries) {
    it(`(j) single-org with an org-less parked record, ${entry}: a live same-scope org-less record's entry is scrubbed`, async () => {
      const opened = await open(kind);
      const parked = await opened.store.put(user(undefined, "An unrelated parked note"));
      await (opened.store as unknown as MemoryTombstoneStore).tombstone(parked.id, {
        reason: "evict",
        ...admin,
      });
      const { ana, quoter, namer } = await seedPair(opened.store, undefined, undefined);
      const receipt = await erase(entry, opened.store, ana.id);
      const log = await opened.log();
      expect
        .soft(
          entriesOf(log, quoter.id).includes(CONTENT),
          "REGRESSION: a live same-scope org-less record's entry keeps the erased text",
        )
        .toBe(false);
      expect
        .soft(
          entriesOf(log, namer.id).includes(ana.id),
          "REGRESSION: a live same-scope org-less record's entry still names the erased id",
        )
        .toBe(false);
      if (receipt !== undefined)
        expect
          .soft(receipt, "the receipt does not read verified:true after a complete erase")
          .toMatchObject({ found: true, verified: true, auditContentResidual: false });
    });
  }

  // (k) R6: where the erase may not write a live org-less record's entry (the erased record's place is read back from the place book, which is
  // not live), the receipt does not read verified:true while that entry keeps the erased text or id. A same-handle re-run whose live body keeps
  // the quote (file stores: their verify reads the live body) does not read verified:true either.
  it("(k) single-org fresh handle, E1: a receipt reads verified:true only when no other record's entry keeps the erased text or id", async () => {
    const opened = await open(kind);
    const { ana, quoter, namer } = await seedPair(opened.store, undefined, undefined);
    expect(
      await opened.store.delete(ana.id, { redactContent: true, ...admin }),
      "fixture: the delete on handle 1",
    ).toBe(true);
    const fresh = await opened.fresh();
    const view: Opened =
      kind === "inmemory" ? { ...opened, store: fresh, log: () => fresh.listOperations() } : opened;
    const receipt = await erase("E1 verifiablyDeleteMemory", fresh, ana.id, true);
    const log = await view.log(),
      residual =
        entriesOf(log, quoter.id).includes(CONTENT) || entriesOf(log, namer.id).includes(ana.id);
    expect
      .soft(
        receipt?.verified === true && residual,
        "R6: the receipt reads verified:true while another record's entry keeps the erased text or id",
      )
      .toBe(false);
  });
  if (kind !== "inmemory") {
    it("(k) single-org same-handle re-run, live body keeps the quote, E1: the receipt does not read verified:true", async () => {
      const opened = await open(kind);
      const { ana, quoter } = await seedPair(opened.store, undefined, undefined, true);
      expect(
        await opened.store.delete(ana.id, { redactContent: true, ...admin }),
        "fixture: the delete without a redaction",
      ).toBe(true);
      const receipt = await erase("E1 verifiablyDeleteMemory", opened.store, ana.id, true);
      expect
        .soft(await liveOf(opened.store, quoter.id), "fixture: a live body keeps the erased text")
        .toContain(CONTENT);
      expect
        .soft(
          receipt,
          "R6: the receipt reads verified:true while a live body keeps the erased text",
        )
        .toMatchObject({ verified: false });
    });
  }
});
