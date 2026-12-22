/**
 * v3 (fi-security F3 P3) through the operator command `omega memory delete <id> --verify --receipt-out <file>`: the file
 * the command writes is what an auditor archives, so its BYTES hold no free string of the erased record's provenance (a planted
 * source, session id, writer id, review id, time or note). A legitimate provenance still gives its source, time and gate status,
 * and a keyed pseudonym of each id in place of the id (v3.2 RCPT-1; see memory-command-v32-rcpt1.test.ts). Synthetic fixtures; canaries OME69HF_F3_*; no network.
 */
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileMemoryStore } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { memoryCommand, type MemoryCommandIo } from "./memory-command.js";

const PLANTS = {
  source: "OME69HF_F3_CLI_SOURCE planted in the source",
  writtenAt: "OME69HF_F3_CLI_WRITTEN_AT planted in the time",
  writerAgentId: "OME69HF_F3_CLI_WRITER planted in the writer id",
  sessionId: "OME69HF_F3_CLI_SESSION planted in the session id",
  reviewId: "OME69HF_F3_CLI_REVIEW planted in the review id",
  note: "OME69HF_F3_CLI_NOTE planted in the note",
};
const sha256 = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex");

let tmp: string;
let storePath: string;

beforeEach(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), "omega-ome69hf-f3-cli-"));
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

/** Writes through the store API: the operator `put` refuses an unknown source, a store API caller does not. */
async function putWithProvenance(provenance: Record<string, string>): Promise<string> {
  const store = new FileMemoryStore(storePath);
  const record = await store.put({
    scope: "workspace",
    workspaceId: "ws-f3",
    content: "Ana-f3-cli keeps a spare key under the third pot",
    importance: 0.5,
    tags: [],
    metadata: { provenance: { protocol: "omega-memory-provenance/v0", ...provenance } },
  });
  return record.id;
}

describe("v3 F3: omega memory delete --verify --receipt-out writes a content-free provenance", () => {
  it("holds no planted provenance text in the receipt file bytes or in the command output", async () => {
    const id = await putWithProvenance({ ...PLANTS });
    const receiptPath = path.join(tmp, "receipts", "erase.json");
    const out = await json([
      "delete",
      id,
      "--store",
      storePath,
      "--verify",
      "--receipt-out",
      receiptPath,
    ]);
    const bytes = await readFile(receiptPath, "utf8");
    expect(JSON.parse(bytes).found, "fixture: the record was found").toBe(true);
    for (const [name, text] of Object.entries(PLANTS)) {
      expect(bytes.includes(text), `the --receipt-out file holds the planted ${name}`).toBe(false);
      expect(
        JSON.stringify(out).includes(text),
        `the command output holds the planted ${name}`,
      ).toBe(false);
    }
  });

  it("writes the source, time and gate status of a legitimate provenance and a keyed pseudonym of each id", async () => {
    const ids = {
      writerAgentId: "agent-f3-cli",
      sessionId: "session-f3-cli",
      reviewId: "review-f3-cli",
    };
    const id = await putWithProvenance({
      source: "user",
      writtenAt: "2026-02-03T04:05:06.789Z",
      gateStatus: "admitted",
      ...ids,
      note: PLANTS.note,
    });
    const receiptPath = path.join(tmp, "erase.json");
    await json(["delete", id, "--store", storePath, "--verify", "--receipt-out", receiptPath]);
    const bytes = await readFile(receiptPath, "utf8");
    const provenance = JSON.parse(bytes).provenance;
    expect(provenance.source).toBe("user");
    expect(provenance.writtenAt).toBe("2026-02-03T04:05:06.789Z");
    expect(provenance.gateStatus).toBe("admitted");
    for (const [name, value] of Object.entries(ids)) {
      expect(provenance[name], `${name} is a 64-hex pseudonym`).toMatch(/^[0-9a-f]{64}$/);
      expect(provenance[name] === sha256(value), `${name} is the plain SHA-256 of the id`).toBe(
        false,
      );
      expect(bytes.includes(value), `the ${name} reached the file in clear`).toBe(false);
    }
    expect(bytes.includes(PLANTS.note)).toBe(false);
  });
});
