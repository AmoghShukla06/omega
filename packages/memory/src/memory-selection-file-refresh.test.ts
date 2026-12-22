import { mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { FileMemoryStore } from "./stores/memory.js";
import type { MemorySelectionReply, MemorySelectionRequest, MemorySelector } from "./memory-selection.js";

const QUERY = { scopes: ["workspace" as const], workspaceId: "w", text: "ledger", now: "2026-11-06T00:00:00.000Z", limit: 3, retrieval: { answerTimeSelection: true } };

async function seed(store: FileMemoryStore): Promise<void> {
  for (let index = 0; index < 8; index += 1) {
    await store.put({ scope: "workspace", workspaceId: "w", content: `ledger note ${index}`, tags: [], importance: 0.5 });
  }
}

afterEach(() => { vi.useRealTimers(); });

describe("file selection rechecks authoritative disk state across instances", () => {
  it.each(["keep", "named", "head", "all", "fallback"] as const)("honors a second instance during default selection: %s", async (mode) => {
    const directory = await mkdtemp(join(tmpdir(), "memory-selection-refresh-"));
    try {
      const file = join(directory, "memory.json");
      const writer = new FileMemoryStore(file, { selector: null });
      const seen: MemorySelectionRequest[] = [];
      const deleted: { readonly id: string; readonly ok: boolean }[] = [];
      const selector: MemorySelector = { async select(request) {
        seen.push(request);
        const victims = mode === "all" ? request.candidates : mode === "head" || mode === "fallback" ? request.candidates.slice(0, 1)
          : mode === "named" ? request.candidates.slice(4, 5) : [];
        for (const candidate of victims) {
          if (candidate.ref === undefined) throw new Error("missing candidate ref");
          deleted.push({ id: candidate.ref, ok: await writer.delete(candidate.ref) });
        }
        return mode === "fallback" ? { text: "", error: "provider_error" } : { text: "[m5] [m6] [m7]" };
      } };
      const reader = new FileMemoryStore(file, { selector });
      await seed(reader);
      const before = await reader.search({ ...QUERY, limit: 8, retrieval: { answerTimeSelection: false } });
      expect(before).toHaveLength(8);
      expect(seen).toHaveLength(0);
      // No reader load/list/write occurs while the selector uses the OTHER instance to delete.
      const result = await reader.search(QUERY);
      expect(seen).toHaveLength(1);
      expect(seen[0]?.candidates).toHaveLength(8);
      expect(deleted).toHaveLength(mode === "all" ? 8 : mode === "keep" ? 0 : 1);
      expect(deleted.every(({ ok }) => ok)).toBe(true);
      const present = new Set((await writer.list("workspace")).map((record) => record.id));
      expect(present.size).toBe(8 - deleted.length);
      expect(deleted.every(({ id }) => !present.has(id))).toBe(true);
      expect(result.every((row) => present.has(row.record.id))).toBe(true);
      if (mode === "all") {
        expect(result).toEqual([]);
      } else {
        const indices = mode === "fallback" ? [1, 2, 3] : mode === "named" ? [5, 6, 0] : mode === "head" ? [4, 5, 1] : [4, 5, 0];
        expect(result.map((row) => row.record.id)).toEqual(indices.map((index) => before[index]!.record.id));
        expect(result).toHaveLength(3);
        expect(result.every((row) => row.selection?.pool === 8)).toBe(true);
        if (mode === "keep") expect(result.every((row) => row.selection?.removed === undefined)).toBe(true);
        else expect(result.every((row) => row.selection?.removed === 1)).toBe(true);
        if (mode === "fallback") expect(result[0]?.selection).toMatchObject({ fallback: "full", error: "provider_error" });
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("rechecks after a selector timeout and ignores the late reply naming the deleted head", async () => {
    const directory = await mkdtemp(join(tmpdir(), "memory-selection-refresh-timeout-"));
    try {
      const file = join(directory, "memory.json");
      const writer = new FileMemoryStore(file, { selector: null });
      let mutationFinished: () => void = () => {};
      const mutation = new Promise<void>((resolve) => { mutationFinished = resolve; });
      let finish: (reply: MemorySelectionReply) => void = () => { throw new Error("selector not waiting"); };
      let deleted = false;
      let victim: string | undefined;
      let signal: AbortSignal | undefined;
      const seen: MemorySelectionRequest[] = [];
      const selector: MemorySelector = { async select(request) {
        seen.push(request);
        signal = request.signal;
        try {
          victim = request.candidates[0]?.ref;
          if (victim === undefined) throw new Error("missing candidate ref");
          deleted = await writer.delete(victim);
          return new Promise<MemorySelectionReply>((resolve) => { finish = resolve; });
        } finally {
          mutationFinished();
        }
      } };
      const reader = new FileMemoryStore(file, { selector });
      await seed(reader);
      const before = await reader.search({ ...QUERY, limit: 8, retrieval: { answerTimeSelection: false } });
      expect(before).toHaveLength(8);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const pending = reader.search(QUERY);
      // Wait for real disk publication before advancing the selector deadline, not a timing guess.
      await mutation;
      expect(seen).toHaveLength(1);
      expect(deleted).toBe(true);
      expect(victim).toBe(before[0]?.record.id);
      await vi.advanceTimersByTimeAsync(20001);
      const result = await pending;
      expect(result.map((row) => row.record.id)).toEqual(before.slice(1, 4).map((row) => row.record.id));
      expect(result[0]?.selection).toMatchObject({ fallback: "full", error: "selection_timeout", removed: 1 });
      expect(signal?.aborted).toBe(true);
      const snapshot = JSON.stringify(result);
      finish({ text: "[m1]", inputTokens: 7 });
      await vi.advanceTimersByTimeAsync(1);
      expect(JSON.stringify(result)).toBe(snapshot);
      expect(seen).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each(["missing", "malformed"] as const)("fails closed instead of trusting cached rows when disk is %s", async (mode) => {
    const directory = await mkdtemp(join(tmpdir(), "memory-selection-refresh-error-"));
    try {
      const file = join(directory, "memory.json");
      let calls = 0;
      let changed = false;
      const selector: MemorySelector = { async select() {
        calls += 1;
        if (mode === "missing") await unlink(file);
        else await writeFile(file, "not-json", "utf8");
        changed = true;
        return { text: "[m5]" };
      } };
      const reader = new FileMemoryStore(file, { selector });
      await seed(reader);
      await expect(reader.search(QUERY)).rejects.toThrow();
      expect(calls).toBe(1);
      expect(changed).toBe(true);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
