import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { FileMemoryStore, InMemoryMemoryStore } from "./stores/memory.js";

// v3.8 writer H2, lead steer (A) (writer H #18343; fi-security reading of c73acff8, f3235d83 ruling 1 refinement, 7d30adbf + a4898037):
// after a PLAIN delete, an erase places the id from its OWN newest store-written record.delete `before`, only under the single-organization gate.
// Evidence class: deterministic fixtures through public entry points (put, delete, importPortableState, verifiablyDeleteMemory). Synthetic canaries.
// (1) Ana's own delete places the id: the erase scrubs and verifies true. (2) An absent or unprovable `before` stays counted. (3) Bo's LATER delete
// is not taken and no older delete is read: counted, bytes unchanged. (4) An import-marked delete never places. Plus: a multi-tenant store stays counted.

const ANA = "Ana ZZV38H2_R3PLACE_SYNTH_CANARY note";
const BO = "Bo ZZV38H2_R3PLACE_SYNTH_BO note";
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const base = {
  scope: "agent" as const,
  kind: "semantic" as const,
  agentId: "a1",
  tags: [],
  importance: 0.5,
};
const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});
type Kind = "inmemory" | "file-plain" | "file-keyed";
type Store = InMemoryMemoryStore | FileMemoryStore;
async function open(
  kind: Kind,
  tenancy: "single-org" | "multi-tenant" = "single-org",
): Promise<{ handle: () => Store; file?: string }> {
  if (kind === "inmemory") {
    const store = new InMemoryMemoryStore({ tenancy } as never);
    return { handle: () => store };
  }
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69v38h2-r3p-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  return {
    handle: () =>
      new FileMemoryStore(file, {
        tenancy,
        ...(kind === "file-plain" ? { encryption: false } : {}),
      } as never),
    file,
  };
}
const held = async (handle: () => Store, text: string) =>
  new Map(
    (await handle().listOperations({ limit: 10_000 } as never))
      .filter((op) => JSON.stringify(op).includes(text))
      .map((op) => [op.id, JSON.stringify(op)]),
  );

