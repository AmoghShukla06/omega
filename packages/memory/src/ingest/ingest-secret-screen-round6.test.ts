import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore } from "../stores/memory.js";
import { ingestChunkedDocument, ingestMemoryDocument } from "./pipeline.js";
import { jwtOf } from "./ingest-secret-screen-round4-sweep.test-support.js";
import { screensRefuse } from "./ingest-secret-screen-round5.test-support.js";
import { byNameJwtText, columnJwtText, type FoldMark } from "./ingest-secret-screen-round6.test-support.js";
import type { MemoryChunk, MemoryDocument } from "./types.js";

/**
 * round 6 (fi-security 8b981305, JW-1): the column and `name: value` views (view 4) are read over the fold of
 * the whole text as well, so one fullwidth letter in a token laid out over table rows or far-apart `name: value` lines
 * does not cut the join. Each RED refuses the whole call with nothing stored. Synthetic test keys only.
 */

const binding = { scope: "workspace" as const, workspaceId: "w1" };
const FRAGMENTS = [800, 1500].map((n) => jwtOf(n).slice(60, 80));

function newStore() {
  const store = new InMemoryMemoryStore({ writeGate: false });
  return { store, put: vi.spyOn(store, "put") };
}
afterEach(() => { vi.restoreAllMocks(); });
async function expectRefused(run: () => Promise<unknown>, store: InMemoryMemoryStore, put: { mock: { calls: unknown[] } }): Promise<void> {
  let caught: { code?: string; message?: string; details?: unknown } | undefined;
  try { await run(); } catch (error) { caught = { code: (error as { code?: string }).code, message: (error as Error).message, details: (error as { details?: unknown }).details }; }
  expect(caught?.code).toBe("MEMING_WRITE_BLOCKED");
  const text = JSON.stringify(caught);
  for (const fragment of FRAGMENTS) expect(text).not.toContain(fragment);
  expect(put.mock.calls).toHaveLength(0);
  expect(await store.list()).toHaveLength(0);
}
function doc(text: string, sourceUri = "file:///notes.csv"): MemoryDocument {
  return { id: "notes", text, binding, provenance: { sourceUri, channel: "upload", actor: "user:ana" } };
}
const PLAIN = "The deploy job uploads the build every night and posts a summary to the channel.";
function callerChunk(text: string): MemoryChunk {
  return { id: "notes#0", documentId: "notes", index: 0, total: 1, text, headingPath: [], charStart: 0, charEnd: text.length, tokenEstimate: 10,
    contentHash: "0".repeat(64), binding, provenance: doc(text).provenance, tags: [], format: "prose", boundary: "paragraph", rendered: false, metadata: {} } as unknown as MemoryChunk;
}
const DECLARED = { format: "prose", formatEvidence: "declared", formatReason: "test" } as never;
/** A mark in the header (`eyJ` + 2) and one in the payload. */
const AT = { 800: [5, 300], 1500: [5, 900] } as const;

describe("JW-1: a JWT down a table column, 20 rows, one fullwidth letter", () => {
  for (const length of [800, 1500] as const) {
    for (const at of AT[length]) {
      it(`${length} chars, the letter at ${at}: ingestChunkedDocument refuses`, async () => {
        const { store, put } = newStore();
        await expectRefused(() => ingestChunkedDocument(doc(PLAIN), [callerChunk(columnJwtText(length, 20, "fullwidth", at))], { store }, DECLARED), store, put);
      });
      it(`${length} chars, the letter at ${at}: ingestMemoryDocument refuses`, async () => {
        const { store, put } = newStore();
        await expectRefused(() => ingestMemoryDocument(doc(columnJwtText(length, 20, "fullwidth", at)), { store }), store, put);
      });
    }
  }
  for (const delimiter of ["\t", "|", ";"]) {
    it(`1500 chars, delimiter ${JSON.stringify(delimiter)}, the letter in the header: refused`, async () => {
      const { store, put } = newStore();
      await expectRefused(() => ingestChunkedDocument(doc(PLAIN), [callerChunk(columnJwtText(1500, 20, "fullwidth", 5, delimiter))], { store }, DECLARED), store, put);
    });
  }
});

describe("JW-1: a fullwidth delimiter or a U+2028 row break in one row (the raw split reads another cell count)", () => {
  for (const length of [800, 1500]) {
    it(`${length} chars, a fullwidth comma in one row: refused`, async () => {
      const text = columnJwtText(length, 20, "none", 0).split("\n").map((line, row) => row === 10 ? line.replace(",", "，") : line).join("\n");
      const { store, put } = newStore();
      await expectRefused(() => ingestChunkedDocument(doc(PLAIN), [callerChunk(text)], { store }, DECLARED), store, put);
    });
    it(`${length} chars, a U+2028 between two rows: refused`, async () => {
      const lines = columnJwtText(length, 20, "none", 0).split("\n");
      const text = [...lines.slice(0, 10), `${lines[10]} ${lines[11]}`, ...lines.slice(12)].join("\n");
      const { store, put } = newStore();
      await expectRefused(() => ingestChunkedDocument(doc(PLAIN), [callerChunk(text)], { store }, DECLARED), store, put);
    });
  }
});

