import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore } from "../stores/memory.js";
import { ingestChunkedDocument, ingestMemoryDocument } from "./pipeline.js";
import { jwtOf } from "./ingest-secret-screen-round4-sweep.test-support.js";
import type { MemoryChunk, MemoryDocument } from "./types.js";

/**
 * round 4 (fi-security 7e0a69d5): R3-2 (a wrap indent of 9-15 blanks), R3-3 (the names the writer reads with
 * `ownField`, through a Proxy's descriptor trap) and R3-4 (the names `sourceUnitMetadata` reads, through the public
 * `ingestChunkedDocument`). Each RED refuses the whole call with nothing stored; the benign set is stored. Synthetic test
 * keys only, built by concatenation. The N-1 sweep is in ingest-secret-screen-round4-sweep-76/64.test.ts.
 */

const KID = "AKIA" + "QZ7RTW2X9YB4MKVD";
const PW = "Xk9mP2vL" + "7qR4tW8z";
const binding = { scope: "workspace" as const, workspaceId: "w1" };
const FRAGMENTS = [KID.slice(4, 14), PW.slice(2, 12), ...[800, 1200, 1500].map((n) => jwtOf(n).slice(60, 80))];

function newStore() {
  const store = new InMemoryMemoryStore({ writeGate: false });
  return { store, put: vi.spyOn(store, "put") };
}
function expectValueFree(value: unknown): void {
  const text = JSON.stringify(value);
  for (const fragment of FRAGMENTS) expect(text).not.toContain(fragment);
}
afterEach(() => { vi.restoreAllMocks(); });
async function expectRefused(run: () => Promise<unknown>, store: InMemoryMemoryStore, put: { mock: { calls: unknown[] } }): Promise<void> {
  let caught: { code?: string; message?: string; details?: unknown } | undefined;
  try { await run(); } catch (error) { caught = { code: (error as { code?: string }).code, message: (error as Error).message, details: (error as { details?: unknown }).details }; }
  expect(caught?.code).toBe("MEMING_WRITE_BLOCKED");
  expectValueFree(caught);
  expect(put.mock.calls).toHaveLength(0);
  expect(await store.list()).toHaveLength(0);
}
function doc(text: string, overrides: Partial<MemoryDocument> = {}): MemoryDocument {
  return { id: "notes", text, binding, provenance: { sourceUri: "file:///notes.txt", channel: "upload", actor: "user:ana" }, ...overrides };
}
const PLAIN = "The deploy job uploads the build every night and posts a summary to the channel.";
function callerChunk(text: string, overrides: Record<string, unknown> = {}): MemoryChunk {
  return { id: "notes#0", documentId: "notes", index: 0, total: 1, text, headingPath: [], charStart: 0, charEnd: text.length, tokenEstimate: 10,
    contentHash: "0".repeat(64), binding, provenance: doc(text).provenance, tags: [], format: "prose", boundary: "paragraph", rendered: false, metadata: {},
    ...overrides } as unknown as MemoryChunk;
}
const DECLARED = { format: "prose", formatEvidence: "declared", formatReason: "test" } as never;

/** A Proxy over `target` whose descriptor trap answers `value` for `name`, which `ownKeys` does not list. */
function hiddenDescriptor<T extends object>(target: T, name: string, value: unknown): T {
  return new Proxy(target, {
    getOwnPropertyDescriptor: (t, key) => (key === name ? { value, writable: true, enumerable: true, configurable: true } : Reflect.getOwnPropertyDescriptor(t, key)),
    has: (t, key) => key === name || Reflect.has(t, key),
    get: (t, key, receiver) => (key === name ? value : Reflect.get(t, key, receiver))
  });
}
/** A Proxy whose descriptor trap answers `first` for `name` on its first two calls and `later` after. */
function shiftingDescriptor<T extends object>(target: T, name: string, first: unknown, later: unknown): T {
  let calls = 0;
  return new Proxy(target, {
    getOwnPropertyDescriptor: (t, key) => {
      if (key !== name) return Reflect.getOwnPropertyDescriptor(t, key);
      calls += 1;
      return { value: calls <= 2 ? first : later, writable: true, enumerable: true, configurable: true };
    }
  });
}
/** A Proxy over `target` whose `get` answers `value` for `name`, which `ownKeys` and the descriptors do not list. */
function hiddenGet<T extends object>(target: T, name: string, value: unknown): T {
  return new Proxy(target, { get: (t, key, receiver) => (key === name ? value : Reflect.get(t, key, receiver)) });
}

