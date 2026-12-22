// `omega memory block create` and `block update` refuse content longer than the block limit. Nothing is written,
// the command exits 1 and the message names the size, the limit, `--limit <size>` and `--truncate`; `--truncate` keeps
// the first `limit` characters with the cut note. The refusal carries the envelope MEMORY_BLOCK_OVER_LIMIT (cause, next).
// In process, "exits 1" is the `memoryCommand` promise rejecting on the human path and resolving 1 on --json.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileMemoryStore } from "@omega/memory";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { memoryCommand, type MemoryCommandIo } from "./memory-command.js";

const GOAL = "ship the demo"; // 13 characters, synthetic
const LONG_101 =
  "Ship the demo on Friday with the memory walk, the block list, the context view, and the recall notes."; // 101 characters, synthetic
const LONG = "Plain words only, please."; // 25 characters
const SHORT = "Plain words"; // 11 characters

describe("memory block over-limit refusal", () => {
  let tmp: string;
  let storePath: string;

  beforeEach(async () => {
    tmp = await mkdtemp(path.join(tmpdir(), "omega-ome70-block-refuse-"));
    storePath = path.join(tmp, "memory.json");
  });

  afterEach(async () => {
    await rm(tmp, { recursive: true, force: true });
  });

  async function createBlock(content: string, limit: string, label = "goal"): Promise<string> {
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
          limit,
          "--json",
        ])
      ).stdout,
    );
    return created.block.id as string;
  }

  async function snapshot(id?: string) {
    const store = new FileMemoryStore(storePath);
    const blocks = await store.listBlocks();
    const updates = await store.listOperations({ kind: "block.update" });
    const block = id === undefined ? undefined : blocks.find((entry) => entry.id === id);
    return {
      count: blocks.length,
      updates: updates.length,
      content: block?.content,
      version: block?.version,
    };
  }

  it("(i) refuses an over-limit update with the size and the limit, and writes nothing", async () => {
    expect(LONG_101.length).toBe(101);
    const id = await createBlock(GOAL, "48");
    const before = await snapshot(id);
    const error = await rejection(
      run(["block", "update", id, "--store", storePath, "--content", LONG_101]),
    );
    expect(error.message).toMatch(/\b101\b/u);
    expect(error.message).toMatch(/\b48\b/u);
    expect(error.message).toContain("--limit 101");
    expect(error.message).toContain("--truncate");
    expect(await snapshot(id)).toEqual(before);
    expect(before).toMatchObject({ content: GOAL, version: 1 });
  });

  it("(i-envelope) the human refusal carries MEMORY_BLOCK_OVER_LIMIT with a cause and a next step", async () => {
    const id = await createBlock(GOAL, "48");
    const error = (await rejection(
      run(["block", "update", id, "--store", storePath, "--content", LONG_101]),
    )) as Error & { code?: unknown; refusal?: Record<string, unknown> };
    expect(error.code).toBe("MEMORY_BLOCK_OVER_LIMIT");
    expect(error.refusal).toMatchObject({ code: "MEMORY_BLOCK_OVER_LIMIT", kind: "limit" });
    expect(typeof error.refusal?.["cause"]).toBe("string");
    expect(String(error.refusal?.["next"])).toContain("--limit 101");
    expect(String(error.refusal?.["next"])).toContain("--truncate");
    expect(error.message).toBe(
      `${String(error.refusal?.["cause"])}\nNext: ${String(error.refusal?.["next"])}`,
    );
    for (const field of ["cause", "next"])
      expect(String(error.refusal?.[field]).split(/\s+/u).length).toBeLessThanOrEqual(40);
  });

  it("(ii) refuses an over-limit create and adds no block", async () => {
    await createBlock(SHORT, "11", "other");
    const before = await snapshot();
    const error = await rejection(
      run([
        "block",
        "create",
        "--store",
        storePath,
        "--label",
        "brief",
        "--content",
        LONG,
        "--limit",
        "11",
      ]),
    );
    expect(error.message).toMatch(/\b25\b/u);
    expect(error.message).toMatch(/\b11\b/u);
    expect(error.message).toContain("not created");
    const listed = JSON.parse(
      (await run(["block", "list", "--store", storePath, "--json"])).stdout,
    );
    expect(listed.count).toBe(before.count);
    expect(await snapshot()).toEqual(before);
  });

  it("(iii) `update --limit 5` with no --content on 11-character content refuses", async () => {
    const id = await createBlock(SHORT, "11");
    const before = await snapshot(id);
    const error = await rejection(
      run(["block", "update", id, "--store", storePath, "--limit", "5"]),
    );
    expect(error.message).toContain("the content is 11 characters and the block limit is 5.");
    expect(error.message).toContain("--limit 11");
    expect(error.message).toContain("--truncate to keep the first 5 characters");
    expect(await snapshot(id)).toEqual(before);
  });

  it("(iv) --truncate keeps the first `limit` characters and prints the cut note", async () => {
    const created = await run([
      "block",
      "create",
      "--store",
      storePath,
      "--label",
      "brief",
      "--content",
      LONG,
      "--limit",
      "11",
      "--truncate",
    ]);
    expect(created.stdout).toMatch(
      /^block memblock_\S+ created \(workspace\/brief\); content cut to 11 of 25 characters \(limit 11\)\n$/u,
    );
    const id = await createBlock(GOAL, "48");
    const updated = await run([
      "block",
      "update",
      id,
      "--store",
      storePath,
      "--content",
      LONG_101,
      "--truncate",
    ]);
    expect(updated.stdout).toBe(
      `block ${shortId(id)} updated (workspace/goal); content cut to 48 of 101 characters (limit 48)\n`,
    );
    expect((await snapshot(id)).content).toBe(LONG_101.slice(0, 48));
  });

  it("(iv-b) `update --limit 5 --truncate` with no --content stores the first 5 and names the cut", async () => {
    const id = await createBlock(SHORT, "11", "brief");
    const updated = await run([
      "block",
      "update",
      id,
      "--store",
      storePath,
      "--limit",
      "5",
      "--truncate",
    ]);
    expect(updated.stdout).toBe(
      `block ${shortId(id)} updated (workspace/brief); content cut to 5 of 11 characters (limit 5)\n`,
    );
    expect(await snapshot(id)).toMatchObject({ content: "Plain", version: 2 });
  });

  it("(v) `update --content <101> --limit 120` succeeds", async () => {
    const id = await createBlock(GOAL, "48");
    const updated = await run([
      "block",
      "update",
      id,
      "--store",
      storePath,
      "--content",
      LONG_101,
      "--limit",
      "120",
    ]);
    expect(updated.stdout).toBe(`block ${shortId(id)} updated (workspace/goal)\n`);
    expect(await snapshot(id)).toMatchObject({ content: LONG_101, version: 2 });
  });

  it("(vi) --json refusal: ok false, block-over-limit, size and limit, the envelope, exit code 1, no block content", async () => {
    const id = await createBlock(GOAL, "48");
    const before = await snapshot(id);
    const result = await run([
      "block",
      "update",
      id,
      "--store",
      storePath,
      "--content",
      LONG_101,
      "--json",
    ]);
    expect(result.code).toBe(1);
    const body = JSON.parse(result.stdout);
    expect(body.ok).toBe(false);
    expect(body.error).toMatchObject({
      code: "block-over-limit",
      command: "memory block update",
      size: 101,
      limit: 48,
    });
    expect(typeof body.error.message).toBe("string");
    expect(body.refusal).toMatchObject({ code: "MEMORY_BLOCK_OVER_LIMIT", kind: "limit" });
    expect(body.refusal.next).toContain("--limit 101");
    expect(body.refusal.next).toContain("--truncate");
    expect(result.stdout).not.toContain(GOAL);
    expect(result.stdout).not.toContain(LONG_101.slice(0, 20));
    expect(await snapshot(id)).toEqual(before);

    const create = await run([
      "block",
      "create",
      "--store",
      storePath,
      "--label",
      "brief",
      "--content",
      LONG,
      "--limit",
      "11",
      "--json",
    ]);
    expect(create.code).toBe(1);
    expect(JSON.parse(create.stdout).error).toMatchObject({
      code: "block-over-limit",
      command: "memory block create",
      size: 25,
      limit: 11,
    });
    expect(create.stdout).not.toContain("Plain");
  });

  it("(vi-b) the human refusal is two lines under 100 columns and holds no block content", async () => {
    const id = await createBlock(GOAL, "48");
    const error = await rejection(
      run(["block", "update", id, "--store", storePath, "--content", LONG_101]),
    );
    const lines = error.message.split("\n");
    expect(lines).toHaveLength(2);
    for (const line of lines) expect(line.length).toBeLessThan(100);
    expect(lines[0]).toBe(
      "block goal not updated: the content is 101 characters and the block limit is 48.",
    );
    expect(lines[1]).toBe(
      "Next: raise it with --limit 101, or pass --truncate to keep the first 48 characters.",
    );
    expect(error.message).not.toContain(GOAL);
    expect(error.message).not.toContain(LONG_101.slice(0, 20));
  });

  it("(vi-c) an update of an unknown id fails with the store's error", async () => {
    await createBlock(GOAL, "48");
    const error = await rejection(
      run(["block", "update", "memblock_missing", "--store", storePath, "--content", LONG_101]),
    );
    expect(error.message).toBe("Unknown memory block: memblock_missing");
  });

  it("(vi-d) no existence oracle: an unknown id gives the same answer over the limit and within it, with no refusal envelope", async () => {
    await createBlock(GOAL, "48");
    const over = (await rejection(
      run([
        "block",
        "update",
        "memblock_missing",
        "--store",
        storePath,
        "--content",
        LONG_101,
        "--limit",
        "48",
      ]),
    )) as Error & { code?: unknown };
    const within = (await rejection(
      run(["block", "update", "memblock_missing", "--store", storePath, "--content", GOAL]),
    )) as Error & { code?: unknown };
    expect(over.message).toBe(within.message);
    expect(over.code).toBe(within.code);
    expect(over.code).not.toBe("MEMORY_BLOCK_OVER_LIMIT");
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

/** The short id the create and update lines print. */
function shortId(id: string): string {
  return id.split("-")[0]!;
}
