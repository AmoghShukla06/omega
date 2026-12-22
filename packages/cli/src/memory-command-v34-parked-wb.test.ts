/**
 * v3.4 (item parked, bar2-C2), through the operator command `omega memory delete <id> --verify --receipt-out <file>` on the default store
 * (a keyed file store, single-org): the erase verify reads parked records too. (cli-A) a parked same-scope peer whose tag holds the erased text gives
 * verified:false with a value-free reason, the parked peer is not written, and after its restore the receipt file still reads verified:false;
 * (cli-C) the erased target is parked and a live same-scope peer's tag holds its text: verified:false, the live peer is not written; (cli-D) control:
 * a parked same-scope peer with an unrelated tag verifies. Evidence class: deterministic fixtures through the public command (no model, no network);
 * canary ZZV34_PARKED_CLI_SYNTH_CANARY.
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileMemoryStore } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { memoryCommand, type MemoryCommandIo } from "./memory-command.js";

const TEXT = "Ana ZZV34_PARKED_CLI_SYNTH_CANARY private note";
const admin = { allTenants: true as const, actor: { userId: "fixture-administrator" } };

let tmp: string;
let storePath: string;
beforeEach(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), "omega-ome69v34-cli-parked-"));
  storePath = path.join(tmp, "memory.json");
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

async function run(args: string[]): Promise<{ readonly out: any; readonly text: string }> {
  const chunks: string[] = [];
  const io: MemoryCommandIo = {
    stdout: { write: (chunk: string) => chunks.push(chunk) },
    stdin: (async function* () {})(),
  };
  await memoryCommand([...args, "--json"], io);
  const text = chunks.join("");
  return { out: JSON.parse(text), text };
}
const putRecord = async (content: string, tags: string[] = []): Promise<string> =>
  (
    await run([
      "put",
      "--store",
      storePath,
      "--scope",
      "workspace",
      "--workspace-id",
      "ws-a",
      "--content",
      content,
      "--importance",
      "0.5",
      ...tags.flatMap((tag) => ["--tag", tag]),
    ])
  ).out.record.id as string;
const park = async (id: string): Promise<void> => {
  expect(
    await new FileMemoryStore(storePath).tombstone(id, { reason: "evict", ...admin }),
    "fixture: parked",
  ).toBeDefined();
};
const parkedEntry = async (id: string): Promise<string> =>
  JSON.stringify(
    (await new FileMemoryStore(storePath).listTombstones({ allTenants: true })).find(
      (t) => t.id === id,
    ) ?? null,
  );
const liveJson = async (id: string): Promise<string> => {
  const r = (await new FileMemoryStore(storePath).list(undefined, { allTenants: true })).find(
    (record) => record.id === id,
  );
  return JSON.stringify(
    r === undefined
      ? null
      : { content: r.content, tags: r.tags, scope: r.scope, workspaceId: r.workspaceId },
  );
};
async function verifiedErase(
  id: string,
): Promise<{ readonly receipt: any; readonly path: string }> {
  const receiptPath = path.join(tmp, `receipt-${id}.json`);
  const { out } = await run([
    "delete",
    id,
    "--store",
    storePath,
    "--verify",
    "--receipt-out",
    receiptPath,
  ]);
  return { receipt: out.receipt, path: receiptPath };
}
const valueFree = (reason: unknown, ids: string[]): string[] =>
  [TEXT, "ZZV34_PARKED_CLI_SYNTH_CANARY", ...ids].filter(
    (value) => typeof reason === "string" && reason.includes(value),
  );

describe("omega memory delete --verify: the erase verify reads parked records (v3.4 parked, CLI)", () => {
  it("[cli-A] a parked same-scope peer whose tag holds the erased text gives verified:false; after its restore the receipt file still reads false", async () => {
    const ana = await putRecord(TEXT),
      bo = await putRecord("Bo's note", [`quote: ${TEXT}`]);
    await park(bo);
    const entry = await parkedEntry(bo);
    const { receipt, path: receiptPath } = await verifiedErase(ana);
    expect(receipt.found).toBe(true);
    expect.soft(receipt.verified, "a parked peer tag holds the erased text").toBe(false);
    expect
      .soft(valueFree(receipt.auditVerificationReason, [ana, bo]), "the reason names a value")
      .toEqual([]);
    expect.soft(await parkedEntry(bo), "the erase wrote the parked entry").toBe(entry);
    const frozen = await readFile(receiptPath, "utf8");
    const restored = await new FileMemoryStore(storePath).restore(bo, admin);
    expect
      .soft(
        restored?.tags.some((tag) => tag.includes(TEXT)),
        "the restored tag holds the copy",
      )
      .toBe(true);
    expect.soft(await readFile(receiptPath, "utf8"), "the receipt file changed").toBe(frozen);
    expect.soft(JSON.parse(frozen).verified, "the receipt file reads verified:true").toBe(false);
  });

  it("[cli-C] the erased target is parked and a live same-scope peer tag holds its text: verified:false, the live peer is not written", async () => {
    const ana = await putRecord(TEXT),
      bo = await putRecord("Bo's note", [`quote: ${TEXT}`]);
    await park(ana);
    const before = await liveJson(bo);
    const { receipt } = await verifiedErase(ana);
    expect(receipt.found).toBe(true);
    expect.soft(receipt.verified, "a live peer tag holds the parked target's text").toBe(false);
    expect
      .soft(valueFree(receipt.auditVerificationReason, [ana, bo]), "the reason names a value")
      .toEqual([]);
    expect.soft(await liveJson(bo), "the erase wrote the live peer").toBe(before);
  });

  it("[cli-D control] a parked same-scope peer with an unrelated tag verifies and is not written", async () => {
    const ana = await putRecord(TEXT),
      bo = await putRecord("Bo's note", ["groceries"]);
    await park(bo);
    const entry = await parkedEntry(bo);
    const { receipt } = await verifiedErase(ana);
    expect.soft(receipt.verified, "a clean erase with an unrelated parked peer").toBe(true);
    expect.soft(await parkedEntry(bo), "the erase wrote the parked entry").toBe(entry);
  });
});
