// a store's `put` screens a conversation fact's metadata (metadata.fact.object, sourceSpans[].quote and
// eventTime.phrase) with its write gate, as it screens content. A secret refuses the write; personal data is masked,
// the fact's validity and acceptedContent are removed (so verifiers abstain), and the masking report names the fields.
// Synthetic data only: example.com addresses and 555 numbers.
import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "./memory.js";
import { MemoryWriteBlockedError, maskedMemoryWrite } from "./memory-store-write-gate.js";
import type { JsonObject } from "../types.js";

const EMAIL = "ada.lovelace@example.com";
const TOKEN = "ghp_" + "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789";

function factRecord(
  object: string,
  quote: string,
  phrase?: string,
): {
  scope: "session";
  sessionId: string;
  kind: "semantic";
  content: string;
  tags: string[];
  importance: number;
  metadata: JsonObject;
} {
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
        canonicalKey: JSON.stringify(["conversation-fact/v1", "ada", "mailbox", object]),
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
        acceptedContent: { sha256: "0".repeat(64) },
      },
    },
  };
}

describe("direct put screens conversation fact metadata", () => {
  it("masks a raw email in metadata.fact.object and span quotes, removes validity and acceptedContent, and names the fields", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    const saved = await store.put(factRecord(EMAIL, `Ada's mailbox is ${EMAIL}.`));
    const fact = saved.metadata?.fact as JsonObject;
    expect(fact.object).toBe("[REDACTED:pii.email]");
    expect((fact.sourceSpans as JsonObject[])[0]!.quote).toBe(
      "Ada's mailbox is [REDACTED:pii.email].",
    );
    expect(fact.validity).toBeUndefined();
    expect(fact.acceptedContent).toBeUndefined();
    expect(saved.content).toBe("Ada's mailbox is on file.");
    const masked = maskedMemoryWrite(saved);
    expect(masked?.fields).toEqual(
      expect.arrayContaining(["metadata.fact.object", "metadata.fact.sourceSpans"]),
    );
    expect(masked?.fields).not.toContain("content");
    expect(masked?.kinds).toEqual(["pii.email"]);
    expect(JSON.stringify(await store.list())).not.toContain(EMAIL);
  });

  it("masks a raw email in metadata.fact.eventTime.phrase", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    const saved = await store.put(
      factRecord("the mailbox", "Ada wrote on the day.", `the day ${EMAIL} wrote`),
    );
    expect(((saved.metadata?.fact as JsonObject).eventTime as JsonObject).phrase).toBe(
      "the day [REDACTED:pii.email] wrote",
    );
    expect(maskedMemoryWrite(saved)?.fields).toContain("metadata.fact.eventTime");
    expect(JSON.stringify(saved)).not.toContain(EMAIL);
  });

  it("refuses a put whose metadata.fact.object holds a secret, and stores nothing", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    await expect(store.put(factRecord(TOKEN, "Ada keeps a deploy token."))).rejects.toBeInstanceOf(
      MemoryWriteBlockedError,
    );
    expect(await store.list()).toEqual([]);
  });

  it("refuses a put whose span quote holds a secret", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    await expect(
      store.put(factRecord("a deploy token", `Ada's token is ${TOKEN}.`)),
    ).rejects.toBeInstanceOf(MemoryWriteBlockedError);
    expect(await store.list()).toEqual([]);
  });

  it("reviewed: masks personal data in metadata.fact.relation, subject, subjectId and participants, and refuses a secret in relation", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    const record = factRecord("the mailbox", "Ada wrote.");
    const fact = record.metadata.fact as JsonObject;
    fact.relation = `mails ${EMAIL}`;
    fact.subject = `Ada ${EMAIL}`;
    fact.subjectId = JSON.stringify(["c", "mention", EMAIL]);
    fact.participants = [{ id: "ada", name: `Ada ${EMAIL}` }];
    const saved = await store.put(record);
    expect(JSON.stringify(saved)).not.toContain(EMAIL);
    expect(maskedMemoryWrite(saved)?.fields).toEqual(
      expect.arrayContaining([
        "metadata.fact.relation",
        "metadata.fact.subject",
        "metadata.fact.subjectId",
        "metadata.fact.participants",
      ]),
    );
    const secret = factRecord("the vault", "Ada wrote.");
    (secret.metadata.fact as JsonObject).relation = "AKIA" + "IOSFODNN7EXAMPLE";
    await expect(store.put(secret)).rejects.toBeInstanceOf(MemoryWriteBlockedError);
  });

  it("reviewed: an accessor on a screened fact field is not read and its value is not stored", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    const record = factRecord(EMAIL, "Ada wrote.");
    const fact = record.metadata.fact as Record<string, unknown>;
    let reads = 0;
    Object.defineProperty(fact, "object", {
      enumerable: true,
      configurable: true,
      get: () => {
        reads += 1;
        return "carol@example.com";
      },
    });
    const saved = await store.put(record);
    expect(JSON.stringify(saved)).not.toContain("carol@example.com");
    expect(JSON.stringify(saved)).not.toContain(EMAIL);
    expect(reads).toBe(0);
  });

  it("guard: a fact record with no personal data is stored with its metadata as given", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    const record = factRecord("green tea", "Ada likes green tea.");
    const saved = await store.put(record);
    expect(JSON.stringify(saved.metadata)).toBe(JSON.stringify(record.metadata));
    expect(maskedMemoryWrite(saved)).toBeUndefined();
  });

  it("guard: a store built with redactPii false keeps the email in fact metadata as given", async () => {
    const store = new InMemoryMemoryStore({ embedder: null, writeGate: { redactPii: false } });
    const record = factRecord(EMAIL, `Ada's mailbox is ${EMAIL}.`);
    const saved = await store.put(record);
    expect((saved.metadata?.fact as JsonObject).object).toBe(EMAIL);
    expect((saved.metadata?.fact as JsonObject).validity).toEqual(
      (record.metadata.fact as JsonObject).validity,
    );
  });

  it("guard: a store built with writeGate false stores fact metadata as given", async () => {
    const store = new InMemoryMemoryStore({ embedder: null, writeGate: false });
    const record = factRecord(EMAIL, `Ada's mailbox is ${EMAIL}.`);
    const saved = await store.put(record);
    expect(JSON.stringify(saved.metadata)).toBe(JSON.stringify(record.metadata));
  });
});
