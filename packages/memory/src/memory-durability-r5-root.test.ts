/**
 * R5 durability line, ruling R1 (fi-security ADDENDUM-1): the operator-configured store ROOT (the directory that holds the document
 * path a FileMemoryStore is constructed with) may be a symlink. It is resolved ONCE when the store object is constructed ("at open");
 * every later write lies inside that resolved root, even when the link is retargeted afterwards.
 * Layout: <top>/real-a, <top>/real-b, <top>/root-link -> real-a, <top>/outside/victim.txt.
 * Synthetic fixtures (Ana, Bo); canaries ERASURE_CANARY_<n>; no network.
 */
import { lstatSync, readFileSync, readdirSync, readlinkSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { FileMemoryStore } from "./stores/memory.js";

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });

const ANA = "Ana waters the ferns ERASURE_CANARY_51";
const BO = "Bo keeps the spare key ERASURE_CANARY_52";
const VICTIM_TEXT = "VICTIM_FILE_ERASURE_CANARY_53: this file lives outside the store and must stay as it is\n";
const base = { scope: "workspace" as const, workspaceId: "w", kind: "semantic" as const, tags: [] as string[], importance: 0.5, metadata: { omegaRetentionClass: "operational" } };
const CLEAR = { embedder: null, selector: null, encryption: false } as const;
const SEALED = { embedder: null, selector: null } as const;

/** <top>/real-a, <top>/real-b, <top>/root-link -> real-a, <top>/outside/victim.txt. */
async function world() {
  const top = await realpath(await mkdtemp(path.join(tmpdir(), "omega-r5-root-")));
  dirs.push(top);
  const realA = path.join(top, "real-a");
  const realB = path.join(top, "real-b");
  const outside = path.join(top, "outside");
  const link = path.join(top, "root-link");
  for (const dir of [realA, realB, outside]) await mkdir(dir);
  const victim = path.join(outside, "victim.txt");
  await writeFile(victim, VICTIM_TEXT, { mode: 0o600 });
  await symlink(realA, link);
  const viaLink = path.join(link, "memory.json");
  const names = { document: "memory.json", sidecar: "memory.json.tombstones.json", lock: "memory.json.lock", key: "memory.json.key", reads: "memory.json.reads.jsonl" };
  return {
    top, realA, realB, outside, link, victim, viaLink, names,
    /** Point the operator-configured root somewhere else: the link is removed and made again. */
    async retarget(to: string): Promise<void> { await unlink(link); await symlink(to, link); }
  };
}
type World = Awaited<ReturnType<typeof world>>;

/** Every entry under `dir` (lstat, nothing followed), as paths relative to `top`, with its type. */
function entriesUnder(top: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (current: string): void => {
    for (const name of readdirSync(current).sort()) {
      const full = path.join(current, name);
      const info = lstatSync(full);
      const rel = path.relative(top, full);
      if (info.isSymbolicLink()) out[rel] = "link";
      else if (info.isDirectory()) { out[rel] = "dir"; walk(full); }
      else out[rel] = "file";
    }
  };
  walk(top);
  return out;
}
/** What the test itself laid down before any store ran. */
const SCAFFOLD = new Set(["real-a", "real-b", "outside", "outside/victim.txt", "root-link"]);
/** Every entry a store created under `top` (nothing followed) that does not lie under real-a: empty when the writes stayed inside the resolved root. */
function createdOutsideRealA(at: World): string[] {
  return Object.keys(entriesUnder(at.top)).filter((rel) => !SCAFFOLD.has(rel) && !rel.startsWith("real-a/"));
}
/** The one claim of ruling R1 as an assertion: nothing created outside real-a, real-b stays empty, the victim is untouched. */
function expectEverythingInsideRealA(at: World, expectedNames: readonly string[]): void {
  expect(createdOutsideRealA(at), "entries created under the top dir that do not lie inside real-a (the root resolved at open)").toEqual([]);
  expect(readdirSync(at.realB), "real-b (the retargeted root) must stay empty").toEqual([]);
  expect(readFileSync(at.victim, "utf8"), "the victim file outside the store is byte-identical").toBe(VICTIM_TEXT);
  expect(readdirSync(at.realA).sort(), "the files the store wrote, all inside real-a, no lock or temp leftovers").toEqual([...expectedNames].sort());
}
const modeOf = (file: string): string => (lstatSync(file).mode & 0o777).toString(8);
const clearStore = (file: string, extra: object = {}) => new FileMemoryStore(file, { ...CLEAR, ...extra } as never);
const sealedStore = (file: string, extra: object = {}) => new FileMemoryStore(file, { ...SEALED, ...extra } as never);

