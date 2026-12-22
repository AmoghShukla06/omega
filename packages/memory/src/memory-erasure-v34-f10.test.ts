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

// v3.4 (RED agent, item f10: P2 finding 10 = bar4-C1 + bar2-C5). Evidence class: deterministic fixtures through public entry points only
// (no model, no network). Every API used here exists at REL (1cc1eca8) and at the v3.3 head (42771515).
//
// Finding 10: a LIVE same-scope, same-org peer that differs from the erased record ONLY in an id the scope does NOT bind (user scope: agentId or
// sessionId; workspace scope: ownerId; agent scope: sessionId) and whose op-log entries hold the erased id and text is not scrubbed by the erase
// (the write guard compares every id both sides hold), while the verify counts it (it compares the bound id only), so the receipt is
// PERMANENTLY verified:false. REL scrubbed it and gave true.
// Target (STEER 4 item 4, preferred route): the write guard and the verify use the SAME bound-id rule: live-to-live, positive placement (same scope,
// the same known organization, or no organization on both sides in a store the single-org rule admits) on every id the scope binds. The peer's
// entries are then scrubbed and the receipt reads verified:true. Entry points: E1 verifiablyDeleteMemory(administrator(store), id); E2
// store.delete + store.redactMemoryOperations, then a verify; a crash after the delete then a retry E1 on the same handle; E1 on a fresh handle.
//
// GUARDS (hold at the base and after the fix; nothing here widens a write): a peer differing in the BOUND id (user scope: another owner), a peer
// of a known different organization, a not-live (deleted, parked) peer, and a peer placed only by its logged snapshot (its record is not held)
// are NOT written (their entries are byte-identical). The first two are outside the caller's scope (fi-security ruling A rule b and the bound-id
// rule), so they are not counted and the receipt reads verified:true; the last two are in the caller's scope and unscrubbed, so the receipt
// reads verified:false (ruling A, fail closed). The two id-differing guard peers name the erased id only (no text), so no keyed MAC rule applies.
// Messages are value-free.

const CONTENT = "Ana ZZV34_F10_SYNTH_CANARY private note";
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
  /** A new handle on the same storage (file stores) or, for the in-memory store, a new object holding the state of `from`. */
  fresh(from?: Store): Promise<Store>;
  /** The operation log as stored (read back through a fresh handle on a file). */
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
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69v34-f10-"));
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

/**
 * Whether `value` (an entry) holds `id` or `text`. A nested `{ memoryId: id, metadata: { redacted: true } }` is the stub a scrub leaves for a
 * reference it removed (no payload; the verify does not count it), so it is not a hold of the id.
 */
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

/** A place: the scope and the ids of a record (the organization is set per tenancy). */
type Place = {
  readonly scope: "user" | "workspace" | "agent";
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
/** The peer differs from the erased record ONLY in an id the scope does not bind. */
const unbound: readonly Variant[] = [
  {
    name: "user scope, agentId differs",
    erased: { scope: "user", ownerId: "owner-a", agentId: "agent-a" },
    peer: { scope: "user", ownerId: "owner-a", agentId: "agent-b" },
  },
  {
    name: "user scope, sessionId differs",
    erased: { scope: "user", ownerId: "owner-a", sessionId: "session-a" },
    peer: { scope: "user", ownerId: "owner-a", sessionId: "session-b" },
  },
  {
    name: "workspace scope, agentId differs",
    erased: { scope: "workspace", ownerId: "owner-a", workspaceId: "ws-a", agentId: "agent-a" },
    peer: { scope: "workspace", ownerId: "owner-a", workspaceId: "ws-a", agentId: "agent-b" },
  }, // v3.6 (b2w-N1): the scrub writes only the same owner's entries, so the v3.4 "ownerId differs" cell (another owner scrubbed) moved to a same-owner unbound id
  {
    name: "agent scope, sessionId differs",
    erased: { scope: "agent", ownerId: "owner-a", agentId: "agent-a", sessionId: "session-a" },
    peer: { scope: "agent", ownerId: "owner-a", agentId: "agent-a", sessionId: "session-b" },
  },
];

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
const quoting = (id: string) => ({ quote: { memoryId: id, field: "content", text: CONTENT } });
const naming = (id: string) => ({ edge: { sourceId: id, kind: "supports" } });

/** Puts the erased record and one live peer whose op-log entries hold the erased id (and text); the peer's live body is then cleaned. */
async function seed(
  store: Store,
  v: Variant,
  erasedOrg: string | undefined,
  peerOrg: string | undefined,
  withText = true,
) {
  const ana = await store.put(record(v.erased, erasedOrg, CONTENT));
  const peer = await store.put(
    record(v.peer, peerOrg, "Bo note", withText ? quoting(ana.id) : naming(ana.id)),
  );
  await store.update(peer.id, { metadata: { plain: true } }, { ...admin });
  return { ana, peer };
}

type Entry =
  | "E1 verifiablyDeleteMemory"
  | "E2 delete+redactMemoryOperations, then a verify"
  | "crash after the delete, retry E1 on the same handle"
  | "E1 on a fresh handle";
const entries: readonly Entry[] = [
  "E1 verifiablyDeleteMemory",
  "E2 delete+redactMemoryOperations, then a verify",
  "crash after the delete, retry E1 on the same handle",
  "E1 on a fresh handle",
];

/** Runs the entry point; answers the receipt and the handle the log is read back through. */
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
  if (entry.startsWith("E2")) await store.redactMemoryOperations(id, { includeLinks: true });
  return { receipt: await verifiablyDeleteMemory(administrator(store), id, FAST), on: store };
}

