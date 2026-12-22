// `omega memory block create` and `block update` name the cut when the content is longer than the block limit
// and --truncate asks for it. The store keeps the first `limit` characters; the human line and the --json output say so.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { memoryCommand, type MemoryCommandIo } from "./memory-command.js";

const LONG = "Plain words only, please."; // 25 characters, synthetic
const SHORT = "Plain words"; // 11 characters

describe("memory block content cut note", () => {
  let tmp: string;
  let storePath: string;

  beforeEach(async () => {
    tmp = await mkdtemp(path.join(tmpdir(), "omega-ome70-block-cut-"));
    storePath = path.join(tmp, "memory.json");
  });

  afterEach(async () => {
    await rm(tmp, { recursive: true, force: true });
  });

  async function createBlockId(content: string, limit: string): Promise<string> {
    const created = JSON.parse(
      await run([
        "block",
        "create",
        "--store",
        storePath,
        "--label",
        "brief",
        "--content",
        content,
        "--limit",
        limit,
        "--json",
      ]),
    );
    return created.block.id as string;
  }

  it("an over-limit create names the cut with the right numbers", async () => {
    const text = await run([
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
    expect(text).toMatch(
      /^block memblock_\S+ created \(workspace\/brief\); content cut to 11 of 25 characters \(limit 11\)\n$/,
    );
  });

  it("an in-limit create prints the plain line", async () => {
    const text = await run([
      "block",
      "create",
      "--store",
      storePath,
      "--label",
      "brief",
      "--content",
      SHORT,
      "--limit",
      "11",
    ]);
    expect(text).toMatch(/^block memblock_\S+ created \(workspace\/brief\)\n$/);
  });

  it("an over-limit update names the cut with the right numbers", async () => {
    const id = await createBlockId("Plain", "11");
    const text = await run([
      "block",
      "update",
      id,
      "--store",
      storePath,
      "--content",
      LONG,
      "--truncate",
    ]);
    expect(text).toBe(
      `block ${shortId(id)} updated (workspace/brief); content cut to 11 of 25 characters (limit 11)\n`,
    );
  });

  it("an update that sets a lower limit with new content names that limit", async () => {
    const id = await createBlockId("Plain", "11");
    const text = await run([
      "block",
      "update",
      id,
      "--store",
      storePath,
      "--content",
      SHORT,
      "--limit",
      "5",
      "--truncate",
    ]);
    expect(text).toBe(
      `block ${shortId(id)} updated (workspace/brief); content cut to 5 of 11 characters (limit 5)\n`,
    );
  });

  it("an in-limit update prints the plain line", async () => {
    const id = await createBlockId("Plain", "11");
    const text = await run(["block", "update", id, "--store", storePath, "--content", SHORT]);
    expect(text).toBe(`block ${shortId(id)} updated (workspace/brief)\n`);
  });

  it("an update without --content that lowers the limit is refused; with --truncate it names the cut", async () => {
    const id = await createBlockId(SHORT, "11");
    await expect(
      run(["block", "update", id, "--store", storePath, "--limit", "5"]),
    ).rejects.toThrow("the content is 11 characters and the block limit is 5.");
    const text = await run([
      "block",
      "update",
      id,
      "--store",
      storePath,
      "--limit",
      "5",
      "--truncate",
    ]);
    expect(text).toBe(
      `block ${shortId(id)} updated (workspace/brief); content cut to 5 of 11 characters (limit 5)\n`,
    );
  });

  it("--json gains contentCut on an over-limit create and update", async () => {
    const created = JSON.parse(
      await run([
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
        "--json",
      ]),
    );
    expect(created.contentCut).toEqual({ sent: 25, kept: 11, limit: 11 });
    expect(Object.keys(created)).toEqual(["store", "block", "contentCut"]);
    expect(created.block.content).toBe(SHORT);

    const updated = JSON.parse(
      await run([
        "block",
        "update",
        created.block.id,
        "--store",
        storePath,
        "--content",
        `${LONG} Thanks.`,
        "--truncate",
        "--json",
      ]),
    );
    expect(updated.contentCut).toEqual({ sent: 33, kept: 11, limit: 11 });
    expect(Object.keys(updated)).toEqual(["store", "block", "contentCut"]);
  });

  it("--json carries no contentCut when nothing was cut", async () => {
    const created = JSON.parse(
      await run([
        "block",
        "create",
        "--store",
        storePath,
        "--label",
        "brief",
        "--content",
        SHORT,
        "--limit",
        "11",
        "--json",
      ]),
    );
    expect(Object.keys(created)).toEqual(["store", "block"]);

    const updated = JSON.parse(
      await run([
        "block",
        "update",
        created.block.id,
        "--store",
        storePath,
        "--content",
        "Plain",
        "--json",
      ]),
    );
    expect(Object.keys(updated)).toEqual(["store", "block"]);
    expect(updated.contentCut).toBeUndefined();
  });
});

async function run(args: string[]): Promise<string> {
  const chunks: string[] = [];
  const io: MemoryCommandIo = {
    stdout: { write: (chunk: string) => void chunks.push(chunk) },
    stdin: emptyStdin(),
  };
  await memoryCommand(args, io);
  return chunks.join("");
}

async function* emptyStdin(): AsyncIterable<Buffer | string> {
  // The content comes from --content in every case here.
}

/** The short id the create and update lines print. */
function shortId(id: string): string {
  return id.split("-")[0]!;
}