describe("a symlinked store root is resolved once at open and every write stays inside it", () => {
  it("a put after the root link was retargeted writes the document into the root resolved at open", async () => {
    const at = await world();
    const store = clearStore(at.viaLink, { readLog: false });
    await at.retarget(at.realB);
    await store.put({ ...base, content: ANA, tags: ["Ana"] });
    expectEverythingInsideRealA(at, [at.names.document]);
    expect(await readFile(path.join(at.realA, at.names.document), "utf8"), "the document in real-a holds Ana").toContain("ERASURE_CANARY_51");
  });

  it("a tombstone after the root link was retargeted writes the sidecar into the root resolved at open", async () => {
    const at = await world();
    const store = clearStore(at.viaLink, { readLog: false });
    await at.retarget(at.realB);
    const ana = await store.put({ ...base, content: ANA, tags: ["Ana"] });
    await store.tombstone(ana.id, { reason: "decay-eviction" });
    expectEverythingInsideRealA(at, [at.names.document, at.names.sidecar]);
    expect(await readFile(path.join(at.realA, at.names.sidecar), "utf8"), "the sidecar in real-a parks Ana's id").toContain(ana.id);
  });

  it("a sealed first write after the root link was retargeted writes the keyfile and the document into the root resolved at open", async () => {
    const at = await world();
    const store = sealedStore(at.viaLink, { readLog: false });
    await at.retarget(at.realB);
    await store.put({ ...base, content: ANA, tags: ["Ana"] });
    expectEverythingInsideRealA(at, [at.names.document, at.names.key]);
    expect(await readFile(path.join(at.realA, at.names.document), "utf8"), "the sealed document does not hold the clear text").not.toContain("ERASURE_CANARY_51");
  });

  it("a read-log append after the root link was retargeted writes the reads log into the root resolved at open", async () => {
    const at = await world();
    const store = clearStore(at.viaLink, { readLog: true });
    const ana = await store.put({ ...base, content: ANA, tags: ["Ana"] });
    await at.retarget(at.realB);
    await store.get(ana.id);
    await store.list();
    expectEverythingInsideRealA(at, [at.names.document, at.names.reads]);
    expect(await readFile(path.join(at.realA, at.names.reads), "utf8"), "the reads log in real-a names Ana's id").toContain(ana.id);
  });

  it("a read-log append before the first write, after the retarget, writes the reads log into the root resolved at open", async () => {
    const at = await world();
    const store = clearStore(at.viaLink, { readLog: true });
    await at.retarget(at.realB);
    await store.get("mem_unknown");
    expect(createdOutsideRealA(at), "entries created that do not lie inside real-a").toEqual([]);
    expect(readdirSync(at.realB), "real-b (the retargeted root) must stay empty").toEqual([]);
    expect(readFileSync(at.victim, "utf8"), "the victim file is byte-identical").toBe(VICTIM_TEXT);
  });

  it("a second put after a retarget between two writes also lands in the root resolved at open", async () => {
    const at = await world();
    const store = clearStore(at.viaLink, { readLog: false });
    await store.put({ ...base, content: ANA, tags: ["Ana"] });
    await at.retarget(at.realB);
    await store.put({ ...base, content: BO, tags: ["Bo"] });
    expectEverythingInsideRealA(at, [at.names.document]);
    const held = await readFile(path.join(at.realA, at.names.document), "utf8");
    expect(held, "real-a holds Ana").toContain("ERASURE_CANARY_51");
    expect(held, "real-a also holds Bo, the write made after the retarget").toContain("ERASURE_CANARY_52");
  });

  it("a sealed second put and a tombstone after a retarget between writes stay in the root resolved at open", async () => {
    const at = await world();
    const store = sealedStore(at.viaLink); // (fi-security ruling 12-01: "on an encrypted store the read log is OFF by default; an explicit opt-in on an encrypted store is REFUSED"): this sealed store keeps no read log; the clear cells place the read log
    const ana = await store.put({ ...base, content: ANA, tags: ["Ana"] });
    await at.retarget(at.realB);
    await store.put({ ...base, content: BO, tags: ["Bo"] });
    await store.tombstone(ana.id, { reason: "decay-eviction" });
    await store.get(ana.id);
    expect(createdOutsideRealA(at), "entries created that do not lie inside real-a").toEqual([]);
    expect(readdirSync(at.realB), "real-b (the retargeted root) must stay empty").toEqual([]);
    expect(readFileSync(at.victim, "utf8"), "the victim file is byte-identical").toBe(VICTIM_TEXT);
    expect(readdirSync(at.realA).filter((name) => name.endsWith(".lock") || name.includes(".tmp")), "no lock or temp leftovers in real-a").toEqual([]);
    expect(readdirSync(at.realA), "the sidecar and the keyfile are in real-a").toEqual(expect.arrayContaining([at.names.document, at.names.sidecar, at.names.key]));
  });

  it("a store opened after the retarget resolves the new target, not the old one (the link is read at open, per store object)", async () => {
    const at = await world();
    const first = clearStore(at.viaLink, { readLog: false });
    await at.retarget(at.realB);
    const second = clearStore(at.viaLink, { readLog: false });
    await first.put({ ...base, content: ANA, tags: ["Ana"] });
    await second.put({ ...base, content: BO, tags: ["Bo"] });
    expect(readdirSync(at.realA), "real-a holds the document the first store (opened through the link to real-a) wrote").toEqual([at.names.document]);
    expect(readdirSync(at.realB), "real-b holds the document the second store (opened after the retarget) wrote").toEqual([at.names.document]);
    expect(readFileSync(path.join(at.realA, at.names.document), "utf8"), "real-a does not hold the second store's write").not.toContain("ERASURE_CANARY_52");
    expect(readFileSync(path.join(at.realB, at.names.document), "utf8"), "real-b does not hold the first store's write").not.toContain("ERASURE_CANARY_51");
    expect(readFileSync(at.victim, "utf8"), "the victim file is byte-identical").toBe(VICTIM_TEXT);
  });
});

