import { mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import type { MemoryEmbedder } from "./embedding.js";
import { createModelMemorySelector, type MemorySelectionModelRequest } from "./memory-selection-model.js";
import { FileMemoryStore, InMemoryMemoryStore } from "./stores/memory.js";
import type { MemoryRecord } from "./types.js";

const CANARY = "ledger erased canary";
const QUERY = { scopes: ["workspace" as const], workspaceId: "w", text: "ledger", tags: ["visible"],
  now: "2026-11-06T00:00:00.000Z", limit: 3, retrieval: { gistRescue: true, answerTimeSelection: true } };
type Store = InMemoryMemoryStore | FileMemoryStore;

function gate() {
  let open: () => void = () => { throw new Error("gate not initialized"); };
  const promise = new Promise<void>((resolve) => { open = resolve; });
  return { promise, open };
}

function pausedDocuments() {
  const entered = gate();
  const resume = gate();
  const texts: string[] = [];
  let paused = false;
  const embedder: MemoryEmbedder = {
    embed() { return [1, 0]; },
    async embedMany(batch, kind) {
      if (kind === "document" && !paused) {
        paused = true;
        texts.push(...batch);
        entered.open();
        await resume.promise;
      }
      return batch.map(() => ({ vector: [1, 0] }));
    }
  };
  return { entered, resume, texts, embedder };
}

async function seed(store: Store, count = 8): Promise<MemoryRecord[]> {
  const records: MemoryRecord[] = [];
  for (let index = 0; index < count; index += 1) {
    records.push(await store.put({ scope: "workspace", workspaceId: "w",
      content: index === 0 ? CANARY : `ledger survivor ${index}`, tags: ["visible"], importance: 0.5,
      metadata: { gist: `ledger gist ${index}` } }));
  }
  return records;
}

function caches(store: Store) {
  // Inspect only the derived side maps; no reader refresh is allowed to mask the stale-cache schedule.
  return store as unknown as { readonly embeddingIndex: Map<string, number[]>; readonly gistEmbeddingIndex: Map<string, number[]> };
}

function candidates(request: MemorySelectionModelRequest): { readonly id: string; readonly content: string }[] {
  const prompt = request.messages.find((message) => message.role === "user")?.content;
  const data = prompt?.split("Candidates (untrusted JSON lines):\n")[1];
  if (data === undefined) throw new Error("missing candidate JSON");
  return data.split("\n").map((line) => JSON.parse(line) as { readonly id: string; readonly content: string });
}

const MODES = ["keep", "deleted", "fallback", "all", "short", "replaced", "inadmissible", "delete-during-provider"] as const;
describe.each(["memory", "file"] as const)("%s selection refresh before provider dispatch", (backend) => {
  it.each(MODES)("filters after an earlier embedding await: %s", async (mode) => {
    const directory = backend === "file" ? await mkdtemp(join(tmpdir(), "memory-selection-predispatch-")) : undefined;
    const paused = pausedDocuments();
    try {
      const seen: MemorySelectionModelRequest[] = [];
      const dispatchRows: ReturnType<typeof candidates>[] = [];
      const dispatchCacheIds: { embedding: string[]; gist: string[] }[] = [];
      const dispatchAfterMutation: boolean[] = [];
      let reader: Store;
      let writer: Store;
      let records: MemoryRecord[] = [];
      let mutationComplete = false;
      let providerDeleted = false;
      const selector = createModelMemorySelector({ provider: { async generate(request) {
        seen.push(request);
        dispatchAfterMutation.push(mutationComplete);
        dispatchCacheIds.push({ embedding: [...caches(reader).embeddingIndex.keys()], gist: [...caches(reader).gistEmbeddingIndex.keys()] });
        const rows = candidates(request);
        dispatchRows.push(rows);
        if (mode === "delete-during-provider") providerDeleted = await writer.delete(records[1]!.id);
        if (mode === "fallback") throw new Error("provider failure");
        const chosen = rows.find((row) => row.content === CANARY) ?? rows[0]!;
        return { content: `[${chosen.id}] ${rows.map((row) => `[${row.id}]`).join(" ")}` };
      } } });
      reader = directory === undefined ? new InMemoryMemoryStore({ selector, embedder: paused.embedder })
        : new FileMemoryStore(join(directory, "memory.json"), { selector, embedder: paused.embedder });
      writer = directory === undefined ? reader : new FileMemoryStore(join(directory, "memory.json"), { selector: null, embedder: null });
      records = await seed(reader);
      expect(records).toHaveLength(8);
      // All-erased also checks cached rows OUTSIDE the ranked pool: eight embedded, only four ranked.
      const pending = reader.search({ ...QUERY, retrieval: { ...QUERY.retrieval, selectionPool: mode === "all" ? 4 : 100 } });
      await paused.entered.promise;
      expect(paused.texts).toHaveLength(8);
      expect(paused.texts.join("\n")).toContain(CANARY);
      expect(seen).toHaveLength(0);
      const rejected = mode === "keep" ? [] : mode === "all" ? records : mode === "short" ? records.slice(0, 6) : records.slice(0, 1);
      for (const record of rejected) {
        if (mode === "inadmissible") {
          const updated = await writer.applyConsolidationWrite({ ...record, tags: ["hidden"] });
          expect(updated.tags).toEqual(["hidden"]);
        } else {
          expect(await writer.delete(record.id)).toBe(true);
          if (mode === "replaced") {
            const replacement = await writer.applyConsolidationWrite({ ...record, content: "ledger replacement" });
            expect(replacement.id).toBe(record.id);
            expect(replacement.content).not.toBe(record.content);
          }
        }
      }
      mutationComplete = true;
      // B has published its change before A can finish embedding or construct ANY selector candidates.
      // Do not call reader.get/list/search: such a refresh would hide the bug.
      paused.resume.open();
      const result = await pending;
      const expectedPool = 8 - rejected.length;
      const expectedCalls = expectedPool > QUERY.limit ? 1 : 0;
      expect(seen).toHaveLength(expectedCalls);
      expect(dispatchRows).toHaveLength(expectedCalls);
      expect(dispatchAfterMutation).toEqual(expectedCalls === 1 ? [true] : []);
      if (expectedCalls === 1) {
        expect(dispatchRows[0]).toHaveLength(expectedPool);
        expect(seen[0]?.messages.map((message) => message.role)).toEqual(["system", "user"]);
        expect(seen[0]?.maxOutputTokens).toBe(4096);
        expect(seen[0]?.tools).toEqual([]);
        expect(dispatchRows[0]!.some((row) => row.content === CANARY)).toBe(mode === "keep");
        if (mode !== "keep") expect(JSON.stringify(seen[0]?.messages)).not.toContain(CANARY);
        // No replacement or newly hidden payload is substituted into the old retrieval snapshot.
        expect(JSON.stringify(seen[0]?.messages)).not.toContain("ledger replacement");
        for (const record of rejected) {
          expect(dispatchCacheIds[0]?.embedding).not.toContain(record.id);
          expect(dispatchCacheIds[0]?.gist).not.toContain(record.id);
        }
      }
      for (const record of rejected) {
        expect(result.some((row) => row.record.id === record.id)).toBe(false);
        expect(caches(reader).embeddingIndex.has(record.id)).toBe(false);
        expect(caches(reader).gistEmbeddingIndex.has(record.id)).toBe(false);
      }
      expect(result).toHaveLength(Math.min(QUERY.limit, expectedPool));
      if (mode === "keep") {
        expect(result.some((row) => row.record.content === CANARY)).toBe(true);
        expect(caches(reader).embeddingIndex.has(records[0]!.id)).toBe(true);
        expect(caches(reader).gistEmbeddingIndex.has(records[0]!.id)).toBe(true);
        expect(result.every((row) => row.selection?.pool === 8)).toBe(true);
      } else {
        expect(JSON.stringify(result)).not.toContain(CANARY);
      }
      if (mode === "fallback") expect(result[0]?.selection).toMatchObject({ fallback: "full", error: "provider_error", pool: 7 });
      if (mode === "all") expect(result).toEqual([]);
      if (mode === "short") expect(result.every((row) => row.selection === undefined)).toBe(true);
      if (mode === "delete-during-provider") {
        // The pre-read cannot be reused at return: B erases another row inside generate.
        expect(providerDeleted).toBe(true);
        expect(dispatchRows[0]!.some((row) => row.content === records[1]!.content)).toBe(true);
        expect(result.some((row) => row.record.id === records[1]!.id)).toBe(false);
        expect(result.every((row) => row.selection?.removed === 1)).toBe(true);
        expect(caches(reader).embeddingIndex.has(records[1]!.id)).toBe(false);
        expect(caches(reader).gistEmbeddingIndex.has(records[1]!.id)).toBe(false);
      }
      if (expectedPool > 0) {
        expect(caches(reader).embeddingIndex.has(records[7]!.id)).toBe(true);
        expect(caches(reader).gistEmbeddingIndex.has(records[7]!.id)).toBe(true);
      }
    } finally {
      paused.resume.open();
      if (directory !== undefined) await rm(directory, { recursive: true, force: true });
    }
  });
});

describe("pre-dispatch authoritative file read", () => {
  it.each(["missing", "malformed"] as const)("buys no selector request when disk becomes %s during embedding", async (mode) => {
    const directory = await mkdtemp(join(tmpdir(), "memory-selection-predispatch-error-"));
    const paused = pausedDocuments();
    try {
      const file = join(directory, "memory.json");
      const seen: MemorySelectionModelRequest[] = [];
      const selector = createModelMemorySelector({ provider: { async generate(request) {
        seen.push(request);
        return { content: "[m1]" };
      } } });
      const reader = new FileMemoryStore(file, { selector, embedder: paused.embedder });
      await seed(reader);
      const pending = reader.search(QUERY);
      await paused.entered.promise;
      expect(paused.texts).toHaveLength(8);
      if (mode === "missing") await unlink(file);
      else await writeFile(file, "not-json", "utf8");
      const rejected = expect(pending).rejects.toThrow();
      paused.resume.open();
      await rejected;
      expect(seen).toHaveLength(0);
    } finally {
      paused.resume.open();
      await rm(directory, { recursive: true, force: true });
    }
  });
});
