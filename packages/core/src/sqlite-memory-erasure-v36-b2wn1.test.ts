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

// v3.6 (RED agent, item b2wn1 = P2 b2w-N1, fi-security ruling V36 #3; review #17887 post 49431) on SqliteMemoryStore: the cases of
// packages/memory/src/memory-erasure-v36-b2wn1.test.ts. Evidence class: deterministic fixtures through public entry points (no model, no
// network). Every API used here exists at BASE (0b00050a), REL (1cc1eca8) and V34.
//
// Defect at BASE: the finding-10 SCRUB (erasureEntryWriteGuard, exact=true) compares only the id the scope binds, so an erase rewrites the
// record.put entry of ANOTHER OWNER's live same-org peer on workspace, agent and session scope (bound id equal, owner differs) and on org and
// global scope. Expected once fixed (ruling #3): the scrub writes only entries whose owner equals the erased record's owner, in every scope;
// another owner's copy is COUNTED, never written: its entries and row stay BYTE-IDENTICAL and the receipt is not verified:true while the entry
// holds the erased id and text. CONTROL (finding-10 intended class): a SAME-OWNER peer differing only in an unbound id is still scrubbed and the
// receipt verifies true. SqliteMemoryStore has no record update, so only the peer's record.put entry carries the copy. Messages are value-free.

const CONTENT = "Ana ZZV36_B2WN1_SYNTH_CANARY private note";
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
  const dir = await mkdtemp(join(tmpdir(), "omega-ome69v36-b2wn1-sqlite-"));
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
  const live = async (id: string): Promise<string> => {
    const fresh = await SqliteMemoryStore.open(path, tenancy);
    try {
      return JSON.stringify(
        (await fresh.list(undefined, { allTenants: true })).filter((held) => held.id === id),
      );
    } finally {
      fresh.close();
    }
  };
  const single = async (): Promise<SqliteMemoryStore> => {
    const store = await SqliteMemoryStore.open(path, { tenancy: "single-org" });
    stores.push(store);
    return store;
  }; // a multi-tenant put of a global record is refused: a single-org handle to the same data writes it
  return { store, fresh: handle, log, live, single };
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
/** An org-scoped record must carry an organization, so on the single-org store it gets org-a on both sides. */
const record = (
  place: Place,
  tenancyOrg: string | undefined,
  content: string,
  metadata?: Record<string, unknown>,
): Parameters<MemoryStore["put"]>[0] => {
  const org = tenancyOrg ?? (place.scope === "org" ? "org-a" : undefined);
  return {
    ...(org === undefined ? {} : { orgId: org }),
    ...place,
    content,
    tags: [],
    importance: 0.5,
    ...(metadata === undefined ? {} : { metadata }),
  } as Parameters<MemoryStore["put"]>[0];
};
const quoting = (id: string) => ({ quote: { memoryId: id, field: "content", text: CONTENT } });

async function seed(
  store: SqliteMemoryStore,
  v: Variant,
  org: string | undefined,
  single?: () => Promise<SqliteMemoryStore>,
) {
  const writer =
    v.erased.scope === "global" && org !== undefined && single !== undefined
      ? await single()
      : store;
  const ana = await writer.put(record(v.erased, org, CONTENT));
  const peer = await writer.put(record(v.peer, org, "Bo note", quoting(ana.id)));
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

async function erase(entry: Entry, opened: Opened, id: string): Promise<MemoryDeletionReceipt> {
  const store = opened.store;
  if (entry === "E1 verifiablyDeleteMemory")
    return verifiablyDeleteMemory(administrator(store), id, FAST);
  if (entry === "E1 on a fresh handle")
    return verifiablyDeleteMemory(administrator(await opened.fresh()), id, FAST);
  expect(await store.delete(id, { redactContent: true, ...admin }), "fixture: the delete").toBe(
    true,
  );
  return verifiablyDeleteMemory(administrator(store), id, FAST);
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

describe("b2wn1 [sqlite]: the finding-10 scrub never writes ANOTHER OWNER's live same-org peer, in any scope (v3.6 ruling #3)", () => {
  for (const t of TENANCIES) {
    for (const v of otherOwner) {
      for (const entry of t.org === undefined ? entries.slice(0, 1) : entries) {
        it(
          `b2wn1 RED [sqlite] [${t.label}] [${v.name}] [${entry}]: the other owner's entries and row stay byte-identical and the receipt is not verified:true`,
          T,
          async () => {
            const opened = await open(t.tenancy);
            const { ana, peer } = await seed(opened.store, v, t.org, opened.single);
            const beforeLog = entriesOf(await opened.log(), peer.id);
            expect(
              beforeLog.some((op) => holdsErasedValue(op, ana.id, CONTENT)),
              "fixture: the other owner's entries hold the erased id and text",
            ).toBe(true);
            const before = {
              entries: JSON.stringify(beforeLog),
              record: await opened.live(peer.id),
            };
            const receipt = await erase(entry, opened, ana.id);
            expect
              .soft(
                JSON.stringify(entriesOf(await opened.log(), peer.id)) === before.entries,
                "DEFECT b2w-N1: the scrub wrote another owner's same-org op-log entries",
              )
              .toBe(true);
            expect
              .soft(
                (await opened.live(peer.id)) === before.record,
                "the erase rewrote another owner's live row",
              )
              .toBe(true);
            expect
              .soft(
                receipt.verified,
                "verified:true while another owner's same-scope entry holds the erased id and text (must be counted)",
              )
              .toBe(false);
          },
        );
      }
    }
  }

  for (const t of TENANCIES) {
    for (const v of sameOwnerUnbound) {
      it(
        `b2wn1 CONTROL [sqlite] [${t.label}] [${v.name}] [E1 verifiablyDeleteMemory]: a same-owner peer differing only in an unbound id is scrubbed and the receipt verifies true`,
        T,
        async () => {
          const opened = await open(t.tenancy);
          const { ana, peer } = await seed(opened.store, v, t.org, opened.single);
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
        },
      );
    }
  }
});
