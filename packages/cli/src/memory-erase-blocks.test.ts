// (S8): `omega memory erase --blocks` also erases the selected workspace's or user's memory blocks, one
// verifiablyEraseMemoryBlock receipt per block in the receipt folder, and the trailing line names only what it leaves
// ("not erased here: chat transcripts"). Without --blocks the command prints the BASE lines. Evidence class: deterministic
// fixtures through memoryCommand on a FileMemoryStore in a temp folder. Synthetic data only.
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileMemoryStore } from "@omega/memory";
import { afterAll, describe, expect, it, vi } from "vitest";
import { memoryCommand, type MemoryCommandIo } from "./memory-command.js";

const GOAL = "SYNTH-dana-goal-ref1160-blocks";
const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });

async function seed(): Promise<{ dir: string; file: string; receipts: string; dana: string; ravi: string; owned: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ref1160-erase-blocks-")); dirs.push(dir);
  const file = path.join(dir, "memory.json");
  const store = new FileMemoryStore(file);
  await store.put({ scope: "workspace", workspaceId: "dana", content: "Dana note SYNTH-record", tags: [], importance: 0.5, metadata: {} } as Parameters<FileMemoryStore["put"]>[0]);
  const dana = (await store.createBlock({ label: "goal", content: GOAL, scope: "workspace", workspaceId: "dana" })).id;
  const ravi = (await store.createBlock({ label: "goal", content: "ravi goal", scope: "workspace", workspaceId: "ravi" })).id;
  const owned = (await store.createBlock({ label: "style", content: "terse", scope: "user", ownerId: "dana-user" })).id;
  return { dir, file, receipts: path.join(dir, "receipts"), dana, ravi, owned };
}

async function run(args: readonly string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const out: string[] = [];
  let stderr = "";
  const io: MemoryCommandIo = { stdout: { write: (chunk: string) => out.push(chunk) }, stdin: (async function* () {})() };
  const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => ((stderr += String(chunk)), true));
  try {
    return { code: await memoryCommand([...args], io), stdout: out.join(""), stderr };
  } finally {
    spy.mockRestore();
  }
}

describe("omega memory erase --blocks", () => {
  it("erases the workspace's records and its blocks, one receipt per block, and leaves another workspace's block", async () => {
    const { file, receipts, dana, ravi, owned } = await seed();
    const result = await run(["erase", "--workspace-id", "dana", "--blocks", "--store", file, "--receipt-dir", receipts]);
    expect(result.code).toBe(0);
    const lines = result.stdout.trimEnd().split("\n");
    expect(lines[0]).toBe("erase: 1 record and 1 block match (workspace dana) in memory.json");
    expect(lines).toContainEqual(expect.stringMatching(new RegExp(`^  block ${dana.split("-")[0]} erased \\(workspace/goal\\) · audit redacted=\\d+ · verified ✓$`, "u")));
    expect(lines.at(-2)).toBe(`1 erased, 1 verified · 1 block erased, 1 verified · 2 receipts in ${receipts}/`);
    expect(lines.at(-1)).toBe("not erased here: chat transcripts (docs: https://docs.futureagi.com/docs/omega/how-to/memory/erase-a-users-data)");
    expect(result.stdout).not.toContain(GOAL);
    const remaining = (await new FileMemoryStore(file).listBlocks()).map((block) => block.id).sort();
    expect(remaining).toEqual([ravi, owned].sort());
    const blockReceipt = JSON.parse(await readFile(path.join(receipts, `${dana}.json`), "utf8"));
    expect(blockReceipt).toMatchObject({ blockId: dana, found: true, verified: true });
    expect((await readdir(receipts)).length).toBe(2);
    expect(await readFile(file, "utf8")).not.toContain(GOAL);
  });

  it("--user with --blocks erases the blocks that user owns", async () => {
    const { file, receipts, dana, ravi, owned } = await seed();
    const result = await run(["erase", "--user", "dana-user", "--blocks", "--store", file, "--receipt-dir", receipts, "--json"]);
    expect(result.code).toBe(0);
    const body = JSON.parse(result.stdout);
    expect(body).toMatchObject({ matched: 0, blocksMatched: 1, blocksErased: 1, blocksVerified: 1 });
    expect(body.blockReceipts.map((receipt: { blockId: string }) => receipt.blockId)).toEqual([owned]);
    expect((await new FileMemoryStore(file).listBlocks()).map((block) => block.id).sort()).toEqual([dana, ravi].sort());
  });

  it("without --blocks, the blocks stay and the trailing line names them", async () => {
    const { file, receipts } = await seed();
    const result = await run(["erase", "--workspace-id", "dana", "--store", file, "--receipt-dir", receipts]);
    expect(result.code).toBe(0);
    expect(result.stdout.trimEnd().split("\n").at(-1)).toBe("not erased here: memory blocks and chat transcripts (docs: https://docs.futureagi.com/docs/omega/how-to/memory/erase-a-users-data)");
    expect(await new FileMemoryStore(file).listBlocks()).toHaveLength(3);
  });

  it("--dry-run --blocks counts the blocks and erases nothing", async () => {
    const { file, receipts } = await seed();
    const result = await run(["erase", "--workspace-id", "dana", "--blocks", "--dry-run", "--store", file, "--receipt-dir", receipts]);
    expect(result.code).toBe(0);
    expect(result.stdout.split("\n")[0]).toBe("erase: 1 record and 1 block match (workspace dana) in memory.json");
    expect(result.stdout).toContain("nothing erased (--dry-run)");
    expect(await new FileMemoryStore(file).listBlocks()).toHaveLength(3);
  });
});
