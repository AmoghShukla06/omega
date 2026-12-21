import { describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore } from "./memory.js";

describe("InMemoryMemoryStore embedder error handling", () => {
  it("falls back to lexical recall on transient embedder outages", async () => {
    const embed = vi.fn(async () => {
      throw new Error("503 embedding backend temporarily unavailable");
    });
    const store = new InMemoryMemoryStore({
      embedder: { id: "transient-outage", embed },
      selector: null,
    });
    await store.put({
      scope: "user",
      ownerId: "u1",
      content: "durable cobalt note for fallback",
      tags: [],
      importance: 0.5,
    });

    const results = await store.search({
      text: "cobalt note",
      scopes: ["user"],
      ownerId: "u1",
      limit: 5,
    });

    expect(embed).toHaveBeenCalled();
    expect(results.map((r) => r.record.content)).toContain("durable cobalt note for fallback");
  });

  it("rethrows explicit fail-closed MEMORY_EMBEDDING_FAILED errors", async () => {
    const embed = vi.fn(async () => {
      throw Object.assign(new Error("Memory embedding failed"), {
        code: "MEMORY_EMBEDDING_FAILED",
      });
    });
    const store = new InMemoryMemoryStore({
      embedder: { id: "fail-closed", embed },
      selector: null,
    });
    await store.put({
      scope: "user",
      ownerId: "u1",
      content: "durable cobalt note",
      tags: [],
      importance: 0.5,
    });

    await expect(
      store.search({
        text: "cobalt note",
        scopes: ["user"],
        ownerId: "u1",
        limit: 5,
      }),
    ).rejects.toMatchObject({ code: "MEMORY_EMBEDDING_FAILED" });
  });
});
