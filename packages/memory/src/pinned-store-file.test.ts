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
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { KuzuLocalMemoryStore } from "./backends/memory-kuzu-local.js";
import { InMemoryMemoryStore } from "./stores/memory.js";
import { FileSystemMediaVault, verifiablyEraseMultimodalMemory } from "./multimodal/vault.js";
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

/** How many directories below `top` this process holds open. */
const held = (): number =>
  readdirSync("/proc/self/fd").filter((fd) => {
    try {
      return readlinkSync(`/proc/self/fd/${fd}`).startsWith(top);
    } catch {
      return false;
    }
  }).length;
it.skipIf(process.platform !== "linux")(
  "opening many stores keeps a bounded number of directories open",
  async () => {
    const stores = [];
    for (let n = 0; n < 30; n += 1)
      for (const [index, store] of PINNED_STORES.entries())
        stores.push(await store.open(path.join(top, `many-${n}-${index}`)));
    for (const [index, store] of stores.entries()) await store.write(`text-${index}`);
    expect(stores).toHaveLength(150);
    expect(held()).toBeLessThanOrEqual(64);
    expect(await stores[0]!.read()).toContain("text-0");
  },
);

it.skipIf(process.platform !== "linux")(
  "many saves at once that all fail keep a bounded number of directories open",
  async () => {
    const files = { "consolidation receipts": "receipts.json", "FAISS sidecar": "faiss.json" };
    for (const [name, file] of Object.entries(files)) {
      const store = PINNED_STORES.find((each) => each.name === name)!;
      const directories = Array.from({ length: 100 }, (_, n) => path.join(top, `${name}-${n}`));
      for (const directory of directories) {
        mkdirSync(directory);
        symlinkSync("/nowhere/at/all", path.join(directory, `${file}.lock`)); // a link at the lock's name is refused at once
      }
      for (let round = 0; round < 3; round += 1) {
        const saves = directories.map(async (at) => (await store.open(at)).write("text"));
        for (const save of await Promise.allSettled(saves))
          expect(save).toMatchObject({ status: "rejected", reason: REFUSED });
        expect(held(), `${name}, round ${round}`).toBeLessThanOrEqual(64);
      }
    }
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
    writeFileSync(path.join(at, `${own.sha256}.meta.json`), "{ damaged");
    expect(await vault.eraseArtifact(own.artifactRef, acme)).toBe(true);
    expect(treeOf(path.join(bo, "elsewhere"))).toEqual({});
  });
  it("an erase reports the artifacts whose files it left, and is not verified", async () => {
    const vault = new FileSystemMediaVault(ana);
    const names = ["foreign", "no list", "damaged", "not an object", "unnamed", "other", "plain"];
    const refs: Record<string, string> = {};
    const damage: Record<string, (meta: Record<string, unknown>) => string> = {
      foreign: (meta) => JSON.stringify({ ...meta, tenantKey: "another tenant" }),
      "no list": () => "{}",
      damaged: () => "{ damaged",
      "not an object": () => "null",
      unnamed: ({ tenantKey: _, ...meta }) => JSON.stringify(meta),
      other: (meta) =>
        JSON.stringify({ ...meta, tenantKey: "another tenant", recordIds: ["another record"] }),
    };
    const store = new InMemoryMemoryStore();
    const record = await store.put(faissRecord("described by every artifact"));
    for (const name of names) {
      const meta = await vault.put({ tenant: acme, bytes: media(name), recordIds: [record.id] });
      refs[name] = meta.artifactRef;
      const file = path.join(partition("acme"), `${meta.sha256}.meta.json`);
      if (damage[name]) writeFileSync(file, damage[name]({ ...meta }));
    }
    writeFileSync(path.join(partition("acme"), "._notes.meta.json"), "not an artifact");
    const filesOf = (name: string): string[] =>
      Object.keys(treeOf(partition("acme"))).filter((file) =>
        file.startsWith(refs[name]!.split(":").at(-1)!),
      );
    const erase = async (id: string) =>
      verifiablyEraseMultimodalMemory(store, vault, acme, [id], {
        verifyAttempts: 1,
        verifyRetryDelayMs: 0,
      });
    const receipt = await erase(record.id);
    const left = ["foreign", "no list", "damaged", "not an object"];
    expect(receipt.deletionReceipts).toMatchObject([{ verified: true }]);
    expect(receipt.allVerified).toBe(false);
    expect(receipt.vaultErasure.unerasedArtifactRefs).toEqual(left.map((n) => refs[n]).sort());
    expect(receipt.vaultErasure.erasedArtifactRefs).toEqual([refs.plain, refs.unnamed].sort());
    for (const name of left) expect(filesOf(name), name).toHaveLength(2);
    for (const name of ["unnamed", "plain"]) expect(filesOf(name), name).toEqual([]);
    // Each can still be erased by its own reference, unless it names another tenant.
    for (const name of left.slice(1))
      expect(await vault.eraseArtifact(refs[name]!, acme), name).toBe(true);
    await expect(vault.eraseArtifact(refs.foreign!, acme)).rejects.toMatchObject({
      code: "MM_TENANT_FORBIDDEN",
    });
    // One that names another tenant and another record has nothing to do with this one.
    const next = await store.put(faissRecord("described by one artifact"));
    await vault.put({ tenant: acme, bytes: media("next"), recordIds: [next.id] });
    const after = await erase(next.id);
    expect(after.allVerified).toBe(true);
    expect(after.vaultErasure).not.toHaveProperty("unerasedArtifactRefs");
  });
  it("a link in place of a blob is refused as a link, with its plain path, and what it points to stays", async () => {
    const vault = new FileSystemMediaVault(ana);
    const own = await vault.put({ tenant: acme, bytes: media("one"), recordIds: ["r1"] });
    const blob = path.join(partition("acme"), `${own.sha256}.blob`);
    renameSync(blob, path.join(bo, "kept"));
    symlinkSync(path.join(bo, "kept"), blob);
    const linked = expect.objectContaining({ reason: "target_is_symlink" }) as never;
    await expect(vault.eraseArtifact(own.artifactRef, acme)).rejects.toEqual(linked);
    await expect(vault.eraseForRecords(["r1"], acme)).rejects.toEqual(linked);
    expect(Object.keys(treeOf(bo))).toEqual(["kept"]);
    rmSync(blob);
    mkdirSync(blob);
    await expect(vault.eraseArtifact(own.artifactRef, acme)).rejects.toMatchObject({
      code: "EISDIR",
      path: blob,
    });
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
  it("a path that starts with `~` names a file in the home directory, as it does for the engine", async () => {
    const { HOME, USERPROFILE } = process.env;
    try {
      Object.assign(process.env, { HOME: ana, USERPROFILE: ana });
      const options = { loadModule: fakeKuzu().loadModule, embedder: null };
      const own = await KuzuLocalMemoryStore.open("~/graph.db", options);
      const first = await own.put(faissRecord("ana-1"));
      await own.put(faissRecord("ana-2"));
      await own.delete(first.id); // the rebuild replaces the same file
      expect(Object.keys(treeOf(ana))).toEqual(["graph.db"]);
      expect(await contents(await KuzuLocalMemoryStore.open("~/graph.db", options))).toEqual([
        "ana-2",
      ]);
    } finally {
      for (const [name, value] of Object.entries({ HOME, USERPROFILE }))
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
    }
  });
});
