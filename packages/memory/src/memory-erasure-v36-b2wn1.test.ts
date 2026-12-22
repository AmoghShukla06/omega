import { mkdtemp, rm } from "node:fs/promises";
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

// v3.6 (RED agent, item b2wn1 = P2 b2w-N1, fi-security ruling V36 #3; review #17887 post 49431). Evidence class: deterministic
// fixtures through public entry points only (no model, no network). Every API used here exists at BASE (0b00050a), REL (1cc1eca8) and V34.
//
// Defect at BASE: the finding-10 SCRUB (the op-log write guard erasureEntryWriteGuard, exact=true) compares only the id the scope binds, so an
// erase REWRITES the record.put/record.update entries of ANOTHER OWNER's live same-org peer on workspace, agent and session scope (bound id
// equal, owner differs) and on org and global scope (no bound id beyond the organization). Review counts: HEAD 18/22, V33 0/22, REL 22/22.
//
// Expected once fixed (ruling #3, binding): positive placement requires an OWNER MATCH for WRITES in EVERY scope. The scrub writes only entries
// whose owner equals the erased record's owner. Another owner's copy is COUNTED, never written: its entries stay BYTE-IDENTICAL and the receipt
// is not verified:true while the entry holds the erased id and text.
// CONTROL (finding-10 intended class, holds at BASE and after the fix): a SAME-OWNER live same-scope same-org peer that differs only in an id the
// scope does not bind is still scrubbed and the receipt verifies true.
// Note for the fix writer: memory-erasure-v34-f10.test.ts variant "workspace scope, ownerId differs" asserts the opposite (scrub + true)
// and must move to this file's RED rule. Messages are value-free. Synthetic canary only.

const CONTENT = "Ana ZZV36_B2WN1_SYNTH_CANARY private note";
const admin = { allTenants: true as const, actor: { userId: "fixture-administrator" } };
const FAST = { verifyAttempts: 1 };
type Store = InMemoryMemoryStore | FileMemoryStore;
type RecordInput = Parameters<MemoryStore["put"]>[0];
type Tenancy = { tenancy: "single-org" | "multi-tenant" };
type Kind = "inmemory" | "file-keyed" | "file-plain";
const kinds: readonly Kind[] = ["inmemory", "file-keyed", "file-plain"];

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

interface Opened {
  readonly store: Store;
  fresh(from?: Store): Promise<Store>;
  log(over?: Store): Promise<MemoryOperation[]>;
}

