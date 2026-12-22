import { mkdtemp, rm } from "node:fs/promises";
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
} from "./stores/memory.js";

// v3.6 (RED agent, slug "steer2"): the STEER 2 shapes of the lead (sibling review #17901 items 5-7, board thread t49406).
// Evidence class: deterministic fixtures through public entry points only (InMemory/File stores, createTenantScopedMemoryStore,
// verifiablyDeleteMemory, importPortableState). No model, no network. Synthetic canaries only.
// (A) item5-F1 (widens b1wv1): through an org-a/owner-a tenant VIEW, the tag and fact checks read only view.list(), so (A1) a teammate's
//     same-place fact naming the erased id, (A2) a teammate's TAG COPY in the erased scope, (A3) the user's OWN other-session copy (user
//     scope) give verified:true. Target: verified:false with a value-free reason, the peer byte-identical; an org-b peer with the same copy
//     never changes the org-a view's verdict and is never named.
// (B) item6-F1 (widens l31): a PARKED target erased through a PROXY of a tenant view skips the tag-TEXT check (verified:true while a live
//     same-scope tag holds the full text). Target: verified:false. Controls: the plain view and E1 (administrator proxy).
// (C) item6-F2 / f2-C1 (folded into l10, STEER 1 P1): org-b (or unknown-org) record B under id X holds TEXT, is plain-deleted, an admin
//     import relands an org-a record under X, and X is erased by E1: every pre-import entry of X stays BYTE-IDENTICAL and the receipt is
//     not verified:true while those entries hold TEXT. Control: an id with no relanding erases and verifies true.

const TEXT = "zzv36-steer2-synth-canary";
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
  readonly store: Store;
  handle(): Store;
  single(): Store | undefined;
}
async function open(kind: Kind): Promise<Opened> {
  if (kind === "inmemory") {
    const store = new InMemoryMemoryStore(MT);
    return { store, handle: () => store, single: () => undefined };
  }
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69v36-steer2-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json"),
    plain = kind === "file-plain" ? { encryption: false as const } : {};
  return {
    store: new FileMemoryStore(file, { ...MT, ...plain }),
    handle: () => new FileMemoryStore(file, { ...MT, ...plain }),
    single: () => new FileMemoryStore(file, { tenancy: "single-org", ...plain }),
  };
}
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
type Binding = {
  orgId: string;
  ownerId: string;
  workspaceId: string;
  agentId: string;
  sessionId: string;
};
const viewer: Binding = {
  orgId: "org-a",
  ownerId: "owner-a",
  workspaceId: "ws-a",
  agentId: "agent-a",
  sessionId: "session-a",
};
const viewOf = (store: Store): MemoryStore =>
  createTenantScopedMemoryStore(store as MemoryStore, { ...viewer }, MT);
const MARKERS = ["owner-zz-mate", "session-zz-other", "org-zz-b"];
const reasonOf = (r: unknown): string => {
  const v = (r as { auditVerificationReason?: unknown }).auditVerificationReason;
  return typeof v === "string" ? v : "";
};
const bytesOf = async (o: Opened, id: string) => ({
  record: JSON.stringify(
    (await o.handle().list(undefined, { allTenants: true })).filter((r) => r.id === id),
  ),
  entries: JSON.stringify((await o.handle().listOperations()).filter((op) => op.memoryId === id)),
});
type Scope = "user" | "workspace" | "agent" | "session";
const erased = (scope: Scope): RecordInput =>
  ({ ...viewer, scope, content: TEXT, tags: [], importance: 0.5 }) as RecordInput;
const tagCopy = (scope: Scope, b: Binding, id: string): RecordInput =>
  ({ ...b, scope, content: "peer note", tags: [TEXT, id], importance: 0.5 }) as RecordInput;
const factCopy = (scope: Scope, b: Binding, id: string): RecordInput =>
  ({
    ...b,
    scope,
    content: "peer fact",
    tags: ["conversation", "conversation-fact"],
    importance: 0.5,
    metadata: {
      fact: {
        version: "omega-conversation-fact/v1",
        subject: "Ana",
        relation: "shared",
        object: "contact",
        sourceRecordIds: [id],
        sourceTurnIds: ["t1"],
      },
    },
  }) as RecordInput;
