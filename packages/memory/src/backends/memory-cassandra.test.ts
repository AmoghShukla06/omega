import { describe, expect, it } from "vitest";

import { CassandraMemoryStore } from "./memory-cassandra.js";
import type { CassandraCqlClient, CqlResult } from "./memory-cassandra.js";
import { createForgeEmbedder } from "../testing/forge-embedder.js";
import type { MemoryRecord } from "../types.js";

/**
 * Unit tests over the driver's wiring, against a recording fake — NOT the equivalence evidence,
 * for the reason every sibling driver states: a fake returns what this file imagines Cassandra
 * returns. The real claims are measured by `memory-cassandra.docker.test.ts` (the conformance kit
 * against a live daemon), which skips honestly when nothing answers. The statement shapes asserted
 * here — DDL at `open`, INSERT-as-upsert, the per-space vector partitions, the `IN (?, …)` marker
 * pushdown — were each verified against a live cassandra 5.0.9 first.
 */

interface Call {
  readonly query: string;
  readonly params: readonly (string | null)[];
}

const NO_ROWS: CqlResult = { kind: "rows", columns: [], rows: [] };

function recordingClient(answers: Record<string, CqlResult> = {}): CassandraCqlClient & { calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    async execute(query: string, params: readonly (string | null)[] = []): Promise<CqlResult> {
      calls.push({ query, params });
      for (const [needle, value] of Object.entries(answers)) {
        if (query.startsWith(needle)) {
          return value;
        }
      }
      if (query.startsWith("SELECT")) {
        return NO_ROWS;
      }
      return { kind: query.startsWith("CREATE") ? "schemaChange" : "void" };
    }
  };
}

const RECORD: MemoryRecord = {
  id: "mem_fixed_1",
  scope: "agent",
  agentId: "agent-a",
  content: "supplier scheduling note",
  tags: ["ops"],
  importance: 0.5,
  createdAt: "2026-08-08T00:00:00.000Z",
  updatedAt: "2026-08-08T00:00:00.000Z"
};

describe("CassandraMemoryStore.open", () => {
  it("owns its schema: keyspace + three tables, IF NOT EXISTS, then the sequence learn", async () => {
    const client = recordingClient();
    await CassandraMemoryStore.open({ client, keyPrefix: "tenant_a" });
    const ddl = client.calls.filter((call) => call.query.startsWith("CREATE"));
    expect(ddl.map((call) => call.query.split(" ")[1])).toEqual(["KEYSPACE", "TABLE", "TABLE", "TABLE", "TABLE"]);
    expect(ddl.every((call) => call.query.includes("IF NOT EXISTS"))).toBe(true);
    const learn = client.calls.find((call) => call.query.startsWith("SELECT id, seq"));
    expect(learn?.params).toEqual(["tenant_a"]);
  });

  it("skips keyspace DDL when the keyspace already exists — Astra refuses CREATE KEYSPACE", async () => {
    const client = recordingClient({
      "SELECT keyspace_name FROM system_schema.keyspaces": { kind: "rows", columns: ["keyspace_name"], rows: [["omega_astra"]] }
    });
    await CassandraMemoryStore.open({ client, keyspace: "Omega_Astra" });
    const lookup = client.calls.find((call) => call.query.startsWith("SELECT keyspace_name FROM system_schema.keyspaces"));
    expect(lookup?.params).toEqual(["omega_astra"]);
    expect(client.calls.some((call) => call.query.startsWith("CREATE KEYSPACE"))).toBe(false);
    expect(client.calls.filter((call) => call.query.startsWith("CREATE TABLE IF NOT EXISTS Omega_Astra."))).toHaveLength(4);
  });

  it("with createKeyspace: false, never sends CREATE KEYSPACE and names the missing keyspace", async () => {
    const client = recordingClient();
    await expect(CassandraMemoryStore.open({ client, keyspace: "omega_astra", createKeyspace: false })).rejects.toThrow(
      /keyspace "omega_astra" does not exist and createKeyspace is false/
    );
    expect(client.calls.some((call) => call.query.startsWith("CREATE"))).toBe(false);
  });

  it("with createKeyspace: false, opens against an existing keyspace", async () => {
    const client = recordingClient({
      "SELECT keyspace_name FROM system_schema.keyspaces": { kind: "rows", columns: ["keyspace_name"], rows: [["omega_memory"]] }
    });
    await CassandraMemoryStore.open({ client, createKeyspace: false });
    expect(client.calls.some((call) => call.query.startsWith("CREATE KEYSPACE"))).toBe(false);
  });

  it("refuses a keyspace outside the identifier grammar — it is DDL, so it is validated, not escaped", async () => {
    await expect(CassandraMemoryStore.open({ client: recordingClient(), keyspace: "bad-name; DROP" })).rejects.toThrow(/identifier/);
  });
});