const TENANCIES = [
  {
    label: "multi-tenant, org-a on both",
    tenancy: { tenancy: "multi-tenant" as const },
    org: "org-a" as string | undefined,
  },
  {
    label: "single-org, no organization anywhere",
    tenancy: { tenancy: "single-org" as const },
    org: undefined as string | undefined,
  },
] as const;

describe.each(kinds)(
  "f10 [%s]: a live same-scope same-org peer differing only in an unbound id (v3.4)",
  (kind) => {
    for (const t of TENANCIES) {
      for (const v of unbound) {
        for (const entry of t.org === undefined ? entries.slice(0, 1) : entries) {
          it(`f10 RED [${kind}] [${t.label}] [${v.name}] [${entry}]: the peer's entries are scrubbed and the receipt verifies true`, async () => {
            const opened = await open(kind, t.tenancy);
            const { ana, peer } = await seed(opened.store, v, t.org, t.org);
            const before = entriesOf(await opened.log(), peer.id);
            expect(
              before.some((op) => holdsErasedValue(op, ana.id, CONTENT)),
              "fixture: the peer's entries hold the erased id and text",
            ).toBe(true);
            const { receipt, on } = await erase(entry, opened, ana.id);
            const after = entriesOf(await opened.log(on), peer.id);
            expect
              .soft(
                after.some((op) => holdsErasedValue(op, ana.id, CONTENT)),
                "the erase left the erased id or text in a live same-scope same-org peer's entry (an unbound id differs)",
              )
              .toBe(false);
            expect
              .soft(
                receipt,
                "the receipt is not verified:true after the peer differing only in an unbound id was erasable",
              )
              .toMatchObject({
                found: entry.startsWith("E1"),
                verified: true,
                auditContentResidual: false,
              }); // found: the target is live at the call (E2 and the retry run on an erased target)
          });
        }
      }
    }

    // GUARDS: nothing is written; outside-scope peers are not counted (true), in-scope not-live or snapshot-only peers fail closed (false).
    const userPair = unbound[0]!;
    const guards: readonly {
      name: string;
      erasedOrg: string;
      peerOrg: string;
      peerPlace: Place;
      withText: boolean;
      peerState: "live" | "deleted" | "snapshot-only";
      verified: boolean;
    }[] = [
      {
        name: "a peer differing in the BOUND id (another owner, user scope)",
        erasedOrg: "org-a",
        peerOrg: "org-a",
        peerPlace: { ...userPair.erased, ownerId: "owner-b" },
        withText: false,
        peerState: "live",
        verified: true,
      },
      {
        name: "a peer of a known different organization (same ids)",
        erasedOrg: "org-a",
        peerOrg: "org-b",
        peerPlace: userPair.erased,
        withText: false,
        peerState: "live",
        verified: true,
      },
      {
        name: "a not-live (deleted, parked) same-scope same-org peer, unbound id differs",
        erasedOrg: "org-a",
        peerOrg: "org-a",
        peerPlace: userPair.peer,
        withText: true,
        peerState: "deleted",
        verified: false,
      },
      {
        name: "a peer placed only by its logged snapshot (its record is not held), unbound id differs",
        erasedOrg: "org-a",
        peerOrg: "org-a",
        peerPlace: userPair.peer,
        withText: true,
        peerState: "snapshot-only",
        verified: false,
      },
    ];
    for (const g of guards) {
      it(`f10 GUARD [${kind}] [multi-tenant] [${g.name}] [E1 verifiablyDeleteMemory]: the peer's entries are not written and the receipt reads verified:${g.verified}`, async () => {
        let opened = await open(kind, { tenancy: "multi-tenant" });
        const { ana, peer } = await seed(
          opened.store,
          { name: g.name, erased: userPair.erased, peer: g.peerPlace },
          g.erasedOrg,
          g.peerOrg,
          g.withText,
        );
        if (g.peerState === "deleted")
          expect(
            await opened.store.delete(peer.id, { ...admin }),
            "fixture: the plain delete of the peer",
          ).toBe(true);
        if (g.peerState === "snapshot-only") {
          const source = opened.store,
            target = await open(kind, { tenancy: "multi-tenant" });
          const live = (await source.list(undefined, { allTenants: true })).filter(
            (held) => held.id !== peer.id,
          );
          await target.store.importPortableState({
            records: live,
            blocks: await source.listBlocks(),
            links: await source.listLinks(),
            operations: await source.listOperations(),
          });
          opened = target;
          expect(
            JSON.stringify(await opened.store.list(undefined, { allTenants: true })).includes(
              peer.id,
            ),
            "fixture: the peer's record is not held",
          ).toBe(false);
        }
        const before = JSON.stringify(entriesOf(await opened.log(), peer.id));
        expect(before.includes(ana.id), "fixture: the peer's entries name the erased id").toBe(
          true,
        );
        const receipt = await verifiablyDeleteMemory(administrator(opened.store), ana.id, FAST);
        expect
          .soft(
            JSON.stringify(entriesOf(await opened.log(), peer.id)) === before,
            "the erase wrote a peer entry it must not write",
          )
          .toBe(true);
        expect
          .soft(
            receipt.verified,
            g.verified
              ? "a peer outside the caller's scope was counted"
              : "the receipt reads verified:true over an unscrubbed in-scope entry",
          )
          .toBe(g.verified);
      });
    }
  },
);
