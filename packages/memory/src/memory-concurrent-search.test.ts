import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { MemoryEmbedder, MemoryEmbeddingKind } from "./embedding.js";
import { FileMemoryStore, InMemoryMemoryStore } from "./stores/memory.js";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function delayedEmbedder(delayMs: number): MemoryEmbedder {
  return {
    async embed(text) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      const code = text.charCodeAt(0) || 1;
      return [Math.sin(code), Math.cos(code), 1];
    }
  };
}

/**
 * Runs `during` inside every query embedding, so each search attempt is in flight while it runs. `queries` counts the
 * query embeddings: each FileMemoryStore search attempt embeds its query once, so a second count means a retry.
 */
function queryHookEmbedder(during: () => Promise<void>) {
  let queries = 0;
  const embedder: MemoryEmbedder = {
    async embed(_text: string, kind?: MemoryEmbeddingKind) {
      if (kind === "query") {
        queries += 1;
        await during();
      }
      return [1, 0, 0];
    }
  };
  return { embedder, queries: () => queries };
}

async function fileStorePath(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-mem-conc-file-"));
  dirs.push(dir);
  return path.join(dir, "store.json");
}

describe("concurrent memory search per-row revalidation", () => {
  it("never returns empty on InMemoryMemoryStore with 100 and 1,000 concurrent searchers and writers under a 20 ms embedder", async () => {
    for (const agentCount of [100, 1000]) {
      const store = new InMemoryMemoryStore({ embedder: delayedEmbedder(20), selector: null });
      await Promise.all(
        Array.from({ length: agentCount }, (_, i) =>
          store.put({
            scope: "workspace", importance: 0.5,
            kind: "semantic",
            workspaceId: "ws-" + i,
            content: "agent-" + i + " favorite color is cobalt",
            tags: ["fact", "agent-" + i]
          })
        )
      );

      let emptyCount = 0;
      await Promise.all(
        Array.from({ length: agentCount }, async (_, i) => {
          const searchPromise = store.search({
            text: "favorite color cobalt",
            workspaceId: "ws-" + i,
            scopes: ["workspace"],
            limit: 5
          });
          // Concurrent write to another workspace while embedder is in flight
          const writePromise = store.put({
            scope: "workspace", importance: 0.5,
            kind: "episodic",
            workspaceId: "ws-other-" + i,
            content: "concurrent note " + i,
            tags: ["note"]
          });
          const [results] = await Promise.all([searchPromise, writePromise]);
          if (results.length === 0) emptyCount += 1;
        })
      );
      expect(emptyCount).toBe(0);
    }
  }, 60_000);

  it("never returns empty on FileMemoryStore with 50 concurrent searchers and writers under an embedder", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-mem-conc-file-"));
    dirs.push(dir);
    const store = new FileMemoryStore(path.join(dir, "store.json"), { embedder: delayedEmbedder(15), selector: null });

    const agentCount = 50;
    for (let i = 0; i < agentCount; i += 1) {
      await store.put({
        scope: "workspace", importance: 0.5,
        kind: "semantic",
        workspaceId: "ws-" + i,
        content: "agent-" + i + " deployment region is eu-west",
        tags: ["fact"]
      });
    }

    let emptyCount = 0;
    await Promise.all(
      Array.from({ length: agentCount }, async (_, i) => {
        const searchPromise = store.search({
          text: "deployment region eu-west",
          workspaceId: "ws-" + i,
          scopes: ["workspace"],
          limit: 5
        });
        const writePromise = store.put({
          scope: "workspace", importance: 0.5,
          kind: "episodic",
          workspaceId: "ws-write-" + i,
          content: "concurrent file note " + i,
          tags: ["note"]
        });
        const [results] = await Promise.all([searchPromise, writePromise]);
        if (results.length === 0) emptyCount += 1;
      })
    );
    expect(emptyCount).toBe(0);
  }, 60_000);

  it("drops only a row deleted or mutated during an in-flight search while keeping untouched matching rows", async () => {
    let releaseEmbed!: () => void;
    let enteredEmbed!: () => void;
    const embedEntered = new Promise<void>((r) => { enteredEmbed = r; });
    const embedGate = new Promise<void>((r) => { releaseEmbed = r; });
    let holdOnce = true;

    const store = new InMemoryMemoryStore({
      selector: null,
      embedder: {
        async embed() {
          if (holdOnce) {
            holdOnce = false;
            enteredEmbed();
            await embedGate;
          }
          return [1, 0, 0];
        }
      }
    });

    const keep = await store.put({ scope: "workspace", importance: 0.5, kind: "semantic", workspaceId: "ws-1", content: "alpha release checklist", tags: ["release"] });
    const dropDeleted = await store.put({ scope: "workspace", importance: 0.5, kind: "semantic", workspaceId: "ws-1", content: "beta release checklist", tags: ["release"] });
    const dropUpdated = await store.put({ scope: "workspace", importance: 0.5, kind: "semantic", workspaceId: "ws-1", content: "gamma release checklist", tags: ["release"] });

    const searchPromise = store.search({ text: "release checklist", workspaceId: "ws-1", scopes: ["workspace"], limit: 10 });
    await embedEntered;

    await store.delete(dropDeleted.id);
    await store.update(dropUpdated.id, { content: "gamma mutated checklist" });
    releaseEmbed();

    const results = await searchPromise;
    const ids = results.map((r) => r.record.id);
    expect(ids).toContain(keep.id);
    expect(ids).not.toContain(dropDeleted.id);
    expect(ids).not.toContain(dropUpdated.id);
  });
  // the File store fenced the whole search when this instance published a write of its own while the search
  // awaited, and searchFileMemory answered [] at once. These hold the query embedding open across such a write.
  it("never returns empty on FileMemoryStore when this instance's own unrelated put lands during each of 50 searches", async () => {
    let store!: FileMemoryStore;
    let writes = 0;
    const hook = queryHookEmbedder(async () => {
      writes += 1;
      await store.put({ scope: "workspace", importance: 0.5, kind: "episodic", workspaceId: "ws-write-" + writes, content: "concurrent file note " + writes, tags: ["note"] });
    });
    let hold = false;
    store = new FileMemoryStore(await fileStorePath(), { embedder: { embed: (text, kind) => hold ? hook.embedder.embed(text, kind) : Promise.resolve([1, 0, 0]) }, selector: null });
    const agentCount = 50;
    for (let i = 0; i < agentCount; i += 1) {
      await store.put({ scope: "workspace", importance: 0.5, kind: "semantic", workspaceId: "ws-" + i, content: "agent-" + i + " deployment region is eu-west", tags: ["fact"] });
    }
    hold = true;
    const results = await Promise.all(Array.from({ length: agentCount }, (_, i) =>
      store.search({ text: "deployment region eu-west", workspaceId: "ws-" + i, scopes: ["workspace"], limit: 5 })));
    hold = false;
    expect(writes).toBe(agentCount);
    expect(results.filter((rows) => rows.length === 0)).toHaveLength(0);
    results.forEach((rows, i) => expect(rows.map((row) => row.record.workspaceId)).toEqual(["ws-" + i]));
    // One attempt per search: the rows were revalidated, not searched again.
    expect(hook.queries()).toBe(agentCount);
  }, 60_000);

  it("drops only the rows this FileMemoryStore instance deleted or changed during the search, and keeps the untouched row", async () => {
    let store!: FileMemoryStore;
    let during: () => Promise<void> = async () => {};
    const hook = queryHookEmbedder(() => during());
    store = new FileMemoryStore(await fileStorePath(), { embedder: hook.embedder, selector: null });
    const keep = await store.put({ scope: "workspace", importance: 0.5, kind: "semantic", workspaceId: "ws-1", content: "alpha release checklist", tags: ["release"] });
    const dropDeleted = await store.put({ scope: "workspace", importance: 0.5, kind: "semantic", workspaceId: "ws-1", content: "beta release checklist", tags: ["release"] });
    const dropUpdated = await store.put({ scope: "workspace", importance: 0.5, kind: "semantic", workspaceId: "ws-1", content: "gamma release checklist", tags: ["release"] });
    const search = () => store.search({ text: "release checklist", workspaceId: "ws-1", scopes: ["workspace"], limit: 10 });
    expect((await search()).map((row) => row.record.id).sort()).toEqual([keep.id, dropDeleted.id, dropUpdated.id].sort());
    const before = hook.queries();
    during = async () => {
      during = async () => {};
      expect(await store.delete(dropDeleted.id)).toBe(true);
      await store.update(dropUpdated.id, { content: "gamma mutated checklist" });
    };
    const ids = (await search()).map((row) => row.record.id);
    expect(ids).toEqual([keep.id]);
    expect(hook.queries() - before).toBe(1);
    // The updated record is still found by a search that starts after the write.
    expect((await search()).map((row) => row.record.id).sort()).toEqual([keep.id, dropUpdated.id].sort());
  });
});
