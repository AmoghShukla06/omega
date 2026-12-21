/**
 * Lens round 2 (security), L1A-1, L1A-2 and L1C-2: the operation-log redaction of an erased record (and of a soft-deleted one) is
 * durable across a failed or killed erase, tombstone or repair step.
 *
 * - L1A-1: an erase that fails or is killed AFTER its erased-list publish leaves no text or tag of the erased record in the
 *   operation log, an export or the raw store bytes once a fresh store object has opened the store (its locked open scrubs it).
 * - L1A-2: a tombstone whose second step fails or is killed leaves no text of the parked record in the operation log, an export or the
 *   raw bytes: the soft-delete redaction is part of the park's own publish, or the next locked open makes it.
 * - L1C-2: in the erased + live + parked repair, a redaction that fails after the repair's first step is made again by the next open.
 * Synthetic fixtures (Ana, Bo, Cy); canaries ERASURE_CANARY_<n>.
 */
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

const inject = vi.hoisted(() => ({ documentRename: 0, documentPasses: 0 }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    // The record document's publish (temp + rename) fails with EIO `documentRename` times, after `documentPasses` publishes that land.
    rename: async (from: Parameters<typeof actual.rename>[0], to: Parameters<typeof actual.rename>[1]) => {
      if (inject.documentRename > 0 && String(to).endsWith("memory.json")) {
        if (inject.documentPasses > 0) { inject.documentPasses -= 1; return actual.rename(from, to); }
        inject.documentRename -= 1;
        throw Object.assign(new Error("injected EIO on the document rename"), { code: "EIO" });
      }
      return actual.rename(from, to);
    }
  };
});

const { FileMemoryStore } = await import("./stores/memory.js");
const { verifiablyDeleteMemory } = await import("./memory-deletion.js");
type Store = InstanceType<typeof FileMemoryStore>;

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });
afterEach(() => { inject.documentRename = 0; inject.documentPasses = 0; });

const ANA = "Ana waters the ferns ERASURE_CANARY_11";
const BO = "Bo keeps the spare key ERASURE_CANARY_12";
const CY = "Cy hides the boathouse key ERASURE_CANARY_13";
const base = { scope: "workspace" as const, workspaceId: "w", kind: "semantic" as const, importance: 0.5, metadata: { omegaRetentionClass: "operational" } };
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };

async function fresh() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-redaction-durable-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  return { dir, file, sidecar: `${file}.tombstones.json`, open: () => new FileMemoryStore(file, { embedder: null, encryption: false }) };
}

/** Ana, Bo and Cy live, with a snapshot entry that carries them whole (a `snapshot.*` entry holds every record). */
async function seeded() {
  const at = await fresh();
  const store = at.open();
  const ana = await store.put({ ...base, content: ANA, tags: ["Ana", "tag-ERASURE_CANARY_21"] });
  const bo = await store.put({ ...base, content: BO, tags: ["Bo", "tag-ERASURE_CANARY_22"] });
  const cy = await store.put({ ...base, content: CY, tags: ["Cy"] });
  await store.snapshot({ label: "before" });
  return { ...at, store, ana, bo, cy };
}

/** Where a canary of `needle` still is, read from a fresh view: the operation log, an export and every raw file in the store directory. */
async function leaks(at: { dir: string; open: () => Store }, needles: readonly string[], parked = false): Promise<string[]> {
  const view = at.open();
  const held: string[] = [];
  const where: [string, string][] = [
    ["listOperations", JSON.stringify(await view.listOperations())],
    ["exportSnapshot", JSON.stringify(await view.exportSnapshot())]
  ];
  for (const name of await readdir(at.dir)) if (!(parked && name.includes(".tombstones.json"))) where.push([`file:${name.replace(/[0-9a-f]{16}$/, "<temp>")}`, await readFile(path.join(at.dir, name), "utf8")]);
  for (const [label, text] of where) for (const needle of needles) if (text.includes(needle)) held.push(`${label}:${needle}`);
  return held;
}

const ANA_NEEDLES = ["ERASURE_CANARY_11", "ERASURE_CANARY_21"];
const BO_NEEDLES = ["ERASURE_CANARY_12", "ERASURE_CANARY_22"];

