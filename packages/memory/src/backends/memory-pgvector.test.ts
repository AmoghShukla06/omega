import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { bindPayload, createPsqlBridge, dollarQuote, parsePsqlJson, type PgVectorQueryClient } from "./memory-pgvector-client.js";
import { PgVectorMemoryStore } from "./memory-pgvector.js";
import { createForgeEmbedder } from "../testing/forge-embedder.js";
import type { MemoryRecord } from "../types.js";

/**
 * WHAT THIS FILE IS, AND WHAT IT IS NOT.
 *
 * These are unit tests over the driver's PURE logic and its WIRING, run against a recording fake
 * client. They are deliberately not the equivalence evidence, and saying so matters in a program that
 * has twice mistaken a fixture for a measurement: a fake client returns whatever this file imagines
 * Postgres returns, so it can only prove the driver asks the right question — never that a real
 * server answers it the same way the in-process leg does.
 *
 * The equivalence, durability and tenancy claims are measured against a REAL PostgreSQL 16 + pgvector
 * 0.8.6 server by `docs/programs/memory-eval/probes/first-backend/`, which is where the numbers in
 * `docs/memory/11-extending.md` §11.5 come from. Two bugs in this driver — a row-shape mismatch that
 * made a populated database read as empty, and a `jsonb` key reordering that broke byte-identity —
 * were invisible to a fake client and were caught by that probe on its first run.
 */

