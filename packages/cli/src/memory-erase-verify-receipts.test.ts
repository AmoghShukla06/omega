import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileMemoryStore, type MemoryRecord } from "@omega/core";
import { afterAll, describe, expect, it, vi } from "vitest";
import { memoryCommand, type MemoryCommandIo } from "./memory-command.js";

// S8: the erase dry run says how many ids it did not print, and `omega memory erase --verify-receipts` re-checks a
// receipt folder against the store as a later process reads it (each run opens the store file afresh, as after a restart).
// Evidence class: deterministic fixtures through the public CLI entry (memoryCommand) on the default sealed FileMemoryStore
// (its data key, so the re-check compares keyed digests). No network, no live provider. Synthetic data only.

const TEXT = "SYNTH-ref1160-verify-receipts locker code";
const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });

async function scratch(): Promise<{ readonly file: string; readonly receipts: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ref1160-verify-")); dirs.push(dir);
  return { file: path.join(dir, "memory.json"), receipts: path.join(dir, "receipts") };
}

interface Run { readonly code: number; readonly stdout: string; readonly stderr: string; readonly error?: Error }

async function run(args: readonly string[]): Promise<Run> {
  const out: string[] = [];
  let stderr = "";
  const io: MemoryCommandIo = { stdout: { write: (chunk: string) => out.push(chunk) }, stdin: (async function* () {})() };
  const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => ((stderr += String(chunk)), true));
  try {
    return { code: await memoryCommand([...args], io), stdout: out.join(""), stderr };
  } catch (error) {
    return { code: 1, stdout: out.join(""), stderr, error: error as Error };
  } finally {
    spy.mockRestore();
  }
}

async function put(store: FileMemoryStore, fields: Partial<MemoryRecord> & { readonly content: string }): Promise<string> {
  const record = await store.put({ scope: "session", tags: [], importance: 0.5, metadata: {}, ...fields } as Parameters<FileMemoryStore["put"]>[0]);
  return record.id;
}

async function receiptBytes(dir: string): Promise<Record<string, string>> {
  const names = (await readdir(dir)).sort();
  return Object.fromEntries(await Promise.all(names.map(async (name) => [name, await readFile(path.join(dir, name), "utf8")] as const)));
}

/** Three records of the owner dana and one of ezra, erased with `--user dana --blocks` (one workspace block of dana's too). */
async function erasedFolder(): Promise<{ readonly file: string; readonly receipts: string; readonly dana: readonly string[]; readonly ezra: string }> {
  const { file, receipts } = await scratch();
  const store = new FileMemoryStore(file);
  const dana = [
    await put(store, { ownerId: "dana", sessionId: "dana-1", content: `${TEXT} #1` }),
    await put(store, { ownerId: "dana", sessionId: "dana-2", content: `${TEXT} #2` }),
    await put(store, { ownerId: "dana", sessionId: "dana-3", content: `${TEXT} #3` })
  ];
  const ezra = await put(store, { ownerId: "ezra", sessionId: "ezra-1", content: "SYNTH ezra desk by the window" });
  await store.createBlock({ label: "goal", content: "SYNTH dana goal block", scope: "user", ownerId: "dana" });
  const erase = await run(["erase", "--store", file, "--user", "dana", "--blocks", "--receipt-dir", receipts]);
  expect(erase.error?.message).toBeUndefined();
  expect(erase.code, erase.stdout + erase.stderr).toBe(0);
  return { file, receipts, dana, ezra };
}

