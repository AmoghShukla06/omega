import { ERASURE_MAC_WALK_DEPTH, ERASURE_MAC_WALK_NODES } from "./stores/memory-audit-erasure.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  memoryDeletionReceiptToJson,
  summarizeMemoryDeletionReceipt,
  verifiablyDeleteMemory,
} from "./memory-deletion.js";
import { createTenantScopedMemoryStore } from "./memory-tenant-scoped-store.js";
import { FileMemoryStore, InMemoryMemoryStore, type MemoryStore } from "./stores/memory.js";

// v3.8b P3 REDs on the verify side (fi-security delta read 0537f419, "P3 REDs required with v3.8"). Evidence class: deterministic fixtures through
// public entry points (put, tombstone, verifiablyDeleteMemory, createTenantScopedMemoryStore, the receipt's JSON and CLI forms). No model, no network.
// Synthetic canaries only. Tests only: each passes at the base, so none needed a source change.
// - macwalk: the stated bounds are asserted (ERASURE_MAC_WALK_DEPTH 8, ERASURE_MAC_WALK_NODES 4096); the text at exactly the depth bound is counted
//   (the v3.7 "depth = bound" cell placed it one level above the bound); a subtree with no text at the depth bound, or with exactly the node bound,
//   verifies true (no fail-closed below the bounds).
// - C1 non-refused: an org-a tenant view erases a record it owns; a hidden org-b record in the same place (a fact naming the target, a tag quoting it,
//   a tag naming its id, parked or live) leaves the view's receipt bytes (JSON and CLI) identical with and without it, and verified true.

const SECRET = "Ana ZZV38B_P3_SYNTH_CANARY private note";
const admin = { allTenants: true as const, actor: { userId: "fixture-administrator" } };
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

function administrator(store: FileMemoryStore): MemoryStore {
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

const nest = (depth: number, s: string): unknown =>
  depth <= 1 ? { text: s } : { deeper: nest(depth - 1, s) };

async function run(
  metadata: Record<string, unknown> | undefined,
  peerOrg: string,
  content = SECRET,
): Promise<{ verified: boolean; peerBefore: string; peerAfter: string; fresh: boolean }> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69v38b-p3-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json"),
    handle = () => new FileMemoryStore(file, { tenancy: "multi-tenant" });
  const store = handle();
  const ana = await store.put({
    orgId: "org-a",
    ownerId: "owner-a",
    scope: "user",
    content,
    tags: [],
    importance: 0.5,
  });
  const peer =
    metadata === undefined
      ? undefined
      : await store.put({
          orgId: peerOrg,
          ownerId: "owner-b",
          agentId: "agent-b",
          scope: "agent",
          content: "Cy unrelated memo",
          tags: [],
          importance: 0.5,
          metadata:
            metadata === undefined
              ? {}
              : JSON.parse(JSON.stringify(metadata).split("@@ID@@").join(ana.id)),
        });
  const peerJson = async (): Promise<string> =>
    peer === undefined
      ? ""
      : JSON.stringify([
          (await handle().list(undefined, { allTenants: true })).filter((r) => r.id === peer.id),
          (await handle().listOperations()).filter((op) => op.memoryId === peer.id),
        ]);
  const peerBefore = await peerJson();
  const receipt = await verifiablyDeleteMemory(administrator(store), ana.id, FAST);
  const again = await verifiablyDeleteMemory(administrator(handle()), ana.id, FAST);
  return {
    verified: receipt.verified,
    peerBefore,
    peerAfter: await peerJson(),
    fresh: again.verified,
  };
}

describe("P3 macwalk: the stated bounds, the text at the bound, and no-text controls at the bound", () => {
  it("macwalk constants: ERASURE_MAC_WALK_DEPTH is 8 and ERASURE_MAC_WALK_NODES is 4096", () => {
    expect({ depth: ERASURE_MAC_WALK_DEPTH, nodes: ERASURE_MAC_WALK_NODES }).toEqual({
      depth: 8,
      nodes: 4096,
    });
  });
  it("macwalk depth = bound (fixed cell): the text in an object at exactly the depth bound is counted, verified:false (live and fresh retry), the peer is not written", async () => {
    const result = await run(
      { memoryId: "@@ID@@", inner: nest(ERASURE_MAC_WALK_DEPTH, SECRET) },
      "org-a",
    );
    expect(result.peerAfter, "the peer was written").toBe(result.peerBefore);
    expect({ live: result.verified, fresh: result.fresh }).toEqual({ live: false, fresh: false });
  });
  it("macwalk control, depth = bound with no text: verifies true (fail closed only over the bound)", async () => {
    const result = await run(
      { memoryId: "@@ID@@", inner: nest(ERASURE_MAC_WALK_DEPTH, "unrelated") },
      "org-a",
    );
    expect({ live: result.verified, fresh: result.fresh }).toEqual({ live: true, fresh: true });
  });
  it("macwalk control, nodes = bound with no text: verifies true (fail closed only over the bound)", async () => {
    const result = await run(
      {
        memoryId: "@@ID@@",
        many: Array.from({ length: ERASURE_MAC_WALK_NODES }, (_, index) => `n${index}`),
      },
      "org-a",
    );
    expect({ live: result.verified, fresh: result.fresh }).toEqual({ live: true, fresh: true });
  });
});

