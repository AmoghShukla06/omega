import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it, vi } from "vitest";

import * as memory from "../index.js";
import { FileMemoryStore, InMemoryMemoryStore, MemoryWriteBlockedError, type MemoryStore } from "../stores/memory.js";
import type { Mem0Memory } from "./mem0.js";

// Resolve the barrel inside each case so the base fails by name, not at collection.
function facade(store: MemoryStore = new InMemoryMemoryStore({ embedder: null })) {
  const Constructor = Reflect.get(memory, "Mem0Memory") as typeof Mem0Memory;
  expect(Constructor, "the public Mem0Memory export is required").toBeTypeOf("function");
  return new Constructor(store);
}

const alice = { user_id: "alice" };
const bob = { user_id: "bob" };
const TOKEN = "ghp_" + "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789";

// brief: "In RUNTIME_DEFAULT_RECALL set joinCompletion: false and lexicalAssociation: false (in place)"; paired RED: contexts-default-profile.test.ts PROFILE_JOIN_LEXICAL_OFF.
const DEFAULT_STORE_KEYS = {
  mode: "hybrid", gistRescue: true, answerFromRecalledEvidence: true, preferenceIntent: true, predicatePairRecall: true,
  eventRangeExecute: true, termSpecificity: true, rankResolution: true, joinCompletion: false, replyPromotion: true,
  replyQueryGate: true, lexicalAssociation: false, legInterleave: true, contextKeys: true, gistBlend: true,
  factSourceFusion: true, factAugmentedKey: true, gistMargin: true, selectionNoPad: true, queryCenteredWindow: true,
  recencyFromValidTime: true, supersessionDemotion: true, supersessionOrder: true, aggregateExpansion: true, boundedQueryVariants: "fast",
  sessionSummaries: true, turnNeighbours: 1, rankFusion: "rrf", episodicContext: true, conversationFactValidity: "auto",
  selectionRerank: "off", includeDiagnostics: false
};

const dirs: string[] = [];
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

