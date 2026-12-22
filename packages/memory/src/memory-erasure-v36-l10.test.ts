import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory, type MemoryDeletionReceipt } from "./memory-deletion.js";
import {
  erasureEntryWriteGuard,
  FileMemoryStore,
  InMemoryMemoryStore,
  type MemoryOperation,
  type MemoryStore,
} from "./stores/memory.js";

// v3.6 (RED agent, item l10): P1 L10-1 + P1 L10-2 (review #17900; fi-security STEER 1: both P1, closed in this round).
// Evidence class: deterministic fixtures through public entry points only (no model, no network). Synthetic canaries only.
//
// Shape (both findings): a multi-tenant store; Ana (org-a/owner-a/ws-a/agent-a/session-a) holds TEXT; Bo's metadata.quote is
// {memoryId: ana.id, text: TEXT}; an administrator updates Bo and plain-deletes it (no redaction), so Bo's record.put / record.update /
// record.delete entries keep Ana's id and TEXT; then an administrator importPortableState lands a record under Bo's id AT ANA'S PLACE.
// Ana is then erased by E1 (verifiablyDeleteMemory through an administrator Proxy).
// - L10-1: Bo is another owner in Ana's org (workspace scope: owner-b in ws-a; session scope: owner-b/agent-b in session-a). At the base the
//   write guard places Bo's old entries by the record the import landed under Bo's id (erasureEntryWriteGuard, memory-audit-erasure-copy.ts
//   :142-145) and rewrites them, verified:true.
// - L10-2: Bo is ANOTHER ORG (org-b, same ids) or of an UNKNOWN org (no orgId: put by a single-org handle on the same file; for the in-memory
//   store its history is carried in by an administrator import of a single-org store's log). Put/delete snapshots carry no orgId, so the
//   snapshot org veto never fires and an org-a erase rewrites org-b's / unknown-org's entries: a cross-tenant destructive write (STEER 1).
// Target once fixed (the write-side RELANDED rule + a POSITIVE ORG CHECK on every entry the guard rewrites): an id whose log shows a
// record.delete is not placed by its current holder; every one of Bo's pre-import entries stays BYTE-IDENTICAL, and the receipt is not
// verified:true while an entry holds Ana's id or TEXT. The guard is shared with core SQLite (sqlite.ts:337); SqliteMemoryStore has no
// importPortableState, so the core shape is covered here by a direct cell on the exported erasureEntryWriteGuard.
// CONTROLS (hold at the base and after the fix): the same fixture without the import writes nothing and reads verified:false; the positive
// same-place live-to-live scrub (finding-10 class: a LIVE same-owner peer differing only in an unbound id) still scrubs and verifies true.

const TEXT = "Ana ZZV36_L10_SYNTH_CANARY private note";
const admin = { allTenants: true as const, actor: { userId: "fixture-administrator" } };
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const MT = { tenancy: "multi-tenant" as const };
type Store = InMemoryMemoryStore | FileMemoryStore;
type RecordInput = Parameters<MemoryStore["put"]>[0];
type Kind = "inmemory" | "file-keyed" | "file-plain";
const kinds: readonly Kind[] = ["inmemory", "file-keyed", "file-plain"];

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

