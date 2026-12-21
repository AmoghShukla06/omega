/**
 * C5: erasing a PARKED id scrubs the read log too. A tombstone whose park-time read-log scrub failed leaves the id (and its
 * queryHash) in `.reads.jsonl`; that pending scrub lives in the one process that failed. A second store object that erases the
 * parked id must scrub the read log, or the erase must not report a clean `verified: true` receipt.
 * Faults are injected on the read-log sidecar's paths only, through a partial mock of `node:fs/promises`.
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const faults = vi.hoisted(() => ({ rewrite: false }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const side = (file: unknown): boolean => typeof file === "string" && file.includes(".reads.jsonl");
  return {
    ...real,
    writeFile: (async (file: never, ...rest: never[]) => {
      if (faults.rewrite && side(file)) throw Object.assign(new Error("EIO write"), { code: "EIO" });
      return (real.writeFile as (...a: unknown[]) => Promise<void>)(file, ...rest);
    }) as typeof real.writeFile,
    rename: (async (from: never, to: never) => {
      if (faults.rewrite && side(to)) throw Object.assign(new Error("EIO rename"), { code: "EIO" });
      return real.rename(from, to);
    }) as typeof real.rename
  };
});

import { verifiablyDeleteMemory } from "../memory-deletion.js";
import { FileMemoryStore } from "./memory.js";

const dirs: string[] = [];
afterEach(async () => {
  faults.rewrite = false;
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});
const base = { scope: "workspace", kind: "semantic", workspaceId: "w1", tags: [], importance: 0.5, metadata: { omegaRetentionClass: "operational" } } as const;

describe("C5: erasing a parked id scrubs the read log", () => {
  it("a new store's verified erase of a parked id leaves neither the id nor its queryHash in reads.jsonl or readAccessLog", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-readlog-parked-"));
    dirs.push(dir);
    const file = path.join(dir, "memory.json");
    const sidecar = `${file}.reads.jsonl`;
    const a = new FileMemoryStore(file, { embedder: null, selector: null, encryption: false /* (fi-security ruling 12-01): "on an encrypted store the read log is OFF by default"; this cell tests the read-log sidecar, so the store is clear */ });
    const ana = await a.put({ ...base, content: "Ana keeps ERASURE_CANARY_51" });
    const bo = await a.put({ ...base, content: "Bo note ERASURE_CANARY_52" });
    await a.get(ana.id);
    await a.get(bo.id);
    await a.search({ text: "Bo note", scopes: ["workspace"], workspaceId: "w1", limit: 5 });
    const raw = await readFile(sidecar, "utf8");
    const hashes = raw.split("\n").filter((line) => line.includes(bo.id)).flatMap((line) => {
      const hash = (JSON.parse(line) as { queryHash?: unknown }).queryHash;
      return typeof hash === "string" ? [hash] : [];
    });
    expect(hashes.length).toBeGreaterThan(0);

    faults.rewrite = true;
    const failure = await a.tombstone(bo.id, { reason: "decay-eviction" }).then(() => undefined, (error: unknown) => error);
    expect((failure as { code?: string } | undefined)?.code).toBe("MEMORY_READ_LOG_ERASE_FAILED");
    faults.rewrite = false;
    expect(await readFile(sidecar, "utf8")).toContain(bo.id); // the failed scrub left it on disk; A's pending retry stays in A

    const b = new FileMemoryStore(file, { embedder: null, selector: null, encryption: false /* (fi-security ruling 12-01): "on an encrypted store the read log is OFF by default"; this cell tests the read-log sidecar, so the store is clear */ });
    expect((await b.listTombstones()).map((entry) => entry.id)).toEqual([bo.id]); // parked, not live
    expect((await b.list()).map((record) => record.id)).not.toContain(bo.id);
    const receipt = await verifiablyDeleteMemory(b, bo.id).then((value) => value, () => undefined);
    const after = await readFile(sidecar, "utf8");
    const entries = JSON.stringify(await b.readAccessLog());
    const residual = after.includes(bo.id) || entries.includes(bo.id) || hashes.some((hash) => after.includes(hash) || entries.includes(hash));
    if (receipt?.verified === true) expect(residual).toBe(false);
    expect(residual).toBe(false);
    expect(after).toContain(ana.id);
  });

  it("SEC-2: a new store's erase of an id an earlier failed erase listed scrubs reads.jsonl, or reports no verified receipt", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-readlog-listed-"));
    dirs.push(dir);
    const file = path.join(dir, "memory.json");
    const sidecar = `${file}.reads.jsonl`;
    const a = new FileMemoryStore(file, { embedder: null, selector: null, encryption: false /* (fi-security ruling 12-01): "on an encrypted store the read log is OFF by default"; this cell tests the read-log sidecar, so the store is clear */ });
    const ana = await a.put({ ...base, content: "Ana keeps ERASURE_CANARY_61" });
    const bo = await a.put({ ...base, content: "Bo note ERASURE_CANARY_62" });
    await a.get(ana.id);
    await a.get(bo.id);
    await a.search({ text: "Bo note", scopes: ["workspace"], workspaceId: "w1", limit: 5 });
    faults.rewrite = true;
    await expect(verifiablyDeleteMemory(a, bo.id)).rejects.toMatchObject({ code: "MEMORY_READ_LOG_ERASE_FAILED" });
    faults.rewrite = false;
    expect(await readFile(sidecar, "utf8")).toContain(bo.id); // listed as erased, still in the read log

    const b = new FileMemoryStore(file, { embedder: null, selector: null, encryption: false /* (fi-security ruling 12-01): "on an encrypted store the read log is OFF by default"; this cell tests the read-log sidecar, so the store is clear */ });
    expect(await b.erasedIds()).toContain(bo.id);
    const receipt = await verifiablyDeleteMemory(b, bo.id).then((value) => value, () => undefined);
    const after = await readFile(sidecar, "utf8");
    const residual = after.includes(bo.id) || JSON.stringify(await b.readAccessLog()).includes(bo.id);
    if (receipt?.verified === true) expect(residual).toBe(false);
    expect(residual).toBe(false);
    expect(after).toContain(ana.id);
  });
});
