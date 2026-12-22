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

type Shape = (id: string, text: string) => Record<string, unknown>;
const counted: Record<string, Shape> = {
  "memoryId + kind + createdAt:[S]": (id, s) => ({
    memoryId: id,
    kind: "record.put",
    createdAt: [s],
  }),
  "memoryId + kind + createdAt:S": (id, s) => ({ memoryId: id, kind: "record.put", createdAt: s }),
  "memoryId + kind + blockId:{text:S}": (id, s) => ({
    memoryId: id,
    kind: "record.put",
    blockId: { text: s },
  }),
  "memoryId + kind + blockId:S": (id, s) => ({ memoryId: id, kind: "snapshot.create", blockId: s }),
  "id + content:[S]": (id, s) => ({ id, content: [s] }),
  "id + content:{text:S}": (id, s) => ({ id, content: { text: s } }),
  "memoryId + id:[S]": (id, s) => ({ memoryId: id, id: [s] }),
  "memoryId + sourceId:{text:S}": (id, s) => ({ memoryId: id, sourceId: { text: s } }),
};
const controls: Record<string, Shape> = {
  "id-only": (id) => ({ memoryId: id }),
  "kind + createdAt envelope, no text": (id) => ({
    memoryId: id,
    kind: "record.put",
    createdAt: "2026-01-02T03:04:05.678Z",
    notes: ["unrelated"],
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

describe("v3.6 r3-mac: a value under an id, content or envelope key is compared one level below; only envelope strings are skipped", () => {
  for (const [name, shape] of Object.entries(counted)) {
    it(`[counted] same-org other-owner agent-scope peer ${name}: verified:false (live and fresh-handle retry), the peer is not written`, async () => {
      const result = await run(shape("@@ID@@", SECRET), "org-a");
      expect(result.verified, "live erase").toBe(false);
      expect(result.fresh, "fresh-handle retry").toBe(false);
      expect(result.peerAfter, "no write to the peer").toBe(result.peerBefore);
    });
    it(`[control] known different organization ${name}: not counted (verified:true), the peer is not written`, async () => {
      const result = await run(shape("@@ID@@", SECRET), "org-b");
      expect(result.verified).toBe(true);
      expect(result.peerAfter).toBe(result.peerBefore);
    });
  }
  for (const [name, shape] of Object.entries(controls)) {
    it(`[control] ${name}: verified:true`, async () => {
      const result = await run(shape("@@ID@@", SECRET), "org-a");
      expect(result.verified).toBe(true);
      expect(result.peerAfter).toBe(result.peerBefore);
    });
  }
  for (const content of ["record.put", "record.delete", "2026-01-02T03:04:05.678Z"]) {
    it(`[control LC2-fp] a clean erase of content ${JSON.stringify(content)} with no peer verifies true`, async () => {
      const result = await run(undefined, "org-a", content);
      expect(result.verified).toBe(true);
    });
  }
});
