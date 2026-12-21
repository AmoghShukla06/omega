/**
 * v3.2 (RED), item resid-N2N4 (ruling A.4 of FISEC-RULINGS-V32) through the operator command
 * `omega memory delete <id> --verify --receipt-out <file>` on the default store (a file store, single-org): when the erased record is NOT
 * live at the call, a live record in the same scope whose tag names the erased id (and quotes its text) keeps the receipt at verified:false,
 * with one value-free reason, and the command writes nothing to that record. Cases: (cli-1) the record was plain-deleted before the verified
 * erase; (cli-2) a retry after a first verified erase that gave verified:false over the tag copy; (cli-3) an id no record ever held, named
 * by a live tag. Positive controls (pass at the start head and at the fixed head): (cli-4) an unissued id nothing names verifies and the
 * summary reads 'not found (already absent)'; (cli-5) a plain-deleted record that no live record names verifies.
 * Evidence class: deterministic fixtures through the public command (no model, no network); canaries OME69V32_CLI_*.
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileMemoryStore } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { memoryCommand, type MemoryCommandIo } from "./memory-command.js";

const TEXT = "Ana lives at 12 Quay Lane OME69V32_CLI_TEXT";
const ABSENT = "mem-unissued-v32-cli";

let tmp: string;
let storePath: string;

beforeEach(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), "omega-ome69v32-cli-"));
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
const json = async (args: string[]): Promise<any> => (await run(args)).out;

const putRecord = (content: string, tags: string[] = []) =>
  json([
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
  ]);

/** The stored JSON of one record and of its op-log entries, read through a fresh store object. */
async function held(id: string): Promise<{ readonly record: string; readonly entries: string }> {
  const store = new FileMemoryStore(storePath);
  return {
    record: JSON.stringify(
      (await store.list(undefined, { allTenants: true })).find((record) => record.id === id) ??
        null,
    ),
    entries: JSON.stringify(
      (await store.listOperations()).filter((operation) => operation.memoryId === id),
    ),
  };
}

async function verifiedErase(
  id: string,
  receiptName: string,
): Promise<{ readonly receipt: any; readonly summary: string; readonly bytes: string }> {
  const receiptPath = path.join(tmp, receiptName);
  const { out, text } = await run([
    "delete",
    id,
    "--store",
    storePath,
    "--verify",
    "--receipt-out",
    receiptPath,
  ]);
  return { receipt: out.receipt, summary: text, bytes: await readFile(receiptPath, "utf8") };
}

/** Labels of what the receipt's reason names: value-free. */
function named(receipt: any, secrets: Readonly<Record<string, string>>): string[] {
  const reason =
    typeof receipt.auditVerificationReason === "string" ? receipt.auditVerificationReason : "";
  return Object.entries(secrets)
    .filter(([, value]) => reason.includes(value))
    .map(([label]) => label);
}

async function expectFailClosed(
  receipt: any,
  tagId: string,
  before: { readonly record: string; readonly entries: string },
  secrets: Readonly<Record<string, string>>,
  what: string,
) {
  expect
    .soft(
      receipt.verified,
      `${what}: the receipt reads verified:true while a live record in the same scope names the erased id`,
    )
    .toBe(false);
  expect
    .soft(
      typeof receipt.auditVerificationReason === "string" &&
        receipt.auditVerificationReason.length > 0,
      `${what}: the receipt gives no reason`,
    )
    .toBe(true);
  expect.soft(named(receipt, secrets), `${what}: the reason names a value`).toEqual([]);
  const after = await held(tagId);
  expect
    .soft(
      after.record === before.record,
      `${what}: the command wrote or erased the live tag record`,
    )
    .toBe(true);
  expect
    .soft(
      after.entries === before.entries,
      `${what}: the command wrote the live tag record's op entries`,
    )
    .toBe(true);
}

