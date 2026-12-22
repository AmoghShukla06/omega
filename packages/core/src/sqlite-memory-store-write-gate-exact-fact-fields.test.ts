// SqliteMemoryStore's restoreSnapshot runs the same fact-field screen as put. A restore keeps records
// byte-exact, so it masks nothing: raw personal data in metadata.fact.object refuses the restore, naming the field, unless
// the store keeps personal data (redactPii false); a secret there refuses it whatever redactPii says.
// Synthetic data only: example.com addresses and a documentation-shaped token.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryMemoryStore, MemoryWriteBlockedError } from "@omega/memory";
import { SqliteMemoryStore } from "./sqlite.js";

const EMAIL = "ada.lovelace@example.com";
const TOKEN = "ghp_" + "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789";
const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

const record = (object: string) => ({
  scope: "session" as const,
  sessionId: "tenant-session",
  kind: "semantic" as const,
  content: "Ada's mailbox is on file.",
  tags: ["conversation", "conversation-fact"],
  importance: 0.5,
  metadata: {
    fact: {
      version: "conversation-fact/v1",
      canonicalKey: JSON.stringify(["conversation-fact/v1", "ada", "mailbox", "on-file"]),
      object,
      sourceSpans: [{ recordId: "r0", turnId: "t0", start: 0, end: 10, quote: "Ada wrote." }],
    },
  },
});

async function bundleOf(object: string) {
  const open = new InMemoryMemoryStore({ embedder: null, writeGate: false });
  await open.put(record(object));
  return open.exportSnapshot();
}

async function sqlite(
  options?: Parameters<typeof SqliteMemoryStore.open>[1],
): Promise<SqliteMemoryStore> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-sqlite-exact-fact-"));
  dirs.push(dir);
  return SqliteMemoryStore.open(path.join(dir, "memory.sqlite"), options);
}

describe("SqliteMemoryStore restore runs the fact-field screen", () => {
  it("refuses a snapshot whose metadata.fact.object holds a raw email, naming the field, and stores nothing", async () => {
    const store = await sqlite();
    try {
      const refusal = await store.restoreSnapshot(await bundleOf(EMAIL)).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(refusal).toBeInstanceOf(MemoryWriteBlockedError);
      expect(refusal).toMatchObject({
        code: "MEMORY_WRITE_BLOCKED",
        field: "metadata.fact.object",
      });
      expect(JSON.stringify(await store.list())).not.toContain(EMAIL);
    } finally {
      store.close?.();
    }
  });

  it("with redactPii false, refuses a secret in metadata.fact.object and restores personal data byte-exact", async () => {
    const store = await sqlite({ writeGate: { redactPii: false } });
    try {
      await expect(store.restoreSnapshot(await bundleOf(TOKEN))).rejects.toMatchObject({
        code: "MEMORY_WRITE_BLOCKED",
        field: "metadata.fact.object",
      });
      expect(await store.list()).toEqual([]);
      const bundle = await bundleOf(EMAIL);
      await store.restoreSnapshot(bundle);
      expect((await store.list()).map((held) => held.metadata)).toEqual(
        bundle.records.map((held) => held.metadata),
      );
    } finally {
      store.close?.();
    }
  });
});
