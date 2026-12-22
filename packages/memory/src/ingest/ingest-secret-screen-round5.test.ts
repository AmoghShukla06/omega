import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore } from "../stores/memory.js";
import { ingestChunkedDocument, ingestMemoryDocument } from "./pipeline.js";
import { jwtOf } from "./ingest-secret-screen-round4-sweep.test-support.js";
import { POST, PRE, SEPARATORS, ZWSP, screensRefuse, splitJwtText } from "./ingest-secret-screen-round5.test-support.js";
import type { MemoryChunk, MemoryDocument } from "./types.js";

/**
 * round 5 (fi-security ca58011a): the N-1 class (the join and the token widening read a separator by ONE rule,
 * separatorJoins) and N1W-2 (the widening reads a token run as far as a join from `eyJ` reads, JWT_WINDOW_MAX). Each RED
 * refuses the whole call with nothing stored. Synthetic test keys only, built by concatenation.
 */

const binding = { scope: "workspace" as const, workspaceId: "w1" };
const FRAGMENTS = [800, 1500, 6000, 8000].map((n) => jwtOf(n).slice(60, 80));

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
async function expectStored(run: () => Promise<unknown>, store: InMemoryMemoryStore): Promise<void> {
  await run();
  expect((await store.list()).length).toBeGreaterThan(0);
}
function doc(text: string): MemoryDocument {
  return { id: "notes", text, binding, provenance: { sourceUri: "file:///notes.txt", channel: "upload", actor: "user:ana" } };
}
const PLAIN = "The deploy job uploads the build every night and posts a summary to the channel.";
function callerChunk(text: string): MemoryChunk {
  return { id: "notes#0", documentId: "notes", index: 0, total: 1, text, headingPath: [], charStart: 0, charEnd: text.length, tokenEstimate: 10,
    contentHash: "0".repeat(64), binding, provenance: doc(text).provenance, tags: [], format: "prose", boundary: "paragraph", rendered: false, metadata: {} } as unknown as MemoryChunk;
}
const DECLARED = { format: "prose", formatEvidence: "declared", formatReason: "test" } as never;
/** fi-security's class separators; a `+` glued between two pieces is read as one piece (no JWT shape with or without an invisible). */
const CLASS_SEPARATORS = Object.entries(SEPARATORS).filter(([name]) => name !== "plus");

describe("N-1 class: header, `.`, a separator the join reads across, then the payload with one ZWSP", () => {
  for (const [name, separator] of CLASS_SEPARATORS) {
    for (const length of [800, 1500]) {
      const at = length === 800 ? 600 : 900;
      it(`${name}, ${length} chars: ingestMemoryDocument refuses`, async () => {
        const { store, put } = newStore();
        await expectRefused(() => ingestMemoryDocument(doc(splitJwtText(length, separator, at)), { store }), store, put);
      });
      it(`${name}, ${length} chars: ingestChunkedDocument refuses`, async () => {
        const { store, put } = newStore();
        await expectRefused(() => ingestChunkedDocument(doc(PLAIN), [callerChunk(splitJwtText(length, separator, at))], { store }, DECLARED), store, put);
      });
    }
  }
  it("each layout without the ZWSP is refused by the screens too (the invisible is the only change)", () => {
    for (const [, separator] of CLASS_SEPARATORS) expect(screensRefuse(splitJwtText(1500, separator, 900, ""))).toBe(true);
  });
});

describe("N-1 class: a list marker with a long indent as the separator (the join takes the marker and its blanks out)", () => {
  for (const blanks of [40, 70, 200]) {
    for (const marker of ["* ", "- ", "1. "]) {
      it(`a line break, ${blanks} blanks and ${JSON.stringify(marker)}: refused with the ZWSP, and without it`, async () => {
        const separator = `\n${" ".repeat(blanks)}${marker}`;
        expect(screensRefuse(splitJwtText(1500, separator, 900, ""))).toBe(true);
        const { store, put } = newStore();
        await expectRefused(() => ingestMemoryDocument(doc(splitJwtText(1500, separator, 900)), { store }), store, put);
      });
    }
  }
});

describe("N1W-2: a 6K or 8K JWT with one invisible near its end or its start, wrapped at 76 or not", () => {
  for (const length of [6000, 8000]) {
    for (const where of ["end", "start"] as const) {
      for (const wrapped of [false, true]) {
        it(`${length} chars, invisible near the ${where}, ${wrapped ? "wrapped" : "one line"}`, async () => {
          const jwt = jwtOf(length);
          const at = where === "end" ? length - 60 : 300;
          let token = `${jwt.slice(0, at)}${ZWSP}${jwt.slice(at)}`;
          if (wrapped) token = token.match(/[^]{1,76}/g)!.join("\n");
          const { store, put } = newStore();
          await expectRefused(() => ingestMemoryDocument(doc(`${PRE}${token}${POST}`), { store }), store, put);
          const chunked = newStore();
          await expectRefused(() => ingestChunkedDocument(doc(PLAIN), [callerChunk(`${PRE}${token}${POST}`)], { store: chunked.store }, DECLARED), chunked.store, chunked.put);
        }, 30_000);
      }
    }
  }
  it("U+2060 and SOH as the invisible, 8K, near the end, wrapped", () => {
    const jwt = jwtOf(8000);
    for (const invisible of ["⁠", "\u0001"]) {
      const token = `${jwt.slice(0, 7900)}${invisible}${jwt.slice(7900)}`.match(/[^]{1,76}/g)!.join("\n");
      expect(screensRefuse(`${PRE}${token}${POST}`)).toBe(true);
    }
  });
});