describe("v3.2 resid-N2N4: omega memory delete --verify of an id that is not live", () => {
  it("[cli-1 plain-delete then verified erase] a live same-workspace tag naming the erased id and text keeps the receipt verified:false, and is not written", async () => {
    const ana = (await putRecord(TEXT)).record;
    const bo = (await putRecord("an unrelated note", [`see ${ana.id}: ${TEXT}`])).record;
    expect(
      (await json(["delete", ana.id, "--store", storePath])).deleted,
      "fixture: the plain delete",
    ).toBe(true);
    const before = await held(bo.id);
    expect(before.record, "fixture: the tag record is live and names the erased id").toContain(
      ana.id,
    );
    const { receipt } = await verifiedErase(ana.id, "n1.json");
    expect.soft(receipt.found, "fixture: the erased record is not live").toBe(false);
    await expectFailClosed(
      receipt,
      bo.id,
      before,
      {
        "the erased id": ana.id,
        "the erased text": TEXT,
        "the tag record id": bo.id,
        "a workspace": "ws-a",
      },
      "plain delete then --verify",
    );
  });

  it("[cli-2 retry] the first --verify gives verified:false over a tag copy; the retry (found:false) stays verified:false", async () => {
    const ana = (await putRecord(TEXT)).record;
    const bo = (await putRecord("an unrelated note", [`see ${ana.id}: ${TEXT}`])).record;
    const first = await verifiedErase(ana.id, "first.json");
    expect(
      first.receipt,
      "fixture: the first erase finds the live record and counts the tag copy",
    ).toMatchObject({ found: true, verified: false });
    const before = await held(bo.id);
    const { receipt } = await verifiedErase(ana.id, "retry.json");
    expect.soft(receipt.found, "fixture: the retry finds no live record").toBe(false);
    await expectFailClosed(
      receipt,
      bo.id,
      before,
      {
        "the erased id": ana.id,
        "the erased text": TEXT,
        "the tag record id": bo.id,
        "a workspace": "ws-a",
      },
      "retry",
    );
  });

  it("[cli-3 unissued id] a live tag naming an id no record held keeps the receipt verified:false, and is not written", async () => {
    const bo = (await putRecord("an unrelated note", [`see ${ABSENT}`])).record;
    const before = await held(bo.id);
    const { receipt } = await verifiedErase(ABSENT, "absent.json");
    expect.soft(receipt.found, "fixture: the id was not issued").toBe(false);
    await expectFailClosed(
      receipt,
      bo.id,
      before,
      { "the erased id": ABSENT, "the tag record id": bo.id, "a workspace": "ws-a" },
      "unissued id",
    );
  });

  it("[cli-4 control] an unissued id that no tag or fact names verifies, and the summary reads 'not found (already absent)'", async () => {
    await putRecord("an unrelated note", ["unrelated"]);
    const receiptPath = path.join(tmp, "control.json");
    const chunks: string[] = [];
    const io: MemoryCommandIo = {
      stdout: { write: (chunk: string) => chunks.push(chunk) },
      stdin: (async function* () {})(),
    };
    await memoryCommand(
      ["delete", ABSENT, "--store", storePath, "--verify", "--receipt-out", receiptPath],
      io,
    );
    expect(
      JSON.parse(await readFile(receiptPath, "utf8")),
      "an absent id nothing names did not verify",
    ).toMatchObject({ found: false, verified: true });
    expect(chunks.join("")).toContain("not found (already absent)");
  });

  it("[cli-5 control] a plain-deleted record that no live record names verifies", async () => {
    const ana = (await putRecord(TEXT)).record;
    await putRecord("an unrelated note", ["unrelated"]);
    expect(
      (await json(["delete", ana.id, "--store", storePath])).deleted,
      "fixture: the plain delete",
    ).toBe(true);
    // v3.8 H3/H4: the 521a7cdd assertion, byte for byte (an un-edit; was verified:false under 0537f419 V3 + f3235d83, unplaced). fi-security f3235d83 #1
    // (allowed refinement) + 28d5a8be + 3a107e45 Q2 + 57657cd9 R2: the single-org file store with no organization anywhere places the id from its OWN newest
    // store-written record.delete (workspace scope, bound id ws-a, owner "" compared exactly; not import-marked; no newer delete), so the retry scrubs and
    // verifies (the title's REL parity). Conditions 1-4 and the paired negatives: memory-command-v38h4-r2.test.ts.
    expect(
      (await verifiedErase(ana.id, "c5.json")).receipt,
      "a legitimate retry did not verify",
    ).toMatchObject({ found: false, verified: true });
  });
});
