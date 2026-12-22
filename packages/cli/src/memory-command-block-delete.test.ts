// (S8): `omega memory block delete <blockId> | --label <label> [--workspace-id ws | --scope s]` erases one block
// with the memory package's verifiablyEraseMemoryBlock, prints one receipt line and writes the receipt JSON (--receipt-out).
// Exit 0 when the receipt reads verified, 3 when it reads verified=false. The selector rules are block update's: a short id
// is widened, --label selects exactly one block (MEMORY_BLOCK_NOT_FOUND / MEMORY_BLOCK_LABEL_AMBIGUOUS otherwise), and
// another workspace's block reads the same as no block. Evidence class: deterministic fixtures through memoryCommand on a
// FileMemoryStore in a temp folder. Synthetic data only.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileMemoryStore } from "@omega/memory";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { memoryCommand, type MemoryCommandIo } from "./memory-command.js";

const SECRETLESS = "SYNTH-GOAL-ref1160-q4";

describe("omega memory block delete", () => {
  let tmp: string;
  let storePath: string;

  beforeEach(async () => {
    tmp = await mkdtemp(path.join(tmpdir(), "omega-ref1160-block-delete-"));
    storePath = path.join(tmp, "memory.json");
  });

  afterEach(async () => {
    await rm(tmp, { recursive: true, force: true });
  });

  async function create(label: string, content: string, ...extra: string[]): Promise<string> {
    const created = JSON.parse(
      (
        await run([
          "block",
          "create",
          "--store",
          storePath,
          "--label",
          label,
          "--content",
          content,
          "--limit",
          "48",
          ...extra,
          "--json",
        ])
      ).stdout,
    );
    return created.block.id as string;
  }

  async function blocks() {
    return new FileMemoryStore(storePath).listBlocks();
  }

  it("erases a block by id: one receipt line, the receipt JSON written, the block gone, exit 0", async () => {
    const id = await create("goal", `ship the demo ${SECRETLESS}`, "--workspace-id", "dana");
    const keep = await create("notes", "other text", "--workspace-id", "dana");
    const receiptOut = path.join(tmp, "receipts", "goal.json");
    const result = await run([
      "block",
      "delete",
      id,
      "--store",
      storePath,
      "--receipt-out",
      receiptOut,
    ]);
    expect(result.code).toBe(0);
    const short = id.split("-")[0]!;
    expect(result.stdout.split("\n").filter(Boolean)).toEqual([
      expect.stringMatching(
        new RegExp(
          `^block ${short} erased \\(workspace/goal\\) · audit redacted=\\d+ · verified ✓$`,
          "u",
        ),
      ),
      `receipt written to ${receiptOut}`,
    ]);
    expect(result.stdout).not.toContain(SECRETLESS);
    const receipt = JSON.parse(await readFile(receiptOut, "utf8"));
    expect(receipt).toMatchObject({
      blockId: id,
      found: true,
      verified: true,
      auditContentResidual: false,
      physicalResidual: false,
    });
    expect(JSON.stringify(receipt)).not.toContain(SECRETLESS);
    expect((await blocks()).map((block) => block.id)).toEqual([keep]);
    expect(await readFile(storePath, "utf8")).not.toContain(SECRETLESS);
  });

  it("erases the one block --label selects in --workspace-id, and the short id works too", async () => {
    await create("goal", "dana goal", "--workspace-id", "dana");
    const ravi = await create("goal", "ravi goal", "--workspace-id", "ravi");
    const byLabel = await run([
      "block",
      "delete",
      "--label",
      "goal",
      "--workspace-id",
      "dana",
      "--store",
      storePath,
      "--json",
    ]);
    expect(byLabel.code).toBe(0);
    const body = JSON.parse(byLabel.stdout);
    expect(body).toMatchObject({ store: storePath, receipt: { found: true, verified: true } });
    expect((await blocks()).map((block) => block.id)).toEqual([ravi]);
    const byShort = await run(["block", "delete", ravi.split("-")[0]!, "--store", storePath]);
    expect(byShort.code).toBe(0);
    expect(byShort.stdout).toContain("verified ✓");
    expect(await blocks()).toEqual([]);
  });

  it("refuses an ambiguous label (MEMORY_BLOCK_LABEL_AMBIGUOUS) and erases nothing", async () => {
    await create("goal", "dana goal", "--workspace-id", "dana");
    await create("goal", "ravi goal", "--workspace-id", "ravi");
    const before = await blocks();
    const error = (await rejection(
      run(["block", "delete", "--label", "goal", "--store", storePath]),
    )) as Error & { code?: unknown; refusal?: Record<string, unknown> };
    expect(error.code).toBe("MEMORY_BLOCK_LABEL_AMBIGUOUS");
    expect(error.message).toMatch(/^block not erased: 2 blocks are labelled goal\.\nNext: /u);
    expect(await blocks()).toEqual(before);
  });

  it("another workspace's block, an absent label and an unknown id give the same MEMORY_BLOCK_NOT_FOUND answer", async () => {
    await create("goal", "ravi goal", "--workspace-id", "ravi");
    const before = await blocks();
    const foreign = (await rejection(
      run(["block", "delete", "--label", "goal", "--workspace-id", "dana", "--store", storePath]),
    )) as Error & { code?: unknown };
    const absent = (await rejection(
      run(["block", "delete", "--label", "plan", "--workspace-id", "dana", "--store", storePath]),
    )) as Error & { code?: unknown };
    const unknown = (await rejection(
      run([
        "block",
        "delete",
        "memblock_00000000-0000-4000-8000-000000000000",
        "--store",
        storePath,
      ]),
    )) as Error & { code?: unknown; refusal?: Record<string, unknown> };
    expect([foreign.code, absent.code, unknown.code]).toEqual([
      "MEMORY_BLOCK_NOT_FOUND",
      "MEMORY_BLOCK_NOT_FOUND",
      "MEMORY_BLOCK_NOT_FOUND",
    ]);
    expect(foreign.message.replace("goal", "<label>")).toBe(
      absent.message.replace("plan", "<label>"),
    );
    expect(unknown.message.split("\n")[1]).toMatch(/^Next: /u);
    expect(unknown.refusal).toMatchObject({ kind: "input", code: "MEMORY_BLOCK_NOT_FOUND" });
    expect(await blocks()).toEqual(before);
    const json = await run([
      "block",
      "delete",
      "--label",
      "plan",
      "--workspace-id",
      "dana",
      "--store",
      storePath,
      "--json",
    ]);
    expect(json.code).toBe(1);
    expect(JSON.parse(json.stdout)).toMatchObject({
      ok: false,
      refusal: { code: "MEMORY_BLOCK_NOT_FOUND" },
    });
  });

  it("is listed in omega memory --help", async () => {
    const help = await run(["--help"]);
    expect(help.stdout).toContain(
      "omega memory block delete <blockId> | --label <label> [--workspace-id ws | --scope s] [--store <path>] [--receipt-out receipt.json] [--json]",
    );
  });
});

async function run(args: string[]): Promise<{ code: number; stdout: string }> {
  const chunks: string[] = [];
  const io: MemoryCommandIo = {
    stdout: { write: (chunk: string) => void chunks.push(chunk) },
    stdin: emptyStdin(),
  };
  const code = await memoryCommand(args, io);
  return { code, stdout: chunks.join("") };
}

async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof Error) return error;
    throw error;
  }
  throw new Error("expected the command to be refused");
}

async function* emptyStdin(): AsyncIterable<Buffer | string> {
  // The content comes from --content in every case here.
}