describe("lead steer (A) (v3.8 H2): a plainly deleted id is placed from its own newest delete under the single-organization gate", () => {
  for (const kind of ["inmemory", "file-plain", "file-keyed"] as const) {
    it(`r3place RED (1) [${kind}]: Ana put, plain delete, erase: no copy of Ana's text left, verified:true`, async () => {
      const { handle } = await open(kind);
      await handle().put({ ...base, content: "Cy unrelated" } as never);
      const ana = await handle().put({ ...base, content: ANA } as never);
      expect(await handle().delete(ana.id)).toBe(true);
      expect((await verifiablyDeleteMemory(handle(), ana.id, FAST)).verified).toBe(true);
      expect((await held(handle, ANA)).size).toBe(0);
    });
    it(`r3place RED (3) [${kind}]: Ana put + plain delete, then Bo (org-b, another owner) lands X and is plainly deleted: Bo's newest delete places Bo, never Ana: Ana's entries byte-identical (no older delete is read), verified:false`, async () => {
      const { handle } = await open(kind);
      const ana = await handle().put({ ...base, ownerId: "owner-a", content: ANA } as never);
      expect(await handle().delete(ana.id)).toBe(true);
      const now = new Date().toISOString();
      await handle().importPortableState({
        records: [
          {
            id: ana.id,
            ...base,
            orgId: "org-b",
            ownerId: "owner-b",
            content: BO,
            metadata: {},
            createdAt: now,
            updatedAt: now,
          },
        ],
        blocks: [],
        links: [],
        operations: [],
      } as never);
      expect(await handle().delete(ana.id)).toBe(true);
      const pre = await held(handle, ANA); // Ana's entries: logged before Bo's delete, another holder's for the place Bo's delete gives
      const receipt = await verifiablyDeleteMemory(handle(), ana.id, FAST);
      const post = await held(handle, ANA);
      expect
        .soft(
          [...pre].filter(([id, bytes]) => post.get(id) !== bytes).length,
          "Ana's entry before Bo's delete was written",
        )
        .toBe(0);
      expect.soft(receipt.verified, "verified:true while text is held").toBe(false);
    });
    it(`r3place (multi-tenant) [${kind}]: Ana (org-a) put, plain delete, erase: counted, bytes unchanged, verified:false (no single-organization gate)`, async () => {
      const { handle } = await open(kind, "multi-tenant");
      const ana = await handle().put({ ...base, orgId: "org-a", content: ANA } as never);
      expect(
        await handle().delete(ana.id, {
          allTenants: true,
          actor: { userId: "fixture-administrator" },
        } as never),
      ).toBe(true);
      const pre = await held(handle, ANA);
      const receipt = await verifiablyDeleteMemory(
        new Proxy(handle(), {
          get(inner, key) {
            if (key === "delete")
              return (id: string, o: object) =>
                inner.delete(id, {
                  ...o,
                  allTenants: true,
                  actor: { userId: "fixture-administrator" },
                } as never);
            if (key === "list")
              return (scope: never) => inner.list(scope, { allTenants: true } as never);
            const v = Reflect.get(inner, key);
            return typeof v === "function" ? v.bind(inner) : v;
          },
        }) as never,
        ana.id,
        FAST,
      );
      const post = await held(handle, ANA);
      expect.soft([...pre].filter(([id, bytes]) => post.get(id) !== bytes).length).toBe(0);
      expect.soft(receipt.verified).toBe(false);
    });
  }
  for (const kind of ["file-plain"] as const) {
    it(`r3place RED (2) [${kind}]: the newest delete's before is absent (a crafted stub delete appended to the document): counted, bytes unchanged, verified:false`, async () => {
      const { handle, file } = await open(kind);
      const ana = await handle().put({ ...base, content: ANA } as never);
      expect(await handle().delete(ana.id)).toBe(true);
      const doc = JSON.parse(await readFile(file!, "utf8")) as {
        operations: Array<Record<string, unknown>>;
      };
      doc.operations.push({
        id: "memop_h2_r3p_stub",
        kind: "record.delete",
        createdAt: new Date().toISOString(),
        memoryId: ana.id,
        metadata: { redacted: true },
      });
      await writeFile(file!, JSON.stringify(doc));
      const pre = await held(handle, ANA);
      const receipt = await verifiablyDeleteMemory(handle(), ana.id, FAST);
      const post = await held(handle, ANA);
      expect.soft([...pre].filter(([id, bytes]) => post.get(id) !== bytes).length).toBe(0);
      expect.soft(receipt.verified).toBe(false);
    });
    it(`r3place RED (4) [${kind}]: the newest delete is import-marked (an administrator's import of a log into a store that holds one): it never places: counted, verified:false`, async () => {
      const { handle } = await open(kind);
      const ana = await handle().put({ ...base, content: ANA } as never);
      const put = (await handle().listOperations({ limit: 100 } as never)).find(
        (op) => op.memoryId === ana.id,
      )!;
      await handle().put({ ...base, content: "Cy unrelated" } as never);
      expect(await handle().delete(ana.id)).toBe(true);
      const pre0 = await held(handle, ANA);
      await handle().importPortableState({
        records: [],
        blocks: [],
        links: [],
        operations: [
          {
            id: "memop_h2_r3p_imported_delete",
            kind: "record.delete",
            createdAt: new Date().toISOString(),
            memoryId: ana.id,
            before: (put as { after?: unknown }).after,
          },
        ],
      } as never);
      const pre = await held(handle, ANA);
      expect(pre.size, "fixture: the imported delete holds Ana's text").toBeGreaterThan(pre0.size);
      const receipt = await verifiablyDeleteMemory(handle(), ana.id, FAST);
      const post = await held(handle, ANA);
      expect
        .soft(
          [...pre].filter(([id, bytes]) => post.get(id) !== bytes).length,
          "an entry was written though the newest delete is import-marked",
        )
        .toBe(0);
      expect.soft(receipt.verified).toBe(false);
    });
  }
});
