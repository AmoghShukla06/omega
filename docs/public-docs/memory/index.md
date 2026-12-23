# Memory
<!-- page: type=landing status=ready applies-to=sdk,cli -->

Memory gives an agent earlier turns, user preferences and tenant documents. Code decides recall before the model call, so recall is testable without a model.

## From one loop to production

Start with `InMemoryMemoryStore`, or pass one of <!-- n: memory-backends -->30<!-- /n --> persistent `MemoryStore` backends without changing agent code.

| Stage | Store | What it adds |
| --- | --- | --- |
| A test or a small loop | `InMemoryMemoryStore`, the runtime's default | Nothing to run; gone when the process ends |
| One machine | `FileMemoryStore`, `SqliteVectorMemoryStore` | Records in a JSON document or SQLite database, respectively |
| The database you already run | PostgreSQL with pgvector, Supabase, MySQL, Redis or Valkey, MongoDB, Cassandra, Elasticsearch, OpenSearch, Neo4j and other graph databases | Read by several processes (several writers on pgvector, Supabase and MySQL, one writer per prefix elsewhere), vectors kept across restarts, one prefix per tenant |
| A vector database or service | Qdrant, Weaviate, Milvus, Chroma, LanceDB, FAISS; Pinecone, Turbopuffer, Upstash Vector, S3 Vectors, Vertex AI Vector Search, Azure AI Search, Databricks, Mochow | No server to run for the managed and embedded ones; ANN mode on most of them |
| A store that is not listed | Your own driver, held to the same conformance kit | [Custom backends](../integrations/memory/custom-backend.md) |