describe("control: a symlinked store root without a retarget works", () => {
  it("control: a clear store writes document, sidecar and read log in the real dir, keeps the link a link, mode 0600, no temp left", async () => {
    const at = await world();
    const store = clearStore(at.viaLink, { readLog: true });
    const ana = await store.put({ ...base, content: ANA, tags: ["Ana"] });
    await store.get(ana.id);
    await store.tombstone(ana.id, { reason: "decay-eviction" });
    expect(lstatSync(at.link).isSymbolicLink(), "root-link is still a symlink").toBe(true);
    expect(readlinkSync(at.link), "root-link still points at real-a").toBe(at.realA);
    expectEverythingInsideRealA(at, [at.names.document, at.names.sidecar, at.names.reads]);
    for (const name of [at.names.document, at.names.sidecar, at.names.reads]) expect(modeOf(path.join(at.realA, name)), `${name} mode`).toBe("600");
  });

  it("control: a sealed store writes the keyfile and the document in the real dir, keeps the link a link, mode 0600, no temp left", async () => {
    const at = await world();
    const store = sealedStore(at.viaLink); // (fi-security ruling 12-01: "on an encrypted store the read log is OFF by default; an explicit opt-in on an encrypted store is REFUSED"): this sealed store keeps no read log; the clear cells place the read log
    const ana = await store.put({ ...base, content: ANA, tags: ["Ana"] });
    await store.get(ana.id);
    expect(lstatSync(at.link).isSymbolicLink(), "root-link is still a symlink").toBe(true);
    expect(readlinkSync(at.link), "root-link still points at real-a").toBe(at.realA);
    expectEverythingInsideRealA(at, [at.names.document, at.names.key]);
    for (const name of [at.names.document, at.names.key]) expect(modeOf(path.join(at.realA, name)), `${name} mode`).toBe("600");
    expect(readFileSync(path.join(at.realA, at.names.document), "utf8"), "the sealed document holds no clear text").not.toContain("ERASURE_CANARY_51");
  });

  it("control: a store whose root has a symlink in a PARENT path component writes into the real store dir below the link", async () => {
    const at = await world();
    const holder = path.join(at.top, "holder");
    await mkdir(path.join(holder, "store"), { recursive: true });
    await symlink(holder, path.join(at.top, "parent-link"));
    const file = path.join(at.top, "parent-link", "store", "memory.json");
    const store = sealedStore(file); // (fi-security ruling 12-01: "on an encrypted store the read log is OFF by default; an explicit opt-in on an encrypted store is REFUSED"): this sealed store keeps no read log; the clear cells place the read log
    const ana = await store.put({ ...base, content: ANA, tags: ["Ana"] });
    await store.get(ana.id);
    await store.tombstone(ana.id, { reason: "decay-eviction" });
    expect(lstatSync(path.join(at.top, "parent-link")).isSymbolicLink(), "parent-link is still a symlink").toBe(true);
    expect(lstatSync(path.join(holder, "store")).isDirectory(), "the store dir is still a real directory").toBe(true);
    expect(readdirSync(path.join(holder, "store")).sort(), "the store wrote its files in the real dir").toEqual(["memory.json", "memory.json.key", "memory.json.tombstones.json"]); // no clear read log beside a sealed store
    for (const name of readdirSync(path.join(holder, "store"))) expect(modeOf(path.join(holder, "store", name)), `${name} mode`).toBe("600");
    expect(readdirSync(at.realA).concat(readdirSync(at.realB)), "real-a and real-b stay empty").toEqual([]);
    expect(readFileSync(at.victim, "utf8"), "the victim file is byte-identical").toBe(VICTIM_TEXT);
  });
});