describe("L1A-1: an erase that fails or is killed after its erased-list publish", () => {
  it("L1A-1-redaction-fails: the redaction flush fails (EACCES-style EIO); a fresh store's locked open leaves no canary or tag of the erased record", async () => {
    const at = await seeded();
    inject.documentPasses = 1; // the store delete's publish (the erased list, the record gone) lands; the operation-log redaction's publish fails
    inject.documentRename = 1;
    await verifiablyDeleteMemory(at.store, at.ana.id, FAST).catch(() => undefined);
    inject.documentRename = 0; inject.documentPasses = 0;
    expect(await at.open().erasedIds()).toContain(at.ana.id); // the erased id is durable
    const reopened = at.open();
    await reopened.listTombstones(); // a locked open
    expect(await leaks(at, ANA_NEEDLES)).toEqual([]);
  });

  it("L1A-1-erase-only: a delete that lists the id and is never followed by the redaction (the caller died) is scrubbed by the next locked open", async () => {
    const at = await seeded();
    await at.store.delete(at.ana.id, { redactContent: true } as never); // what verifiablyDeleteMemory runs first; the caller dies before its redaction
    const reopened = at.open();
    await reopened.purgeTombstones({ now: () => "2000-01-01T00:00:00.000Z" }); // another locked open
    expect(await leaks(at, ANA_NEEDLES)).toEqual([]);
  });
});

describe("L1A-1: the erase retry", () => {
  it("L1A-1-retry: a second erase of an id the first one listed (and did not redact) redacts the operation log, or leaves nothing to redact", async () => {
    const at = await seeded();
    await at.store.delete(at.ana.id, { redactContent: true } as never); // listed; the caller died before its redaction
    expect(await at.store.delete(at.ana.id, { redactContent: true } as never)).toBe(false); // nothing left to erase: the answer stands
    expect(await leaks(at, ANA_NEEDLES)).toEqual([]);
  });
});

describe("L1A-2: a tombstone whose second step fails", () => {
  it("L1A-2-second-flush-fails: the park publishes and the redaction flush fails; a fresh view holds no canary of the parked record", async () => {
    const at = await seeded();
    inject.documentPasses = 1; // the park's publish lands; the soft-delete redaction's own publish fails
    inject.documentRename = 1;
    await at.store.tombstone(at.cy.id, { reason: "decay-eviction" }).catch(() => undefined);
    inject.documentRename = 0; inject.documentPasses = 0;
    expect((await at.open().listTombstones()).map((entry) => entry.id)).toContain(at.cy.id); // parked
    expect(await leaks(at, ["ERASURE_CANARY_13"], true)).toEqual([]); // with no locked open in between: the park's publish carried the redaction
  });
});

describe("L1C-2: the erased + live + parked repair", () => {
  it("L1C-2-redaction-fails: the redaction after the repair's first step fails; the next open redacts the erased id", async () => {
    const at = await seeded();
    await at.store.tombstone(at.bo.id, { reason: "decay-eviction" });
    // Craft the state a defect leaves: Bo live again AND erased AND parked, with his text in the operation log.
    const document = JSON.parse(await readFile(at.file, "utf8")) as { records: unknown[]; operations: unknown[]; erased?: { id: string; at: string }[] };
    document.records.push(at.bo);
    document.operations.push({ id: "op-crafted-bo", kind: "record.put", createdAt: "2030-01-01T00:00:00.000Z", memoryId: at.bo.id, after: at.bo });
    document.erased = [...(document.erased ?? []), { id: at.bo.id, at: "2030-01-01T00:00:00.000Z" }];
    await writeFile(at.file, `${JSON.stringify(document, null, 2)}\n`);
    inject.documentPasses = 1; // the repair's first step (the entry, the live copy gone) lands; the redaction's publish fails
    inject.documentRename = 1;
    await at.open().listTombstones().catch(() => undefined);
    inject.documentRename = 0; inject.documentPasses = 0;
    const reopened = at.open();
    await reopened.listTombstones();
    expect(await reopened.get(at.bo.id)).toBeUndefined();
    expect(await leaks(at, BO_NEEDLES)).toEqual([]);
  });
});

/** Bundle the current source of the store for a child process, so the child does not run a stale `dist`. */
function freshStoresUrl(dir: string, entry: "stores/memory.ts" | "memory-deletion.ts"): string {
  const outfile = path.join(dir, entry.replace(/[/.]/g, "-") + ".mjs");
  const viteRequire = createRequire(createRequire(import.meta.url).resolve("vite"));
  const { buildSync } = viteRequire("esbuild") as typeof import("esbuild");
  buildSync({ entryPoints: [path.join(process.cwd(), "src", entry)], outfile, bundle: true, platform: "node", format: "esm", logLevel: "silent", packages: "external" });
  return pathToFileURL(outfile).href;
}