describe("Mem0 facade default recall and in-place update", () => {
  it("RED3 search sends the default recall store keys when no retrieval is given", async () => {
    expect(Object.keys(DEFAULT_STORE_KEYS)).toHaveLength(32);
    const store = new InMemoryMemoryStore({ embedder: null });
    const client = facade(store);
    await client.add("tea", alice);
    const search = vi.spyOn(store, "search");
    await client.search("tea", alice);
    await client.search("tea", alice);
    expect(search.mock.calls[0]![0]).toMatchObject({ text: "tea", scopes: ["user"], ownerId: "alice" });
    expect(search.mock.calls[0]![0].retrieval).toEqual(DEFAULT_STORE_KEYS);
    // A fresh copy each call: mutating one never reaches the shared constant or the next call.
    expect(search.mock.calls[1]![0].retrieval).not.toBe(search.mock.calls[0]![0].retrieval);
    expect(Reflect.get(memory, "DEFAULT_RECALL_RETRIEVAL")).toEqual(DEFAULT_STORE_KEYS);
    expect(Object.isFrozen(Reflect.get(memory, "DEFAULT_RECALL_RETRIEVAL"))).toBe(true);
  });

  it("RED3 search passes an own-data caller retrieval policy instead of the default", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    const client = facade(store);
    await client.add("tea", alice);
    const search = vi.spyOn(store, "search");
    await client.search("tea", { ...alice, retrieval: { mode: "keyword" } } as never);
    expect(search.mock.calls[0]![0].retrieval).toEqual({ mode: "keyword" });
    await client.search("tea", { ...alice, retrieval: {} } as never);
    expect(search.mock.calls[1]![0].retrieval).toEqual({});
  });

  it("RED3 search ignores an inherited or accessor retrieval and keeps the default", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    const client = facade(store);
    await client.add("tea", alice);
    const search = vi.spyOn(store, "search");
    const inherited = Object.create({ retrieval: { mode: "keyword" } }) as Record<string, unknown>;
    inherited["user_id"] = "alice";
    // select() rejects unknown own keys only; an inherited key is not an own key, so it is ignored.
    await client.search("tea", inherited as never);
    let reads = 0;
    const accessor = { ...alice };
    Object.defineProperty(accessor, "retrieval", { enumerable: true, get() { reads += 1; return { mode: "keyword" }; } });
    await client.search("tea", accessor as never);
    expect(reads).toBe(0);
    for (const call of search.mock.calls) expect(call[0].retrieval).toEqual(DEFAULT_STORE_KEYS);
    expect(search).toHaveBeenCalledTimes(2);
  });

  it("RED3 search refuses a non-object retrieval before the store is called", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    const client = facade(store);
    const search = vi.spyOn(store, "search");
    for (const retrieval of [null, ["hybrid"], "hybrid", 7]) {
      await expect(client.search("tea", { ...alice, retrieval } as never)).rejects.toThrow(/retrieval must be/);
    }
    expect(search).not.toHaveBeenCalled();
  });

  it("RED3 update keeps the id on InMemoryMemoryStore with one store.update and no put or delete", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    const client = facade(store);
    const original = await store.put({ scope: "user", ownerId: "alice", kind: "preference", content: "tea",
      tags: ["drink"], importance: 0.7, metadata: { source: "manual" } });
    const update = vi.spyOn(store, "update"), put = vi.spyOn(store, "put"), del = vi.spyOn(store, "delete");
    const updated = await client.update(original.id, "coffee");
    expect(update).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0]![0]).toBe(original.id);
    expect(put).not.toHaveBeenCalled();
    expect(del).not.toHaveBeenCalled();
    expect(updated.id).toBe(original.id);
    expect((updated as { replaced_id?: string | null }).replaced_id).toBeNull();
    expect(updated.memory).toBe("coffee");
    expect(updated.created_at).toBe(original.createdAt);
    expect(await store.list()).toMatchObject([{ id: original.id, scope: "user", ownerId: "alice", kind: "preference",
      content: "coffee", tags: ["drink"], importance: 0.7, metadata: { source: "manual" } }]);
  });

  it("RED3 update keeps the id on FileMemoryStore", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omega-mem0-red3-"));
    dirs.push(dir);
    const file = join(dir, "memory.json");
    const store = new FileMemoryStore(file, { selector: null, embedder: null, lexical: null });
    const original = await store.put({ scope: "user", ownerId: "alice", content: "tea", tags: ["drink"], importance: 0.6 });
    const updated = await facade(store).update(original.id, "coffee");
    expect(updated.id).toBe(original.id);
    expect((updated as { replaced_id?: string | null }).replaced_id).toBeNull();
    const reopened = new FileMemoryStore(file, { selector: null, embedder: null, lexical: null });
    expect(await reopened.list()).toMatchObject([{ id: original.id, content: "coffee", tags: ["drink"], importance: 0.6 }]);
  });

  it("RED3 history after an in-place update reports ADD then UPDATE on the same id", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    const client = facade(store);
    const [saved] = await client.add("tea", alice);
    const updated = await client.update(saved!.id, "coffee");
    expect(updated.id).toBe(saved!.id);
    const operations = await store.listOperations({ memoryId: saved!.id });
    expect(await client.history(saved!.id)).toEqual([
      { id: operations[0]!.id, memory_id: saved!.id, event: "ADD", old_memory: null, new_memory: "tea", created_at: operations[0]!.createdAt },
      { id: operations[1]!.id, memory_id: saved!.id, event: "UPDATE", old_memory: "tea", new_memory: "coffee", created_at: operations[1]!.createdAt }
    ]);
  });

  it("RED3 history maps a native store.update to UPDATE", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    const client = facade(store);
    const [saved] = await client.add("tea", alice);
    await store.update(saved!.id, { content: "coffee" });
    const operations = await store.listOperations({ memoryId: saved!.id });
    expect(operations.map((op) => op.kind)).toEqual(["record.put", "record.update"]);
    expect((await client.history(saved!.id)).map((entry) => entry.event)).toEqual(["ADD", "UPDATE"]);
  });

  it("RED3 update on a store without update reports replaced_id as the old id", async () => {
    const inner = new InMemoryMemoryStore({ embedder: null });
    const client = facade({ put: inner.put.bind(inner), list: inner.list.bind(inner),
      search: inner.search.bind(inner), delete: inner.delete.bind(inner) });
    const [saved] = await client.add("tea", alice);
    const updated = await client.update(saved!.id, "coffee");
    expect(updated.memory).toBe("coffee");
    expect(updated.id).not.toBe(saved!.id);
    expect((updated as { replaced_id?: string | null }).replaced_id).toBe(saved!.id);
  });

  it("RED3 infer true names the extraction path before any write", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    const client = facade(store);
    const put = vi.spyOn(store, "put"), operations = vi.spyOn(store, "listOperations");
    const failure = await client.add("tea", { ...alice, infer: true } as never).then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    const message = (failure as Error).message;
    expect(message).toMatch(/inference/);
    expect(message).toContain("extractMemoryCascade");
    expect(message).toContain("createConversationFactWriter");
    expect(put).not.toHaveBeenCalled();
    expect(operations).not.toHaveBeenCalled();
    expect(await store.list()).toEqual([]);
  });

  it("CONTROL RED3 direct store.search with no policy still sends no retrieval", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    await store.put({ scope: "user", ownerId: "alice", content: "tea", tags: [], importance: 0.5 });
    const search = vi.spyOn(store, "search");
    await store.search({ text: "tea", scopes: ["user"], ownerId: "alice" });
    expect(search.mock.calls[0]![0]).not.toHaveProperty("retrieval");
  });

  it("CONTROL RED3 update with secret-like content is refused by the write gate and leaves the record unchanged", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    const client = facade(store);
    const [saved] = await client.add("tea", alice);
    await expect(client.update(saved!.id, `deploy token is ${TOKEN}`)).rejects.toBeInstanceOf(MemoryWriteBlockedError);
    expect(await client.get(saved!.id)).toEqual(saved);
    expect((await store.list()).map((row) => [row.id, row.content])).toEqual([[saved!.id, "tea"]]);
  });

  it("CONTROL RED3 a look-alike update on a non-instance store is never called", async () => {
    const inner = new InMemoryMemoryStore({ embedder: null });
    const lookAlike = vi.fn(async () => undefined);
    const client = facade({ put: inner.put.bind(inner), list: inner.list.bind(inner),
      search: inner.search.bind(inner), delete: inner.delete.bind(inner), update: lookAlike } as never);
    const [saved] = await client.add("tea", alice);
    const updated = await client.update(saved!.id, "coffee");
    expect(lookAlike).not.toHaveBeenCalled();
    expect(updated.memory).toBe("coffee");
  });

  it("CONTROL RED3 an update by one user's facade leaves another user's records untouched", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    const client = facade(store);
    const [a] = await client.add("tea alice", alice);
    const [b] = await client.add("tea bob", bob);
    await client.update(a!.id, "coffee alice");
    expect((await client.get_all(bob)).map((row) => [row.id, row.memory])).toEqual([[b!.id, "tea bob"]]);
    expect((await client.get_all(alice)).map((row) => row.memory)).toEqual(["coffee alice"]);
  });
});
