// `omega memory block update` takes `--label <label>` (with `--workspace-id` or `--scope`) as a selector when no
// block id is given, so a viewer does not copy a long block id. Exactly one match is updated; none or several are refused
// with a MEMORY_ code (MEMORY_BLOCK_NOT_FOUND, MEMORY_BLOCK_LABEL_AMBIGUOUS) and nothing is written. The create and
// update lines print the short id (`memblock_<first 8 hex>`), which `block update` accepts; the full id keeps working.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileMemoryStore } from "@omega/memory";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { memoryCommand, type MemoryCommandIo } from "./memory-command.js";

describe("memory block update by label, and the short block id", () => {
  let tmp: string;
  let storePath: string;

  beforeEach(async () => {
    tmp = await mkdtemp(path.join(tmpdir(), "omega-ome70-block-label-"));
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

  it("updates the one block a label selects, and keeps its label", async () => {
    const id = await create("goal", "ship the demo", "--workspace-id", "dana");
    await create("notes", "other text", "--workspace-id", "dana");
    const result = await run([
      "block",
      "update",
      "--label",
      "goal",
      "--workspace-id",
      "dana",
      "--store",
      storePath,
      "--content",
      "ship the demo today",
    ]);
    expect(result.code).toBe(0);
    const goal = (await blocks()).find((block) => block.id === id);
    expect(goal).toMatchObject({
      label: "goal",
      content: "ship the demo today",
      version: 2,
      workspaceId: "dana",
    });
  });

  it("--workspace-id narrows the label to one workspace", async () => {
    await create("goal", "ship the demo", "--workspace-id", "dana");
    const other = await create("goal", "other goal", "--workspace-id", "ravi");
    await run([
      "block",
      "update",
      "--label",
      "goal",
      "--workspace-id",
      "ravi",
      "--store",
      storePath,
      "--content",
      "ravi goal",
    ]);
    const all = await blocks();
    expect(all.find((block) => block.id === other)?.content).toBe("ravi goal");
    expect(all.find((block) => block.id !== other)?.content).toBe("ship the demo");
  });

  it("refuses when several blocks carry the label (MEMORY_BLOCK_LABEL_AMBIGUOUS) and writes nothing", async () => {
    await create("goal", "ship the demo", "--workspace-id", "dana");
    await create("goal", "other goal", "--workspace-id", "ravi");
    const before = await blocks();
    const error = (await rejection(
      run(["block", "update", "--label", "goal", "--store", storePath, "--content", "x"]),
    )) as Error & { code?: unknown; refusal?: Record<string, unknown> };
    expect(error.code).toBe("MEMORY_BLOCK_LABEL_AMBIGUOUS");
    expect(error.refusal).toMatchObject({
      kind: "input",
      code: "MEMORY_BLOCK_LABEL_AMBIGUOUS",
      docs: "https://docs.futureagi.com/docs/omega/memory/cli-options",
    });
    expect(String(error.refusal?.["next"])).toContain("--workspace-id");
    expect(error.message.split("\n")).toHaveLength(2);
    expect(await blocks()).toEqual(before);

    const json = await run([
      "block",
      "update",
      "--label",
      "goal",
      "--store",
      storePath,
      "--content",
      "x",
      "--json",
    ]);
    expect(json.code).toBe(1);
    expect(JSON.parse(json.stdout)).toMatchObject({
      ok: false,
      error: { code: "block-label-ambiguous" },
      refusal: { code: "MEMORY_BLOCK_LABEL_AMBIGUOUS" },
    });
  });

  it("refuses when no block carries the label (MEMORY_BLOCK_NOT_FOUND), the same for another workspace's block as for none", async () => {
    await create("goal", "ship the demo", "--workspace-id", "ravi");
    const before = await blocks();
    const foreign = (await rejection(
      run([
        "block",
        "update",
        "--label",
        "goal",
        "--workspace-id",
        "dana",
        "--store",
        storePath,
        "--content",
        "x",
      ]),
    )) as Error & { code?: unknown };
    const absent = (await rejection(
      run([
        "block",
        "update",
        "--label",
        "plan",
        "--workspace-id",
        "dana",
        "--store",
        storePath,
        "--content",
        "x",
      ]),
    )) as Error & { code?: unknown };
    expect(foreign.code).toBe("MEMORY_BLOCK_NOT_FOUND");
    expect(absent.code).toBe("MEMORY_BLOCK_NOT_FOUND");
    expect((absent as Error & { refusal?: unknown }).refusal).toMatchObject({
      kind: "input",
      code: "MEMORY_BLOCK_NOT_FOUND",
    });
    expect(foreign.message.replace("goal", "<label>")).toBe(
      absent.message.replace("plan", "<label>"),
    );
    expect(await blocks()).toEqual(before);
  });

  it("the create and update lines print the short id, and update accepts it and the full id", async () => {
    const created = await run([
      "block",
      "create",
      "--store",
      storePath,
      "--label",
      "goal",
      "--content",
      "ship the demo",
      "--limit",
      "48",
    ]);
    const id = (await blocks())[0]!.id;
    const short = id.split("-")[0]!;
    expect(short).toMatch(/^memblock_[0-9a-f]{8}$/u);
    expect(created.stdout).toBe(`block ${short} created (workspace/goal)\n`);
    const byShort = await run([
      "block",
      "update",
      short,
      "--store",
      storePath,
      "--content",
      "ship it",
    ]);
    expect(byShort.stdout).toBe(`block ${short} updated (workspace/goal)\n`);
    const byFull = await run([
      "block",
      "update",
      id,
      "--store",
      storePath,
      "--content",
      "ship it again",
    ]);
    expect(byFull.stdout).toBe(`block ${short} updated (workspace/goal)\n`);
    expect((await blocks())[0]).toMatchObject({ content: "ship it again", version: 3 });
  });

  it("with a block id, --label renames as before", async () => {
    const id = await create("goal", "ship the demo");
    await run(["block", "update", id, "--label", "plan", "--store", storePath]);
    expect((await blocks())[0]).toMatchObject({ label: "plan" });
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