describe("JW-1: `name: value` lines by name, far apart (six other lines between), one fullwidth letter", () => {
  for (const length of [800, 1500] as const) {
    for (const at of AT[length]) {
      it(`${length} chars, the letter at ${at}: both APIs refuse`, async () => {
        const text = byNameJwtText(length, 20, "fullwidth", at);
        const chunked = newStore();
        await expectRefused(() => ingestChunkedDocument(doc(PLAIN, "file:///notes.txt"), [callerChunk(text)], { store: chunked.store }, DECLARED), chunked.store, chunked.put);
        const whole = newStore();
        await expectRefused(() => ingestMemoryDocument(doc(text, "file:///notes.txt"), { store: whole.store }), whole.store, whole.put);
      });
    }
  }
});

describe("JW-1 controls: the same layouts with an invisible character, and with no changed character", () => {
  for (const mark of ["zwsp", "u2060", "none"] as FoldMark[]) {
    for (const length of [800, 1500] as const) {
      it(`${mark}, ${length} chars: the column and the name: value layouts are refused`, async () => {
        for (const at of AT[length]) {
          expect(screensRefuse(columnJwtText(length, 20, mark, at))).toBe(true);
          expect(screensRefuse(byNameJwtText(length, 20, mark, at))).toBe(true);
        }
        const { store, put } = newStore();
        await expectRefused(() => ingestChunkedDocument(doc(PLAIN), [callerChunk(columnJwtText(length, 20, mark, AT[length][1]))], { store }, DECLARED), store, put);
      });
    }
  }
});

/** Deterministic bytes (no Math.random), as base64 and hex. */
function bytes(count: number, seed: number): Buffer {
  const out = Buffer.alloc(count);
  let state = seed;
  for (let k = 0; k < count; k += 1) { state = (state * 1103515245 + 12345) % 2147483648; out[k] = state >>> 16 & 0xff; }
  return out;
}
const b64 = (count: number, seed: number) => bytes(count, seed).toString("base64");
const hex = (count: number, seed: number) => bytes(count, seed).toString("hex");
const NOTES = ["the nightly build (eu-west-1)", "the release mirror (us-east-2)", "the archive copy (cold storage)", "the audit snapshot (weekly)"];

const BENIGN: Record<string, string> = {
  "CSV, base64 and hex columns, fullwidth header letters": ["ｉd,ｄigest,ｐayload,note", ...Array.from({ length: 40 }, (_, i) => `${i},${hex(32, 10 + i)},${b64(90, 60 + i)},${NOTES[i % 4]}`)].join("\n"),
  "CSV, base64 column, accented header letters": ["identité,empreinte,données", ...Array.from({ length: 40 }, (_, i) => `${i},${hex(20, 200 + i)},${b64(60, 300 + i)}`)].join("\n"),
  "markdown table, base64 and hex columns, fullwidth header": ["| ｎａｍｅ | ｃｈｅｃｋｓｕｍ | ｂｌｏｂ |", "| --- | --- | --- |", ...Array.from({ length: 30 }, (_, i) => `| item ${i} | ${hex(32, 400 + i)} | ${b64(72, 500 + i)} |`)].join("\n"),
  "TSV, base64 column, fullwidth and accented header": ["ｓｈａ\tcafé\tnote", ...Array.from({ length: 30 }, (_, i) => `${hex(20, 600 + i)}\t${b64(48, 700 + i)}\t${NOTES[i % 4]}`)].join("\n"),
  "key: value config, repeated keys far apart": Array.from({ length: 25 }, (_, i) => [`checksum: ${hex(32, 800 + i)}`, `payload: ${b64(60, 900 + i)}`, `région: eu-west-${i % 3}`, `owner: team ${i}`, `note: ${NOTES[i % 4]}`].join("\n")).join("\n\n"),
  "key: value config with fullwidth colons and repeated keys": Array.from({ length: 25 }, (_, i) => [`checksum： ${hex(32, 1000 + i)}`, `payload： ${b64(60, 1100 + i)}`, `owner: team ${i}`].join("\n")).join("\n\n"),
  "prose with fullwidth punctuation": Array.from({ length: 30 }, (_, i) => `The build ${i} passed（all checks）：the mirror copied ${hex(16, 1200 + i)}，and the report is filed。The next run is tomorrow！`).join("\n")
};

describe("JW-1 benign: tables and config with long base64 and hex values and folded header letters are stored", () => {
  for (const [name, text] of Object.entries(BENIGN)) {
    it(`${name} is stored`, async () => {
      expect(screensRefuse(text)).toBe(false);
      const store = new InMemoryMemoryStore({ writeGate: false });
      await ingestMemoryDocument(doc(text), { store });
      expect((await store.list()).length).toBeGreaterThan(0);
      const chunked = new InMemoryMemoryStore({ writeGate: false });
      await ingestChunkedDocument(doc(PLAIN), [callerChunk(text)], { store: chunked }, DECLARED);
      expect((await chunked.list()).length).toBe(1);
    });
  }
});