/** Records every statement it is asked to run and replays canned answers. */
function recordingClient(answers: Record<string, unknown> = {}): PgVectorQueryClient & {
  statements: string[];
} {
  const statements: string[] = [];
  return {
    statements,
    async query(sql: string, payload?: unknown): Promise<unknown> {
      const bound = bindPayload(sql, payload);
      statements.push(bound);
      for (const [needle, value] of Object.entries(answers)) {
        if (bound.includes(needle)) {
          return value;
        }
      }
      return undefined;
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
  createdAt: "2026-08-02T00:00:00.000Z",
  updatedAt: "2026-08-02T00:00:00.000Z"
};

describe("dollarQuote", () => {
  it("round-trips content that would break single-quote escaping", () => {
    // Each of these terminates a naive `'...'` literal or survives a backslash-escaping scheme.
    for (const hostile of ["'; DROP TABLE omega_memory_records; --", "back\\slash", "new\nline", 'dq"uote', "'"]) {
      const quoted = dollarQuote(hostile);
      expect(quoted.startsWith("$omegapg$")).toBe(true);
      expect(quoted.slice("$omegapg$".length, -"$omegapg$".length)).toBe(hostile);
    }
  });

  it("picks a different tag when the payload contains the default one", () => {
    const quoted = dollarQuote("a $omegapg$ b");
    expect(quoted.includes("$omegapg$ b")).toBe(true);
    expect(quoted.startsWith("$omegapg$")).toBe(false);
  });

  it("never emits a literal whose own tag appears in the body", () => {
    for (const hostile of ["$omegapg$", "$omegapg$$omegapg0x$", "$omegapg0x$"]) {
      const quoted = dollarQuote(hostile);
      const tag = quoted.slice(0, quoted.indexOf("$", 1) + 1);
      expect(quoted.slice(tag.length, -tag.length)).toBe(hostile);
    }
  });
});

describe("bindPayload", () => {
  it("emits an UNCAST literal so the call site chooses json vs jsonb", () => {
    // The cast is load-bearing: `jsonb` reorders object keys and would silently break byte-identity.
    const bound = bindPayload("SELECT (:payload)::json AS d", { b: 1, a: 2 });
    expect(bound).toContain("::json");
    expect(bound).not.toContain("::jsonb");
    expect(bound).toContain('{"b":1,"a":2}');
  });

  it("preserves key order exactly as the caller wrote it", () => {
    expect(bindPayload(":payload", { z: 1, a: 2, m: 3 })).toContain('{"z":1,"a":2,"m":3}');
  });

  it("substitutes every occurrence, not just the first", () => {
    const bound = bindPayload("SELECT (:payload)::json, ((:payload)::json)->>0", ["x"]);
    expect(bound.split('["x"]').length - 1).toBe(2);
  });

  it("leaves a statement with no token untouched", () => {
    expect(bindPayload("SELECT 1;", { a: 1 })).toBe("SELECT 1;");
  });
});

describe("parsePsqlJson", () => {
  it("returns the parsed value, not a row wrapper", () => {
    // The row-wrapper misreading made a populated database read as empty; see the file header.
    expect(parsePsqlJson('[{"id":"a"}]')).toEqual([{ id: "a" }]);
  });

  it("treats an empty result and non-JSON chatter as nothing rather than an error", () => {
    expect(parsePsqlJson("")).toBeUndefined();
    expect(parsePsqlJson("   \n ")).toBeUndefined();
    expect(parsePsqlJson("CREATE TABLE")).toBeUndefined();
  });
});

/** Run `body` with `PATH` pointing at an empty directory, so no `psql` (or anything else) is found. */
async function withEmptyPath(body: () => Promise<void>): Promise<void> {
  const empty = mkdtempSync(join(tmpdir(), "omega-no-psql-"));
  const saved = process.env.PATH;
  process.env.PATH = empty;
  try {
    await body();
  } finally {
    process.env.PATH = saved;
    rmSync(empty, { recursive: true, force: true });
  }
}

describe("the psql bridge when psql is not installed", () => {
  it("says psql is missing and how to proceed, instead of a bare spawn ENOENT", async () => {
    await withEmptyPath(async () => {
      await expect(PgVectorMemoryStore.open({ psql: {} })).rejects.toThrow(
        "memory-pgvector: psql was not found on PATH. Install the PostgreSQL client (psql), or pass `client` to use your own connection."
      );
    });
  });

  it("keeps the spawn error for a command the caller named", async () => {
    await withEmptyPath(async () => {
      await expect(createPsqlBridge({ command: "docker", commandArgs: ["exec", "-i", "pg", "psql"] }).query("SELECT 1")).rejects.toThrow(
        /spawn docker ENOENT/
      );
    });
  });
});

describe("PgVectorMemoryStore schema", () => {
  it("stores records as json, not jsonb, and keeps insertion order", async () => {
    const client = recordingClient();
    await PgVectorMemoryStore.open({ client });
    const ddl = client.statements.join("\n");
    expect(ddl).toContain("record json NOT NULL");
    expect(ddl).not.toContain("record jsonb");
    expect(ddl).toContain("seq bigserial");
  });

  it("creates the ANN index only when a vector width is known", async () => {
    const without = recordingClient();
    await PgVectorMemoryStore.open({ client: without });
    expect(without.statements.join("\n")).not.toContain("hnsw");

    const with64 = recordingClient();
    await PgVectorMemoryStore.open({ client: with64, vectorDimensions: 64 });
    const ddl = with64.statements.join("\n");
    expect(ddl).toContain("USING hnsw (approx vector_cosine_ops)");
    expect(ddl).toContain("approx vector(64)");
  });
});

describe("PgVectorMemoryStore capabilities", () => {
  it("advertises postgres and a vector surface that actually exists", async () => {
    const store = await PgVectorMemoryStore.open({ client: recordingClient(), vectorDimensions: 64 });
    const described = store.describe();
    expect(described.capabilities.backend).toBe("postgres");
    // The flag stopped being decoration: the method below is what makes the claim checkable.
    expect(described.capabilities.vectorSearch).toBe(true);
    expect(typeof store.vectorSearch).toBe("function");
    expect(described.retrievalMode).toBe("exact");
  });

  it("reports the graph legs only when they were installed", async () => {
    const off = await PgVectorMemoryStore.open({ client: recordingClient() });
    expect(off.describe().capabilities.relationGraph).toBe(false);
    const on = await PgVectorMemoryStore.open({ client: recordingClient(), graph: true });
    expect(on.describe().capabilities.relationGraph).toBe(true);
  });

  it("defaults to exact and reports ann when asked for it", async () => {
    const ann = await PgVectorMemoryStore.open({
      client: recordingClient(),
      vectorDimensions: 64,
      retrievalMode: "ann"
    });
    expect(ann.describe().retrievalMode).toBe("ann");
  });
});

describe("PgVectorMemoryStore.putExact", () => {
  it("persists the given id and timestamps rather than minting new ones", async () => {
    const client = recordingClient();
    const store = await PgVectorMemoryStore.open({ client });
    const returned = await store.putExact(RECORD);
    expect(returned).toEqual(RECORD);
    const insert = client.statements.find((s) => s.includes("INSERT INTO omega_memory_records"));
    expect(insert).toBeDefined();
    expect(insert).toContain("mem_fixed_1");
    expect(insert).toContain("2026-08-02T00:00:00.000Z");
  });

  it("differs from put, which mints identity", async () => {
    const client = recordingClient();
    const store = await PgVectorMemoryStore.open({ client });
    const { id: _id, createdAt: _c, updatedAt: _u, ...input } = RECORD;
    const saved = await store.put(input);
    expect(saved.id).not.toBe(RECORD.id);
  });
});

describe("PgVectorMemoryStore.vectorSearch", () => {
  it("declines rather than throwing when no embedder is installed", async () => {
    const store = await PgVectorMemoryStore.open({ client: recordingClient(), embedder: null });
    expect(await store.vectorSearch({ text: "x", recordIds: ["a"], scopes: ["agent"] })).toBeUndefined();
  });

  it("declines on an empty admitted set without touching the database", async () => {
    const client = recordingClient();
    const store = await PgVectorMemoryStore.open({ client, embedder: createForgeEmbedder(16) });
    const before = client.statements.length;
    expect(await store.vectorSearch({ text: "x", recordIds: [], scopes: ["agent"] })).toBeUndefined();
    expect(client.statements.length).toBe(before);
  });

  it("reads the exact float8 column and pushes the admitted ids down", async () => {
    const client = recordingClient({
      "FROM omega_memory_vectors": [{ id: "a", exact: [1, 0, 0] }]
    });
    const store = await PgVectorMemoryStore.open({ client, embedder: createForgeEmbedder(16) });
    const response = await store.vectorSearch({ text: "hello", recordIds: ["a", "b"], scopes: ["agent"] });
    expect(response?.matches).toEqual([{ id: "a", vector: [1, 0, 0] }]);
    expect(response?.queryEmbedding.length).toBe(16);
    const select = client.statements.find((s) => s.includes("FROM omega_memory_vectors"))!;
    // `exact`, never `approx`: the float4 column is an index, not a score input.
    expect(select).toContain("SELECT id, exact");
    expect(select).toContain('["a","b"]');
  });

  it("orders by the ANN operator only in ann mode", async () => {
    const exact = recordingClient({ "FROM omega_memory_vectors": [] });
    const exactStore = await PgVectorMemoryStore.open({
      client: exact,
      embedder: createForgeEmbedder(16),
      vectorDimensions: 16
    });
    await exactStore.vectorSearch({ text: "q", recordIds: ["a"], scopes: ["agent"] });
    expect(exact.statements.some((s) => s.includes("<=>"))).toBe(false);

    const ann = recordingClient({ "FROM omega_memory_vectors": [] });
    const annStore = await PgVectorMemoryStore.open({
      client: ann,
      embedder: createForgeEmbedder(16),
      vectorDimensions: 16,
      retrievalMode: "ann",
      annLimit: 5
    });
    await annStore.vectorSearch({ text: "q", recordIds: ["a"], scopes: ["agent"] });
    const annSelect = ann.statements.find((s) => s.includes("FROM omega_memory_vectors"))!;
    expect(annSelect).toContain("approx <=>");
    expect(annSelect).toContain("LIMIT 5");
  });
});

describe("PgVectorMemoryStore.indexVectors", () => {
  it("is a no-op without an embedder", async () => {
    const store = await PgVectorMemoryStore.open({ client: recordingClient(), embedder: null });
    expect(await store.indexVectors()).toBe(0);
  });

  it("refuses to persist a degraded vector", async () => {
    // A degraded vector is a failed model call wearing the right shape. Persisting one would pin a
    // transient outage into every future cosine — and unlike the in-process index, durably.
    const degradingEmbedder = {
      id: "degrading",
      embed: () => [0.1, 0.2],
      embedMany: (texts: readonly string[]) => texts.map(() => ({ vector: [0.1, 0.2], degraded: true }))
    };
    const client = recordingClient({
      "json_agg(record ORDER BY seq)": [RECORD],
      "json_agg(id)": []
    });
    const store = await PgVectorMemoryStore.open({ client, embedder: degradingEmbedder });
    expect(await store.indexVectors()).toBe(0);
    expect(client.statements.some((s) => s.includes("INSERT INTO omega_memory_vectors"))).toBe(false);
  });

  it("skips records whose vectors are already stored", async () => {
    const client = recordingClient({
      "json_agg(record ORDER BY seq)": [RECORD],
      "json_agg(id)": [RECORD.id]
    });
    const store = await PgVectorMemoryStore.open({ client, embedder: createForgeEmbedder(8) });
    expect(await store.indexVectors()).toBe(0);
  });

  it("asks only for ids in ITS OWN embedder's space", async () => {
    const client = recordingClient({ "json_agg(record ORDER BY seq)": [RECORD], "json_agg(id)": [] });
    const store = await PgVectorMemoryStore.open({ client, embedder: createForgeEmbedder(8) });
    await store.indexVectors();
    const select = client.statements.find((s) => s.includes("json_agg(id)"))!;
    expect(select).toContain(`embedder_id = '${createForgeEmbedder(8).id}'`);
  });

  it("REPLACES a row written by a different embedder instead of silently discarding the new vector", async () => {
    // `ON CONFLICT (id) DO NOTHING` was the original clause, and the primary key is the record id
    // alone. After an embedder change the stale-space row wins the conflict, the new vector is thrown
    // away, and `indexVectors` still returns a nonzero count — a store that reports a rebuilt index
    // while serving the space it was told to leave.
    const client = recordingClient({ "json_agg(record ORDER BY seq)": [RECORD], "json_agg(id)": [] });
    const store = await PgVectorMemoryStore.open({ client, embedder: createForgeEmbedder(8) });
    expect(await store.indexVectors()).toBe(1);
    const insert = client.statements.find((s) => s.includes("INSERT INTO omega_memory_vectors"))!;
    expect(insert).toContain("ON CONFLICT (id) DO UPDATE SET embedder_id = EXCLUDED.embedder_id, exact = EXCLUDED.exact");
    expect(insert).not.toContain("DO NOTHING");
  });
});

/**
 * THE VECTOR INDEX'S VERSION MARKER.
 *
 * `embedder_id` has been written on every row since the table existed and was read by nothing, so a
 * deployment that changed its embedder — new model, new dimensionality, or a new `task_type` scheme —
 * kept serving vectors from the old space against queries in the new one. That failure is silent by
 * construction: no error, no warning, no empty result, just a confident wrong ranking.
 */
describe("PgVectorMemoryStore — the embedding SPACE is a filter, not a comment", () => {
  it("refuses to read vectors written by a different embedder", async () => {
    const client = recordingClient({ "FROM omega_memory_vectors": [{ id: "a", exact: [1, 0, 0] }] });
    const store = await PgVectorMemoryStore.open({ client, embedder: createForgeEmbedder(16) });
    await store.vectorSearch({ text: "hello", recordIds: ["a", "b"], scopes: ["agent"] });
    const select = client.statements.find((s) => s.includes("FROM omega_memory_vectors"))!;
    expect(select).toContain(`AND embedder_id = '${createForgeEmbedder(16).id}'`);
  });

  it("keeps the space filter in ann mode, where the ORDER BY would otherwise reach every space", async () => {
    const client = recordingClient({ "FROM omega_memory_vectors": [] });
    const store = await PgVectorMemoryStore.open({
      client,
      embedder: createForgeEmbedder(16),
      vectorDimensions: 16,
      retrievalMode: "ann"
    });
    await store.vectorSearch({ text: "q", recordIds: ["a"], scopes: ["agent"] });
    const select = client.statements.find((s) => s.includes("approx <=>"))!;
    expect(select).toContain("AND embedder_id =");
  });

  it("embeds stored records as DOCUMENTS and the search text as a QUERY", async () => {
    const seen: Array<{ text: string; kind?: string }> = [];
    const sidedEmbedder = {
      id: "sided",
      embed: (text: string, kind?: string) => {
        seen.push({ text, kind });
        return [0.5, 0.5];
      }
    };
    const client = recordingClient({
      "json_agg(record ORDER BY seq)": [RECORD],
      "json_agg(id)": [],
      "FROM omega_memory_vectors": []
    });
    const store = await PgVectorMemoryStore.open({ client, embedder: sidedEmbedder });
    await store.indexVectors();
    await store.vectorSearch({ text: "who scheduled it?", recordIds: ["mem_fixed_1"], scopes: ["agent"] });
    expect(seen).toEqual([
      { text: "supplier scheduling note ops", kind: "document" },
      { text: "who scheduled it?", kind: "query" }
    ]);
  });
});
