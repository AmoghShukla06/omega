# Move memory from Zep, Letta and others
<!-- page: type=migration status=ready evidence=ci-replay applies-to=sdk -->

Move an agent's memory from Zep, Letta, LangMem, Cognee, or LangChain and LlamaIndex memory into Omega memory stores: map the concepts, port a working example, and check that each user's memories stay theirs. Mem0, the worked example for moving the data and checking tenancy, is on [Move memory from Mem0](memory-from-mem0-and-others.md).

<!-- prompt: Move this project's agent memory from Zep, Letta, LangMem, Cognee, LangChain or LlamaIndex to Omega -->
```text
Move this project's agent memory to Omega memory stores, one memory path at a time.

1. Search for: thread.add_messages(, graph.add(, graph.search(, thread.get_user_context(,
   memory_blocks, block_ids, memory_replace, memory_insert, create_manage_memory_tool,
   create_search_memory_tool, cognee.remember(, cognee.add(, cognee.recall(, MemorySaver,
   InMemoryStore, Memory.from_defaults(, ChatMemoryBuffer.
2. For each hit, find its row in the concept map below, and port that path with the section of
   this page that names the product. Each user, agent or run id becomes a scope and the tenant
   id that scope needs. Keep the old id in metadata.
3. Replace each read: search() with the scope and tenant ids; list() only through
   filterMemoryRecordsForScopeIdentity; delete only ids the caller owns.
4. Run the keyless tests the sections name, then switch reads over. Move a second path
   only after the first one passes.
```

## Concept map

