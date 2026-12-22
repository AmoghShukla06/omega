/**
 * R6 durability line, F-B (P2, fi-security I5), deterministic form of the race: the document's publish (`rename` of its write temp) is
 * wrapped so that a second name is linked to the document right before the k-th publish of an erase, after that step's check. Every
 * document publish an erase performs is covered (an erase runs several locked steps). The descriptor the erase holds on the old document is
 * closed on every path, a failed publish included.
 * Synthetic fixtures (Ana, Bo); canaries ERASURE_CANARY_<n>.
 */
import { existsSync, readFileSync, readdirSync, readlinkSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

const inject = vi.hoisted(() => ({ watch: "", count: 0, linkAt: 0, linkName: "", failAt: 0 }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const { storePathOf } = await import("./held-directory.test-support.js");
  const fs = await import("node:fs");
  return {
    ...actual,
    // The publish of the watched document: counted; a link to it is made before the `linkAt`-th one, and the `failAt`-th one fails with EIO.
    rename: async (from: Parameters<typeof actual.rename>[0], to: Parameters<typeof actual.rename>[1]) => {
      if (inject.watch !== "" && storePathOf(to) === inject.watch && /\.\d+\.\d+\.[0-9a-f]+\.tmp$/.test(String(from))) {
        inject.count += 1;
        if (inject.count === inject.linkAt) fs.linkSync(inject.watch, inject.linkName);
        if (inject.count === inject.failAt) throw Object.assign(new Error("injected EIO on the document rename"), { code: "EIO" });
      }
      return actual.rename(from, to);
    }
  };
});

const { FileMemoryStore } = await import("./stores/memory.js");
const { verifiablyDeleteMemory } = await import("./memory-deletion.js");

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });
afterEach(() => { inject.watch = ""; inject.count = 0; inject.linkAt = 0; inject.linkName = ""; inject.failAt = 0; });

const CANARY = "ERASURE_CANARY_83";
const ANA = `Ana waters the ferns ${CANARY}`;
const BO = "Bo keeps the spare key ERASURE_CANARY_84";
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const base = { scope: "workspace" as const, workspaceId: "w", kind: "semantic" as const, importance: 0.5, metadata: { omegaRetentionClass: "operational" } };

async function fresh() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-r6-fb-seam-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  const store = new FileMemoryStore(file, { embedder: null, encryption: false } as never);
  const ana = await store.put({ ...base, content: ANA, tags: ["Ana"] });
  await store.put({ ...base, content: BO, tags: ["Bo"] });
  await store.get(ana.id); // the read log names Ana's id, so the erase scrubs it too
  return { dir, file, store, ana, link: path.join(dir, "held.json") };
}

/** The descriptors of this process that name a file in `dir` (Linux: /proc/self/fd); undefined where the platform has no such listing. */
function openFilesIn(dir: string): string[] | undefined {
  if (!existsSync("/proc/self/fd")) return undefined;
  const out: string[] = [];
  for (const fd of readdirSync("/proc/self/fd")) {
    let target: string;
    try { target = readlinkSync(path.join("/proc/self/fd", fd)); } catch { continue; }
    if (target.startsWith(`${dir}/`)) out.push(target);
  }
  return out;
}

describe("R6 F-B: a hardlink made right before any document publish of an erase leaves the receipt unverified", () => {
  it("each document publish of the erase, linked right before its rename, gives hardlinked_store_file", async () => {
    const probe = await fresh();
    inject.watch = probe.file;
    const clean = await verifiablyDeleteMemory(probe.store, probe.ana.id, FAST);
    const publishes = inject.count;
    expect(clean.verified, "with no link the erase verifies").toBe(true);
    expect(publishes, "the erase publishes the document at least once").toBeGreaterThan(0);
    for (let k = 1; k <= publishes; k += 1) {
      const at = await fresh();
      inject.watch = at.file; inject.count = 0; inject.linkAt = k; inject.linkName = at.link;
      const receipt = await verifiablyDeleteMemory(at.store, at.ana.id, FAST);
      expect(existsSync(at.link), `the link was made before publish ${k} of ${publishes}`).toBe(true);
      expect(receipt.verified, `a link made before publish ${k} of ${publishes} keeps the receipt unverified`).toBe(false);
      expect(receipt.physicalResidual, `publish ${k} of ${publishes}: physicalResidual`).toBe(true);
      expect((receipt as { physicalResidualReason?: unknown }).physicalResidualReason, `publish ${k} of ${publishes}: the machine reason`).toBe("hardlinked_store_file");
      expect(receipt.deleted, "the erase still removed Ana").toBe(true);
      expect(readFileSync(at.file, "utf8"), "the document at the called path holds no canary").not.toContain(CANARY);
    }
  });

  it("the first publish's link keeps the erased text under the other name, and the receipt says so", async () => {
    const at = await fresh();
    inject.watch = at.file; inject.linkAt = 1; inject.linkName = at.link;
    const receipt = await verifiablyDeleteMemory(at.store, at.ana.id, FAST);
    expect(readFileSync(at.link, "utf8"), "the other name holds the old document with the canary").toContain(CANARY);
    expect(receipt.verified, "the receipt does not say verified over the old inode").toBe(false);
    expect((receipt as { physicalResidualReason?: unknown }).physicalResidualReason).toBe("hardlinked_store_file");
  });

  it("no descriptor on a store file stays open after an erase, whether its publish lands or fails", async () => {
    const at = await fresh();
    const before = openFilesIn(at.dir);
    if (before === undefined) return; // no descriptor listing on this platform
    inject.watch = at.file; inject.linkAt = 1; inject.linkName = at.link;
    await verifiablyDeleteMemory(at.store, at.ana.id, FAST);
    expect(openFilesIn(at.dir), "no descriptor stays open after an erase whose publishes landed").toEqual(before);
    const failing = await fresh();
    inject.watch = failing.file; inject.count = 0; inject.linkAt = 0; inject.failAt = 1;
    await expect(verifiablyDeleteMemory(failing.store, failing.ana.id, FAST), "a failed publish rejects the erase").rejects.toThrow();
    expect(openFilesIn(failing.dir), "no descriptor stays open after an erase whose publish failed").toEqual([]);
  });
});