const CANARY = "ZZV38B_C1_SYNTH_CANARY quoted target text";
type Kind = "inmemory" | "file-keyed" | "file-plain";
type Hidden = "fact" | "tag" | "tag-id" | "parked-tag" | "parked-fact";
const viewer = {
  orgId: "org-a",
  ownerId: "owner-a",
  workspaceId: "ws-a",
  agentId: "agent-a",
  sessionId: "session-a",
};
const foreign = { ...viewer, orgId: "org-zz-b", ownerId: "owner-zz-b" };
async function openShared(kind: Kind): Promise<MemoryStore> {
  if (kind === "inmemory") return new InMemoryMemoryStore({ tenancy: "multi-tenant" });
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69v38b-p3c1-"));
  dirs.push(dir);
  return new FileMemoryStore(path.join(dir, "memory.json"), {
    ...(kind === "file-plain" ? { encryption: false as const } : {}),
    tenancy: "multi-tenant",
  });
}
const source = (turnId: string) => ({
  version: "omega-conversation-raw/v1",
  conversationId: "conv-1",
  sessionId: "session-a",
  turnIndex: 0,
  turnId,
  speaker: "ana",
  role: "user",
  coordinateSystem: "stored-record",
  originalSpan: { start: 0, end: 10 },
  participants: [{ id: "ana", name: "Ana" }],
});
const hiddenOf = (hidden: Hidden, scope: Scope, targetId: string) =>
  hidden === "tag-id"
    ? {
        ...foreign,
        scope,
        kind: "semantic" as const,
        content: "org-b note",
        tags: [`see ${targetId}`],
        importance: 0.5,
      }
    : hidden === "tag" || hidden === "parked-tag"
      ? {
          ...foreign,
          scope,
          kind: "semantic" as const,
          content: "org-b note",
          tags: [`quote: ${CANARY}`],
          importance: 0.5,
        }
      : {
          ...foreign,
          scope,
          kind: "semantic" as const,
          content: "org-b fact",
          tags: ["conversation", "conversation-fact"],
          importance: 0.5,
          metadata: {
            source: source("t1"),
            fact: {
              version: "omega-conversation-fact/v1",
              canonicalKey: JSON.stringify(["omega-conversation-fact/v1", "ana", "shared", "x"]),
              subjectId: JSON.stringify(["conv-1", "participant", "ana"]),
              subject: "Ana",
              relation: "shared",
              object: "x",
              assertionStatus: "asserted",
              negated: false,
              event: false,
              sourceRecordIds: [targetId],
              sourceTurnIds: ["t1"],
              sourceSpans: [{ recordId: targetId, turnId: "t1", start: 0, end: 3, quote: "Ana" }],
              participants: [{ id: "ana", name: "Ana" }],
            },
          },
        };

const receiptBytes = async (
  tenant: MemoryStore,
  id: string,
): Promise<{ json: string; cli: string; verified: boolean }> => {
  const receipt = await verifiablyDeleteMemory(tenant, id, {
    now: () => "2026-11-27T00:00:00.000Z",
    verifyAttempts: 1,
    verifyRetryDelayMs: 0,
  });
  const keyed = (text: string) =>
    text
      .split(id)
      .join("@@ID@@")
      .replace(/"contentSha256":"[0-9a-f]{64}"/, '"contentSha256":"@@SHA@@"')
      .replace(/sha256=[0-9a-f]{12}…/, "sha256=@@SHA@@"); // each run opens its own store: a keyed store's digest has its own key
  return {
    json: keyed(JSON.stringify(memoryDeletionReceiptToJson(receipt))),
    cli: keyed(summarizeMemoryDeletionReceipt(receipt)),
    verified: receipt.verified,
  };
};

describe.each(["inmemory", "file-keyed", "file-plain"] as const)(
  "P3 C1 non-refused %s store: an org-a view's own erase is anchored on the view's org; a hidden org-b record leaves the receipt byte-equal",
  (kind) => {
    for (const scope of ["workspace", "session"] as const)
      for (const hidden of ["fact", "tag", "tag-id", "parked-tag", "parked-fact"] as const) {
        it(`c1 non-refused ${kind} ${scope} ${hidden}: receipt JSON and CLI bytes equal with and without the org-b record, verified true`, async () => {
          const erase = async (withHidden: boolean) => {
            const store = await openShared(kind),
              tenant = createTenantScopedMemoryStore(
                store,
                { ...viewer },
                { tenancy: "multi-tenant" },
              );
            const target = await tenant.put({
              ...viewer,
              scope,
              kind: "episodic",
              content: CANARY,
              tags: [],
              importance: 0.3,
            });
            if (withHidden) {
              const record = await store.put(
                hiddenOf(hidden, scope, target.id) as Parameters<MemoryStore["put"]>[0],
                { ...admin } as never,
              );
              if (hidden.startsWith("parked-"))
                await (store as InMemoryMemoryStore).tombstone(record.id, {
                  reason: "decay-eviction",
                  ...admin,
                } as never);
            }
            return receiptBytes(tenant, target.id);
          };
          const without = await erase(false),
            withOrgB = await erase(true);
          expect(without.verified, "fixture: the view's own erase verifies").toBe(true);
          expect(withOrgB, "the hidden org-b record changed the org-a view's receipt").toEqual(
            without,
          );
        });
      }
  },
);