interface Opened {
  readonly kind: Kind;
  readonly store: Store;
  handle(): Store;
  single(): Store | undefined;
}
async function open(kind: Kind): Promise<Opened> {
  if (kind === "inmemory") {
    const store = new InMemoryMemoryStore(MT);
    return { kind, store, handle: () => store, single: () => undefined };
  }
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69v36-l10-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json"),
    plain = kind === "file-plain" ? { encryption: false as const } : {};
  return {
    kind,
    store: new FileMemoryStore(file, { ...MT, ...plain }),
    handle: () => new FileMemoryStore(file, { ...MT, ...plain }),
    single: () => new FileMemoryStore(file, { tenancy: "single-org", ...plain }),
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

type Place = {
  readonly scope: "user" | "workspace" | "session" | "agent";
  readonly ownerId: string;
  readonly workspaceId?: string;
  readonly agentId?: string;
  readonly sessionId?: string;
};
const ANA_IDS = {
  ownerId: "owner-a",
  workspaceId: "ws-a",
  agentId: "agent-a",
  sessionId: "session-a",
} as const;
const record = (
  place: Place,
  org: string | undefined,
  content: string,
  metadata?: Record<string, unknown>,
): RecordInput =>
  ({
    ...(org === undefined ? {} : { orgId: org }),
    ...place,
    content,
    tags: [],
    importance: 0.5,
    ...(metadata === undefined ? {} : { metadata }),
  }) as RecordInput;
const quoting = (id: string) => ({ quote: { memoryId: id, text: TEXT } });

/** Puts Ana, puts Bo (`boOrg`, `boPlace`) quoting Ana, admin-updates and admin plain-deletes Bo; answers Bo's pre-import entry ids. */
async function seed(opened: Opened, anaPlace: Place, boPlace: Place, boOrg: string | undefined) {
  const store = opened.store;
  const ana = await store.put(record(anaPlace, "org-a", TEXT));
  let boId: string;
  if (boOrg !== undefined) {
    const bo = await store.put(record(boPlace, boOrg, "Bo note", quoting(ana.id)));
    await store.update(bo.id, { tags: ["bo-updated"] }, { ...admin });
    expect(await store.delete(bo.id, { ...admin }), "fixture: the admin plain delete of Bo").toBe(
      true,
    );
    boId = bo.id;
  } else {
    const single = opened.single();
    if (single !== undefined) {
      // a single-org handle on the same file writes the org-less record and its history
      const bo = await single.put(record(boPlace, undefined, "Bo note", quoting(ana.id)));
      await single.update(bo.id, { tags: ["bo-updated"] }, { ...admin });
      expect(
        await single.delete(bo.id, { ...admin }),
        "fixture: the admin plain delete of Bo",
      ).toBe(true);
      boId = bo.id;
    } else {
      // in-memory: the org-less history is carried in by an administrator import of a single-org store's log
      const src = new InMemoryMemoryStore({ tenancy: "single-org" });
      const bo = await src.put(record(boPlace, undefined, "Bo note", quoting(ana.id)));
      await src.update(bo.id, { tags: ["bo-updated"] }, { ...admin });
      expect(await src.delete(bo.id, { ...admin }), "fixture: the admin plain delete of Bo").toBe(
        true,
      );
      await store.importPortableState({
        records: [],
        blocks: [],
        links: [],
        operations: await src.listOperations(),
      });
      boId = bo.id;
    }
  }
  const pre = (await opened.handle().listOperations()).filter((op) => op.memoryId === boId);
  expect(
    pre.map((op) => op.kind).sort(),
    "fixture: Bo's put/update/delete entries are held",
  ).toEqual(["record.delete", "record.put", "record.update"]);
  expect(JSON.stringify(pre), "fixture: Bo's entries hold Ana's id and text").toContain(TEXT);
  return { ana, boId, preIds: new Set(pre.map((op) => op.id)) };
}

/** An administrator import lands a record under Bo's id at Ana's place (org-a). */
async function reland(store: Store, boId: string, anaPlace: Place): Promise<void> {
  const now = new Date().toISOString();
  await store.importPortableState({
    records: [
      {
        id: boId,
        orgId: "org-a",
        ...anaPlace,
        content: "landed by import",
        tags: [],
        importance: 0.5,
        metadata: {},
        createdAt: now,
        updatedAt: now,
      },
    ],
    blocks: [],
    links: [],
    operations: [],
  });
  expect(
    JSON.stringify(await store.list(undefined, { allTenants: true })),
    "fixture: the import landed a record under Bo's id",
  ).toContain("landed by import");
}

const entriesById = (log: readonly MemoryOperation[], ids: ReadonlySet<string>): string[] =>
  log.filter((op) => ids.has(op.id)).map((op) => JSON.stringify(op));

async function eraseAndCompare(
  opened: Opened,
  anaId: string,
  preIds: ReadonlySet<string>,
  fresh: boolean,
): Promise<{ receipt: MemoryDeletionReceipt; before: string[]; after: string[] }> {
  const before = entriesById(await opened.handle().listOperations(), preIds);
  expect(before.length, "fixture: every pre-import entry of Bo is read").toBe(preIds.size);
  const on = fresh ? opened.handle() : opened.store;
  const receipt = await verifiablyDeleteMemory(administrator(on), anaId, FAST);
  expect(
    JSON.stringify(await opened.handle().list(undefined, { allTenants: true })).includes(TEXT),
    "fixture: Ana is erased",
  ).toBe(false);
  return { receipt, before, after: entriesById(await opened.handle().listOperations(), preIds) };
}

function expectUntouchedAndNotVerified(
  r: { receipt: MemoryDeletionReceipt; before: string[]; after: string[] },
  anaId: string,
  what: string,
): void {
  r.before.forEach((entry, index) =>
    expect
      .soft(
        r.after[index],
        `${what}: Bo's pre-import entry #${index} (${JSON.parse(entry).kind}) was rewritten by the erase`,
      )
      .toBe(entry),
  );
  const residual = r.after.some((entry) => entry.includes(anaId) || entry.includes(TEXT));
  expect
    .soft(
      { verified: r.receipt.verified, residual },
      `${what}: verified:true while an entry still holds Ana's id or text`,
    )
    .not.toEqual({ verified: true, residual: true });
}

// L10-1: another owner in Ana's org; the variant decides the scope.
const l101: readonly { name: string; ana: Place; bo: Place }[] = [
  {
    name: "workspace scope, Bo is owner-b in ws-a",
    ana: { scope: "workspace", ...ANA_IDS },
    bo: { scope: "workspace", ...ANA_IDS, ownerId: "owner-b" },
  },
  {
    name: "session scope, Bo is owner-b/agent-b in session-a",
    ana: { scope: "session", ...ANA_IDS },
    bo: { scope: "session", ...ANA_IDS, ownerId: "owner-b", agentId: "agent-b" },
  },
];

describe.each(kinds)(
  "l10-1 [%s]: an import relanding a plain-deleted id never makes its old entries writable (v3.6, P1 L10-1)",
  (kind) => {
    for (const v of l101) {
      it(`l10-1 RED [${kind}] [${v.name}] [import relands Bo's id at Ana's place] [E1]: Bo's entries stay byte-identical and the receipt is not verified:true over them`, async () => {
        const opened = await open(kind);
        const { ana, boId, preIds } = await seed(opened, v.ana, v.bo, "org-a");
        await reland(opened.store, boId, v.ana);
        expectUntouchedAndNotVerified(
          await eraseAndCompare(opened, ana.id, preIds, false),
          ana.id,
          "L10-1",
        );
      });
      it(`l10-1 CONTROL [${kind}] [${v.name}] [no import] [E1]: Bo's entries stay byte-identical and the receipt reads verified:false`, async () => {
        const opened = await open(kind);
        const { ana, preIds } = await seed(opened, v.ana, v.bo, "org-a");
        const r = await eraseAndCompare(opened, ana.id, preIds, false);
        expectUntouchedAndNotVerified(r, ana.id, "L10-1 control");
        expect
          .soft(
            r.receipt.verified,
            "a plain-deleted in-scope peer's unscrubbed entries are counted",
          )
          .toBe(false);
      });
    }
  },
);

// L10-2: ANOTHER ORG (org-b) or an UNKNOWN org with Ana's ids, user scope.
const l102: readonly { name: string; org: string | undefined }[] = [
  { name: "Bo is org-b", org: "org-b" },
  { name: "Bo is of an unknown org (no orgId)", org: undefined },
];

describe.each(kinds)(
  "l10-2 [%s]: an org-a erase never rewrites another org's or an unknown org's entries (v3.6, P1 L10-2, STEER 1)",
  (kind) => {
    for (const v of l102)
      for (const fresh of kind === "inmemory" ? [false] : [false, true]) {
        const on = fresh ? "E1 on a fresh handle" : "E1";
        it(`l10-2 RED [${kind}] [${v.name}] [import relands Bo's id at Ana's org-a place] [${on}]: every org-b / unknown-org entry stays byte-identical, no verified:true over them`, async () => {
          const opened = await open(kind);
          const place: Place = { scope: "user", ...ANA_IDS };
          const { ana, boId, preIds } = await seed(opened, place, place, v.org);
          await reland(opened.store, boId, place);
          expectUntouchedAndNotVerified(
            await eraseAndCompare(opened, ana.id, preIds, fresh),
            ana.id,
            "L10-2",
          );
        });
      }
    it(`l10-2 CONTROL [${kind}] [Bo is org-b] [no import] [E1]: org-b's entries stay byte-identical`, async () => {
      const opened = await open(kind);
      const place: Place = { scope: "user", ...ANA_IDS };
      const { ana, preIds } = await seed(opened, place, place, "org-b");
      const r = await eraseAndCompare(opened, ana.id, preIds, false);
      r.before.forEach((entry, index) =>
        expect.soft(r.after[index], "an org-a erase rewrote an org-b entry").toBe(entry),
      );
    });
    it(`l10 CONTROL [${kind}] [finding-10 class: LIVE same-owner peer, user scope, agentId differs] [E1]: still scrubbed and verified:true`, async () => {
      const opened = await open(kind);
      const ana = await opened.store.put(record({ scope: "user", ...ANA_IDS }, "org-a", TEXT));
      const peer = await opened.store.put(
        record(
          { scope: "user", ...ANA_IDS, agentId: "agent-b" },
          "org-a",
          "Bo note",
          quoting(ana.id),
        ),
      );
      await opened.store.update(peer.id, { metadata: { plain: true } }, { ...admin });
      const receipt = await verifiablyDeleteMemory(administrator(opened.store), ana.id, FAST);
      const after = JSON.stringify(
        (await opened.handle().listOperations()).filter((op) => op.memoryId === peer.id),
      );
      expect
        .soft(
          after.includes(TEXT),
          "the live same-owner same-place peer's entries were not scrubbed",
        )
        .toBe(false);
      expect
        .soft(receipt, "the positive live-to-live scrub no longer verifies")
        .toMatchObject({ found: true, verified: true });
    });
  },
);

// The guard core SQLite shares (sqlite.ts:337): SqliteMemoryStore has no importPortableState, so the relanded shape is driven here directly.
describe("l10 guard unit: erasureEntryWriteGuard never admits a write on an entry of an id the log shows deleted (v3.6, core shape)", () => {
  const at = "2026-11-27T00:00:00.000Z";
  const place = { scope: "user", ...ANA_IDS } as const;
  const ana = {
    id: "mem_l10_ana",
    orgId: "org-a",
    ...place,
    content: TEXT,
    tags: [],
    importance: 0.5,
    createdAt: at,
    updatedAt: at,
  };
  const landed = {
    id: "mem_l10_bo",
    orgId: "org-a",
    ...place,
    content: "landed by import",
    tags: [],
    importance: 0.5,
    createdAt: at,
    updatedAt: at,
  };
  for (const boOrg of ["org-a", "org-b", undefined] as const) {
    it(`l10 guard RED [Bo ${boOrg ?? "of an unknown org"}] [current holder is an org-a record landed at Ana's place]: Bo's put/update/delete entries are not admitted`, () => {
      const snap = {
        id: "mem_l10_bo",
        ...place,
        content: "Bo note",
        tags: [],
        importance: 0.5,
        createdAt: at,
        updatedAt: at,
        metadata: quoting(ana.id),
      }; // put/delete snapshots carry no orgId
      const log = [
        { id: "op1", kind: "record.put", createdAt: at, memoryId: ana.id, after: ana },
        { id: "op2", kind: "record.put", createdAt: at, memoryId: "mem_l10_bo", after: snap },
        {
          id: "op3",
          kind: "record.update",
          createdAt: at,
          memoryId: "mem_l10_bo",
          before: { ...snap, ...(boOrg === undefined ? {} : { orgId: boOrg }) },
          after: {
            ...snap,
            ...(boOrg === undefined ? {} : { orgId: boOrg }),
            tags: ["bo-updated"],
          },
        }, // an update snapshot carries the orgId
        {
          id: "op4",
          kind: "record.delete",
          createdAt: at,
          memoryId: "mem_l10_bo",
          before: { ...snap, tags: ["bo-updated"] },
        },
      ];
      const records = new Map<string, unknown>([
        [ana.id, ana],
        [landed.id, landed],
      ]);
      const guard = erasureEntryWriteGuard(
        {},
        ana.id,
        log,
        (id) => records.get(id),
        () => records.values(),
      );
      for (const entry of log.slice(1))
        expect
          .soft(guard(entry), `the guard admits a write on Bo's ${entry.kind} entry`)
          .toBe(false);
      expect(guard(log[0]!), "the erased record's own entry stays writable").toBe(true);
    });
  }
});
