// the write gate screens a derived conversation fact's metadata (fact.object, span quotes, event-time phrase)
// before the fact is stored, as it screens content. A fact whose metadata holds personal data is dropped and counted;
// one holding a secret is refused and counted (conversationFactScreenCounts reads the counts). Synthetic data only: example.com addresses and 555 numbers.
import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "../stores/memory.js";
import { ingestMemoryConversation, writeAcceptedConversationFacts } from "./pipeline.js";
import type { ConversationFactInput, ConversationFactWriter, MemoryConversation } from "./index.js";
import type { MemoryRecord } from "../types.js";
import * as ingest from "./index.js";

// The counts are read through the module namespace, so the file loads where the reader is absent and the cell fails on its assertion.
type Counts = { readonly factsDroppedPersonalData: number; readonly factsRefusedSecret: number };
const screenCounts = (records: readonly MemoryRecord[]): Counts | undefined =>
  (
    ingest as unknown as {
      conversationFactScreenCounts?: (records: readonly MemoryRecord[]) => Counts | undefined;
    }
  ).conversationFactScreenCounts?.(records);

const PHONE = "+15555550123";
const TOKEN = "ghp_" + "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789";
const base: MemoryConversation = {
  conversationId: "conversation-848",
  sessionId: "source-session",
  binding: { scope: "session", sessionId: "tenant-session" },
  participants: [
    { id: "ari", name: "Ari" },
    { id: "bea", name: "Bea" },
  ],
  turns: [],
};
const facts = async (store: InMemoryMemoryStore) =>
  (await store.list()).filter((r) => r.metadata?.fact !== undefined);

/** A writer that cites one stored source turn whole and proposes one fact with the given object and content. */
function citing(
  pick: (input: ConversationFactInput) => ConversationFactInput["sources"][number],
  object: string,
  content: string,
): ConversationFactWriter {
  return async (input) => {
    const source = pick(input);
    return {
      facts: [
        {
          subject: "Bea",
          subjectId: "bea",
          relation: "phone number",
          object,
          content,
          kind: "semantic",
          assertionStatus: "asserted",
          negated: false,
          event: false,
          supports: [
            {
              recordId: source.recordId,
              start: source.start,
              end: source.end,
              quote: source.content,
            },
          ],
        },
      ],
    };
  };
}

