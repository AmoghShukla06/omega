/**
 * A memory store that keeps a file outside a record store's root stays in the directory it was opened in. When another directory is at its path, reads
 * and writes are refused until the store is opened again, and the files there stay as they are.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { KuzuLocalMemoryStore } from "./backends/memory-kuzu-local.js";
import { FileSystemMediaVault } from "./multimodal/vault.js";
import {
  fakeKuzu,
  faissRecord,
  media,
  mediaTenant,
  PINNED_STORES,
  treeOf,
} from "./pinned-stores.test-support.js";

const REFUSED = expect.objectContaining({ code: "MEM_STORE_FILE_REFUSED" }) as never;
let top = "";
let ana = "";
let bo = "";
beforeEach(() => {
  top = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-pinned-store-")));
  ana = path.join(top, "ana");
  bo = path.join(top, "bo");
  mkdirSync(ana);
  mkdirSync(bo);
});
afterEach(() => rmSync(top, { recursive: true, force: true }));
const exchange = (a = ana, b = bo): void => {
  renameSync(a, path.join(top, "aside"));
  renameSync(b, a);
  renameSync(path.join(top, "aside"), b);
};

describe.each(PINNED_STORES)("$name", (store) => {
  it("another store at the path is neither read nor written, and the store works again in its own directory", async () => {
    const own = await store.open(ana);
    await own.write("ana-1");
    await (await store.open(bo)).write("bo-1");
    const bos = treeOf(bo);
    exchange();
    await expect(own.write("ana-2")).rejects.toEqual(REFUSED);
    await expect(own.read()).rejects.toEqual(REFUSED);
    expect(treeOf(ana)).toEqual(bos);
    expect(await (await store.open(ana)).read()).toContain("bo-1"); // opened now: the directory that is there now
    exchange();
    await own.write("ana-3");
    expect(await own.read()).toMatch(/ana-1[^]*ana-3|ana-3[^]*ana-1/);
    expect(await own.read()).not.toMatch(/bo-1|ana-2/);
  });

  it("a directory made again after the store's own was removed is refused, also by a store that was only opened", async () => {
    for (const used of [true, false]) {
      const own = await store.open(ana);
      if (used) await own.write("ana-1");
      rmSync(ana, { recursive: true });
      mkdirSync(ana);
      await expect(own.write("ana-2"), `used: ${used}`).rejects.toEqual(REFUSED);
      expect(treeOf(ana)).toEqual({});
    }
  });

  it("a missing directory is created by the first write, and a linked one is followed once", async () => {
    const deep = path.join(top, "new", "deeper");
    const own = await store.open(deep);
    await own.write("ana-1");
    expect(await own.read()).toContain("ana-1");
    symlinkSync(ana, path.join(top, "link"));
    const linked = await store.open(path.join(top, "link"));
    await linked.write("ana-2");
    rmSync(path.join(top, "link"));
    symlinkSync(bo, path.join(top, "link"));
    await linked.write("ana-3");
    expect(await linked.read()).toContain("ana-2");
    expect(treeOf(bo)).toEqual({});
  });
});

it.skipIf(process.platform !== "linux")(
  "opening many stores keeps a bounded number of directories open",
  async () => {
    const open = (): number =>
      readdirSync("/proc/self/fd").filter((fd) => {
        try {
          return readlinkSync(`/proc/self/fd/${fd}`).startsWith(top);
        } catch {
          return false;
        }
      }).length;
    const stores = [];
    for (let n = 0; n < 30; n += 1)
      for (const [index, store] of PINNED_STORES.entries())
        stores.push(await store.open(path.join(top, `many-${n}-${index}`)));
    for (const [index, store] of stores.entries()) await store.write(`text-${index}`);
    expect(stores).toHaveLength(150);
    expect(open()).toBeLessThanOrEqual(64);
    expect(await stores[0]!.read()).toContain("text-0");
  },
);

describe("media vault partitions", () => {
  const [acme, bolt] = [mediaTenant("acme"), mediaTenant("bolt")];
  /** The one partition of `org`. */
  const partition = (org: string): string => {
    const above = path.join(ana, org, "_no_ws");
    return path.join(above, readdirSync(above)[0]!);
  };

  it("another tenant's partition at a tenant's path is not served, listed, changed or erased", async () => {
    const vault = new FileSystemMediaVault(ana);
    const own = await vault.put({ tenant: acme, bytes: media("same"), recordIds: ["r1"] });
    const theirs = await vault.put({ tenant: bolt, bytes: media("same"), recordIds: ["r1"] });
    exchange(partition("acme"), partition("bolt"));
    const before = treeOf(ana);
    const forbidden = expect.objectContaining({ code: "MM_TENANT_FORBIDDEN" }) as never;
    await expect(vault.get(own.artifactRef, acme)).rejects.toEqual(forbidden);
    await expect(vault.head(own.artifactRef, acme)).rejects.toEqual(forbidden);
    await expect(vault.attachRecords(own.artifactRef, acme, ["r2"])).rejects.toEqual(forbidden);
    await expect(vault.detachRecords(own.artifactRef, acme, ["r1"])).rejects.toEqual(forbidden);
    await expect(vault.eraseArtifact(own.artifactRef, acme)).rejects.toEqual(forbidden);
    await expect(vault.put({ tenant: acme, bytes: media("same") })).rejects.toEqual(forbidden);
    expect(await vault.list(acme)).toEqual([]);
    expect((await vault.eraseForRecords(["r1"], acme)).erasedArtifactRefs).toEqual([]);
    expect(treeOf(ana)).toEqual(before);
    exchange(partition("acme"), partition("bolt"));
    expect((await vault.eraseForRecords(["r1"], acme)).erasedArtifactRefs).toEqual([
      own.artifactRef,
    ]);
    expect((await vault.get(theirs.artifactRef, bolt)).bytes).toEqual(media("same"));
  });

  it("a partition kept behind a link stays usable, and an artifact with unreadable metadata can be erased", async () => {
    const vault = new FileSystemMediaVault(ana);
    const own = await vault.put({ tenant: acme, bytes: media("one") });
    const at = partition("acme");
    renameSync(at, path.join(bo, "elsewhere"));
    symlinkSync(path.join(bo, "elsewhere"), at);
    await vault.attachRecords(own.artifactRef, acme, ["r1"]);
    expect((await vault.get(own.artifactRef, acme)).meta.recordIds).toEqual(["r1"]);
    const { writeFileSync } = await import("node:fs");
    writeFileSync(path.join(at, `${own.sha256}.meta.json`), "{ damaged");
    expect(await vault.eraseArtifact(own.artifactRef, acme)).toBe(true);
    expect(treeOf(path.join(bo, "elsewhere"))).toEqual({});
  });
});