| Same on every store | Why |
| --- | --- |
| Scopes, fail-closed tenant gates, as-of time and expiry | They run in your process, on the records the store loads ([Scopes and tenancy](scopes-and-tenancy.md), [Time and expiry](time-and-expiry.md)) |
| Ranking | One function ranks for every store, so in the default exact mode the stores return the same results; the [conformance kit](../integrations/memory/index.md#one-conformance-kit-for-every-store) checks it, and has for 21 stores on a real server, engine, package or emulator and for 9 managed stores against fakes only. With an embedder, call a backend's `indexVectors()` after writes: its `put` stores no vector ([Embedders](../integrations/memory/index.md#embedders)) |
| Erasure with a receipt | `verifiablyDeleteMemory` works on any `MemoryStore`; a backend's receipt reports `auditContentResidual: true` ([Erasure and retention](erasure-and-retention.md)) |
| Moving between stores | A sealed bundle, verified offline and replayed at the destination ([Portability](portability.md)) |
| The cost of a search | Each search reads the records under the store's prefix and ranks them in your process. Give each tenant its own prefix; for large corpora, ANN mode trades exact equivalence for fewer bytes per query ([Why put memory in a backend](../integrations/memory/index.md#why-put-memory-in-a-backend)) |

> [!NOTE]
> **Default automatic memory is per session.** Every preset (`true`, `"session"`, `"workspace"`, `"personal"`, `"enterprise"`) writes turns as `session` records, so a new `sessionId` does not recall them. To persist across sessions, set `writeScope: "user"` with `userId` ([`scopes`](in-agents.md#scopes)), or use the remember tool ([Remember a user](../how-to/memory/remember-a-user.md)).

<details><summary>Source</summary>

The interface is `packages/memory/src/stores/memory.ts:265-295`, and a runtime with no `memory` option creates an `InMemoryMemoryStore` (`packages/core/src/runtime.ts:2417`). `admittedMemoryRecords` applies the admission predicate (`packages/memory/src/stores/memory.ts:11765-11771`); shared ranking checks it before scoring each record (`packages/memory/src/stores/memory.ts:12135-12138`). For a backend example, pgvector performs admission before invoking its shared search helper (`packages/memory/src/backends/memory-pgvector.ts:458-482`). Each enabled preset lists `"session"` in `scopes` (`packages/core/src/framework.ts:7631-7641`), and the runtime's automatic write-scope selection picks `session` when no `writeScope` is set (`packages/core/src/runtime.ts:12290-12302`).

</details>

## Overview

Omega has two systems: the record store agents recall from, and the append-only [memory event log](event-log.md) for facts that need review. Search admits records per tenant ([Memory concepts](concepts.md)).

## Quickstart: store and recall

Three facts about one user, then the best matches for a question, with no model:

<!-- include: examples/docs/memory/index/quickstart.ts#L3-L26 -->
```ts
import { InMemoryMemoryStore } from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore(); // (1)
  const facts: [string, number][] = [
    ["Alice's favourite language is Rust.", 0.6],
    ["Alice's project deadline is March 15.", 0.9],
    ["Alice prefers dark mode in every editor.", 0.5]
  ];
  for (const [content, importance] of facts) {
    await store.put({ scope: "user", ownerId: "alice", content, tags: [], importance }); // (2)
  }

  const results = await store.search({
    text: "Which editor theme does Alice prefer?",
    scopes: ["user"],
    ownerId: "alice", // (3)
    limit: 3
  });
  for (const result of results) console.log(`${result.score.toFixed(2)} ${result.record.content}`);
  return results;
}

if (process.argv[1] === import.meta.filename) await main();
```

<!-- annotations -->
1. A store that lives as long as the process.
2. Each record is bound to its owner, and `importance` is required.
3. The search names the owner. Without it, no `user` record is returned.

<!-- verified-by: examples/docs/memory/index/quickstart.test.ts -->
```bash
node --import tsx examples/docs/memory/index/quickstart.ts
```

<!-- output-of: node --import tsx examples/docs/memory/index/quickstart.ts -->
```text
7.00 Alice prefers dark mode in every editor.
3.90 Alice's project deadline is March 15.
3.60 Alice's favourite language is Rust.
```

## One agent, two stores

<!-- include: examples/docs/positioning/memory/same-agent-two-stores.ts#L4-L57 -->
```ts
import {
  agent,
  InMemoryMemoryStore,
  PgVectorMemoryStore,
  runAgent,
  type MemoryStore,
  type PgVectorStoreOptions
} from "@omega/core";

const accountDesk = agent({
  name: "Account desk",
  instructions: "Answer in one sentence, from memory.",
  model: "openai:gpt-4o-mini",
  memory: { enabled: true, scopes: ["workspace"] } // (1)
});

async function askAbout(memory: MemoryStore) { // (2)
  const note = { scope: "workspace" as const, workspaceId: "acme", tags: [], importance: 0.8 };
  const notes = [
    await memory.put({ ...note, content: "Acme's contract needs 60 days' notice to cancel." }),
    await memory.put({ ...note, content: "Acme pays invoices by bank transfer, never by card." })
  ];
  const run = { workspaceId: "acme" };
  const question = "How much notice does Acme need to cancel?";
  const result = await runAgent(accountDesk, question, { memory, run });
  for (const saved of notes) await memory.delete(saved.id);
  return result;
}

const DATABASE_URL = process.env.DATABASE_URL ?? "postgresql://localhost";
const POSTGRES = { psql: { connectionString: DATABASE_URL } };

export async function main(postgres: PgVectorStoreOptions = POSTGRES) {
  const postgresStore = await PgVectorMemoryStore.open(postgres); // (3)
  const stores: [string, MemoryStore][] = [
    ["in-process", new InMemoryMemoryStore()],
    ["pgvector", postgresStore]
  ];
  const recalls: string[] = [];
  const results = [];
  for (const [name, store] of stores) {
    const result = await askAbout(store);
    const recalled = result.memoriesRecalled?.map((record) => record.content) ?? [];
    console.log(`${name.padEnd(11)}recalled ${recalled.length}, first: ${recalled[0]}`);
    console.log(`${name.padEnd(11)}answer: ${result.content}`);
    recalls.push(JSON.stringify(recalled));
    results.push(result);
  }
  console.log(`same recall on both stores: ${recalls[0] === recalls[1]}`);
  await postgresStore.close();
  return results;
}

if (process.argv[1] === import.meta.filename) await main();
```

<!-- annotations -->
1. Recall the run's `workspace` records.
2. Any `MemoryStore`.
3. Set `DATABASE_URL`.

<!-- verified-by: examples/docs/positioning/memory/same-agent-two-stores.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/positioning/memory/same-agent-two-stores-output.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/positioning/memory/same-agent-two-stores-output.ts -->
```text
in-process recalled 2, first: Acme's contract needs 60 days' notice to cancel.
in-process answer: Acme needs 60 days' notice to cancel.
pgvector   recalled 2, first: Acme's contract needs 60 days' notice to cancel.
pgvector   answer: Acme needs 60 days' notice to cancel.
same recall on both stores: true
```

The model sees the same records in the same order from both. Recorded replies play the model; a stand-in answers the driver's SQL.

## Install

In a [built checkout](../get-started/installation.md), import from `@omega/memory` or `@omega/core`. Without an embedder, recall matches words ([Embeddings](embeddings.md)).

## Choose a setup

| If you need | Use | Tested example |
| --- | --- | --- |
| An agent that remembers a conversation | [Memory in agents](in-agents.md) | [Cookbook 23](../../../examples/cookbook/23-session-memory-assistant/README.md) |
| Memory records in a configured store | [Memory stores](stores.md) | [first-write-and-read.ts](../../../examples/docs/memory/stores/first-write-and-read.ts) |
| Memory in a database you already run | [Memory backends](../integrations/memory/index.md) | [same-agent-two-stores.ts](../../../examples/docs/positioning/memory/same-agent-two-stores.ts) |
| A team of agents sharing one store, with tools and approvals | [A team on one store](../integrations/memory/index.md#a-team-on-one-store) | [oncall-team.ts](../../../examples/docs/positioning/memory/oncall-team.ts) |
| Facts that follow a user across sessions | [Remember a user](../how-to/memory/remember-a-user.md) | [Cookbook 24](../../../examples/cookbook/24-cross-session-user-profile/README.md) |
| Many tenants in one store | [Scopes and tenancy](scopes-and-tenancy.md) | [Cookbook 25](../../../examples/cookbook/25-multi-tenant-memory/README.md) |
| Answers from your documents | [Ingestion](ingestion.md) | [Cookbook 26](../../../examples/cookbook/26-document-qa-rag/README.md) |
| A website or database as knowledge | [Index a website or database](../how-to/memory/index-a-website-or-database.md) | [Cookbook 27](../../../examples/cookbook/27-website-and-database-knowledge/README.md) |
| A knowledge graph from text | [Extraction and graph](extraction-and-graph.md) | [Cookbook 28](../../../examples/cookbook/28-knowledge-graph-extraction/README.md) |
| To know why a record was recalled | [Explain a recall](explain-recall.md) | [Cookbook 29](../../../examples/cookbook/29-explainable-recall/README.md) |
| To erase a user's data with a receipt | [Erasure and retention](erasure-and-retention.md) | [Cookbook 30](../../../examples/cookbook/30-gdpr-erasure/README.md) |
| Only facts someone verified | [Truth and promotion](truth-and-promotion.md) | [Cookbook 31](../../../examples/cookbook/31-verified-claims/README.md) |
| Memory writes screened for recognized secret patterns | [Write guards](write-guards.md) | [Cookbook 22](../../../examples/cookbook/22-secret-safe-memory-writer/README.md) |

## Map of the memory pages

<!-- cards cols=3 -->
- [Concepts](concepts.md): records, blocks, links, paths.
- [In agents](in-agents.md): the memory policy.
- [Stores](stores.md): every store and option.
- [Scopes and tenancy](scopes-and-tenancy.md): who sees what.
- [Retrieval](retrieval.md): ranking and its options.
- [Explain recall](explain-recall.md): why a record came back.
- [Embeddings](embeddings.md): meaning-based recall.
- [Context packs](context-packs.md): what reaches the prompt.
- [Write guards](write-guards.md): secrets and poisoning.
- [Truth and promotion](truth-and-promotion.md): verified facts.
- [Time and expiry](time-and-expiry.md): validity and TTL.
- [Erasure and retention](erasure-and-retention.md): deleting for good.
- [Event log](event-log.md): the hash-chained history.
- [Ingestion](ingestion.md): documents and sources.
- [Extraction and graph](extraction-and-graph.md): entities and relations.
- [Consolidation and snapshots](consolidation-and-snapshots.md): cleanup and backups.
- [Portability](portability.md): export and import.
- [Team memory](team-memory.md): shared, reviewed memory.
- [CLI](cli.md): `omega memory`.
- [Evaluation](evaluation.md): measuring recall.
- [Backends](../integrations/memory/index.md): databases you run.
<!-- /cards -->

## Running the examples

| Question | Answer |
| --- | --- |
| Where are the examples? | Every example in this section is a tested file under `examples/docs/`, most of them in `examples/docs/memory/` |
| How do I run them? | `pnpm docs:snippets --only memory` runs them all with no key and no network |
| Why is the output the same on every run? | Scores count a record's age in whole days, and equal scores are ordered by how specific the matched words are, then by write order |

<details><summary>Source</summary>

Recency in whole days: `packages/memory/src/stores/memory.ts:15138-15140`. Ties: `packages/memory/src/stores/memory.ts:12281-12310`, `packages/memory/src/rank/resolution.ts:108`.

</details>

## Recipes and how-tos

| Where | What |
| --- | --- |
| The [cookbook](../../../examples/cookbook/README.md) | Memory recipes 22 to 31 |
| The [how-to guides](../how-to/index.md) | Single memory tasks |
| [Choose a setup](#choose-a-setup) | Links to both, by what you need |
| [A team on one store](../integrations/memory/index.md#a-team-on-one-store) | A worked example: two agents, tools, an approval gate and a restart on one store |
| [A support organization of agents](../showcases/support-org.md) | A larger team on one PostgreSQL memory: handoffs, a refund approval recorded in a permission store, an eval-gated release |

## Next steps

<!-- cards -->
- [Memory in agents](in-agents.md): turn memory on for an agent.
- [Memory concepts](concepts.md): the model behind it.
- [Scopes and tenancy](scopes-and-tenancy.md): keep tenants apart.
<!-- /cards -->