type Shape = {
  name: string;
  scope: Scope;
  peer: Binding;
  make: (scope: Scope, b: Binding, id: string) => RecordInput;
};
const mate: Binding = { ...viewer, ownerId: "owner-zz-mate" };
const ownOther: Binding = { ...viewer, sessionId: "session-zz-other" };
const shapes: Shape[] = [
  ...(["workspace", "agent", "session"] as const).map((scope) => ({
    name: `A1 teammate fact, ${scope} scope`,
    scope,
    peer: mate,
    make: factCopy,
  })),
  ...(["workspace", "agent", "session"] as const).map((scope) => ({
    name: `A2 teammate tag copy, ${scope} scope`,
    scope,
    peer: mate,
    make: tagCopy,
  })),
  {
    name: "A3 own other-session tag copy, user scope",
    scope: "user",
    peer: ownOther,
    make: tagCopy,
  },
  { name: "A3 own other-session fact, user scope", scope: "user", peer: ownOther, make: factCopy },
];

describe.each(kinds)(
  "steer2 (A) item5-F1 [%s]: a tenant view's verify counts a teammate's / own other-session copy in the erased place",
  (kind) => {
    for (const s of shapes) {
      it(`steer2 A RED [${kind}] [${s.name}]: verified:false, value-free reason, peer byte-identical, nothing new readable`, async () => {
        const o = await open(kind);
        const target = await o.store.put(erased(s.scope));
        const peer = await o.store.put(s.make(s.scope, s.peer, target.id));
        const view = viewOf(o.store);
        expect(
          (await view.list()).some((r) => r.id === peer.id),
          "fixture: the view does not list the peer",
        ).toBe(false);
        const before = await bytesOf(o, peer.id);
        const receipt = await verifiablyDeleteMemory(view, target.id, FAST);
        expect(receipt.found, "fixture: the view's erase found its target").toBe(true);
        expect
          .soft(
            receipt.verified,
            "DEFECT item5-F1: verified:true through the view while a same-place copy of the erased record is held",
          )
          .toBe(false);
        expect
          .soft(await bytesOf(o, peer.id), "the erase wrote the peer beyond the view")
          .toEqual(before);
        expect
          .soft(
            (await view.list()).some((r) => r.id === peer.id),
            "the peer became readable through the view",
          )
          .toBe(false);
        expect.soft(reasonOf(receipt).length > 0, "the receipt gives no reason").toBe(true);
        expect
          .soft(
            [peer.id, target.id, TEXT, ...MARKERS].filter((v) => reasonOf(receipt).includes(v)),
            "the reason names a value",
          )
          .toEqual([]);
        expect
          .soft(
            [peer.id, ...MARKERS].filter((v) => JSON.stringify(receipt).includes(v)),
            "the receipt names the peer",
          )
          .toEqual([]);
      });
    }
    for (const s of shapes) {
      it(`steer2 A CONTROL [${kind}] [${s.name}, peer is ORG-B]: the org-a view's verdict stays verified:true, org-b untouched and unnamed`, async () => {
        const o = await open(kind);
        const target = await o.store.put(erased(s.scope));
        const peer = await o.store.put(
          s.make(s.scope, { ...s.peer, orgId: "org-zz-b" }, target.id),
        );
        const before = await bytesOf(o, peer.id);
        const receipt = await verifiablyDeleteMemory(viewOf(o.store), target.id, FAST);
        expect
          .soft(receipt, "an org-b record changed the org-a view's verdict")
          .toMatchObject({ found: true, verified: true });
        expect
          .soft(await bytesOf(o, peer.id), "the org-a erase wrote org-b's record")
          .toEqual(before);
        expect
          .soft(
            [peer.id, ...MARKERS].filter((v) => JSON.stringify(receipt).includes(v)),
            "the receipt names the org-b peer",
          )
          .toEqual([]);
      });
    }
  },
);

describe.each(kinds)(
  "steer2 (B) item6-F1 [%s]: a PARKED target erased through a PROXY of a tenant view checks the tag text",
  (kind) => {
    const setup = async () => {
      const o = await open(kind);
      const target = await o.store.put(erased("user"));
      const peer = await o.store.put({
        ...viewer,
        scope: "user",
        content: "live peer",
        tags: [TEXT],
        importance: 0.5,
      } as RecordInput);
      expect(
        await o.store.tombstone(target.id, { reason: "evict", ...admin }),
        "fixture: the target is parked",
      ).toBeDefined();
      return { o, target, peer };
    };
    it(`steer2 B RED [${kind}] [Proxy(view)]: verified:false while a live same-scope tag holds the full text`, async () => {
      const { o, target, peer } = await setup();
      const before = await bytesOf(o, peer.id);
      const receipt = await verifiablyDeleteMemory(new Proxy(viewOf(o.store), {}), target.id, FAST);
      expect
        .soft(
          receipt.verified,
          "DEFECT item6-F1: a proxied view skips the tag-text check of a parked target",
        )
        .toBe(false);
      expect.soft(await bytesOf(o, peer.id), "the erase wrote the peer").toEqual(before);
    });
    it(`steer2 B CONTROL [${kind}] [plain view]: verified:false`, async () => {
      const { o, target } = await setup();
      const receipt = await verifiablyDeleteMemory(viewOf(o.store), target.id, FAST);
      expect
        .soft(
          receipt.verified,
          "the plain view verifies over a live tag holding the parked target's text",
        )
        .toBe(false);
    });
    it(`steer2 B CONTROL [${kind}] [E1 administrator proxy]: verified:false`, async () => {
      const { o, target } = await setup();
      const receipt = await verifiablyDeleteMemory(administrator(o.store), target.id, FAST);
      expect
        .soft(receipt.verified, "E1 verifies over a live tag holding the parked target's text")
        .toBe(false);
    });
  },
);

