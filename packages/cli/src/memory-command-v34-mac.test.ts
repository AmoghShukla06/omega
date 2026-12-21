/**
 * v3.4 (RED), item "mac" = P2 bar4-C2 / bar2-C3 (REVIEW-17722) through the operator command
 * `omega memory delete <id> --verify --receipt-out <file>` on the default store (a FileMemoryStore sealed under a keyfile beside it: KEYED).
 * The erased record is user-scope of owner-a; a live peer of the SAME owner in agent scope holds {memoryId: <erased id>, text: <erased text>}
 * (or {memoryId, field: "content", text}) in its metadata. At the start head the keyed MAC compares only an {id, content} object, so the receipt
 * file reads verified:true while the peer keeps the id and the text. Required at the fixed head: NEVER verified:true while the id or text is
 * left, AND the other-scope peer is NOT written (record and op-log entries byte-identical: a cross-scope write is the forbidden P1-1; ruling A.1).
 * Control: a peer that holds nothing of the erased record verifies. Deterministic fixtures, synthetic canary ZZV34_MAC_*; no network.
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileMemoryStore } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { memoryCommand, type MemoryCommandIo } from "./memory-command.js";

const SECRET = "Ana ZZV34_MAC_CLI_SYNTH_CANARY private note";
let tmp: string;
let storePath: string;
beforeEach(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), "omega-ome69v34-mac-cli-"));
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

type Shape = "flat" | "quote" | "field" | "none";
const quoteOf = (shape: Shape, id: string): Record<string, unknown> =>
  shape === "flat"
    ? { memoryId: id, text: SECRET }
    : shape === "quote"
      ? { quote: { memoryId: id, text: SECRET } }
      : shape === "field"
        ? { quote: { memoryId: id, field: "content", text: SECRET } }
        : { note: "nothing of Ana" };

async function run(withOrg: boolean, shape: Shape) {
  const store = new FileMemoryStore(storePath);
  const org = withOrg ? { orgId: "org-a" } : {};
  const ana = await store.put({
    ...org,
    ownerId: "owner-a",
    scope: "user",
    content: SECRET,
    tags: [],
    importance: 0.5,
  } as Parameters<FileMemoryStore["put"]>[0]);
  const peer = await store.put({
    ...org,
    ownerId: "owner-a",
    agentId: "agent-a",
    scope: "agent",
    content: "Bo quotes Ana",
    tags: [],
    importance: 0.5,
    metadata: quoteOf(shape, ana.id),
  } as Parameters<FileMemoryStore["put"]>[0]);
  const before = await held(peer.id);
  const receiptPath = path.join(tmp, "erase.json");
  const out = await json([
    "delete",
    ana.id,
    "--store",
    storePath,
    "--verify",
    "--receipt-out",
    receiptPath,
  ]);
  const file = JSON.parse(await readFile(receiptPath, "utf8"));
  const after = await held(peer.id);
  return { anaId: ana.id, out, file, before, after };
}

describe("v3.4 mac (bar4-C2) cli default keyed File: a same-owner agent-scope peer holding {memoryId, text} of the erased user-scope record", () => {
  for (const withOrg of [false, true])
    for (const shape of ["flat", "quote", "field"] as const) {
      it(`mac cli keyed ${withOrg ? "org-a" : "no-org"} ${shape}: never verified:true while the id or text is left, and the peer is not written`, async () => {
        const result = await run(withOrg, shape);
        expect(result.file.found, "fixture: the erased record was found").toBe(true);
        expect
          .soft(
            result.after.record,
            "the other-scope peer's record was written (a cross-scope write, P1-1)",
          )
          .toBe(result.before.record);
        expect
          .soft(
            result.after.entries,
            "the other-scope peer's op-log entries were written (a cross-scope write, P1-1)",
          )
          .toBe(result.before.entries);
        const left = [result.after.record, result.after.entries].some(
          (text) => text.includes(result.anaId) || text.includes(SECRET),
        );
        if (left) {
          expect
            .soft(
              result.file.verified,
              "the receipt file reads verified:true while the other-scope peer keeps the erased id and text",
            )
            .not.toBe(true);
          expect
            .soft(
              result.out.receipt?.verified,
              "the printed receipt reads verified:true while the other-scope peer keeps the erased id and text",
            )
            .not.toBe(true);
        }
      });
    }
  it("mac cli control: a same-owner agent-scope peer that holds nothing of the erased record verifies", async () => {
    const result = await run(false, "none");
    expect(result.file.verified).toBe(true);
    expect(result.after).toEqual(result.before);
  });
});
