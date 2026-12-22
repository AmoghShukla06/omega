// SqliteMemoryStore's put screens conversation fact metadata with its write gate, as the in-memory store does.
// Synthetic data only: example.com addresses.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { maskedMemoryWrite } from "@omega/memory";
import { SqliteMemoryStore } from "./sqlite.js";

const directory = mkdtempSync(join(tmpdir(), "omega-sqlite-fact-gate-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));
const EMAIL = "ada.lovelace@example.com";
const TOKEN = "ghp_" + "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789";
const record = (object: string, quote: string) => ({
  scope: "session" as const,
  sessionId: "tenant-session",
  kind: "semantic" as const,
  content: "Ada's mailbox is on file.",
  tags: ["conversation", "conversation-fact"],
  importance: 0.5,
  metadata: {
    fact: {
      version: "conversation-fact/v1",
      canonicalKey: JSON.stringify(["conversation-fact/v1", "ada", "mailbox", object]),
      object,
      sourceSpans: [{ recordId: "r0", turnId: "t0", start: 0, end: quote.length, quote }],
      validity: {
        subjectKey: "ada",
        attributeKey: "mailbox",
        valueKey: JSON.stringify([object, false]),
        validFrom: "2023-10-03T00:00:00.000Z",
      },
    },
  },
});

describe("SqliteMemoryStore put screens conversation fact metadata", () => {
  it("masks a raw email in metadata.fact, removes validity, names the fields, and refuses a secret", async () => {
    const store = await SqliteMemoryStore.open(join(directory, "a.db"));
    try {
      const saved = await store.put(record(EMAIL, `Ada's mailbox is ${EMAIL}.`));
      const fact = saved.metadata?.fact as Record<string, unknown>;
      expect(fact.object).toBe("[REDACTED:pii.email]");
      expect(fact.validity).toBeUndefined();
      expect(maskedMemoryWrite(saved)?.fields).toEqual(
        expect.arrayContaining(["metadata.fact.object", "metadata.fact.sourceSpans"]),
      );
      expect(JSON.stringify(await store.list())).not.toContain(EMAIL);
      await expect(store.put(record(TOKEN, "Ada keeps a deploy token."))).rejects.toMatchObject({
        code: "MEMORY_WRITE_BLOCKED",
      });
      expect(JSON.stringify(await store.list())).not.toContain(TOKEN);
    } finally {
      await (store as unknown as { close?: () => Promise<void> | void }).close?.();
    }
  });
});
