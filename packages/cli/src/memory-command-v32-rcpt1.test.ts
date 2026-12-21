/**
 * v3.2 (RED agent, item RCPT-1; fi-security ruling C) through the operator command `omega memory delete <id> --verify --receipt-out <file>`.
 * The command opens the default FileMemoryStore, sealed under a keyfile beside the store: a KEYED store. The receipt file an auditor archives
 * carries the writer, session and review ids of the erased record only as an HMAC under an erasure subkey of the store's data key: not the plain
 * SHA-256 of the id (a dictionary of guesses recovers nothing), different for two stores with different keys, equal for one store and one id.
 * Evidence class: deterministic fixtures through the operator command (no model, no network). At the start head the file holds the plain SHA-256.
 * The existing expectation that changes with this rule: memory-command-hf-f3.test.ts "writes the source, time and gate status of a legitimate
 * provenance and a digest of each id" expects sha256(id) from this keyed store.
 */
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileMemoryStore } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { memoryCommand, type MemoryCommandIo } from "./memory-command.js";

const NAMES = ["writerAgentId", "sessionId", "reviewId"] as const;
const IDS = {
  writerAgentId: "agent-v32-cli-writer",
  sessionId: "dob:1987-06-23",
  reviewId: "review-v32-cli-gate",
};
const sha256 = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex");

let tmp: string;
beforeEach(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), "omega-ome69v32-rcpt1-cli-"));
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

/** A fresh keyed store (its own random keyfile beside it) with one record carrying `ids`; the command erases it and the receipt file is read back. */
async function eraseOnNewStore(
  name: string,
  ids: Record<string, string>,
): Promise<{ readonly file: Record<string, any>; readonly bytes: string; readonly out: any }> {
  const storePath = path.join(tmp, name, "memory.json");
  const store = new FileMemoryStore(storePath);
  const record = await store.put({
    scope: "workspace",
    workspaceId: "ws-v32",
    content: "Ana-v32-cli keeps a spare key under the third pot",
    importance: 0.5,
    tags: [],
    metadata: {
      provenance: {
        protocol: "omega-memory-provenance/v0",
        source: "user",
        writtenAt: "2026-02-03T04:05:06.789Z",
        gateStatus: "admitted",
        ...ids,
      },
    },
  });
  const receiptPath = path.join(tmp, name, "erase.json");
  const out = await json([
    "delete",
    record.id,
    "--store",
    storePath,
    "--verify",
    "--receipt-out",
    receiptPath,
  ]);
  const bytes = await readFile(receiptPath, "utf8");
  expect(JSON.parse(bytes).found, "fixture: the record was found").toBe(true);
  return { file: JSON.parse(bytes), bytes, out };
}

describe("RCPT-1 omega memory delete --verify --receipt-out (keyed default file store): provenance ids are keyed pseudonyms", () => {
  it("RCPT-1 cli keyed: each id in the receipt file is 64 hex that is not the plain SHA-256 of the id, and no id is in clear", async () => {
    const { file, bytes, out } = await eraseOnNewStore("one", IDS);
    for (const provenance of [file.provenance, out.receipt?.provenance ?? out.provenance].filter(
      (value) => value !== undefined,
    )) {
      for (const name of NAMES) {
        expect(provenance[name], `${name} is present as a pseudonym on a keyed store`).toMatch(
          /^[0-9a-f]{64}$/,
        );
        expect
          .soft(
            provenance[name] === sha256(IDS[name]),
            `${name} in the command's receipt is the plain SHA-256 of the id`,
          )
          .toBe(false);
      }
    }
    for (const id of Object.values(IDS))
      expect.soft(bytes.includes(id), "an id reached the receipt file in clear").toBe(false);
  });

  it("RCPT-1 cli keyed: a dictionary of plain SHA-256 guesses (dob:YYYY-MM-DD) recovers no id from the receipt file", async () => {
    const { bytes } = await eraseOnNewStore("one", IDS);
    const guesses = new Set<string>(Object.values(IDS).map(sha256));
    for (let year = 1985; year <= 1990; year += 1)
      for (let month = 1; month <= 12; month += 1)
        for (let day = 1; day <= 31; day += 1) {
          guesses.add(
            sha256(`dob:${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`),
          );
        }
    expect
      .soft(
        [...guesses].some((digest) => bytes.includes(digest)),
        "a guessed SHA-256 matches a digest in the receipt file",
      )
      .toBe(false);
  });

  it("RCPT-1 cli keyed: two stores with two keys give different digests for the same ids", async () => {
    const one = await eraseOnNewStore("one", IDS),
      two = await eraseOnNewStore("two", IDS);
    for (const name of NAMES) {
      expect(one.file.provenance[name], `${name} is present`).toMatch(/^[0-9a-f]{64}$/);
      expect(two.file.provenance[name], `${name} is present`).toMatch(/^[0-9a-f]{64}$/);
      expect
        .soft(
          one.file.provenance[name] === two.file.provenance[name],
          `${name} is equal under two different keyfiles`,
        )
        .toBe(false);
    }
  });

  it("v32 positive control RCPT-1 cli keyed: the source, time and gate status stay in the receipt file", async () => {
    const { file } = await eraseOnNewStore("one", IDS);
    expect(file.provenance.source).toBe("user");
    expect(file.provenance.writtenAt).toBe("2026-02-03T04:05:06.789Z");
    expect(file.provenance.gateStatus).toBe("admitted");
  });
});