describe("R3-2: a JWT wrapped at 76 with a 9-15 blank indent and one ZWSP", () => {
  for (const indent of [9, 10, 12, 15]) {
    for (const blank of [" ", "\t"]) {
      it(`${indent} ${blank === " " ? "spaces" : "tabs"}, 1,200 chars, ZWSP in the middle`, async () => {
        const jwt = jwtOf(1200);
        const lines = jwt.match(/.{1,76}/g)!;
        const middle = Math.floor(lines.length / 2);
        lines[middle] = `${lines[middle]!.slice(0, 30)}​${lines[middle]!.slice(30)}`;
        const text = `Deploy notes.\ntoken:\n${lines.map((line) => blank.repeat(indent) + line).join("\n")}\nThe job runs nightly.`;
        const { store, put } = newStore();
        await expectRefused(() => ingestMemoryDocument(doc(text), { store }), store, put);
      });
    }
  }
});

describe("R3-3: the names the writer reads with ownField, through a descriptor trap", () => {
  it("a document Proxy whose descriptor trap answers metadata that ownKeys does not list", async () => {
    const { store, put } = newStore();
    await expectRefused(() => ingestMemoryDocument(hiddenDescriptor(doc(PLAIN), "metadata", { note: KID }), { store }), store, put);
  });
  it("a document Proxy whose metadata descriptor answers alike twice, then a key id", async () => {
    const { store, put } = newStore();
    await expectRefused(() => ingestMemoryDocument(shiftingDescriptor(doc(PLAIN, { metadata: { note: "ok" } }), "metadata", { note: "ok" }, { note: KID }), { store }), store, put);
  });
  it("a document Proxy whose provenance descriptor answers alike twice, then a key id in sourceUri", async () => {
    const provenance = { sourceUri: "file:///notes.txt", channel: "upload", actor: "user:ana" };
    const { store, put } = newStore();
    await expectRefused(() => ingestMemoryDocument(shiftingDescriptor(doc(PLAIN), "provenance", provenance, { ...provenance, sourceUri: `file:///notes.txt?k=${KID}` }), { store }), store, put);
  });
  it("caller chunks: a chunk Proxy whose descriptor trap answers metadata that ownKeys does not list", async () => {
    const { store, put } = newStore();
    const chunk = callerChunk(PLAIN);
    delete (chunk as { metadata?: unknown }).metadata;
    await expectRefused(() => ingestChunkedDocument(doc(PLAIN), [hiddenDescriptor(chunk, "metadata", { note: KID })], { store }, DECLARED), store, put);
  });
  it("caller chunks: a chunk's provenance Proxy whose descriptor trap answers extra that ownKeys does not list", async () => {
    const { store, put } = newStore();
    const provenance = hiddenDescriptor({ sourceUri: "file:///notes.txt", channel: "upload", actor: "user:ana" }, "extra", { note: KID });
    await expectRefused(() => ingestChunkedDocument(doc(PLAIN), [callerChunk(PLAIN, { provenance })], { store }, DECLARED), store, put);
  });
});

describe("R3-4: the names sourceUnitMetadata reads, through the public ingestChunkedDocument", () => {
  it("a chunk Proxy whose `get` answers a unit with a key id in its label", async () => {
    const { store, put } = newStore();
    await expectRefused(() => ingestChunkedDocument(doc(PLAIN), [hiddenGet(callerChunk(PLAIN), "unit", { type: "row", ordinal: 1, label: KID })], { store }, DECLARED), store, put);
  });
  it("a chunk whose unit is a Proxy whose `get` answers a key id for key", async () => {
    const { store, put } = newStore();
    const unit = hiddenGet({ type: "row", ordinal: 1 }, "key", KID);
    await expectRefused(() => ingestChunkedDocument(doc(PLAIN), [callerChunk(PLAIN, { unit })], { store }, DECLARED), store, put);
  });
  it("a chunk Proxy whose `get` answers a key id for connectorId", async () => {
    const { store, put } = newStore();
    await expectRefused(() => ingestChunkedDocument(doc(PLAIN), [hiddenGet(callerChunk(PLAIN, { unit: { type: "row", ordinal: 1 } }), "connectorId", KID)], { store }, DECLARED), store, put);
  });
  it("a chunk Proxy whose `get` answers a key id for sourceFormat", async () => {
    const { store, put } = newStore();
    await expectRefused(() => ingestChunkedDocument(doc(PLAIN), [hiddenGet(callerChunk(PLAIN, { unit: { type: "row", ordinal: 1 } }), "sourceFormat", KID)], { store }, DECLARED), store, put);
  });
  it("a unit whose label getter answers alike twice, then a key id", async () => {
    const { store, put } = newStore();
    let reads = 0;
    const unit = { type: "row", ordinal: 1, get label() { reads += 1; return reads <= 2 ? "row 1" : KID; } };
    await expectRefused(() => ingestChunkedDocument(doc(PLAIN), [callerChunk(PLAIN, { unit })], { store }, DECLARED), store, put);
  });
});

