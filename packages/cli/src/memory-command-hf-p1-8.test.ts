/**
 * P1-8 through the operator command `omega memory delete <id> --verify --receipt-out <file>`: the file the command
 * writes is the durable erasure proof an auditor archives, so its BYTES must hold no erased content in clear (no text,
 * no tag, no provenance note), and the erase must not verify while a tag of another record in the erased record's own
 * scope still quotes the erased text. A clean erase still verifies (control).
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { memoryCommand, type MemoryCommandIo } from "./memory-command.js";

const TEXT = "Ana-p18-cli lives at 12 Quay Lane";
const TAG = "ana-p18-cli-private-tag";
const NOTE = "ana-p18-cli-provenance-note";

let tmp: string;
let storePath: string;

beforeEach(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), "omega-ome69hf-p1-8-cli-"));
  storePath = path.join(tmp, "memory.json");
});

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

async function json(args: string[]): Promise<any> {
  const chunks: string[] = [];
  const io: MemoryCommandIo = {
    stdout: { write: (chunk: string) => chunks.push(chunk) },
    stdin: (async function* () {})(),
  };
  await memoryCommand([...args, "--json"], io);
  return JSON.parse(chunks.join(""));
}

const putAna = () =>
  json([
    "put",
    "--store",
    storePath,
    "--scope",
    "workspace",
    "--workspace-id",
    "ws-a",
    "--content",
    TEXT,
    "--importance",
    "0.5",
    "--tag",
    TAG,
    "--provenance-source",
    "user",
    "--provenance-note",
    NOTE,
  ]);

/** Which erased values the given bytes hold in clear: a list of value-free labels. */
function leaks(bytes: string): string[] {
  return [
    ...(bytes.includes(TEXT) ? ["the erased text"] : []),
    ...(bytes.includes(TAG) ? ["the erased record's tag"] : []),
    ...(bytes.includes(NOTE) ? ["the erased record's provenance note"] : []),
  ];
}

describe("P1-8: omega memory delete --verify --receipt-out", () => {
  it("writes a receipt file whose bytes hold no erased text, tag or provenance note, and a clean erase verifies", async () => {
    const ana = await putAna();
    expect(ana.record.tags, "fixture: the record carries its tag").toEqual([TAG]);
    const receiptPath = path.join(tmp, "receipts", "erase.json");
    const out = await json([
      "delete",
      ana.record.id,
      "--store",
      storePath,
      "--verify",
      "--receipt-out",
      receiptPath,
    ]);
    const bytes = await readFile(receiptPath, "utf8");
    expect(leaks(bytes), "P1-8(c): the --receipt-out file holds erased content in clear").toEqual(
      [],
    );
    expect(
      leaks(JSON.stringify(out)),
      "P1-8(c): the command's JSON output holds erased content in clear",
    ).toEqual([]);
    expect(JSON.parse(bytes).verified, "control: a clean erase verifies").toBe(true);
    expect(JSON.parse(bytes).found, "control: the erased record was found").toBe(true);
  });

  it("does not verify while a tag of another record in the same workspace quotes the erased text", async () => {
    const ana = await putAna();
    await json([
      "put",
      "--store",
      storePath,
      "--scope",
      "workspace",
      "--workspace-id",
      "ws-a",
      "--content",
      "an unrelated note",
      "--importance",
      "0.5",
      "--tag",
      TEXT,
    ]);
    const receiptPath = path.join(tmp, "erase.json");
    await json([
      "delete",
      ana.record.id,
      "--store",
      storePath,
      "--verify",
      "--receipt-out",
      receiptPath,
    ]);
    const receipt = JSON.parse(await readFile(receiptPath, "utf8"));
    expect(
      receipt.verified,
      "P1-8: verified:true while a tag of another record in the erased record's own scope holds the erased text",
    ).toBe(false);
    expect(
      leaks(JSON.stringify(receipt)),
      "P1-8(c): the --receipt-out file holds erased content in clear",
    ).toEqual([]);
  });
});