describe.each(kinds)(
  "steer2 (C) item6-F2/f2-C1 [%s]: an org-a erase of a relanded id never rewrites the id's own older entries of another org",
  (kind) => {
    const place = {
      scope: "user",
      ownerId: "owner-a",
      workspaceId: "ws-a",
      agentId: "agent-a",
      sessionId: "session-a",
    } as const;
    async function seed(o: Opened, org: string | undefined): Promise<string> {
      const input = {
        ...(org === undefined ? {} : { orgId: org }),
        ...place,
        content: TEXT,
        tags: [],
        importance: 0.5,
      } as RecordInput;
      const write = async (s: Store) => {
        const b = await s.put(input);
        await s.update(b.id, { tags: ["b-updated"] }, { ...admin });
        expect(await s.delete(b.id, { ...admin }), "fixture: admin plain delete of B").toBe(true);
        return b.id;
      };
      if (org !== undefined) return write(o.store);
      const single = o.single();
      if (single !== undefined) return write(single);
      const src = new InMemoryMemoryStore({ tenancy: "single-org" });
      const id = await write(src);
      await o.store.importPortableState({
        records: [],
        blocks: [],
        links: [],
        operations: await src.listOperations(),
      });
      return id;
    }
    for (const org of ["org-b", undefined] as const) {
      it(`steer2 C RED [${kind}] [B is ${org ?? "of an unknown org"}] [import relands an org-a record under B's id] [E1]: B's entries byte-identical, not verified:true over them`, async () => {
        const o = await open(kind);
        const x = await seed(o, org);
        const pre = (await o.handle().listOperations()).filter((op) => op.memoryId === x);
        expect(pre.map((op) => op.kind).sort(), "fixture: B's put/update/delete entries").toEqual([
          "record.delete",
          "record.put",
          "record.update",
        ]);
        expect(JSON.stringify(pre), "fixture: B's entries hold the text").toContain(TEXT);
        const ids = new Set(pre.map((op) => op.id));
        const now = new Date().toISOString();
        await o.store.importPortableState({
          records: [
            {
              id: x,
              orgId: "org-a",
              ...place,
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
        } as never);
        const receipt: MemoryDeletionReceipt = await verifiablyDeleteMemory(
          administrator(o.store),
          x,
          FAST,
        );
        expect(receipt.found, "fixture: E1 found the relanded record").toBe(true);
        const after = (await o.handle().listOperations())
          .filter((op: MemoryOperation) => ids.has(op.id))
          .map((op) => JSON.stringify(op));
        pre
          .map((op) => JSON.stringify(op))
          .forEach((entry, i) =>
            expect
              .soft(
                after[i],
                `DEFECT item6-F2: the org-a erase rewrote B's pre-import ${JSON.parse(entry).kind} entry`,
              )
              .toBe(entry),
          );
        const residual = after.some((entry) => entry.includes(TEXT));
        expect
          .soft(
            { verified: receipt.verified, residual },
            "verified:true while B's entries still hold the text",
          )
          .not.toEqual({ verified: true, residual: true });
      });
    }
    it(`steer2 C CONTROL [${kind}] [no relanding: org-a record put/updated then erased by E1]: verified:true`, async () => {
      const o = await open(kind);
      const a = await o.store.put({
        orgId: "org-a",
        ...place,
        content: TEXT,
        tags: [],
        importance: 0.5,
      } as RecordInput);
      await o.store.update(a.id, { tags: ["a-updated"] }, { ...admin });
      const receipt = await verifiablyDeleteMemory(administrator(o.store), a.id, FAST);
      expect
        .soft(receipt, "a plain erase no longer verifies")
        .toMatchObject({ found: true, verified: true });
      expect
        .soft(
          JSON.stringify(
            (await o.handle().listOperations()).filter((op) => op.memoryId === a.id),
          ).includes(TEXT),
          "the erased record's entries still hold the text",
        )
        .toBe(false);
    });
  },
);
