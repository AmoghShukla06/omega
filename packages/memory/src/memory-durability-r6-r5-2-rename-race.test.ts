/**
 * R6 durability line, finding R5-2 (rename race): the read-log scrub checks the name `reads.jsonl` before it renames its scrubbed temp over it.
 * A swap at the name around that rename (the original log moved aside and a symlink, or another store's log, put at the name; the original
 * moved back after the rename) leaves the erased id in the store's read log. Each case drives the swap from a hook on the `rename` of
 * `node:fs/promises` (the rename of the store-file writer), keyed to the store's read-log name and armed for the whole case, and expects: no receipt says verified while the
 * erased id or its queryHash is in a file of either directory, the erasing store's `readAccessLog` does not serve them, and the id stays pending.
 * Synthetic fixtures (Ana, Bo, Cy); canaries ERASURE_CANARY_<n>; no network.
 */
import { readdirSync, readFileSync, renameSync, symlinkSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { FileMemoryStore } from "./stores/memory.js";

const hook = vi.hoisted(() => ({
  /** The rename target that triggers the swap, and the steps run right before and right after the real rename. */
  target: "", before: undefined as (() => void) | undefined, after: undefined as (() => void) | undefined
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const { storePathOf } = await import("./held-directory.test-support.js");
  return {
    ...actual,
    rename: (async (from: Parameters<typeof actual.rename>[0], to: Parameters<typeof actual.rename>[1]) => {
      const armed = hook.target !== "" && storePathOf(to) === hook.target;
      if (armed) hook.before?.();
      try { await actual.rename(from, to); } finally { if (armed) hook.after?.(); }
    }) as typeof actual.rename
  };
});

const dirs: string[] = [];
afterEach(() => { hook.target = ""; hook.before = undefined; hook.after = undefined; });
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });

const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const base = { scope: "workspace" as const, workspaceId: "w", kind: "semantic" as const, tags: [] as string[], importance: 0.5, metadata: { omegaRetentionClass: "operational" } };
const CLEAR = { embedder: null, selector: null, encryption: false } as const;

type Entry = { readonly ids: readonly string[]; readonly queryHash?: string };
type Store = FileMemoryStore & { readAccessLog(options?: Record<string, unknown>): Promise<Entry[]> };
const open = (file: string) => new FileMemoryStore(file, CLEAR as never) as Store;
const pendingOf = (store: Store): ReadonlySet<string> => (store as unknown as { readLog: { pendingErase: ReadonlySet<string> } }).readLog.pendingErase;

/** A store in `dir` holding two records whose read log names the first (a get and a search) and the second; returns the first id and its queryHash. */
async function seededStore(dir: string, first: string, second: string) {
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, "memory.json"), reads = `${file}.reads.jsonl`;
  const store = open(file);
  const one = await store.put({ ...base, content: first });
  const two = await store.put({ ...base, content: second });
  await store.get(one.id);
  await store.search({ text: first.split(" ").slice(0, 3).join(" "), scopes: ["workspace"], workspaceId: "w", limit: 5 } as never);
  await store.get(two.id);
  const held = readFileSync(reads, "utf8").split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as Entry);
  const hash = held.find((entry) => entry.queryHash !== undefined && entry.ids.includes(one.id))?.queryHash;
  expect(hash, "the seeded search entry names the first record with a queryHash").toBeTypeOf("string");
  return { dir, file, reads, store, id: one.id, hash: hash! };
}

async function topDir(): Promise<string> {
  const top = await realpath(await mkdtemp(path.join(tmpdir(), "omega-r6-r5-2-race-")));
  dirs.push(top);
  return top;
}

/** The names of the read-log files in `dirs` (the logs and the names they were moved aside to) whose bytes hold `id` or `hash`. */
function holding(where: readonly string[], id: string, hash: string): string[] {
  const found: string[] = [];
  for (const dir of where) for (const name of readdirSync(dir)) {
    if (!name.includes("reads")) continue;
    let text = "";
    try { text = readFileSync(path.join(dir, name), "utf8"); } catch { continue; }
    if (text.includes(id) || text.includes(hash)) found.push(name);
  }
  return found;
}

const serves = (entries: readonly Entry[], id: string, hash: string): boolean => entries.some((entry) => entry.ids.includes(id) || entry.queryHash === hash);

describe("R6 R5-2: a swap at the read-log name around the scrub's rename leaves no verified receipt over the erased id", () => {
  it("C4: the original log moved aside and a symlink put at the name before the rename, the original moved back after", async () => {
    const top = await topDir();
    const ana = await seededStore(path.join(top, "store"), "Ana waters the ferns ERASURE_CANARY_81", "Bo keeps the spare key ERASURE_CANARY_82");
    const aside = path.join(ana.dir, "kept-reads.log");
    hook.target = ana.reads;
    hook.before = () => { renameSync(ana.reads, aside); symlinkSync("kept-reads.log", ana.reads); };
    hook.after = () => { renameSync(aside, ana.reads); };
    const receipt = await verifiablyDeleteMemory(ana.store, ana.id, FAST);
    const left = holding([ana.dir], ana.id, ana.hash);
    expect(receipt.deleted, "the record is deleted").toBe(true);
    expect(receipt.verified && left.length > 0, `the receipt says verified while ${left.join(", ")} holds the erased id or queryHash`).toBe(false);
    if (left.length > 0) expect((receipt as { physicalResidualReasons?: unknown }).physicalResidualReasons, "the residual reasons (F-B2 may put hardlinked_store_file first: the old log keeps a name)").toContain("read_log_outside_store");
    expect(pendingOf(ana.store).has(ana.id), "the erased id stays pending").toBe(true);
    expect(serves(await ana.store.readAccessLog({ allTenants: true }), ana.id, ana.hash), "the erasing store's readAccessLog serves the erased id or its queryHash").toBe(false);
  });

  it("C2/C5: another store's log put at the name before the rename and swapped back after", async () => {
    const top = await topDir();
    const ana = await seededStore(path.join(top, "a"), "Ana waters the ferns ERASURE_CANARY_83", "Bo keeps the spare key ERASURE_CANARY_84");
    const cy = await seededStore(path.join(top, "b"), "Cy paints the fence ERASURE_CANARY_85", "Cy feeds the cat ERASURE_CANARY_86");
    const aside = path.join(ana.dir, "kept-reads.log");
    hook.target = ana.reads;
    hook.before = () => { renameSync(ana.reads, aside); renameSync(cy.reads, ana.reads); };
    hook.after = () => { renameSync(ana.reads, cy.reads); renameSync(aside, ana.reads); };
    const receipt = await verifiablyDeleteMemory(ana.store, ana.id, FAST);
    const left = holding([ana.dir, cy.dir], ana.id, ana.hash);
    expect(receipt.deleted, "the record is deleted").toBe(true);
    expect(receipt.verified && left.length > 0, `the receipt says verified while ${left.join(", ")} holds the erased id or queryHash`).toBe(false);
    if (left.length > 0) expect((receipt as { physicalResidualReasons?: unknown }).physicalResidualReasons, "the residual reasons (F-B2 may put hardlinked_store_file first: the old log keeps a name)").toContain("read_log_outside_store");
    expect(pendingOf(ana.store).has(ana.id), "the erased id stays pending").toBe(true);
    expect(serves(await ana.store.readAccessLog({ allTenants: true }), ana.id, ana.hash), "the erasing store's readAccessLog serves the erased id or its queryHash").toBe(false);
  });
});