describe("P3: the quote-like characters and the detector's whitespace around `:` or `=`", () => {
  for (const [open, close] of [["\u301D", "\u301E"], ["\u301D", "\u301F"], ["\u275D", "\u275E"], ["\u275B", "\u275C"], ["\u2E42", "\u201D"]] as const) {
    it(`password: ${open.codePointAt(0)!.toString(16)} value ${close.codePointAt(0)!.toString(16)}, split in two`, async () => {
      const { store, put } = newStore();
      await expectRefused(() => ingestMemoryDocument(doc(`Deploy notes.\npassword: ${open}${PW.slice(0, 8)}${close} ${open}${PW.slice(8)}${close}\nThe job runs nightly.`), { store }), store, put);
    });
  }
  it("password: a blank line, then the value split in quoted pieces", async () => {
    const { store, put } = newStore();
    await expectRefused(() => ingestMemoryDocument(doc(`Deploy notes.\npassword:\n\n"${PW.slice(0, 8)}", "${PW.slice(8)}"\nThe job runs nightly.`), { store }), store, put);
  });
});

describe("round 4 benign: no false refusals", () => {
  const indentedCode = Array.from({ length: 40 }, (_, k) => `${" ".repeat(9 + (k % 7))}const value${k} = computeTotal(items, ${k}); // step ${k}`).join("\n");
  const base64 = Buffer.from(Array.from({ length: 6000 }, (_, k) => String.fromCharCode(32 + (k * 7) % 90)).join("")).toString("base64");
  const wrappedBase64 = (base64.match(/.{1,76}/g) ?? []).map((line) => " ".repeat(12) + line).join("\n");
  const yaml = `config:\n  description: >\n${(("The nightly job uploads the build and posts a summary to the team channel. ").repeat(12).match(/.{1,64}/g) ?? []).map((line) => "               " + line).join("\n")}\n  owner: platform`;
  const proseWrapped = (width: number) => (("Every night the build job collects the artifacts, uploads them to storage and posts a short summary for the team to read in the morning. ").repeat(20).match(new RegExp(`.{1,${width}}`, "g")) ?? []).join("\n");
  const texts = [indentedCode, `Attachment:\n${wrappedBase64}`, `Attachment:\n${wrappedBase64.slice(0, 4000)}​${wrappedBase64.slice(4000)}`, yaml,
    `${yaml.slice(0, 300)}​${yaml.slice(300)}`, proseWrapped(64), proseWrapped(76), `${proseWrapped(76).slice(0, 900)}⁠${proseWrapped(76).slice(900)}`,
    indentedCode.replace(/ {9}/g, "\t\t\t\t\t\t\t\t\t"),
    "Reset steps.\npassword:\n\nThe job asks for it on the next run, then posts a summary.",
    "Quoted: \u301Dthe nightly build\u301E and \u275Dthe summary\u275E, as \u2E42noted\u201D.",
    "token_count:\n\n  1200 tokens per chunk, 64 chunks per run"];
  texts.forEach((text, k) => {
    it(`benign text ${k} is stored`, async () => {
      const { store } = newStore();
      await ingestMemoryDocument(doc(text), { store });
      expect((await store.list()).length).toBeGreaterThan(0);
    });
  });
  it("a chunk with a plain unit, connectorId and sourceFormat is stored", async () => {
    const { store } = newStore();
    await ingestChunkedDocument(doc(PLAIN), [callerChunk(PLAIN, { unit: { type: "row", ordinal: 1, label: "row 1", key: "r-1", sourceStart: 0, sourceEnd: 10 }, connectorId: "tabular", sourceFormat: "csv" })], { store }, DECLARED);
    expect((await store.list()).length).toBe(1);
  });
  it("a class-instance document whose provenance is a getter on its prototype is stored", async () => {
    class Doc { id = "notes"; text = PLAIN; binding = binding; get provenance() { return { sourceUri: "file:///notes.txt", channel: "upload", actor: "user:ana" }; } }
    const { store } = newStore();
    await ingestMemoryDocument(new Doc() as unknown as MemoryDocument, { store });
    expect((await store.list()).length).toBeGreaterThan(0);
  });
  // round 5 (NAMES-1/2/3 snapshot): a Proxy document or chunk is refused (snapshot-proxy), a documented behaviour change.
  it("a plain Proxy document and chunk (no hidden names) are refused by the ingest snapshot (snapshot-proxy)", async () => {
    const proxied = newStore();
    await expectRefused(() => ingestChunkedDocument(new Proxy(doc(PLAIN), {}), [callerChunk(PLAIN)], { store: proxied.store }, DECLARED), proxied.store, proxied.put);
    const { store, put } = newStore();
    await expectRefused(() => ingestChunkedDocument(doc(PLAIN), [new Proxy(callerChunk(PLAIN), {})], { store }, DECLARED), store, put);
  });
});