async function open(kind: Kind, tenancy: Tenancy): Promise<Opened> {
  if (kind === "inmemory") {
    const store = new InMemoryMemoryStore(tenancy);
    const fresh = async (from: Store = store) => {
      const next = new InMemoryMemoryStore(tenancy);
      await next.importPortableState({
        records: await from.list(undefined, { allTenants: true }),
        blocks: await from.listBlocks(),
        links: await from.listLinks(),
        operations: await from.listOperations(),
      });
      return next;
    };
    return { store, fresh, log: (over = store) => over.listOperations() };
  }
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69v36-b2wn1-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  const handle = () =>
    new FileMemoryStore(
      file,
      kind === "file-plain" ? { ...tenancy, encryption: false as const } : { ...tenancy },
    );
  return { store: handle(), fresh: async () => handle(), log: () => handle().listOperations() };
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

/** Whether `value` holds `id` or `text`; the `{ memoryId: id, metadata: { redacted: true } }` stub a scrub leaves is not a hold. */
function holdsErasedValue(value: unknown, id: string, text: string): boolean {
  if (typeof value === "string") return value.includes(id) || value.includes(text);
  if (value === null || typeof value !== "object") return false;
  const item = value as Record<string, unknown>;
  const stub =
    item.memoryId === id &&
    Object.keys(item).every(
      (key) =>
        key === "memoryId" ||
        (key === "metadata" && JSON.stringify(item[key]) === '{"redacted":true}'),
    );
  return Object.entries(item).some(
    ([key, child]) =>
      key.includes(id) || (!(stub && key === "memoryId") && holdsErasedValue(child, id, text)),
  );
}
const entriesOf = (log: readonly MemoryOperation[], memoryId: string): MemoryOperation[] =>
  log.filter((op) => op.memoryId === memoryId);
const liveJson = async (store: Store, id: string): Promise<string> =>
  JSON.stringify(
    (await store.list(undefined, { allTenants: true })).filter((held) => held.id === id),
  );

type Place = {
  readonly scope: "user" | "workspace" | "agent" | "session" | "org" | "global";
  readonly ownerId: string;
  readonly workspaceId?: string;
  readonly agentId?: string;
  readonly sessionId?: string;
};
interface Variant {
  readonly name: string;
  readonly erased: Place;
  readonly peer: Place;
}

/** RED: the peer has ANOTHER OWNER; every id the scope binds is equal (org/global bind none beyond the organization). */
const otherOwner: readonly Variant[] = [
  {
    name: "workspace scope, bound workspaceId equal, ownerId differs",
    erased: { scope: "workspace", ownerId: "owner-a", workspaceId: "ws-a" },
    peer: { scope: "workspace", ownerId: "owner-b", workspaceId: "ws-a" },
  },
  {
    name: "agent scope, bound agentId equal, ownerId differs",
    erased: { scope: "agent", ownerId: "owner-a", agentId: "agent-a" },
    peer: { scope: "agent", ownerId: "owner-b", agentId: "agent-a" },
  },
  {
    name: "session scope, bound sessionId equal, ownerId differs",
    erased: { scope: "session", ownerId: "owner-a", sessionId: "session-a" },
    peer: { scope: "session", ownerId: "owner-b", sessionId: "session-a" },
  },
  {
    name: "org scope, ownerId differs",
    erased: { scope: "org", ownerId: "owner-a" },
    peer: { scope: "org", ownerId: "owner-b" },
  },
  {
    name: "global scope, ownerId differs",
    erased: { scope: "global", ownerId: "owner-a" },
    peer: { scope: "global", ownerId: "owner-b" },
  },
];
/** CONTROL: the peer has the SAME OWNER and differs only in an id the scope does not bind (finding-10 intended class). */
const sameOwnerUnbound: readonly Variant[] = [
  {
    name: "user scope, agentId differs",
    erased: { scope: "user", ownerId: "owner-a", agentId: "agent-a" },
    peer: { scope: "user", ownerId: "owner-a", agentId: "agent-b" },
  },
  {
    name: "agent scope, sessionId differs",
    erased: { scope: "agent", ownerId: "owner-a", agentId: "agent-a", sessionId: "session-a" },
    peer: { scope: "agent", ownerId: "owner-a", agentId: "agent-a", sessionId: "session-b" },
  },
  {
    name: "workspace scope, agentId differs",
    erased: { scope: "workspace", ownerId: "owner-a", workspaceId: "ws-a", agentId: "agent-a" },
    peer: { scope: "workspace", ownerId: "owner-a", workspaceId: "ws-a", agentId: "agent-b" },
  },
  {
    name: "org scope, workspaceId differs",
    erased: { scope: "org", ownerId: "owner-a", workspaceId: "ws-a" },
    peer: { scope: "org", ownerId: "owner-a", workspaceId: "ws-b" },
  },
];

/** An org-scoped record must carry an organization (the store refuses one without), so on the single-org store it gets org-a on both sides. */
const record = (
  place: Place,
  tenancyOrg: string | undefined,
  content: string,
  metadata?: Record<string, unknown>,
): RecordInput => {
  const org = tenancyOrg ?? (place.scope === "org" ? "org-a" : undefined);
  return {
    ...(org === undefined ? {} : { orgId: org }),
    ...place,
    content,
    tags: [],
    importance: 0.5,
    ...(metadata === undefined ? {} : { metadata }),
  } as RecordInput;
};
const quoting = (id: string) => ({ quote: { memoryId: id, field: "content", text: CONTENT } });

/** Puts the erased record and one live peer whose op-log entries (record.put, record.update) hold the erased id and text; the live body is then cleaned. */
async function seed(store: Store, v: Variant, org: string | undefined) {
  if (v.erased.scope === "global" && org !== undefined) {
    // a multi-tenant put of a global record is refused: an administrator carries the records and their history in by import
    const src = new InMemoryMemoryStore({ tenancy: "single-org" }),
      ana = await src.put(record(v.erased, org, CONTENT)),
      peer = await src.put(record(v.peer, org, "Bo note", quoting(ana.id)));
    await src.update(peer.id, { metadata: { plain: true } }, { ...admin });
    await store.importPortableState({
      records: await src.list(undefined, { allTenants: true }),
      blocks: [],
      links: [],
      operations: await src.listOperations(),
    });
    return {
      ana,
      peer: (await store.list(undefined, { allTenants: true })).find(
        (held) => held.id === peer.id,
      )!,
    };
  }
  const ana = await store.put(record(v.erased, org, CONTENT));
  const peer = await store.put(record(v.peer, org, "Bo note", quoting(ana.id)));
  await store.update(peer.id, { metadata: { plain: true } }, { ...admin });
  return { ana, peer };
}

type Entry =
  | "E1 verifiablyDeleteMemory"
  | "crash after the delete, retry E1 on the same handle"
  | "E1 on a fresh handle";
const entries: readonly Entry[] = [
  "E1 verifiablyDeleteMemory",
  "crash after the delete, retry E1 on the same handle",
  "E1 on a fresh handle",
];

async function erase(
  entry: Entry,
  opened: Opened,
  id: string,
): Promise<{ receipt: MemoryDeletionReceipt; on: Store }> {
  const store = opened.store;
  if (entry === "E1 verifiablyDeleteMemory")
    return { receipt: await verifiablyDeleteMemory(administrator(store), id, FAST), on: store };
  if (entry === "E1 on a fresh handle") {
    const next = await opened.fresh(store);
    return { receipt: await verifiablyDeleteMemory(administrator(next), id, FAST), on: next };
  }
  expect(await store.delete(id, { redactContent: true, ...admin }), "fixture: the delete").toBe(
    true,
  );
  return { receipt: await verifiablyDeleteMemory(administrator(store), id, FAST), on: store };
}

const TENANCIES = [
  {
    label: "multi-tenant, org-a on both",
    tenancy: { tenancy: "multi-tenant" as const },
    org: "org-a" as string | undefined,
  },
  {
    label: "single-org, no organization (org scope: org-a on both)",
    tenancy: { tenancy: "single-org" as const },
    org: undefined as string | undefined,
  },
] as const;

describe.each(kinds)(
  "b2wn1 [%s]: the finding-10 scrub never writes ANOTHER OWNER's live same-org peer, in any scope (v3.6 ruling #3)",
  (kind) => {
    for (const t of TENANCIES) {
      for (const v of otherOwner) {
        for (const entry of t.org === undefined ? entries.slice(0, 1) : entries) {
          it(`b2wn1 RED [${kind}] [${t.label}] [${v.name}] [${entry}]: the other owner's entries and record stay byte-identical and the receipt is not verified:true`, async () => {
            const opened = await open(kind, t.tenancy);
            const { ana, peer } = await seed(opened.store, v, t.org);
            const beforeLog = entriesOf(await opened.log(), peer.id);
            expect(
              beforeLog.some((op) => holdsErasedValue(op, ana.id, CONTENT)),
              "fixture: the other owner's entries hold the erased id and text",
            ).toBe(true);
            const before = {
              entries: JSON.stringify(beforeLog),
              record: await liveJson(opened.store, peer.id),
            };
            const { receipt, on } = await erase(entry, opened, ana.id);
            const after = {
              entries: JSON.stringify(entriesOf(await opened.log(on), peer.id)),
              record: await liveJson(on, peer.id),
            };
            expect
              .soft(
                after.entries === before.entries,
                "DEFECT b2w-N1: the scrub wrote another owner's same-org op-log entries",
              )
              .toBe(true);
            expect
              .soft(after.record === before.record, "the erase rewrote another owner's live record")
              .toBe(true);
            expect
              .soft(
                receipt.verified,
                "verified:true while another owner's same-scope entry holds the erased id and text (must be counted)",
              )
              .toBe(false);
          });
        }
      }
    }

    for (const t of TENANCIES) {
      for (const v of sameOwnerUnbound) {
        it(`b2wn1 CONTROL [${kind}] [${t.label}] [${v.name}] [E1 verifiablyDeleteMemory]: a same-owner peer differing only in an unbound id is scrubbed and the receipt verifies true`, async () => {
          const opened = await open(kind, t.tenancy);
          const { ana, peer } = await seed(opened.store, v, t.org);
          expect(
            entriesOf(await opened.log(), peer.id).some((op) =>
              holdsErasedValue(op, ana.id, CONTENT),
            ),
            "fixture: the peer's entries hold the erased id and text",
          ).toBe(true);
          const receipt = await verifiablyDeleteMemory(administrator(opened.store), ana.id, FAST);
          expect
            .soft(
              entriesOf(await opened.log(), peer.id).some((op) =>
                holdsErasedValue(op, ana.id, CONTENT),
              ),
              "the same-owner unbound-id peer was not scrubbed",
            )
            .toBe(false);
          expect
            .soft(receipt, "the receipt did not verify")
            .toMatchObject({ found: true, verified: true, auditContentResidual: false });
        });
      }
    }
  },
);
