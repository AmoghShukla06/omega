import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "../stores/memory.js";
import { ingestMemoryDocument } from "./pipeline.js";
import type { MemoryDocument } from "./types.js";

/**
 * round 5 (fi-security ca58011a): the benign set for the shared separator rule and the longer widening. Each
 * text is stored with no false refusal: separators the join reads across inside ordinary prose and CSV or markdown
 * tables near long base64 and hex runs, 6,000 and 8,000 character base64 blobs (not a JWT) with an invisible character,
 * and code with long string literals.
 */
const binding = { scope: "workspace" as const, workspaceId: "w1" };
function doc(text: string): MemoryDocument {
  return { id: "notes", text, binding, provenance: { sourceUri: "file:///notes.txt", channel: "upload", actor: "user:ana" } };
}
/** Deterministic bytes (no Math.random), as base64 and hex. */
function bytes(count: number, seed: number): Buffer {
  const out = Buffer.alloc(count);
  let state = seed;
  for (let k = 0; k < count; k += 1) { state = (state * 1103515245 + 12345) % 2147483648; out[k] = state >>> 16 & 0xff; }
  return out;
}
const b64 = (count: number, seed: number) => bytes(count, seed).toString("base64");
const hex = (count: number, seed: number) => bytes(count, seed).toString("hex");
const ZWSP = "​";

const BENIGN: Record<string, string> = {
  "prose with separators near hex and base64": `The release notes, as agreed; see [build 412] | "checksum" ${hex(32, 1)} + size 1,204 bytes, 'signed' by ops.\n`
    + `Attachment (${b64(300, 2)}) was verified; the mirror | "copy" [eu-west-1] + "copy" [us-east-2] matched ${hex(20, 3)}.`,
  "CSV with hex and base64 columns": ["id,name,digest,payload", ...Array.from({ length: 40 }, (_, i) => `${i},"item, ${i}",${hex(32, 10 + i)},${b64(120, 60 + i)}`)].join("\n"),
  "markdown table with base64 cells": ["| file | sha256 | preview |", "| --- | --- | --- |", ...Array.from({ length: 30 }, (_, i) => `| part-${i}.bin | ${hex(32, 100 + i)} | ${b64(90, 200 + i)} |`)].join("\n"),
  "6,000-character base64 blob with a ZWSP, wrapped at 76": `Attachment:\n${(b64(4500, 7).slice(0, 3000) + ZWSP + b64(4500, 7).slice(3000)).match(/[^]{1,76}/g)!.join("\n")}\nEnd of attachment.`,
  "8,000-character base64 blob with a ZWSP, one line": `Attachment: ${b64(6000, 8).slice(0, 7900)}${ZWSP}${b64(6000, 8).slice(7900)} (end).`,
  "8,000-character base64 blob, blank-line separated halves, a U+2060": `Data:\n\n${b64(3000, 9)}\n\n${b64(3000, 10).slice(0, 2000)}⁠${b64(3000, 10).slice(2000)}\n\nDone.`,
  "code with long string literals": [
    "const FIXTURE = \"" + b64(600, 11) + "\";",
    "const ROWS = [\"alpha, beta\", \"gamma | delta\", '" + hex(64, 12) + "', `" + b64(200, 13) + "`];",
    "function check(input: string): boolean { return input.length > 0 && input !== \"" + hex(40, 14) + "\"; }"
  ].join("\n")
};

describe("round 5 benign: separators near long runs, long base64 blobs, code literals", () => {
  for (const [name, text] of Object.entries(BENIGN)) {
    it(`${name} is stored`, async () => {
      const store = new InMemoryMemoryStore({ writeGate: false });
      await ingestMemoryDocument(doc(text), { store });
      expect((await store.list()).length).toBeGreaterThan(0);
    }, 60_000);
  }
});