/** Run `body` in a child process that SIGKILLs itself on the `nth` rename onto the document (counted from 1, after the setup). */
async function runKilled(at: { file: string; dir: string }, nth: number, body: string): Promise<{ signal: NodeJS.Signals | null; out: string; err: string }> {
  const bundleDir = await mkdtemp(path.join(tmpdir(), "omega-redaction-durable-bundle-"));
  dirs.push(bundleDir);
  const storesUrl = freshStoresUrl(bundleDir, "stores/memory.ts");
  const deletionUrl = freshStoresUrl(bundleDir, "memory-deletion.ts");
  const script = `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const { FileMemoryStore } = await import(${JSON.stringify(storesUrl)});
    const { verifiablyDeleteMemory } = await import(${JSON.stringify(deletionUrl)});
    const [file] = process.argv.slice(1);
    const store = new FileMemoryStore(file, { embedder: null, encryption: false });
    let seen = 0;
    const rename = fs.promises.rename;
    const arm = () => {
      fs.promises.rename = async (from, to) => { if (String(to).endsWith("memory.json") && ++seen === ${nth}) process.kill(process.pid, "SIGKILL"); return rename(from, to); };
      syncBuiltinESMExports();
    };
    ${body}
    console.log("not killed");
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script, at.file], { stdio: ["ignore", "pipe", "pipe"] });
  let out = "", err = "";
  child.stdout.on("data", (chunk) => { out += String(chunk); });
  child.stderr.on("data", (chunk) => { err += String(chunk); });
  const signal = await new Promise<NodeJS.Signals | null>((resolve) => child.on("exit", (_code, killed) => resolve(killed)));
  return { signal, out, err };
}

describe("a real SIGKILL", () => {
  it("L1A-1-kill: a child killed between the erase's publish and its redaction leaves no canary after a fresh store's locked open", { timeout: 120_000 }, async () => {
    const at = await seeded();
    const ran = await runKilled(at, 2, `
      arm();
      await verifiablyDeleteMemory(store, ${JSON.stringify(at.ana.id)}, { verifyAttempts: 1, verifyRetryDelayMs: 0 });
    `);
    expect(ran.signal === "SIGKILL" || ran.out.includes("not killed"), ran.err).toBe(true);
    const reopened = at.open();
    expect(await reopened.erasedIds()).toContain(at.ana.id);
    await reopened.listTombstones();
    expect(await leaks(at, ANA_NEEDLES)).toEqual([]);
  });

  it("L1A-2-kill: a child killed between the park's publish and the soft-delete redaction leaves no canary of the parked record", { timeout: 120_000 }, async () => {
    const at = await seeded();
    const ran = await runKilled(at, 2, `
      arm();
      await store.tombstone(${JSON.stringify(at.cy.id)}, { reason: "decay-eviction" });
    `);
    expect(ran.signal === "SIGKILL" || ran.out.includes("not killed"), ran.err).toBe(true);
    const reopened = at.open();
    expect((await reopened.listTombstones()).map((entry) => entry.id)).toContain(at.cy.id);
    expect(await leaks(at, ["ERASURE_CANARY_13"], true)).toEqual([]);
  });
});

describe("review round: the scan cache and the ids a step lists", () => {
  it("RV-cache: tombstone, restore, a snapshot and a second tombstone on one long-lived store object leave no canary of the parked record", async () => {
    const at = await seeded();
    const store = at.store;
    await store.delete(at.ana.id, { redactContent: true } as never); // a non-empty erased list
    await store.redactMemoryOperations(at.ana.id);
    await store.tombstone(at.cy.id, { reason: "decay-eviction" }); // the scan covers the erased id and the parked id
    await store.restore(at.cy.id); // a step whose scan looks only for the erased id; Cy's put entry is written
    await store.snapshot({ label: "after-restore" }); // a snapshot entry that carries Cy whole
    await store.tombstone(at.cy.id, { reason: "decay-eviction" }); // the same object parks Cy again
    expect(await leaks(at, ["ERASURE_CANARY_13"], true)).toEqual([]);
  });

  it("RV-listed: recordErasedIds of an id whose log text a plain delete left redacts it in the same publish", async () => {
    const at = await seeded();
    await at.store.delete(at.bo.id); // a plain delete keeps the text in the log
    expect(await leaks(at, BO_NEEDLES)).not.toEqual([]);
    await at.store.recordErasedIds([at.bo.id]);
    expect(await leaks(at, BO_NEEDLES)).not.toEqual([]); // v3.8 (V3, fi-security record 0537f419): an id listed with no place attributes none of its entries, so they stay and the verify counts them
  });
});
