import { describe, expect, it } from "vitest";
import { ElasticMemoryStore } from "./memory-elastic.js";
import { createNeo4jQueryClient } from "./memory-neo4j.js";

// An id of "", "." or ".." cannot be sent as one URL path segment (the URL parser drops it), so it is refused before any request.
const BAD = ["", ".", ".."];

function wire(answer: unknown) {
  const sent: string[] = [];
  const fetch = async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input));
    sent.push(`${init?.method ?? "GET"} ${url.pathname}`);
    return Response.json(answer);
  };
  return { sent, fetch: fetch as typeof globalThis.fetch };
}

describe("ids in memory backend request paths", () => {
  it("the Elasticsearch store deletes one document, never the index", async () => {
    const { sent, fetch } = wire({ acknowledged: true, result: "deleted", hits: { hits: [] } });
    const store = await ElasticMemoryStore.open({
      elastic: { url: "http://elastic.example.test", fetch },
      indexPrefix: "kit",
      embedder: null,
      lexical: null,
    });
    const deletes = async (id: string) => {
      sent.length = 0;
      await store.delete(id);
      return sent.filter((request) => request.startsWith("DELETE "));
    };
    expect(await deletes("mem_1")).toEqual(["DELETE /kit_records/_doc/mem_1"]);
    expect(await deletes("%2e%2e")).toEqual(["DELETE /kit_records/_doc/%252e%252e"]);
    for (const bad of BAD) {
      await expect(deletes(bad), JSON.stringify(bad)).rejects.toThrow(TypeError);
      expect(
        sent.filter((request) => !request.endsWith("/_search")),
        JSON.stringify(bad),
      ).toEqual([]);
    }
  });

  it("the Neo4j client refuses a database name that is not one path segment", async () => {
    const { sent, fetch } = wire({ data: { fields: [], values: [] } });
    const run = async (database: string) =>
      createNeo4jQueryClient({ url: "http://neo4j.example.test", database, fetch }).run("RETURN 1");
    await run("neo4j");
    expect(sent).toEqual(["POST /db/neo4j/query/v2"]);
    for (const bad of BAD) await expect(run(bad), JSON.stringify(bad)).rejects.toThrow(TypeError);
    expect(sent).toHaveLength(1);
  });
});
