/**
 * v3.2 (RED agent, item RCPT-2) through the operator command `omega memory delete <id> --verify --receipt-out <file>`: provenance.writtenAt in
 * the receipt file is normalised with new Date(x).toISOString(): an unreadable value is absent, a readable one is the canonical ISO string (not
 * the input as written). Rule and inputs as in packages/memory/src/memory-erasure-v32-rcpt2.test.ts. Evidence class: deterministic fixtures
 * through the operator command (no model, no network).
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileMemoryStore } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { memoryCommand, type MemoryCommandIo } from "./memory-command.js";

const CANONICAL = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
let tmp: string;
let at = 0;
beforeEach(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), "omega-ome69v32-rcpt2-cli-"));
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

/** The receipt file's provenance.writtenAt after the command erased a record whose provenance holds `writtenAt`. */
async function writtenAtOf(writtenAt: string): Promise<unknown> {
  at += 1;
  const storePath = path.join(tmp, `s${at}`, "memory.json");
  const record = await new FileMemoryStore(storePath).put({
    scope: "workspace",
    workspaceId: "ws-v32",
    content: "Ana-v32-cli-rcpt2 keeps a spare key under the third pot",
    importance: 0.5,
    tags: [],
    metadata: { provenance: { protocol: "omega-memory-provenance/v0", source: "user", writtenAt } },
  });
  const receiptPath = path.join(tmp, `s${at}`, "erase.json");
  await json(["delete", record.id, "--store", storePath, "--verify", "--receipt-out", receiptPath]);
  const file = JSON.parse(await readFile(receiptPath, "utf8"));
  expect(file.found, "fixture: the record was found").toBe(true);
  return file.provenance?.writtenAt;
}

const normalised = [
  ["a numeric offset", "2026-01-01T00:00:00+05:30"],
  ["no millisecond digits", "2026-02-03T04:05:06Z"],
  ["a nine-digit fraction", "2026-01-01T00:00:00.123456789Z"],
  ["a negative offset of 23:59", "2026-01-01T00:00:00-23:59"],
] as const;
const shifted = [
  ["a day the month does not have", "2026-02-30T00:00:00Z"],
  ["an hour of 24", "2026-01-01T24:00:00Z"],
] as const;
const unreadable = [
  ["month 13", "2026-13-45T99:99:99Z"],
  ["a planted tail", "2026-01-01T00:00:00Z and a planted tail"],
  ["words", "Jan 1 2026"],
] as const;

describe("RCPT-2 omega memory delete --verify --receipt-out: provenance.writtenAt is normalised with toISOString", () => {
  for (const [label, input] of normalised) {
    it(`RCPT-2 cli: ${label} (${input}) reaches the receipt file as the canonical ISO string, not verbatim`, async () => {
      expect(
        Number.isFinite(new Date(input).getTime()),
        "fixture: the engine reads the input",
      ).toBe(true);
      expect
        .soft(await writtenAtOf(input), `writtenAt ${JSON.stringify(input)} was not normalised`)
        .toBe(new Date(input).toISOString());
    });
  }
  for (const [label, input] of shifted) {
    it(`RCPT-2 cli: ${label} (${input}) is not passed through verbatim: the canonical string or absent`, async () => {
      const held = await writtenAtOf(input);
      expect
        .soft(
          held === input,
          `writtenAt ${JSON.stringify(input)} reached the receipt file verbatim`,
        )
        .toBe(false);
      expect
        .soft(
          held === undefined || held === new Date(input).toISOString(),
          "writtenAt is neither absent nor the canonical string",
        )
        .toBe(true);
    });
  }
  for (const [label, input] of unreadable) {
    it(`v32 positive control RCPT-2 cli: ${label} (${input}) is not a date, so writtenAt is absent from the receipt file`, async () => {
      expect(await writtenAtOf(input)).toBeUndefined();
    });
  }
  it("v32 positive control RCPT-2 cli: an already canonical timestamp is kept as it is", async () => {
    const held = await writtenAtOf("2026-02-03T04:05:06.789Z");
    expect(held).toBe("2026-02-03T04:05:06.789Z");
    expect(typeof held === "string" && CANONICAL.test(held)).toBe(true);
  });
});