describe("S8 omega memory erase: the dry run counts the ids it does not print, and --verify-receipts re-checks a receipt folder", () => {
  it("(a) a dry run over 27 matches prints the first 3 ids, then '… 24 more (all with --verbose)'; --verbose prints all 27", { timeout: 120_000 }, async () => {
    const { file, receipts } = await scratch();
    const store = new FileMemoryStore(file);
    const ids: string[] = [];
    for (let index = 0; index < 27; index += 1) ids.push(await put(store, { workspaceId: "ws", sessionId: `s${index}`, content: `${TEXT} #${index}` }));
    const dry = await run(["erase", "--store", file, "--workspace-id", "ws", "--receipt-dir", receipts, "--dry-run"]);
    expect(dry.code).toBe(0);
    // RED at BASE: the dry run lists 3 ids and says nothing of the other 24.
    expect(dry.stdout.trimEnd().split("\n")).toEqual([
      "erase: 27 records match (workspace ws) in memory.json",
      ...ids.slice(0, 3).map((id) => `  ${id}`),
      "  … 24 more (all with --verbose)",
      "nothing erased (--dry-run)"
    ]);
    const all = await run(["erase", "--store", file, "--workspace-id", "ws", "--receipt-dir", receipts, "--dry-run", "--verbose"]);
    expect(all.stdout.trimEnd().split("\n").slice(1, -1)).toEqual(ids.map((id) => `  ${id}`));
    expect(all.stdout).not.toContain("more (all with --verbose)");
    expect((await new FileMemoryStore(file).list()).length, "a dry run erases nothing").toBe(27);
  });

  it("(a2) a dry run over 3 matches prints the 3 ids and no count line", { timeout: 60_000 }, async () => {
    const { file, receipts } = await scratch();
    const store = new FileMemoryStore(file);
    for (let index = 0; index < 3; index += 1) await put(store, { workspaceId: "ws", sessionId: `s${index}`, content: `${TEXT} #${index}` });
    const dry = await run(["erase", "--store", file, "--workspace-id", "ws", "--receipt-dir", receipts, "--dry-run"]);
    expect(dry.code).toBe(0);
    expect(dry.stdout).not.toContain("more (all with --verbose)");
    expect(dry.stdout.trimEnd().split("\n")).toHaveLength(5);
  });

  it("(b) after a clean erase, --verify-receipts re-checks every receipt in a later run: all verified, exit 0, nothing written", { timeout: 120_000 }, async () => {
    const { file, receipts, ezra } = await erasedFolder();
    const before = await receiptBytes(receipts);
    expect(Object.keys(before), "3 record receipts and 1 block receipt").toHaveLength(4);
    const result = await run(["erase", "--verify-receipts", "--store", file, "--receipt-dir", receipts]);
    expect(result.error?.message).toBeUndefined();
    // RED at BASE: --verify-receipts is an unknown flag (exit 2).
    expect(result.code, result.stdout + result.stderr).toBe(0);
    expect(result.stdout.trimEnd().split("\n")).toEqual([`4 receipts re-checked: 4 verified (${receipts}/ against memory.json)`]);
    expect(await receiptBytes(receipts), "the re-check writes no receipt").toEqual(before);
    expect((await new FileMemoryStore(file).list()).map((record) => record.id), "the re-check erases nothing").toEqual([ezra]);
    const json = await run(["erase", "--verify-receipts", "--store", file, "--receipt-dir", receipts, "--json"]);
    expect(json.code).toBe(0);
    const body = JSON.parse(json.stdout) as { verifyReceipts: boolean; checked: number; verified: number; receipts: Array<Record<string, unknown>> };
    expect(body).toMatchObject({ verifyReceipts: true, checked: 4, verified: 4 });
    expect(body.receipts.map((receipt) => receipt["kind"]).sort()).toEqual(["block", "record", "record", "record"]);
  });

  it("(c) one erased record's text put back under another record: that receipt fails by id, exit 3, and the summary counts it", { timeout: 120_000 }, async () => {
    const { file, receipts, dana } = await erasedFolder();
    const copy = await put(new FileMemoryStore(file), { ownerId: "fay", sessionId: "fay-1", content: `${TEXT} #2` });
    const result = await run(["erase", "--verify-receipts", "--store", file, "--receipt-dir", receipts]);
    expect(result.error?.message).toBeUndefined();
    // RED at BASE: --verify-receipts is an unknown flag (exit 2).
    expect(result.code, result.stdout + result.stderr).toBe(3);
    const lines = result.stdout.trimEnd().split("\n");
    expect(lines[0]).toBe(`  memory ${dana[1]}: a copy is held by record ${copy}; 1 operation-log entry holds its text · VERIFY FAILED ✗`);
    expect(lines[1]).toBe(`4 receipts re-checked: 3 verified (${receipts}/ against memory.json)`);
    expect(lines[2]).toMatch(/^Next: /u);
    expect(lines).toHaveLength(3);
    expect(result.stdout, "no record text on the screen").not.toContain("SYNTH");
    const json = JSON.parse((await run(["erase", "--verify-receipts", "--store", file, "--receipt-dir", receipts, "--json"])).stdout) as { checked: number; verified: number; receipts: Array<Record<string, unknown>> };
    expect(json).toMatchObject({ checked: 4, verified: 3 });
    expect(json.receipts.find((receipt) => receipt["id"] === dana[1])).toMatchObject({ verified: false, heldBy: [copy], operationsHolding: 1 });
    expect(JSON.stringify(json)).not.toContain("SYNTH");
  });

  it("(d) a missing receipt folder is the MEMORY_ERASE_RECEIPT_DIR refusal, exit 1, on stderr and under --json", { timeout: 60_000 }, async () => {
    const { file, receipts } = await scratch();
    await put(new FileMemoryStore(file), { ownerId: "dana", sessionId: "dana-1", content: TEXT });
    const result = await run(["erase", "--verify-receipts", "--store", file, "--receipt-dir", receipts]);
    // RED at BASE: --verify-receipts is an unknown flag (exit 2).
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(`The receipt folder ${receipts} does not exist or cannot be read. Nothing was re-checked.\nNext: Pass --receipt-dir with the folder omega memory erase wrote its receipts to.\n`);
    const json = await run(["erase", "--verify-receipts", "--store", file, "--receipt-dir", receipts, "--json"]);
    expect(json.code).toBe(1);
    expect(JSON.parse(json.stdout)).toMatchObject({ refusal: { code: "MEMORY_ERASE_RECEIPT_DIR", kind: "input", retryable: false } });
  });

  it("(e) a selector or an erase option with --verify-receipts is refused (exit 2) and nothing is erased", { timeout: 60_000 }, async () => {
    const { file, receipts, ezra } = await erasedFolder();
    const result = await run(["erase", "--verify-receipts", "--user", "ezra", "--store", file, "--receipt-dir", receipts]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("--verify-receipts re-checks a receipt folder and takes no --user. Nothing was erased.");
    expect((await new FileMemoryStore(file).list()).map((record) => record.id)).toEqual([ezra]);
  });

  it("(f) a file in the folder that is not an erase receipt fails by name, exit 3; a missing store is MEMORY_ERASE_STORE, exit 1", { timeout: 120_000 }, async () => {
    const { file, receipts } = await erasedFolder();
    await writeFile(path.join(receipts, "notes.json"), "{\"hello\": 1}\n", "utf8");
    const result = await run(["erase", "--verify-receipts", "--store", file, "--receipt-dir", receipts]);
    expect(result.code).toBe(3);
    expect(result.stdout).toContain("  receipt notes.json: not a readable erase receipt\n");
    expect(result.stdout).toContain(`5 receipts re-checked: 4 verified (${receipts}/ against memory.json)`);
    const missing = await run(["erase", "--verify-receipts", "--store", path.join(path.dirname(file), "other.json"), "--receipt-dir", receipts, "--json"]);
    expect(missing.code).toBe(1);
    expect(JSON.parse(missing.stdout)).toMatchObject({ refusal: { code: "MEMORY_ERASE_STORE" } });
  });

  it("(h) a verified receipt whose text is later put back as a tag of another record fails, by id, exit 3", { timeout: 120_000 }, async () => {
    // RED at 7319f2eb: the re-check reads only whole-content copies, so this receipt read verified, exit 0.
    const clean = await erasedFolder();
    const tagCopy = await put(new FileMemoryStore(clean.file), { ownerId: "gil", sessionId: "gil-1", content: "SYNTH other", tags: [`${TEXT} #1`] });
    const later = await run(["erase", "--verify-receipts", "--store", clean.file, "--receipt-dir", clean.receipts]);
    expect(later.code, later.stdout).toBe(3);
    expect(later.stdout).toContain(`  memory ${clean.dana[0]}: a copy is held by record ${tagCopy}; 1 operation-log entry holds its text · VERIFY FAILED ✗\n`);
    expect(later.stdout).not.toContain("SYNTH");
    expect(later.stdout).toContain("4 receipts re-checked: 3 verified");
  });

  it("(i) after the copy is erased, a receipt rewritten with omega memory delete <id> --erase --receipt-out verifies, exit 0", { timeout: 120_000 }, async () => {
    const { file, receipts } = await scratch();
    const store = new FileMemoryStore(file);
    const erased = await put(store, { workspaceId: "w1", sessionId: "w1-1", content: `${TEXT} pair` });
    const copy = await put(store, { workspaceId: "w2", sessionId: "w2-1", content: `${TEXT} pair` });
    expect((await run(["erase", "--store", file, "--workspace-id", "w1", "--receipt-dir", receipts])).code).toBe(3);
    expect((await run(["delete", copy, "--erase", "--store", file])).code).toBe(0);
    // RED at 7319f2eb: with the copy erased, the re-check verified a receipt that reads verified=false on disk, exit 0.
    const stale = await run(["erase", "--verify-receipts", "--store", file, "--receipt-dir", receipts]);
    expect(stale.code, "the receipt on disk reads verified=false").toBe(3);
    expect(stale.stdout).toContain(`  memory ${erased}: its erase receipt reads verified=false · VERIFY FAILED ✗\n`);
    expect((await run(["delete", erased, "--erase", "--store", file, "--receipt-out", path.join(receipts, `${erased}.json`)])).code).toBe(0);
    const result = await run(["erase", "--verify-receipts", "--store", file, "--receipt-dir", receipts]);
    expect(result.code, result.stdout).toBe(0);
    expect(result.stdout).toBe(`1 receipt re-checked: 1 verified (${receipts}/ against memory.json)\n`);
  });

  it("(g) the usage line names --verify-receipts", { timeout: 60_000 }, async () => {
    const help = await run(["erase", "--help"]);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("[--verify-receipts]");
  });
});