describe("embedded graph database", () => {
  const open = (directory: string, kuzu: never): Promise<KuzuLocalMemoryStore> =>
    KuzuLocalMemoryStore.open(
      directory === ":memory:" ? directory : path.join(directory, "graph.db"),
      { loadModule: kuzu, embedder: null },
    );
  const contents = async (store: KuzuLocalMemoryStore): Promise<string[]> =>
    (await store.list()).map((record) => record.content).sort();

  for (const step of ["tables listed", "copy closed"] as const)
    it(`a delete whose rebuild meets another directory (${step}) leaves that one alone and reports the bytes it could not remove`, async () => {
      const theirs = await open(bo, fakeKuzu().loadModule);
      await theirs.put(faissRecord("bo-1"));
      const bos = treeOf(bo);
      let armed = false;
      const kuzu = fakeKuzu((at) => {
        if (armed && at === step) {
          armed = false;
          exchange();
        }
      });
      const own = await open(ana, kuzu.loadModule);
      const first = await own.put(faissRecord("ana-1"));
      await own.put(faissRecord("ana-2"));
      armed = true;
      await expect(own.delete(first.id)).rejects.toEqual(REFUSED);
      expect(treeOf(ana)).toEqual(bos);
      expect(own.physicalErasureResidual()).toBe(true);
      expect(await contents(own)).toEqual(["ana-2"]); // the old database was not given up
      exchange();
      const again = await own.put(faissRecord("ana-3"));
      await own.delete(again.id);
      expect(await contents(own)).toEqual(["ana-2"]);
      expect(Object.keys(treeOf(ana))).toEqual(["graph.db"]);
    });

  it("a delete from an in-memory database keeps the other records, writes no file and reports the bytes it could not remove", async () => {
    const own = await open(":memory:", fakeKuzu().loadModule);
    const first = await own.put(faissRecord("ana-1"));
    await own.put(faissRecord("ana-2"));
    await own.delete(first.id);
    expect(await contents(own)).toEqual(["ana-2"]);
    expect(own.physicalErasureResidual()).toBe(true);
    expect(existsSync(":memory:")).toBe(false);
  });
});