describe("conversation fact metadata screen at ingest", () => {
  it("drops a fact whose span quote and object hold a phone number from a turn stored earlier under writeGate false, and counts it", async () => {
    const store = new InMemoryMemoryStore({ embedder: null, writeGate: false });
    const earlier = `Bea's number is ${PHONE}.`;
    await ingestMemoryConversation(
      {
        ...base,
        turns: [{ turnId: "t0", turnIndex: 0, speaker: "bea", role: "user", content: earlier }],
      },
      { store, writeGate: false },
    );
    expect((await store.list()).map((r) => r.content)).toEqual([earlier]); // reproduced: the source turn is stored unmasked
    const receipt = await ingestMemoryConversation(
      {
        ...base,
        turns: [
          {
            turnId: "t1",
            turnIndex: 1,
            speaker: "ari",
            role: "user",
            content: "Call Bea tonight.",
          },
        ],
      },
      {
        store,
        factWriter: citing(
          (input) => input.sources.find((s) => s.content === earlier)!,
          PHONE,
          `Bea's phone number is ${PHONE}.`,
        ),
      },
    );
    expect(receipt.factRecords).toEqual([]);
    expect(await facts(store)).toEqual([]);
    expect(screenCounts(receipt.rawRecords)).toEqual({
      factsDroppedPersonalData: 1,
      factsRefusedSecret: 0,
    });
    expect(JSON.stringify(receipt)).not.toContain(PHONE.slice(1));
  });

  it("drops a fact whose object holds an address the writer normalized while the cited turn is masked-clean", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    const turn = "Bea's mailbox is bea at example.com.";
    const receipt = await ingestMemoryConversation(
      {
        ...base,
        turns: [{ turnId: "t0", turnIndex: 0, speaker: "bea", role: "user", content: turn }],
      },
      {
        store,
        factWriter: citing(
          (input) => input.sources[0]!,
          "bea@example.com",
          "Bea's mailbox is bea@example.com.",
        ),
      },
    );
    expect(receipt.factRecords).toEqual([]);
    expect(screenCounts(receipt.rawRecords)).toEqual({
      factsDroppedPersonalData: 1,
      factsRefusedSecret: 0,
    });
    expect(JSON.stringify(await store.list())).not.toContain("bea@example.com");
  });

  it("refuses a fact whose object holds a secret, stores nothing for it and counts it value-free", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    const receipt = await ingestMemoryConversation(
      {
        ...base,
        turns: [
          {
            turnId: "t0",
            turnIndex: 0,
            speaker: "bea",
            role: "user",
            content: "Bea keeps a deploy token in the vault.",
          },
        ],
      },
      {
        store,
        factWriter: citing(
          (input) => input.sources[0]!,
          TOKEN,
          "Bea keeps a deploy token in the vault.",
        ),
      },
    );
    expect(receipt.factRecords).toEqual([]);
    expect(await facts(store)).toEqual([]);
    expect(screenCounts(receipt.rawRecords)).toEqual({
      factsDroppedPersonalData: 0,
      factsRefusedSecret: 1,
    });
    expect(JSON.stringify(await store.list())).not.toContain(TOKEN);
    expect(JSON.stringify(receipt)).not.toContain(TOKEN);
  });

  it("drops an assistant statement whose quote holds personal data from turns stored earlier under writeGate false", async () => {
    const store = new InMemoryMemoryStore({ embedder: null, writeGate: false });
    const said = `The front desk number is ${PHONE}.`;
    const first = await ingestMemoryConversation(
      {
        ...base,
        turns: [
          {
            turnId: "u0",
            turnIndex: 0,
            speaker: "ari",
            role: "user",
            content: "What is the desk number?",
          },
          { turnId: "a0", turnIndex: 1, speaker: "bea", role: "assistant", content: said },
        ],
      },
      { store, writeGate: false },
    );
    const speech: ConversationFactWriter = async (input) => {
      const source = input.sources.find((s) => s.content === said);
      return source === undefined
        ? { facts: [] }
        : {
            facts: [
              {
                subject: "assistant",
                relation: "assistant_said",
                supports: [
                  {
                    recordId: source.recordId,
                    start: source.start,
                    end: source.end,
                    quote: source.content,
                  },
                ],
              },
            ],
          };
    };
    const derived = await writeAcceptedConversationFacts(first.rawRecords, {
      store,
      factWriter: speech,
    });
    expect(derived).toEqual([]);
    expect(await facts(store)).toEqual([]);
    expect(screenCounts(first.rawRecords)).toEqual({
      factsDroppedPersonalData: 1,
      factsRefusedSecret: 0,
    });
  });

  it("with writeGate false on the ingest, the store's own gate screens the fact: an address the writer normalized drops it", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    const turn = "Bea's mailbox is bea at example.com.";
    const receipt = await ingestMemoryConversation(
      {
        ...base,
        turns: [{ turnId: "t0", turnIndex: 0, speaker: "bea", role: "user", content: turn }],
      },
      {
        store,
        writeGate: false,
        factWriter: citing(
          (input) => input.sources[0]!,
          "bea@example.com",
          "Bea's mailbox is bea@example.com.",
        ),
      },
    );
    expect(receipt.factRecords).toEqual([]);
    expect(screenCounts(receipt.rawRecords)).toEqual({
      factsDroppedPersonalData: 1,
      factsRefusedSecret: 0,
    });
    expect(JSON.stringify(await store.list())).not.toContain("bea@example.com");
  });

  it("reviewed: a writeGate key holding undefined screens with the default gate, as the ingest content screen does", async () => {
    const store = new InMemoryMemoryStore({ embedder: null, writeGate: false });
    const turn = "Bea's mailbox is bea at example.com.";
    const receipt = await ingestMemoryConversation(
      {
        ...base,
        turns: [{ turnId: "t0", turnIndex: 0, speaker: "bea", role: "user", content: turn }],
      },
      {
        store,
        writeGate: undefined,
        factWriter: citing(
          (input) => input.sources[0]!,
          "bea@example.com",
          "Bea's mailbox is bea@example.com.",
        ),
      },
    );
    expect(receipt.factRecords).toEqual([]);
    expect(screenCounts(receipt.rawRecords)).toEqual({
      factsDroppedPersonalData: 1,
      factsRefusedSecret: 0,
    });
    expect(JSON.stringify(await store.list())).not.toContain("bea@example.com");
  });

  it("reviewed: a secret in fact.relation (case-sensitive, so the lowercased canonical key misses it) refuses the fact", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    const turn = "Bea has a vault entry.";
    const relation = "AKIA" + "IOSFODNN7EXAMPLE";
    const receipt = await ingestMemoryConversation(
      {
        ...base,
        turns: [{ turnId: "t0", turnIndex: 0, speaker: "bea", role: "user", content: turn }],
      },
      {
        store,
        factWriter: async (input) => {
          const source = input.sources[0]!;
          return {
            facts: [
              {
                subject: "Bea",
                subjectId: "bea",
                relation,
                object: "vault",
                content: "Bea has a vault entry.",
                kind: "semantic",
                assertionStatus: "asserted",
                negated: false,
                event: false,
                supports: [{ recordId: source.recordId, start: 0, end: turn.length, quote: turn }],
              },
            ],
          };
        },
      },
    );
    expect(receipt.factRecords).toEqual([]);
    expect(screenCounts(receipt.rawRecords)).toEqual({
      factsDroppedPersonalData: 0,
      factsRefusedSecret: 1,
    });
    expect(JSON.stringify(await store.list())).not.toContain(relation);
  });

  it("guard: a fact with no personal data is stored as given, with no guard block and no count on the receipt", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    const turn = "I like green tea.";
    const receipt = await ingestMemoryConversation(
      {
        ...base,
        turns: [{ turnId: "t0", turnIndex: 0, speaker: "bea", role: "user", content: turn }],
      },
      {
        store,
        factWriter: async (input) => {
          const source = input.sources[0]!;
          return {
            facts: [
              {
                subject: "Bea",
                subjectId: "bea",
                relation: "likes",
                object: "green tea",
                content: "Bea likes green tea.",
                kind: "preference",
                assertionStatus: "asserted",
                negated: false,
                event: false,
                supports: [{ recordId: source.recordId, start: 0, end: turn.length, quote: turn }],
              },
            ],
          };
        },
      },
    );
    expect(Object.keys(receipt).sort()).toEqual(["factRecords", "rawRecords"]);
    expect(screenCounts(receipt.rawRecords)).toBeUndefined();
    expect(receipt.factRecords).toHaveLength(1);
    const fact = receipt.factRecords[0]!;
    expect(fact.content).toBe("Bea likes green tea.");
    expect(fact.metadata?.memoryGuard).toBeUndefined();
    expect(fact.metadata?.fact).toMatchObject({
      object: "green tea",
      sourceSpans: [
        { recordId: receipt.rawRecords[0]!.id, start: 0, end: turn.length, quote: turn },
      ],
    });
  });

  it("guard: redactPii false on the ingest and the store keeps a fact naming a phone number as given", async () => {
    const store = new InMemoryMemoryStore({ embedder: null, writeGate: { redactPii: false } });
    const turn = `Bea's number is ${PHONE}.`;
    const receipt = await ingestMemoryConversation(
      {
        ...base,
        turns: [{ turnId: "t0", turnIndex: 0, speaker: "bea", role: "user", content: turn }],
      },
      {
        store,
        writeGate: { redactPii: false },
        factWriter: citing((input) => input.sources[0]!, PHONE, `Bea's phone number is ${PHONE}.`),
      },
    );
    expect(Object.keys(receipt).sort()).toEqual(["factRecords", "rawRecords"]);
    expect(screenCounts(receipt.rawRecords)).toBeUndefined();
    expect(receipt.factRecords).toHaveLength(1);
    expect(receipt.factRecords[0]!.metadata?.fact).toMatchObject({
      object: PHONE,
      sourceSpans: [{ quote: turn }],
    });
  });

  it("guard: normal masked ingest keeps the fact and its span quote is the exact slice of the stored masked turn", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    const original = "Mail bea@example.com later. I like oolong tea.";
    const receipt = await ingestMemoryConversation(
      {
        ...base,
        turns: [{ turnId: "t0", turnIndex: 0, speaker: "bea", role: "user", content: original }],
      },
      {
        store,
        factWriter: async (input) => {
          const source = input.sources[0]!;
          return {
            facts: [
              {
                subject: "Bea",
                subjectId: "bea",
                relation: "likes",
                object: "oolong tea",
                content: "Bea likes oolong tea.",
                kind: "preference",
                assertionStatus: "asserted",
                negated: false,
                event: false,
                supports: [
                  {
                    recordId: source.recordId,
                    start: source.start,
                    end: source.end,
                    quote: source.content,
                  },
                ],
              },
            ],
          };
        },
      },
    );
    const raw = receipt.rawRecords[0]!;
    expect(raw.content).toContain("[REDACTED:pii.email]");
    expect(receipt.factRecords).toHaveLength(1);
    expect(screenCounts(receipt.rawRecords)).toBeUndefined();
    const span = (
      receipt.factRecords[0]!.metadata?.fact as {
        sourceSpans: Array<{ start: number; end: number; quote: string }>;
      }
    ).sourceSpans[0]!;
    expect(raw.content.slice(span.start, span.end)).toBe(span.quote);
    expect(JSON.stringify(await store.list())).not.toContain("bea@example.com");
  });
});
