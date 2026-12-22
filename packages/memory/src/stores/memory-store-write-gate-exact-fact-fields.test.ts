// the writes that store records as given (putExact, restoreSnapshot, importPortableState and
// applyConsolidationWrite) run the same fact-field screen as put. They keep records byte-exact, so nothing is masked:
// a detected secret in a screened metadata.fact field refuses the whole write whatever redactPii says, and personal data
// there refuses it unless the store's write gate keeps personal data (redactPii false). The error names the field path.
// Synthetic data only: example.com addresses, 555 numbers and documentation-shaped tokens.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SqliteVectorMemoryStore } from "../backends/memory-sqlite-vector.js";
import { createMemoryWriteGate, type MemoryWriteGate } from "../guards/gate.js";
import type { JsonObject, MemoryRecord } from "../types.js";
import { FileMemoryStore, InMemoryMemoryStore } from "./memory.js";
import { MemoryWriteBlockedError } from "./memory-store-write-gate.js";

const EMAIL = "ada.lovelace@example.com";
const PHONE = "+15550104477";
const TOKEN = "ghp_" + "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789";
const AWS = "AKIA" + "IOSFODNN7EXAMPLE";

let tmp: string;
beforeEach(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), "omega-ref848-exact-"));
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

type FactInput = Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">;

/** A conversation fact record whose content is clean, so only its metadata.fact fields can trip the gate. */
function factRecord(object: string, quote: string, phrase?: string): FactInput {
  return {
    scope: "session",
    sessionId: "tenant-session",
    kind: "semantic",
    content: "Ada's mailbox is on file.",
    tags: ["conversation", "conversation-fact"],
    importance: 0.5,
    metadata: {
      source: { conversationId: "c", sessionId: "s", turnIndex: 0, turnId: "t0", speaker: "ada" },
      fact: {
        version: "conversation-fact/v1",
        canonicalKey: JSON.stringify(["conversation-fact/v1", "ada", "mailbox", "on-file"]),
        subject: "Ada",
        relation: "mailbox",
        object,
        assertionStatus: "asserted",
        negated: false,
        event: false,
        sourceRecordIds: ["r0"],
        sourceTurnIds: ["t0"],
        sourceSpans: [{ recordId: "r0", turnId: "t0", start: 0, end: quote.length, quote }],
        ...(phrase !== undefined
          ? { eventTime: { recordId: "r0", phrase, value: "2023-10-03", granularity: "day" } }
          : {}),
        validity: {
          subjectKey: "ada",
          attributeKey: "mailbox",
          valueKey: JSON.stringify([object, false]),
          validFrom: "2023-10-03T00:00:00.000Z",
        },
      },
    },
  };
}

/** A snapshot holding `record` as given, made by a store that does not screen. */
async function bundleOf(record: FactInput) {
  const open = new InMemoryMemoryStore({ embedder: null, writeGate: false });
  await open.put(record);
  return open.exportSnapshot();
}

const refusedAt = (field: string) => ({
  code: "MEMORY_WRITE_BLOCKED",
  field,
  message: expect.stringContaining(field),
});