describe("CassandraMemoryStore.putExact", () => {
  it("stores the record as ONE exact JSON string plus a seq cell — never a parsed structure", async () => {
    const client = recordingClient();
    const store = await CassandraMemoryStore.open({ client, keyPrefix: "tenant_a" });
    await store.putExact(RECORD);
    const insert = client.calls.find((call) => call.query.startsWith("INSERT INTO omega_memory.omega_records"));
    expect(insert?.params).toEqual(["tenant_a", RECORD.id, JSON.stringify(RECORD), "1"]);
  });

  it("keeps a replaced record's seq, so replacement does not reorder the corpus", async () => {
    const client = recordingClient();
    const store = await CassandraMemoryStore.open({ client });
    await store.putExact(RECORD);
    await store.putExact({ ...RECORD, content: "amended" });
    const seqs = client.calls
      .filter((call) => call.query.startsWith("INSERT INTO omega_memory.omega_records"))
      .map((call) => call.params[3]);
    expect(seqs).toEqual(["1", "1"]);
  });
});

describe("CassandraMemoryStore.list", () => {
  it("sorts by the seq learned at open — clustering order is id order, i.e. noise", async () => {
    const later = { ...RECORD, id: "mem_later", content: "second" };
    const client = recordingClient({
      "SELECT id, seq": { kind: "rows", columns: ["id", "seq"], rows: [[later.id, "2"], [RECORD.id, "1"]] },
      "SELECT id, record": {
        kind: "rows",
        columns: ["id", "record"],
        rows: [
          [later.id, JSON.stringify(later)],
          [RECORD.id, JSON.stringify(RECORD)]
        ]
      }
    });
    const store = await CassandraMemoryStore.open({ client });
    expect((await store.list()).map((record) => record.id)).toEqual(["mem_fixed_1", "mem_later"]);
  });

  it("drops malformed record cells without failing the load", async () => {
    const client = recordingClient({
      "SELECT id, record": {
        kind: "rows",
        columns: ["id", "record"],
        rows: [
          [RECORD.id, JSON.stringify(RECORD)],
          ["bad", "not json"],
          ["worse", JSON.stringify({ no: "id" })],
          ["null-cell", null]
        ]
      }
    });
    const store = await CassandraMemoryStore.open({ client });
    expect((await store.list()).map((record) => record.id)).toEqual([RECORD.id]);
  });
});

describe("CassandraMemoryStore.delete", () => {
  it("cleans the id out of records and EVERY registered embedder-space partition", async () => {
    const client = recordingClient({
      "SELECT id, record FROM": { kind: "rows", columns: ["id"], rows: [[RECORD.id]] },
      "SELECT space": { kind: "rows", columns: ["space"], rows: [["forge-32"], ["other-embedder"]] }
    });
    const store = await CassandraMemoryStore.open({ client });
    expect(await store.delete(RECORD.id)).toBe(true);
    const deletes = client.calls.filter((call) => call.query.startsWith("DELETE"));
    expect(deletes.map((call) => [call.query.split(" ")[2], ...call.params])).toEqual([
      ["omega_memory.omega_records", "omega_memory", RECORD.id],
      ["omega_memory.omega_vectors", "omega_memory", "forge-32", RECORD.id],
      ["omega_memory.omega_vectors", "omega_memory", "other-embedder", RECORD.id]
    ]);
  });

  it("reports false for an id that was not present", async () => {
    const store = await CassandraMemoryStore.open({ client: recordingClient() });
    expect(await store.delete("missing")).toBe(false);
  });
});

