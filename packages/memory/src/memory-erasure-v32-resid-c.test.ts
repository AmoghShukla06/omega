import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  summarizeMemoryDeletionReceipt,
  verifiablyDeleteMemory,
  type MemoryDeletionReceipt,
} from "./memory-deletion.js";
import { createTenantScopedMemoryStore } from "./memory-tenant-scoped-store.js";
import {
  FileMemoryStore,
  InMemoryMemoryStore,
  type MemoryOperation,
  type MemoryStore,
} from "./stores/memory.js";

// v3.2 (RED), item resid-C (REVIEW-17350 P2): a same-org, same-scope peer that was PLAIN-DELETED keeps the erased id and text in its
// op-log entry (a logged snapshot carries no organization, and a record that is not live is not written). The erase does not scrub that entry, so
// E1's receipt must not read verified:true: it counts the entry (the entry is in the caller's own scope by ids, its organization unknown) and
// reads verified:false with a value-free reason (ruling A of FISEC-RULINGS-V32). Writes stay positive-placement, live-to-live only: the entry
// is left byte-identical. At REL the erase scrubbed such an entry and the receipt was false; at the v3 and v3.1 heads it left the entry and
// verified:true. Evidence class: deterministic fixtures through public entry points only (no model, no network).
//   (R1)  MT store (org-a on every record), peers plain-deleted: E1 gives verified:false and writes neither peer's entry.
//   (R1s) SINGLE store, no orgId anywhere: the same (holds at the v3.1 head already; a guard so the fix does not lose it).
//   (R2)  control: a LIVE same-org peer is scrubbed (id and text leave its entry) and the receipt verifies.
//   (R3)  control: a plain-deleted same-org peer that holds nothing of the erased record does not keep the receipt from verifying.
// "No write": the JSON of the peer's op-log entries, read back through a fresh handle, is equal before and after the erase.

const CONTENT = "Ana V32_RESID_C_CANARY_1 private note";
const owner = "owner-a";
const admin = { allTenants: true as const, actor: { userId: "fixture-administrator" } };
type Store = InMemoryMemoryStore | FileMemoryStore;
type RecordInput = Parameters<MemoryStore["put"]>[0];
type Kind = "inmemory" | "file-keyed" | "file-plain";
const kinds: readonly Kind[] = ["inmemory", "file-keyed", "file-plain"];
type Mode = "MT" | "SINGLE";
const modes: readonly Mode[] = ["MT", "SINGLE"];
const optionsOf = (mode: Mode) => (mode === "MT" ? { tenancy: "multi-tenant" as const } : {});

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

interface Opened {
  readonly store: Store;
  /** A new handle on the same storage (file) or a new store object holding the old one's state and no place (in-memory). */
  fresh(): Promise<Store>;
  /** The operation log as stored (read back through a fresh handle on a file). */
  log(): Promise<MemoryOperation[]>;
  /** The live records of every tenant as stored. */
  records(): Promise<readonly { readonly id: string }[]>;
}