describe("exact writes run the fact-field screen", () => {
  it("restoreSnapshot refuses a snapshot whose metadata.fact.object holds raw personal data, names the field, and keeps what the store held", async () => {
    const bundle = await bundleOf(factRecord(EMAIL, "Ada wrote."));
    const store = new InMemoryMemoryStore({ embedder: null });
    const kept = await store.put({
      scope: "session",
      sessionId: "tenant-session",
      kind: "semantic",
      content: "kept record",
      tags: [],
      importance: 0.3,
    });
    const refusal = await store.restoreSnapshot(bundle).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(refusal).toBeInstanceOf(MemoryWriteBlockedError);
    expect(refusal).toMatchObject(refusedAt("metadata.fact.object"));
    expect((refusal as Error).message).toMatch(/through put/);
    expect((refusal as Error).message).toMatch(/redactPii: false/);
    expect((refusal as Error).message).not.toContain(EMAIL);
    expect((await store.list()).map((record) => record.id)).toEqual([kept.id]);
  });

  it("FileMemoryStore.restoreSnapshot refuses it too, and the file never holds the value", async () => {
    const bundle = await bundleOf(factRecord(PHONE, "Ada wrote."));
    const store = new FileMemoryStore(path.join(tmp, "restore.json"), { embedder: null });
    await expect(store.restoreSnapshot(bundle)).rejects.toMatchObject(
      refusedAt("metadata.fact.object"),
    );
    expect(JSON.stringify(await store.list())).not.toContain(PHONE);
  });

  it("importPortableState refuses a record whose metadata.fact.object holds raw personal data, in both built-in stores", async () => {
    const bundle = await bundleOf(factRecord(EMAIL, "Ada wrote."));
    const state = { records: bundle.records, blocks: [], links: [], operations: [] };
    const memory = new InMemoryMemoryStore({ embedder: null });
    await expect(memory.importPortableState(state)).rejects.toMatchObject(
      refusedAt("metadata.fact.object"),
    );
    expect(await memory.list()).toEqual([]);
    await expect(
      new FileMemoryStore(path.join(tmp, "import.json"), { embedder: null }).importPortableState(
        state,
      ),
    ).rejects.toMatchObject(refusedAt("metadata.fact.object"));
  });

  it("putExact refuses an exact record whose metadata.fact.object holds raw personal data (SqliteVectorMemoryStore)", async () => {
    const bundle = await bundleOf(factRecord(EMAIL, "Ada wrote."));
    const store = await SqliteVectorMemoryStore.open(path.join(tmp, "exact.db"));
    try {
      await expect(store.putExact(bundle.records[0]!)).rejects.toMatchObject(
        refusedAt("metadata.fact.object"),
      );
      expect(await store.list()).toEqual([]);
    } finally {
      store.close();
    }
  });

  it("applyConsolidationWrite refuses a record whose metadata.fact.object holds raw personal data", async () => {
    const bundle = await bundleOf(factRecord(EMAIL, "Ada wrote."));
    const store = new InMemoryMemoryStore({ embedder: null });
    await expect(store.applyConsolidationWrite(bundle.records[0]!)).rejects.toMatchObject(
      refusedAt("metadata.fact.object"),
    );
    expect(await store.list()).toEqual([]);
  });

  it("restoreSnapshot refuses a secret in a span quote and names the quote's path", async () => {
    const bundle = await bundleOf(factRecord("a deploy token", `Ada's token is ${TOKEN}.`));
    const store = new InMemoryMemoryStore({ embedder: null });
    const refusal = await store.restoreSnapshot(bundle).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(refusal).toBeInstanceOf(MemoryWriteBlockedError);
    expect(refusal).toMatchObject({
      ...refusedAt("metadata.fact.sourceSpans[0].quote"),
      blockedBy: ["secret.github-token"],
    });
    expect((refusal as Error).message).not.toContain(TOKEN);
    expect(await store.list()).toEqual([]);
  });

  it("importPortableState refuses a secret in eventTime.phrase and names its path", async () => {
    const bundle = await bundleOf(factRecord("the vault", "Ada wrote.", `the day ${AWS} rotated`));
    const store = new InMemoryMemoryStore({ embedder: null });
    await expect(
      store.importPortableState({ records: bundle.records, blocks: [], links: [], operations: [] }),
    ).rejects.toMatchObject(refusedAt("metadata.fact.eventTime.phrase"));
  });

  it("putExact refuses personal data in a participants[] name and names the entry's path", async () => {
    const record = factRecord("the mailbox", "Ada wrote.");
    (record.metadata!.fact as JsonObject).participants = [
      { id: "ada", name: "Ada" },
      { id: "bea", name: `Bea ${EMAIL}` },
    ];
    const bundle = await bundleOf(record);
    const store = await SqliteVectorMemoryStore.open(path.join(tmp, "participants.db"));
    try {
      await expect(store.putExact(bundle.records[0]!)).rejects.toMatchObject(
        refusedAt("metadata.fact.participants[1].name"),
      );
    } finally {
      store.close();
    }
  });

  it("addendum: a redactPii false store refuses a restore whose metadata.fact.object holds a secret, naming the field", async () => {
    const bundle = await bundleOf(factRecord(TOKEN, "Ada keeps a deploy token."));
    const store = new InMemoryMemoryStore({ embedder: null, writeGate: { redactPii: false } });
    const refusal = await store.restoreSnapshot(bundle).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(refusal).toBeInstanceOf(MemoryWriteBlockedError);
    expect(refusal).toMatchObject(refusedAt("metadata.fact.object"));
    expect((refusal as Error).message).not.toContain(TOKEN);
    expect(await store.list()).toEqual([]);
  });

  it("addendum guard: a redactPii false store restores a snapshot holding personal data only, byte-exact", async () => {
    const bundle = await bundleOf(
      factRecord(EMAIL, `Ada's mailbox is ${EMAIL}.`, `the day ${EMAIL} wrote`),
    );
    const store = new InMemoryMemoryStore({ embedder: null, writeGate: { redactPii: false } });
    await store.restoreSnapshot(bundle);
    expect(JSON.stringify(await store.list())).toBe(JSON.stringify(bundle.records));
    const again = await store.exportSnapshot();
    expect(JSON.stringify(again.records)).toBe(JSON.stringify(bundle.records));
  });

  it("guard: a store built with writeGate false restores raw fact metadata as given", async () => {
    const bundle = await bundleOf(factRecord(EMAIL, `Ada's token is ${TOKEN}.`));
    const store = new InMemoryMemoryStore({ embedder: null, writeGate: false });
    await store.restoreSnapshot(bundle);
    expect(JSON.stringify(await store.list())).toBe(JSON.stringify(bundle.records));
  });

  it("guard: a record the restore holds identical in every field is not screened again", async () => {
    const bundle = await bundleOf(factRecord(EMAIL, "Ada wrote."));
    const strict = createMemoryWriteGate(),
      keeping = createMemoryWriteGate({ redactPii: false });
    let screening = false;
    const gate: MemoryWriteGate = {
      screen: (candidate) => (screening ? strict : keeping).screen(candidate),
    };
    const store = new InMemoryMemoryStore({ embedder: null, writeGate: gate });
    await store.restoreSnapshot(bundle); // stored while the gate keeps personal data
    screening = true;
    await store.restoreSnapshot(bundle); // held as given: not a write, so not screened again
    expect(JSON.stringify(await store.list())).toBe(JSON.stringify(bundle.records));
  });

  it("guard: a clean fact record restores byte-exact through the default gate", async () => {
    const bundle = await bundleOf(factRecord("green tea", "Ada likes green tea.", "on the third"));
    const store = new InMemoryMemoryStore({ embedder: null });
    await store.restoreSnapshot(bundle);
    expect(JSON.stringify(await store.list())).toBe(JSON.stringify(bundle.records));
  });
});