describe("CassandraMemoryStore.vectorSearch", () => {
  it("declines rather than throwing when no embedder is installed", async () => {
    const store = await CassandraMemoryStore.open({ client: recordingClient(), embedder: null });
    expect(await store.vectorSearch({ text: "x", recordIds: ["a"], scopes: ["agent"] })).toBeUndefined();
  });

  it("declines on an empty admitted set without touching the server", async () => {
    const client = recordingClient();
    const store = await CassandraMemoryStore.open({ client, embedder: createForgeEmbedder(16) });
    const before = client.calls.length;
    expect(await store.vectorSearch({ text: "x", recordIds: [], scopes: ["agent"] })).toBeUndefined();
    expect(client.calls.length).toBe(before);
  });

  it("pushes the admitted ids down as IN markers in the embedder's own space, and restores request order", async () => {
    const embedder = createForgeEmbedder(16);
    const client = recordingClient({
      "SELECT id, vec": {
        kind: "rows",
        columns: ["id", "vec"],
        // Clustering order (id order) deliberately differs from the request order below.
        rows: [
          ["a", "[0.12345678901234568,1]"],
          ["b", "[2,3]"]
        ]
      }
    });
    const store = await CassandraMemoryStore.open({ client, embedder });
    const response = await store.vectorSearch({ text: "hello", recordIds: ["b", "a"], scopes: ["agent"] });
    // Full float64 precision survives the text cell; order is the request's, not the server's.
    expect(response?.matches).toEqual([
      { id: "b", vector: [2, 3] },
      { id: "a", vector: [0.12345678901234568, 1] }
    ]);
    const select = client.calls.find((call) => call.query.startsWith("SELECT id, vec"));
    expect(select?.query).toContain("id IN (?, ?)");
    expect(select?.params).toEqual(["omega_memory", embedder.id ?? "unknown", "b", "a"]);
  });

  it("drops malformed vector cells without failing the leg", async () => {
    const embedder = createForgeEmbedder(8);
    const client = recordingClient({
      "SELECT id, vec": {
        kind: "rows",
        columns: ["id", "vec"],
        rows: [
          ["a", "[1,2]"],
          ["b", "not json"],
          ["c", JSON.stringify(["strings"])],
          ["d", null]
        ]
      }
    });
    const store = await CassandraMemoryStore.open({ client, embedder });
    const response = await store.vectorSearch({ text: "q", recordIds: ["a", "b", "c", "d"], scopes: ["agent"] });
    expect(response?.matches).toEqual([{ id: "a", vector: [1, 2] }]);
  });
});

describe("CassandraMemoryStore.indexVectors", () => {
  it("is a no-op without an embedder", async () => {
    const store = await CassandraMemoryStore.open({ client: recordingClient(), embedder: null });
    expect(await store.indexVectors()).toBe(0);
  });

  it("refuses to persist a degraded vector", async () => {
    const degrading = {
      id: "degrading",
      embed: () => [0.1, 0.2],
      embedMany: (texts: readonly string[]) => texts.map(() => ({ vector: [0.1, 0.2], degraded: true }))
    };
    const client = recordingClient({
      "SELECT id, record": { kind: "rows", columns: ["id", "record"], rows: [[RECORD.id, JSON.stringify(RECORD)]] }
    });
    const store = await CassandraMemoryStore.open({ client, embedder: degrading });
    expect(await store.indexVectors()).toBe(0);
    expect(client.calls.some((call) => call.query.startsWith("INSERT INTO omega_memory.omega_vectors"))).toBe(false);
  });

  it("writes the exact float64 JSON string into its own space partition and registers the space", async () => {
    const embedder = createForgeEmbedder(8);
    const client = recordingClient({
      "SELECT id, record": { kind: "rows", columns: ["id", "record"], rows: [[RECORD.id, JSON.stringify(RECORD)]] }
    });
    const store = await CassandraMemoryStore.open({ client, embedder });
    expect(await store.indexVectors()).toBe(1);
    const write = client.calls.find((call) => call.query.startsWith("INSERT INTO omega_memory.omega_vectors"));
    expect(write?.params.slice(0, 3)).toEqual(["omega_memory", embedder.id ?? "unknown", RECORD.id]);
    const vector = JSON.parse(write?.params[3] ?? "null") as number[];
    expect(Array.isArray(vector) && vector.length === 8).toBe(true);
    const spaces = client.calls.find((call) => call.query.startsWith("INSERT INTO omega_memory.omega_spaces"));
    expect(spaces?.params).toEqual(["omega_memory", embedder.id ?? "unknown"]);
  });

  it("skips records whose vector already exists in this space", async () => {
    const embedder = createForgeEmbedder(8);
    const client = recordingClient({
      "SELECT id, record": { kind: "rows", columns: ["id", "record"], rows: [[RECORD.id, JSON.stringify(RECORD)]] },
      "SELECT id FROM omega_memory.omega_vectors": { kind: "rows", columns: ["id"], rows: [[RECORD.id]] }
    });
    const store = await CassandraMemoryStore.open({ client, embedder });
    expect(await store.indexVectors()).toBe(0);
  });
});

describe("CassandraMemoryStore capabilities", () => {
  it("advertises a vector backend whose surface actually exists, exact-only", async () => {
    const store = await CassandraMemoryStore.open({ client: recordingClient() });
    const described = store.describe();
    expect(described.capabilities.backend).toBe("vector");
    expect(described.capabilities.vectorSearch).toBe(true);
    expect(typeof store.vectorSearch).toBe("function");
    expect(described.retrievalMode).toBe("exact");
  });
});
