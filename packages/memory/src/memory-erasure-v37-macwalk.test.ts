import { ERASURE_MAC_WALK_DEPTH, ERASURE_MAC_WALK_NODES } from "./stores/memory-audit-erasure.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { FileMemoryStore, type MemoryStore } from "./stores/memory.js";

// v3.6 resume 3 (RED), item "r3-mac" (independent verifier, #18054): on a keyed File store the keyed MAC compare of an object that names
// the erased id (bar4-C2 (b), LC2-fp) skipped a value under an id key, under `content` beside the erased id, or under an envelope key of an
// object shaped as a log entry, whatever that value was. Metadata such as { memoryId: X, kind: "record.put", createdAt: [S] } or
// { id: X, content: [S] } hid the erased text S from the verify, which read verified:true while S stayed on disk.
// Required: only an envelope STRING (an operation kind, an ISO-8601 instant) and a direct id string are not compared; an array or a sub-object
// under any key is compared one level below. Counting only (verified:false), no write to the peer. Controls: the erased record's own entries
// (content "record.put") and an id-only naming object verify; a copy in a known different organization is not counted.
// Evidence class: deterministic fixtures through public entry points (no model, no network). Synthetic canary only.

const SECRET = "Ana ZZV36_R3MAC_SYNTH_CANARY private note";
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

// v3.7 item D (review #18081 bar4-C2 (b) remainder; lead steers 2 and 3). Evidence class: as r3-mac (deterministic fixtures through public entry
// points on a keyed file store; E1 and a fresh-handle retry). The keyed MAC compare walks the WHOLE subtree under an object that names the erased id, to
// ERASURE_MAC_WALK_DEPTH (8) levels and ERASURE_MAC_WALK_NODES (4096) values; a subtree over either bound counts as held (fail closed). No write.

type Shape = (id: string, text: string) => Record<string, unknown>;
const nest = (depth: number, s: string): unknown =>
  depth <= 1 ? { text: s } : { deeper: nest(depth - 1, s) };
const counted: Record<string, Shape> = {
  "depth 1: inner:{text:S}": (id, s) => ({ memoryId: id, inner: { text: s } }),
  "depth 2: inner:{deeper:{text:S}}": (id, s) => ({ memoryId: id, inner: { deeper: { text: s } } }),
  "depth 2: spans:[{text:S}]": (id, s) => ({ memoryId: id, spans: [{ text: s }] }),
  "depth 2: texts:[[S]]": (id, s) => ({ memoryId: id, texts: [[s]] }),
  "depth = bound": (id, s) => ({ memoryId: id, inner: nest(ERASURE_MAC_WALK_DEPTH - 1, s) }),
  "depth = bound + 1 (no text: fail closed)": (id) => ({
    memoryId: id,
    inner: nest(ERASURE_MAC_WALK_DEPTH + 1, "unrelated"),
  }),
  "nodes = bound + 1 (no text: fail closed)": (id) => ({
    memoryId: id,
    many: Array.from({ length: ERASURE_MAC_WALK_NODES + 1 }, (_, index) => `n${index}`),
  }),
};

async function run(
  metadata: Record<string, unknown> | undefined,
  peerOrg: string,
  content = SECRET,
): Promise<{ verified: boolean; peerBefore: string; peerAfter: string; fresh: boolean }> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69v36r3mac-"));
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

describe("v3.7 D: the keyed MAC compare walks the whole subtree under a naming object, within a stated bound", () => {
  for (const [name, shape] of Object.entries(counted)) {
    it(`mac-walk RED same-org other-owner agent-scope peer ${name}: verified:false (live and fresh retry), the peer is not written`, async () => {
      const result = await run(shape("@@ID@@", SECRET), "org-a");
      expect(result.peerAfter, "the peer was written").toBe(result.peerBefore);
      expect({ live: result.verified, fresh: result.fresh }).toEqual({ live: false, fresh: false });
    });
  }
  it("mac-walk control: a small subtree with no text verifies true", async () => {
    const result = await run(
      { memoryId: "@@ID@@", inner: { deeper: { text: "unrelated" } } },
      "org-a",
    );
    expect(result.verified).toBe(true);
  });
});