async function open(kind: Kind, mode: Mode): Promise<Opened> {
  const options = optionsOf(mode);
  if (kind === "inmemory") {
    const store = new InMemoryMemoryStore(options);
    return {
      store,
      fresh: async () => {
        const next = new InMemoryMemoryStore(options);
        await next.importPortableState({
          records: await store.list(undefined, { allTenants: true }),
          blocks: await store.listBlocks(),
          links: await store.listLinks(),
          operations: await store.listOperations(),
        });
        return next;
      },
      log: () => store.listOperations(),
      records: () => store.list(undefined, { allTenants: true }),
    };
  }
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69v32c-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  const handle = () =>
    new FileMemoryStore(
      file,
      kind === "file-plain" ? { ...options, encryption: false as const } : { ...options },
    );
  return {
    store: handle(),
    fresh: async () => handle(),
    log: () => handle().listOperations(),
    records: () => handle().list(undefined, { allTenants: true }),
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

const e1 = (store: Store, id: string): Promise<MemoryDeletionReceipt> =>
  verifiablyDeleteMemory(administrator(store), id, { verifyAttempts: 1 });
const entriesOf = (log: readonly MemoryOperation[], memoryId: string): string =>
  JSON.stringify(log.filter((op) => op.memoryId === memoryId));
const org = (mode: Mode) => (mode === "MT" ? { orgId: "org-a" } : {});
const user = (mode: Mode, content: string, metadata?: Record<string, unknown>): RecordInput =>
  ({
    ...org(mode),
    ownerId: owner,
    scope: "user" as const,
    content,
    tags: [],
    importance: 0.5,
    ...(metadata === undefined ? {} : { metadata }),
  }) as RecordInput;
/** A peer's metadata that names the erased id and holds the erased text (a quote with a payload), and one that names the id only. */
const quoting = (id: string) => ({ quote: { memoryId: id, field: "content", text: CONTENT } });
const naming = (id: string) => ({ edge: { sourceId: id, kind: "supports" } });
/** A plain delete (no redaction) by the record's own tenant: through a tenant view in the multi-tenant store. */
const plainDelete = (store: Store, mode: Mode, id: string): Promise<boolean> =>
  (mode === "MT"
    ? createTenantScopedMemoryStore(
        store as MemoryStore,
        { orgId: "org-a", ownerId: owner },
        { tenancy: "multi-tenant" },
      )
    : store
  ).delete(id);
const labelsIn = (reason: unknown, secrets: Readonly<Record<string, string>>): string[] => {
  const text = typeof reason === "string" ? reason : "";
  return Object.entries(secrets)
    .filter(([, value]) => text.includes(value))
    .map(([label]) => label);
};

describe.each(kinds)(
  "%s store: a plain-deleted same-org peer's entry is counted by E1 (v3.2 resid-C)",
  (kind) => {
    for (const mode of modes) {
      it(`[R1${mode === "SINGLE" ? "s" : ""} ${kind} ${mode}] E1: a plain-deleted same-scope peer whose entry quotes the erased text or names the id keeps the receipt verified:false, and its entries are not written`, async () => {
        const opened = await open(kind, mode);
        const ana = await opened.store.put(user(mode, CONTENT));
        const quoter = await opened.store.put(user(mode, "Bo quotes Ana", quoting(ana.id)));
        const namer = await opened.store.put(user(mode, "Cy links Ana", naming(ana.id)));
        for (const peer of [quoter, namer])
          expect(
            await plainDelete(opened.store, mode, peer.id),
            "fixture: the peer is plain-deleted",
          ).toBe(true);
        const before = await opened.log();
        expect(
          entriesOf(before, quoter.id),
          "fixture: the quoting peer's entry holds the erased text",
        ).toContain(CONTENT);
        expect(
          entriesOf(before, namer.id),
          "fixture: the naming peer's entry names the erased id",
        ).toContain(ana.id);
        expect(
          (await opened.store.list(undefined, { allTenants: true })).map((record) => record.id),
          "fixture: only the erased record is live",
        ).toEqual([ana.id]);

        const receipt = await e1(opened.store, ana.id);
        const after = await opened.log();
        expect
          .soft(
            receipt.verified,
            "the receipt reads verified:true while a plain-deleted same-org peer's entry keeps the erased id and text",
          )
          .toBe(false);
        expect
          .soft(
            typeof receipt.auditVerificationReason === "string" || receipt.auditContentResidual,
            "the receipt names no residual",
          )
          .toBe(true);
        expect
          .soft(
            labelsIn(receipt.auditVerificationReason, {
              "the erased id": ana.id,
              "the erased text": CONTENT,
              "a peer id": quoter.id,
              "another peer id": namer.id,
              "an org": "org-a",
              "an owner": owner,
            }),
            "the reason names a value",
          )
          .toEqual([]);
        expect
          .soft(
            entriesOf(after, quoter.id) === entriesOf(before, quoter.id),
            "the erase wrote a plain-deleted peer's entry (writes stay live-to-live)",
          )
          .toBe(true);
        expect
          .soft(
            entriesOf(after, namer.id) === entriesOf(before, namer.id),
            "the erase wrote a plain-deleted peer's entry (writes stay live-to-live)",
          )
          .toBe(true);
      });
    }

    // ---- positive controls (pass at the start head and at the fixed head) ----
    for (const mode of modes) {
      it(`[R2 control ${kind} ${mode}] E1: a LIVE same-org peer whose entry quotes the erased text or names the id is scrubbed, and the receipt verifies`, async () => {
        const opened = await open(kind, mode);
        const ana = await opened.store.put(user(mode, CONTENT));
        const quoter = await opened.store.put(user(mode, "Bo quotes Ana", quoting(ana.id)));
        const namer = await opened.store.put(user(mode, "Cy links Ana", naming(ana.id)));
        for (const peer of [quoter, namer])
          await opened.store.update(peer.id, { metadata: { plain: true } }, { ...admin }); // the live body is clean: the text and id sit in the op-log entries only
        expect(
          entriesOf(await opened.log(), quoter.id),
          "fixture: the live peer's entry holds the erased text",
        ).toContain(CONTENT);
        const receipt = await e1(opened.store, ana.id);
        const log = await opened.log();
        expect(
          entriesOf(log, quoter.id).includes(CONTENT),
          "a live same-org peer's entry keeps the erased text",
        ).toBe(false);
        expect(
          entriesOf(log, namer.id).includes(ana.id),
          "a live same-org peer's entry keeps the erased id",
        ).toBe(false);
        expect(receipt, "a complete same-org erase did not verify").toMatchObject({
          found: true,
          verified: true,
          auditContentResidual: false,
        });
      });

      it(`[R3 control ${kind} ${mode}] E1: a plain-deleted same-scope peer that holds nothing of the erased record does not keep the receipt from verifying`, async () => {
        const opened = await open(kind, mode);
        const ana = await opened.store.put(user(mode, CONTENT));
        const peer = await opened.store.put(
          user(mode, "Bo keeps an unrelated note", { unrelated: true }),
        );
        expect(
          await plainDelete(opened.store, mode, peer.id),
          "fixture: the peer is plain-deleted",
        ).toBe(true);
        expect(
          await e1(opened.store, ana.id),
          "an unrelated plain-deleted peer kept the erase unverified",
        ).toMatchObject({ found: true, verified: true, auditContentResidual: false });
      });
    }
  },
);