| Theirs | Omega | Page | Checked on |
| --- | --- | --- | --- |
| Zep `thread.add_messages`, `thread.get_user_context` | An agent memory policy that stores and recalls turns | [Memory in agents](../../memory/in-agents.md) | [2026-09-25](https://help.getzep.com/concepts) |
| Zep `graph.add`, `graph.search` | `store.put` and `store.search`, with the memory graph leg | [Extraction and graph](../../memory/extraction-and-graph.md) | [2026-09-25](https://help.getzep.com/concepts) |
| Zep fact `valid_at`, `invalid_at`, `created_at`, `expired_at` | A bi-temporal envelope: `validFrom`, `validTo`, `recordedAt`, `invalidatedAt` | [Time and expiry](../../memory/time-and-expiry.md) | [2026-09-25](https://help.getzep.com/facts) |
| Letta `memory_blocks` (`label`, `value`, `limit`, `description`, `read_only`) | `createBlock({ label, content, scope, limit, description, readOnly })` | [Memory stores](../../memory/stores-options.md#memoryblockcreateinput-and-memoryblockupdateinput) | [2026-09-25](https://docs.letta.com/guides/agents/memory-blocks) |
| Letta `block_ids`, shared blocks | `sharedBlockIds` on the agent's memory policy | [Memory in agents](../../memory/in-agents.md) | [2026-09-25](https://docs.letta.com/guides/agents/memory-blocks) |
| Letta `memory_replace`, `memory_insert`, archival memory | With `sharedBlockEditors: true` on the memory policy, use `memory_block_replace` for a unique span, `memory_block_append` for trailing text, or `memory_block_rewrite` for a full edit (a block with no owner also needs `unboundBlockEdits: true`); use record search for archival memory | [Working memory](../../memory/in-agents.md#working-memory) | [2026-09-25](https://docs.letta.com/guides/agents/memory-blocks) |
| LangMem `create_manage_memory_tool`, `create_search_memory_tool` | Remember and search tools you write | [Memory in agents](../../memory/in-agents.md#the-search-tool) | [2026-09-25](https://langchain-ai.github.io/langmem/) |
| LangMem namespace `("memories", "{user_id}")` | A scope and its tenant id | [Scopes and tenancy](../../memory/scopes-and-tenancy.md) | [2026-09-25](https://langchain-ai.github.io/langmem/) |
| Cognee `cognee.remember()`, `cognee.add()` with `cognify()` | `ingestMemoryDocument`, or `put` and `extractMemoryCascade(text)` | [Ingestion](../../memory/ingestion.md) | [2026-09-25](https://docs.cognee.ai/core-concepts/main-operations/cognify) |
| Cognee `cognee.recall()`, `cognee.search()` | `store.search` | [Retrieval](../../memory/retrieval.md) | [2026-09-25](https://docs.cognee.ai/getting-started/quickstart) |
| LangChain `checkpointer`, `MemorySaver`, `thread_id` | `app.session({ id })` with `history`, or a session memory policy | [Short-term memory](../../components/short-term-memory.md) | [2026-09-25](https://docs.langchain.com/oss/javascript/langchain/short-term-memory) |
| LlamaIndex `Memory.from_defaults(session_id, token_limit)` | A session memory policy with `contextBudget` | [Memory in agents](../../memory/in-agents.md) | [2026-09-25](https://developers.llamaindex.ai/python/framework/module_guides/deploying/agents/memory/) |
| LlamaIndex `StaticMemoryBlock`, `FactExtractionMemoryBlock`, `VectorMemoryBlock` | A shared block; `extractMemoryCascade`; a store with an embedder | [Memory stores](../../memory/stores.md) | [2026-09-25](https://developers.llamaindex.ai/python/framework/module_guides/deploying/agents/memory/) |

## Port a working agent

The sections below port each product's memory calls. The data move and the tenancy check are the ones on [Move memory from Mem0](memory-from-mem0-and-others.md#data-migration).

### Coming from Zep

Zep keeps a user's facts in a temporal graph, and each fact records when it held and when Zep learned it. Omega keeps the same four times in a record's bi-temporal envelope, so a search can ask what held at a date:

<!-- include: examples/docs/get-started/migrate/mg2/memory/zep-facts.ts#L3-L45 -->
```ts
import {
  createBitemporalEnvelope,
  InMemoryMemoryStore,
  type MemoryAsOf,
  type MemoryStore
} from "@omega/memory";

/** One fact (an edge) as Zep returns it. */
export interface ZepFact {
  readonly uuid: string;
  readonly fact: string;
  readonly valid_at: string;
  readonly invalid_at?: string | null;
  readonly created_at: string;
  readonly expired_at?: string | null;
}

type TemporalStore = MemoryStore & Pick<InMemoryMemoryStore, "applyTemporalEnvelope">;

export async function importZepFacts(
  facts: readonly ZepFact[],
  userId: string,
  store: TemporalStore
) {
  for (const fact of facts) {
    const record = await store.put({
      scope: "user",
      ownerId: userId,
      kind: "semantic",
      content: fact.fact,
      tags: ["zep"],
      importance: 0.7,
      metadata: { importedFrom: "zep", originalId: fact.uuid }
    });
    const envelope = createBitemporalEnvelope({
      validFrom: fact.valid_at, // (1)
      ...(fact.invalid_at ? { validTo: fact.invalid_at } : {}),
      recordedAt: fact.created_at, // (2)
      ...(fact.expired_at ? { invalidatedAt: fact.expired_at } : {})
    });
    await store.applyTemporalEnvelope(record.id, envelope);
  }
}
```

<!-- annotations -->
1. Valid time: when the fact held in the world. `invalid_at` becomes `validTo`.
2. Transaction time: when Zep learned the fact. `expired_at` becomes `invalidatedAt`.

A search with no `asOf` returns the facts that currently hold; `asOf: { validTime }` returns the facts that held then:

<!-- output-of: node --import tsx examples/docs/get-started/migrate/mg2/memory/zep-facts.ts -->
```text
now: Robbie works at Globex.
true in June 2025: Robbie works at Acme.
```

Zep's thread context block becomes the agent's memory policy: the runtime recalls records into the system prompt before the first model call ([Memory in agents](../../memory/in-agents.md)). Zep's graph search becomes the graph leg of retrieval, over entities that extraction finds ([Retrieval](../../memory/retrieval.md)).

### Coming from Letta

Letta pins core memory blocks into every prompt, and the agent edits them with memory tools. Here a block is created on the store, and the agent's memory policy lists the blocks to pin:

<!-- include: examples/docs/get-started/migrate/mg2/memory/letta-blocks.ts#L3-L34 -->
```ts
import { agent, InMemoryMemoryStore, runAgent } from "@omega/core";

export async function main() {
  const memory = new InMemoryMemoryStore();
  const human = await memory.createBlock({ // (1)
    label: "human",
    content: "The human's name is Chad. They like vibe coding.",
    scope: "user",
    ownerId: "chad", // (2)
    limit: 2000
  });
  const persona = await memory.createBlock({
    label: "persona",
    content: "My name is Sam, a helpful assistant.",
    scope: "agent",
    readOnly: true // (3)
  });

  const sam = agent({
    name: "Sam",
    instructions: "Answer in one sentence.",
    model: "openai:gpt-4o-mini",
    tools: [],
    memory: { enabled: true, scopes: ["session"], sharedBlockIds: [human.id, persona.id] } // (4)
  });
  const result = await runAgent(sam, "What do you know about me?", {
    memory,
    run: { userId: "chad" }
  });
  console.log(result.content);
  return { memory, human, persona, result };
}
```

<!-- annotations -->
1. Letta's `label`, `value` and `limit` become `label`, `content` and `limit`.
2. A block bound to a user reaches only runs of that user.
3. `read_only` becomes `readOnly`: `updateBlock` refuses new content.
4. The blocks go into the system prompt under `Shared core memory:`, before any recalled records.

The test checks that both blocks are in Chad's system prompt, that another user's run gets only the persona, and that `updateBlock` refuses to change the read-only persona. The prompt line for a block carries its scope, label, whether it is read-only or editable, and its content, as in `[agent/persona] (read-only) My name is Sam, a helpful assistant.`; `updateBlock` enforces the read-only block. Letta's archival memory becomes records in the store with a search tool; its recall memory becomes session memory ([Memory in agents](../../memory/in-agents.md)).

A block's content longer than its `limit` is cut to that many characters, not refused, so check the length of each Letta value before you import it.

<details><summary>Source</summary>

The block fields, and content cut to `limit`: `packages/memory/src/stores/memory.ts:1000-1007`. Blocks are rendered before recalled records: `packages/memory/src/stores/memory.ts:5199-5225`.

</details>

### Coming from LangMem

LangMem gives an agent tools to manage and search memories in a LangGraph store, under a namespace such as `("memories", "{user_id}")`, and can extract memories in the background. Here:

- **The namespace** becomes a scope and its tenant id: `("memories", user_id)` is the `user` scope with `ownerId`.
- **The manage and search tools** are tools you write around `context.remember` and `store.search`; [Memory in agents](../../memory/in-agents.md#the-remember-tool) has both, tested.
- **Background extraction** becomes the runtime's automatic writes after each run, and consolidation cycles that later merge repeats into summaries ([Consolidation and snapshots](../../memory/consolidation-and-snapshots.md)).
- **Procedural memory** (prompt optimization) becomes a versioned prompt improved by an optimizer ([Optimize a prompt or workflow](../../how-to/production/optimize-a-prompt-or-workflow.md)).

### Coming from Cognee

#### Cognee concept mapping

Cognee's `remember()` runs ingestion, chunking, extraction and graph building in one call, and `recall()` picks a retrieval strategy for the query. Its older `add()` and `cognify()` split the same work. Here `ingestMemoryDocument` chunks a document, extracts entities from each chunk and writes the records, and `store.search` ranks them. `extractMemoryCascade(text)` runs extraction on its own.

#### Cognee key differences

- **Ingestion writes records, and the graph is an index over them.** A store opened with `graph: true` builds an entity graph from its records, and a search walks it from the entities the query names ([The graph leg](../../memory/retrieval-legs-and-strategies.md#the-graph-leg)).
- **Graph databases are backends.** Neo4j, FalkorDB, Memgraph, Kuzu, Neptune and Neptune Analytics each have a store ([Memory backends](../../integrations/memory/index.md)).
- **A search strategy is chosen per query too.** The default strategy, `auto`, picks a ranking law from the query's shape ([Retrieval](../../memory/retrieval.md)).

### Coming from LangChain or LlamaIndex

#### LangChain memory

A LangChain agent keeps a thread with a `checkpointer` such as `MemorySaver` and a `thread_id`. Here a session gives runs one identity, and the conversation comes from `history` you pass or from a session memory policy ([Short-term memory](../../components/short-term-memory.md)). Checkpoints of long-running work belong to [workflows](../../orchestration/workflows-execution.md#checkpoints-retry-and-resume). LangChain's long-term store maps like LangMem's, above.

#### LlamaIndex memory

LlamaIndex's `Memory` keeps a session's chat under a token limit and adds memory blocks; `ChatMemoryBuffer` is deprecated. Here a session memory policy recalls the session's records under `contextBudget`, and a shared block is a static block. `extractMemoryCascade` finds facts in text, and a store with an embedder recalls by meaning ([Memory in agents](../../memory/in-agents.md), [Embeddings](../../memory/embeddings.md)).

#### When to use which

- **One conversation at a time:** pass `history` on each run. Nothing is stored.
- **Across sessions, users or agents:** a memory policy over a store, with scopes and tenant ids.
- **Both:** `history` for the turns of the conversation, and a policy for what should outlive it.

## What has no equivalent

> [!WARNING]
> **Limits.**
> - **Positional insertion.** The block append tool adds text at the end. For an insertion in the middle, replace a unique surrounding span using the [block editors](../../memory/in-agents.md#working-memory).
> - **Envelopes written for you.** Zep invalidates facts as it extracts them. Here no built-in writer adds a bi-temporal envelope, and only the in-memory and file stores accept one ([Time and expiry](../../memory/time-and-expiry.md#limits)).

## Checklist

- Blocks from Letta are `createBlock` blocks listed in `sharedBlockIds`.
- Zep's four times are in each record's bi-temporal envelope.
- The keyless tests pass before any read switches to the new store.

## Next steps

<!-- cards -->
- [Move memory from Mem0](memory-from-mem0-and-others.md): the worked example for the data move and the tenancy check.
- [Memory](../../memory/index.md): the overview and the map of memory pages.
- [Scopes and tenancy](../../memory/scopes-and-tenancy.md): the rule that decides what a search sees.
- [Memory backends](../../integrations/memory/index.md): every store, compared.
- [Move memory between backends](../../how-to/memory/move-memory-between-backends.md): copy records from one store to another.
<!-- /cards -->
