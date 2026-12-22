import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  verifiablyDeleteMemory,
  type MemoryDeletionReceipt,
  type MemoryOperation,
  type MemoryStore,
} from "@omega/memory";
import { SqliteMemoryStore } from "./index.js";

// v3.4 (RED agent, item f10: P2 finding 10 = bar4-C1 + bar2-C5) on SqliteMemoryStore: the cases of
// packages/memory/src/memory-erasure-v34-f10.test.ts. Evidence class: deterministic fixtures through public entry points (no model, no
// network). Every API used here exists at REL (1cc1eca8) and at the v3.3 head (42771515).
//
// A LIVE same-scope, same-org peer that differs from the erased record ONLY in an id the scope does NOT bind (user scope: agentId or sessionId;
// workspace scope: ownerId; agent scope: sessionId), whose op-log entries hold the erased id and text, is not scrubbed at the base while the
// verify counts it: the receipt is permanently verified:false (REL scrubbed it and gave true). Target (STEER 4 item 4, preferred route): the
// write guard and the verify use the same bound-id rule (live-to-live, positive placement on every id the scope binds), so the peer's entries
// are scrubbed and the receipt verifies true. SqliteMemoryStore has no record update, so the peer's live body keeps its own metadata; only its
// op-log entries are checked.
//
// GUARDS (hold at the base and after the fix): a peer differing in the BOUND id (another owner) and a peer of a known different organization
// are not written and not counted (verified:true, ruling A rule b); a deleted peer (SQLite deletes the row, so its entries are placed only by
// their logged snapshot) is not written and, being in the caller's scope, keeps the receipt at verified:false. The id-differing guard peers name
// the erased id only (no text). Messages are value-free.

const CONTENT = "Ana ZZV34_F10_SYNTH_CANARY private note";
const admin = { allTenants: true as const, actor: { userId: "fixture-administrator" } };
const FAST = { verifyAttempts: 1 };
const T = { timeout: 60_000 };
type Tenancy = { tenancy: "single-org" | "multi-tenant" };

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

async function open(tenancy: Tenancy) {
  const dir = await mkdtemp(join(tmpdir(), "omega-ome69v34-f10-sqlite-"));
  dirs.push(dir);
  const path = join(dir, "mem.db");
  const handle = async (): Promise<SqliteMemoryStore> => {
    const store = await SqliteMemoryStore.open(path, tenancy);
    stores.push(store);
    return store;
  };
  const store = await handle();
  const log = async (): Promise<MemoryOperation[]> => {
    const fresh = await SqliteMemoryStore.open(path, tenancy);
    try {
      return await fresh.listOperations();
    } finally {
      fresh.close();
    }
  };
  return { store, fresh: handle, log };
}
type Opened = Awaited<ReturnType<typeof open>>;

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

/** Whether `value` (an entry) holds `id` or `text`; the `{ memoryId: id, metadata: { redacted: true } }` stub a scrub leaves is not a hold. */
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
): Parameters<MemoryStore["put"]>[0] =>
  ({
    ...(org === undefined ? {} : { orgId: org }),
    ...place,
    content,
    tags: [],
    importance: 0.5,
    ...(metadata === undefined ? {} : { metadata }),
  }) as Parameters<MemoryStore["put"]>[0];
const quoting = (id: string) => ({ quote: { memoryId: id, field: "content", text: CONTENT } });
const naming = (id: string) => ({ edge: { sourceId: id, kind: "supports" } });

async function seed(
  store: SqliteMemoryStore,
  v: Variant,
  erasedOrg: string | undefined,
  peerOrg: string | undefined,
  withText = true,
) {
  const ana = await store.put(record(v.erased, erasedOrg, CONTENT));
  const peer = await store.put(
    record(v.peer, peerOrg, "Bo note", withText ? quoting(ana.id) : naming(ana.id)),
  );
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

async function erase(entry: Entry, opened: Opened, id: string): Promise<MemoryDeletionReceipt> {
  const store = opened.store;
  if (entry === "E1 verifiablyDeleteMemory")
    return verifiablyDeleteMemory(administrator(store), id, FAST);
  if (entry === "E1 on a fresh handle")
    return verifiablyDeleteMemory(administrator(await opened.fresh()), id, FAST);
  expect(await store.delete(id, { redactContent: true, ...admin }), "fixture: the delete").toBe(
    true,
  );
  if (entry.startsWith("E2")) await store.redactMemoryOperations(id, { includeLinks: true });
  return verifiablyDeleteMemory(administrator(store), id, FAST);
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

describe("f10 [sqlite]: a live same-scope same-org peer differing only in an unbound id (v3.4)", () => {
  for (const t of TENANCIES) {
    for (const v of unbound) {
      for (const entry of t.org === undefined ? entries.slice(0, 1) : entries) {
        it(
          `f10 RED [sqlite] [${t.label}] [${v.name}] [${entry}]: the peer's entries are scrubbed and the receipt verifies true`,
          T,
          async () => {
            const opened = await open(t.tenancy);
            const { ana, peer } = await seed(opened.store, v, t.org, t.org);
            expect(
              entriesOf(await opened.log(), peer.id).some((op) =>
                holdsErasedValue(op, ana.id, CONTENT),
              ),
              "fixture: the peer's entries hold the erased id and text",
            ).toBe(true);
            const receipt = await erase(entry, opened, ana.id);
            expect
              .soft(
                entriesOf(await opened.log(), peer.id).some((op) =>
                  holdsErasedValue(op, ana.id, CONTENT),
                ),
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
              }); // found: the target is live at the call
          },
        );
      }
    }
  }

  const userPair = unbound[0]!;
  const guards: readonly {
    name: string;
    peerOrg: string;
    peerPlace: Place;
    withText: boolean;
    deleted: boolean;
    verified: boolean;
  }[] = [
    {
      name: "a peer differing in the BOUND id (another owner, user scope)",
      peerOrg: "org-a",
      peerPlace: { ...userPair.erased, ownerId: "owner-b" },
      withText: false,
      deleted: false,
      verified: true,
    },
    {
      name: "a peer of a known different organization (same ids)",
      peerOrg: "org-b",
      peerPlace: userPair.erased,
      withText: false,
      deleted: false,
      verified: true,
    },
    {
      name: "a deleted same-scope same-org peer, placed only by its logged snapshot, unbound id differs",
      peerOrg: "org-a",
      peerPlace: userPair.peer,
      withText: true,
      deleted: true,
      verified: false,
    },
  ];
  for (const g of guards) {
    it(
      `f10 GUARD [sqlite] [multi-tenant] [${g.name}] [E1 verifiablyDeleteMemory]: the peer's entries are not written and the receipt reads verified:${g.verified}`,
      T,
      async () => {
        const opened = await open({ tenancy: "multi-tenant" });
        const { ana, peer } = await seed(
          opened.store,
          { name: g.name, erased: userPair.erased, peer: g.peerPlace },
          "org-a",
          g.peerOrg,
          g.withText,
        );
        if (g.deleted)
          expect(
            await opened.store.delete(peer.id, { ...admin }),
            "fixture: the plain delete of the peer",
          ).toBe(true);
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
      },
    );
  }
});
