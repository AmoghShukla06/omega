# Retrieval
<!-- page: type=core-component status=ready evidence=ci applies-to=sdk -->

Retrieval is how a memory store orders the records a query is allowed to see: a base score from shared words, entities and tags, optional legs for meaning, association and rare terms, and a ranking law chosen per query. Read this after [Stores](stores.md).

<!-- glance -->
- **Import:** `import { InMemoryMemoryStore } from "@omega/memory"` (also exported by `@omega/core`)
- **Package:** `@omega/memory`
- **Evidence:** tested in CI, no model involved
- **Run it:** `pnpm docs:snippets --only memory/retrieval`
- **Errors:** [Memory troubleshooting](../help/troubleshooting/memory.md)
<!-- /glance -->

## Defaults that are on

The keys below select durable memories for a query. Transcript compaction solves a different problem: [interactive chat](../chat/sessions-and-context.md) and [persistent local Omega Agents sessions](../components/omega-agents.md) can summarize older turns to fit a model window. Disabling transcript summaries does not disable recall, and setting `memory.retrieval` does not schedule a summary call.

An agent with no own `memory.retrieval` (absent, `undefined`, inherited or an accessor) recalls with the runtime default profile, `RUNTIME_DEFAULT_RECALL`: `mode: "hybrid"`, `gistRescue: true`, answer-time selection, a limit of 10, and these options:

- `true`: `answerFromRecalledEvidence`, `derivedNotes`, `preferenceProfile`, `jointAnswerSupport`, `preferenceAnswerContract`, `budgetFirstRecall`, `preferenceIntent`, `predicatePairRecall`, `eventRangeExecute`, `termSpecificity`, `rankResolution`, `replyPromotion`, `replyQueryGate`, `legInterleave`, `contextKeys`, `gistBlend`, `factSourceFusion`, `factAugmentedKey`, `gistMargin`, `selectionNoPad`, `queryCenteredWindow`, `recencyFromValidTime`, `supersessionDemotion`, `supersessionOrder`, `aggregateExpansion`, `episodicContext`, [`sessionSummaries`](retrieval-options.md#sessionsummaries) and `sessionGroupedContext`.
- `false`: `joinCompletion` and `lexicalAssociation`. Both are off by default because they lowered recall in measurement; set either to `true` in an own `memory.retrieval` policy to use it.
- `boundedQueryVariants: "fast"`, `turnNeighbours: 1`, `rankFusion: "rrf"` and `conversationFactValidity: "auto"`.
- `reasonOverMemories: true`: the answer contract asks the model to privately work out each memory's date, conversation and speaker before answering.

The profile sets `selectionRerank: "off"` and `includeDiagnostics: false` explicitly. Weights, pools, anchors and other numeric parameters keep their defaults.

On the write side, the chat `remember` tool's `autoEventTime` is on when `true` or absent: a fact with one day phrase ("yesterday", "last Saturday", "this morning"; listed under `autoEventTime` in [Ingestion options](ingestion-options.md)) gets an event-time envelope. The value `false`, or the string "false", "off", "0" or "no" (trimmed, any case), turns it off; any other non-boolean, or an accessor, turns it off with one value-free process warning.

To opt out, give `memory.retrieval` an own data policy: any ranking key replaces the whole profile, and an explicit `{}` gives plain keyword recall. An own data `false` turns off one assembly-only key and keeps the other defaults: `answerFromRecalledEvidence`, `reasonOverMemories`, `derivedNotes`, `preferenceProfile`, `jointAnswerSupport`, `preferenceAnswerContract`, `budgetFirstRecall` or `sessionGroupedContext`. Context assembly reads these keys; no path copies them into a store query. A direct `store.search` without a policy and a direct `buildContextPack` call are not affected: only agent recall turns session grouping on.

When `contextBudget` is too small for the answer policy beside one entry, recall serves the entries that fit without it, not nothing, and reports `answerPolicySkipped: "budget"` ([`budgetFirstRecall`](in-agents.md#memorypolicy)).

[Working memory](in-agents.md#working-memory) is a context feature, not a `RUNTIME_DEFAULT_RECALL` ranking key. With an eligible memory policy, a session can keep an editable text block alongside recalled evidence. To exclude this block and its update tool, set `memory.workingMemory: false`; the retrieval profile is independent of that switch.

Transcript replay is separate from memory retrieval. With a capable `threadStore`, app sessions support `rewind(count)` and `clear()` by default. Give `createOmega` an own data property `threadMutations: false` to disable those session methods without disabling replay or recall. This option does not restrict direct access to the store. See [Short-term memory](../components/short-term-memory.md#editing-a-stored-transcript).

## When to use

- **Recall should find paraphrases.** Add an embedder ([The embedding leg](#the-embedding-leg)).
- **Memories connect through shared entities.** Add the graph leg ([The graph leg](retrieval-legs-and-strategies.md#the-graph-leg)).
- **Rare terms such as ids and codes.** Add BM25 ([The BM25 lexical leg](#the-bm25-lexical-leg)).

<details><summary>Source</summary>

`examples/docs/memory/retrieval/embedding-leg.live.test.ts` runs the embedding leg with a real embedding model, `nomic-embed-text` in a local Ollama, through `createOpenAIEmbedder`: `OMEGA_DOCS_LIVE_OLLAMA_EMBED=nomic-embed-text node --import tsx --test examples/docs/memory/retrieval/embedding-leg.live.test.ts`. CI does not run it. In a recorded run, "Who has to authorize reimbursements?" found nothing with no embedder. With the embedder, "Refund approval needs a manager." ranked first at cosine 0.60, ahead of two unrelated notes at 0.38 and 0.31.

</details>

## When not to use

- **The model must see results under a budget.** Use [context packs](context-packs.md).
- **Why one result ranked where it did.** Use [Explain recall](explain-recall.md).

## Smallest working example

Three records, one query. Every result says what it scored, why, and which ranking law ordered it:

<!-- include: examples/docs/memory/retrieval/search.ts#L2-L29 -->
```ts
import { InMemoryMemoryStore } from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore(); // (1)
  const notes = [
    "Refund approval needs a manager.",
    "The refund queue is reviewed on Mondays.",
    "Invoices are sent on the first business day."
  ];
  for (const content of notes) {
    await store.put({ scope: "workspace", workspaceId: "acme", content,
      tags: [], importance: 0.5 });
  }

  const results = await store.search({
    text: "refund approval",
    scopes: ["workspace"],
    workspaceId: "acme",
    retrieval: { mode: "hybrid" }, // (2)
    limit: 5
  });
  for (const result of results) {
    console.log(`${result.score.toFixed(2)}  ${result.record.content}`);
    console.log(`      ${result.reason}`); // (3)
  }
  console.log(`law: ${results[0]?.strategy?.why}`); // (4)
  return results;
}
```

<!-- annotations -->
1. No options: no embedder, graph or BM25 leg. The base law ranks alone.
2. `hybrid` scores shared words, entities, tags and the whole phrase at separate weights. The default mode is `keyword`.
3. A sentence naming the signals that matched.
4. The law the query got, and the words in the query that chose it.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/memory/retrieval/search.ts -->
```text
5.80  Refund approval needs a manager.
      Hybrid retrieval matched 2 keyword tokens, exact phrase with importance and recency reranking.
2.70  The refund queue is reviewed on Mondays.
      Hybrid retrieval matched 1 keyword token with importance and recency reranking.
law: strategy "focused": no query-shape cue fired, so the default composed law was kept.
```

Two records share a word with the query; the third shares none and is not returned. The first scores 5.80: two matched words at 1.6 each, 1.5 for the whole query phrase, importance 0.5 × 1, recency 1 × 0.5 and 0.1 of usage decay. No query cue picked a special law, so the base law, `focused`, ran.

## Options

Retrieval is configured in two places:

- per search, through `MemoryQuery.retrieval`, a `MemoryRetrievalPolicy` (this section);
- per store, through the constructor: the embedding, graph and BM25 legs, a vector backend and an answer-time selector. [Retrieval options](retrieval-options.md) documents those, and the options of the standalone ranking functions.

`MemoryQuery.limit` caps the results, and defaults to 8 when omitted. [Stores](stores.md#memoryquery) lists the other query fields.

<details><summary>Source</summary>

The default cut is `DEFAULT_MEMORY_SEARCH_LIMIT` (`packages/memory/src/stores/memory.ts:711`), applied once at the end of the pipeline (`packages/memory/src/stores/memory.ts:12553-12555`).

</details>

### Choose a setting

| If you want | Set | Where |
| --- | --- | --- |
| matches by meaning, not only by shared words | an `embedder` | [store](retrieval-options.md#embedder-and-embeddingweight) |
| a rare word to outweigh several common ones | `lexical: true` | [store](retrieval-options.md#lexical) |
| records linked through a shared name to surface together | `graph: true` | [store](retrieval-options.md#graph) |
| entities, tags and the whole phrase to count, not only words | `mode: "hybrid"` | [query](retrieval-options.md#mode) |
| an identifier or quoted phrase looked up literally | `mode: "exact"` | [query](retrieval-options.md#mode) |
| newer records first | a higher `recencyWeight` | [query](retrieval-options.md#weights-you-can-tune-per-query) |
| names in the question to decide the order | a higher `entityWeight`, or the `entity` law | [query](retrieval-options.md#weights-you-can-tune-per-query) |
| instructions ahead of anecdotes | `kindBoosts: { procedural: 2 }` | [query](retrieval-options.md#weights-you-can-tune-per-query) |
| weak matches dropped | `minScore` | [query](retrieval-options.md#weights-you-can-tune-per-query) |
| rare query words to be worth more than common ones | `termSpecificity: true` | [query](retrieval-options.md#termspecificity) |
| legs combined by rank rather than by adding scores | `rankFusion: "rrf"` | [query](retrieval-options.md#rankfusion-and-rankfusionties) |
| a model to pick the final results from a deeper pool | `answerTimeSelection: true`, with a [model selector](retrieval-options.md#modelmemoryselectoroptions) | [query](retrieval-options.md#answertimeselection-and-selectionpool) |
| the record that completes the top result placed behind it | `joinCompletion: true` (opt-in) | [query](retrieval-options.md#joincompletion-and-rankresolution) |
| the answer to a question placed behind it | `replyPromotion: true` | [query](retrieval-options.md#replypromotion) |
| records whose wording hides their meaning to surface | `gistRescue: true` | [query](retrieval-options.md#gistrescue-gistanchors-gistcutoff-and-gistmargin) |
| a topic-free conversation recap to cite the opening and closing turns of visible sessions | `sessionSummaries: true`, on in an agent's default recall; an own `false` turns it off | [query](retrieval-options.md#sessionsummaries) |
| a ranking that no word classifier changes | `strategy: "off"`, or a law name | [query](retrieval-options.md#strategy) |
| to see why each result scored | `includeDiagnostics: true`, or [`explainMemoryRecall`](explain-recall.md) | [query](retrieval-options.md#includediagnostics) |

Coming from LangChain retrievers:

| LangChain | Omega |
| --- | --- |
| EnsembleRetriever | `rankFusion: "rrf"` over the store's legs, unweighted; or [`fuseRankedLegs`](retrieval-options.md#fusionoptions), with a weight per leg, over rankings you hold |
| BM25Retriever | `lexical: true` on the store |
| ContextualCompressionRetriever with an LLM reranker | `answerTimeSelection` with `createModelMemorySelector` |
| TimeWeightedVectorStoreRetriever | `recencyWeight`, or decay in [`packContext`](context-packs.md#usage-and-decay) |
| search type `similarity_score_threshold` | `minScore`, a floor on the combined score rather than on similarity |
| search type `mmr` | coverage re-ranking, which only the `relational` and `aggregate` laws run |
| MultiQueryRetriever, SelfQueryRetriever, ParentDocumentRetriever | none |

A search runs the one query text you pass: the store does not rewrite it into several queries, turn it into filters, or expand a match to a parent document. For a counting question, an agent's default recall runs one more search with the counting frame removed (see `aggregateExpansion` under the options table below).

### Defaults at a glance

Every default a search inherits when it sets nothing, printed from the exported constants:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/memory/retrieval/defaults.ts -->
```text
DEFAULT_MEMORY_RETRIEVAL_STRATEGY     "auto"
DEFAULT_MEMORY_EMBEDDING_LEG          true
DEFAULT_MEMORY_LEXICAL_LEG            false
DEFAULT_MEMORY_RANK_FUSION            false
DEFAULT_FUSION_TIES                   "average"
DEFAULT_RRF_K                         60
DEFAULT_MEMORY_TERM_SPECIFICITY       false
DEFAULT_MEMORY_RANK_RESOLUTION        true
DEFAULT_MEMORY_JOIN_COMPLETION        false
DEFAULT_MEMORY_JOIN_ANCHORS           10
DEFAULT_MEMORY_JOIN_COMPLETIONS       2
DEFAULT_MEMORY_JOIN_POOL              200
DEFAULT_MEMORY_REPLY_PROMOTION        false
DEFAULT_MEMORY_LEXICAL_ASSOCIATION    false
DEFAULT_MEMORY_ASSOCIATION_ANCHORS    10
DEFAULT_MEMORY_ASSOCIATION_PERIOD     5
DEFAULT_MEMORY_LEG_INTERLEAVE         false
DEFAULT_MEMORY_GIST_RESCUE            false
DEFAULT_MEMORY_GIST_ANCHORS           1
DEFAULT_MEMORY_GIST_CUTOFF            10
DEFAULT_MEMORY_GIST_MARGIN            false
DEFAULT_MEMORY_ANSWER_TIME_SELECTION  false
DEFAULT_MEMORY_SELECTION_POOL         100
DEFAULT_EMBEDDING_WEIGHT              120
DEFAULT_GRAPH_WEIGHT                  4
DEFAULT_GRAPH_DEPTH                   2
DEFAULT_GRAPH_HOP_DECAY               0.5
DEFAULT_GRAPH_MAX_ENTITY_SHARE        0.05
DEFAULT_GRAPH_MIN_ENTITY_SUPPORT      3
DEFAULT_LEXICAL_WEIGHT                4
BM25_K1                               1.2
BM25_B                                0.75
DEFAULT_COVERAGE_WEIGHT               0.35
DEFAULT_COVERAGE_POOL                 200
RELATIONAL_GRAPH_DEPTH                3
RELATIONAL_GRAPH_WEIGHT               7
```

The per-signal weights of the base law (`keywordWeight` 1.6 and the rest) are defaults in the scorer, not exported constants; the fields table below lists them.

### Default legs

| Leg | Store option | Omitted means | Off |
| --- | --- | --- | --- |
| Keyword and entity | none | on: it is the base law | cannot be switched off |
| Embedding | `embedder` | the process default embedder, which is none unless the host installed one | `embedder: null` |
| Graph | `graph` | off | omit it, or `graph: false` |
| BM25 | `lexical` | off (`DEFAULT_MEMORY_LEXICAL_LEG` is `false`) | omit it, `lexical: false` or `lexical: null` |
| Strategy | `retrieval.strategy`, per search | `"auto"` | `strategy: "off"` |

Only the embedding leg tells `undefined` from `null`. Omitted asks the process, and the `omega` CLI installs an embedder when `OMEGA_SEMANTIC_RECALL=1` is set and an embedding provider's key is found. `null` turns the leg off whatever the process installed. [Embeddings](embeddings.md#the-process-default-embedder) covers the process default.

<details><summary>Source</summary>

`resolveStoreEmbedder` (`packages/memory/src/memory-embedding-default.ts:126-134`), `resolveStoreLexicalRecall` (`packages/memory/src/memory-lexical-default.ts:149-157`) and `resolveMemoryGraphRecall` (`packages/memory/src/stores/memory.ts:403-410`).

</details>

### `MemoryRetrievalPolicy` options

Every per-search field of `MemoryRetrievalPolicy` — mode, weights, specificity, fusion, gist rescue, completion, reply promotion, lexical association and answer-time selection — is documented on [Retrieval options](retrieval-options.md#memoryretrievalpolicy-options).

### `MemorySearchResult`

| Field | Present when |
| --- | --- |
| `record`, `score` | every result |
| `reason` | every result of a record store: a sentence naming the matched signals |
| `signals` | `hybrid` mode, `includeDiagnostics: true`, or a result a leg or rank fusion scored |
| `strategy` | every result, unless `strategy: "off"` |
| `temporal` | the record carries a bi-temporal envelope |
| `join`, `association`, `gist`, `reply` | the record was placed by that splice |
| `selection` | the result came from answer-time selection |

Scores are floating-point sums: 5.8 may print as `5.800000000000001`. Compare with a tolerance.

### Pure ranking functions

The law is also a set of functions over records you already hold, with no store:

<!-- include: examples/docs/memory/retrieval/pure-functions.ts#L2-L30 -->
```ts
import {
  admittedMemoryRecords,
  createMemoryRecord,
  planMemoryRecallSearch,
  resolveMemoryRetrievalPlan,
  searchMemoryRecords,
  type MemoryQuery
} from "@omega/memory";

export async function main() {
  const records = [
    createMemoryRecord({ scope: "workspace", workspaceId: "acme", tags: [], importance: 0.5,
      content: "Build 8f3ab29c04de17b5 failed on the arm64 runner." }),
    createMemoryRecord({ scope: "workspace", workspaceId: "acme", tags: [], importance: 0.5,
      content: "The arm64 runner is shared with the nightly build." }),
    createMemoryRecord({ scope: "workspace", workspaceId: "globex", tags: [], importance: 0.5,
      content: "Globex builds run on arm64 too." })
  ];
  const planned = planMemoryRecallSearch("why did build 8f3ab29c04de17b5 fail"); // (1)
  const query: MemoryQuery = { ...planned, scopes: ["workspace"], workspaceId: "acme" };

  const admitted = admittedMemoryRecords(records, query); // (2)
  const results = searchMemoryRecords(records, query); // (3)
  const plan = resolveMemoryRetrievalPlan(query); // (4)
  console.log(`planned: ${JSON.stringify(planned)}`);
  console.log(`admitted: ${admitted.length} of ${records.length}`);
  console.log(`results: ${results.map((result) => result.record.content).join(" | ")}`);
  console.log(`law: ${plan?.strategy} (${plan?.selection})`);
  return { planned, admitted, results, plan };
```

<!-- annotations -->
1. A single opaque identifier turns the query into an `exact` lookup of that identifier.
2. The records the query may see, before any ranking.
3. The whole ranking, synchronous. The store resolves the legs and passes them in; here there are none.
4. The law this query will get, without running it; `undefined` under `strategy: "off"`.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/memory/retrieval/pure-functions.ts -->
```text
planned: {"text":"8f3ab29c04de17b5","retrieval":{"mode":"exact"}}
admitted: 2 of 3
results: Build 8f3ab29c04de17b5 failed on the arm64 runner.
law: focused (auto)
```

`memoryAdmissionVerdict(record, query)` returns the gate that admits or withholds one record.

| `searchMemoryRecords` argument | Type | Holds |
| --- | --- | --- |
| `records` | `MemoryRecord[]` | every record you hold; the query admits its own subset |
| `query` | `MemoryQuery` | the query and its `retrieval` policy |
| `embedding` (optional) | [`MemoryEmbeddingSearchOptions`](context-packs.md#semantic-and-relational) | the query vector and one vector per record |
| `graph` (optional) | [`MemoryGraphSearchOptions`](retrieval-options.md#memorygraphsearchoptions) | the graph leg's hits |
| `lexical` (optional) | [`MemoryLexicalSearchOptions`](retrieval-options.md#memorylexicalsearchoptions) | the BM25 leg's hits |
| `gist` (optional) | [`MemoryGistSearchOptions`](retrieval-options.md#memorygistsearchoptions) | gist vectors; passing them turns gist rescue on |

| Splice the store runs | Function | Budget |
| --- | --- | --- |
| `joinCompletion` | `joinCompleteRanking` | [`MemoryJoinCompletionPolicy`](retrieval-options.md#memoryjoincompletionpolicy) |
| `lexicalAssociation` | `associateRanking` | [`MemoryLexicalAssociationPolicy`](retrieval-options.md#memorylexicalassociationpolicy) |
| `gistRescue` | `promoteGistRescueRanking` | [`MemoryGistRescuePolicy`](retrieval-options.md#memorygistrescuepolicy) |
| `replyPromotion` | `promoteReplyRanking` | [`MemoryReplyPromotionPolicy`](retrieval-options.md#memoryreplypromotionpolicy) |

<details><summary>Source</summary>

The signature is `packages/memory/src/stores/memory.ts:11804-11811`. The four splices run in the order of the second table, after scoring and before the limit (`packages/memory/src/stores/memory.ts:12366-12491`).

</details>

## How a search runs

A store's `search` runs these stages in order; after admission, a stage may reorder or drop records but not add one:

1. **Admission:** scope, tenant, expiry, quarantine, time, kind and tag gates decide which records the query may see ([Scopes and tenancy](scopes-and-tenancy.md)).
2. **Base score** by `mode`, then the **legs**: embedding, graph and BM25, each added to the running score.
3. **Floor:** records at or below `minScore` are dropped.
4. **Order:** by score, or by rank fusion; specificity then resolves exact ties.
5. **Law extras:** coverage re-ranking if the chosen law asks for it, then the leg interleave if `legInterleave` is on.
6. **Splices:** join completion, lexical association, gist rescue and reply promotion.
7. **Cut:** the first `limit` results, or the selector's picks.

<details><summary>Source</summary>

`InMemoryMemoryStore.search` resolves the legs over the admitted set and calls `searchMemoryRecordsWithSidecars` (`packages/memory/src/stores/memory.ts:3527-3588`), which runs the stages in this order (`packages/memory/src/stores/memory.ts:11910-12606`).

</details>

Assembly, not the search, reads `derivedNotes`, `preferenceProfile` and [`recordTimes`](retrieval-options.md#memoryretrievalpolicy-options) ([Context packs](context-packs.md)); the derived section is computed, not evidence ([rules](in-agents.md#derived-notes)).

## The base ranking law

### Base score, by retrieval mode

| Mode | Score | A record is scored when |
| --- | --- | --- |
| `keyword` | 2 × matched words + importance + recency | it holds at least one query word |
| `hybrid` | the weighted sum in [Weights you can tune per query](retrieval-options.md#weights-you-can-tune-per-query) | a word, entity, tag word or the whole phrase matches |
| `exact` | `exactPhraseWeight` + importance + recency | its id, content, a tag or an entity contains the query text |

Words are lowercase runs of letters, marks, digits and `_` in any script, from the content and the tags. Latin accents fold (`café` matches `cafe`); scripts without spaces, such as Chinese, Japanese or Thai, become overlapping character pairs (`データベース` gives `デー`, `ータ`, `タベ`, `ベー`, `ース`). Recency is `max(0.1, 1 - days since the last update / 30)`. Query entities come from `MemoryQuery.entities` and from capitalised or quoted phrases in the query text.

### The additive legs and their weights

Each leg adds a bounded term before the `minScore` floor, so a record no word matched can still rank:

| Leg | Term added | Default weight | Default |
| --- | --- | --- | --- |
| Embedding | cosine similarity, clamped at 0 | `embeddingWeight` 120 | on when the store has an embedder |
| Graph | proximity, 1 at the query's entity, lower per hop | 4 | off |
| BM25 | BM25 score divided by the best BM25 score in the result set | 4 | off |

The base score has no upper bound while a leg tops out at its weight, so the embedding weight is high: at a low weight cosine could only break ties. [Rank fusion](#rank-fusion-rrf-and-linear) needs no weights.

<details><summary>Source</summary>

`DEFAULT_EMBEDDING_WEIGHT` (`packages/memory/src/embedding.ts:245`) and `memoryEmbeddingComponent` (`packages/memory/src/embedding.ts:286-297`); the legs are applied in sequence before the floor (`packages/memory/src/stores/memory.ts:12123-12147`).

</details>

### Recency and reproducibility

Recency counts the whole 24-hour periods between the record's `updatedAt` and the search's instant. Records of the same age in whole days tie exactly, then fall to [`rankResolution`](retrieval-options.md#joincompletion-and-rankresolution). The instant is the query's `now`, or the clock when it has none. A run gives all its searches one `now`; a direct search without it can reorder once a record's age passes a whole day. The same `now` replays exactly.

<details><summary>Source</summary>

`memoryRecencyScore` and `MEMORY_RECENCY_QUANTUM_MS` (`packages/memory/src/stores/memory.ts:15066-15141`); the query's instant (`packages/memory/src/stores/memory-store-guards.ts:87-95`).

</details>

## The embedding leg

With an `embedder` in a store's `MemoryStoreEmbeddingOptions`, each search embeds the query and any admitted record not already embedded, and adds `cosine × embeddingWeight`, so a paraphrase sharing no word with the query ranks. For wiring tests, `createForgeEmbedder` from `@omega/core` is a deterministic embedder with no meaning; [Embeddings](embeddings.md) covers real and test embedders.

<!-- include: examples/docs/memory/retrieval/embedding-leg.ts#L3-L40 -->
```ts
import { InMemoryMemoryStore, type MemoryEmbedder } from "@omega/memory";

const TOPICS = [
  ["refund", "refunds", "money", "back", "reimburse"],
  ["approval", "approve", "sign", "signoff", "lead"]
];
const topicEmbedder: MemoryEmbedder = {
  id: "topics-v1",
  embed(text) {
    const words = text.toLowerCase().match(/[a-z]+/g) ?? [];
    return TOPICS.map((topic) => words.filter((word) => topic.includes(word)).length);
  }
};

export async function main() {
  const ranked: Record<string, string[]> = {};
  for (const embedder of [null, topicEmbedder]) {
    const store = new InMemoryMemoryStore({ embedder, embeddingWeight: 6 }); // (1)
    const notes = [
      "Refund approval needs a manager.",
      "Money back requests need a sign off from the finance lead."
    ];
    for (const content of notes) {
      await store.put({ scope: "workspace", workspaceId: "acme", content,
        tags: [], importance: 0.8 });
    }
    const results = await store.search({
      text: "refund approval",
      scopes: ["workspace"],
      workspaceId: "acme",
      retrieval: { mode: "hybrid", strategy: "off", includeDiagnostics: true }
    });
    const label = embedder === null ? "embedder: null" : "embedder: topics-v1";
    ranked[label] = results.map((result) => {
      const { embeddingCosine = "-", embeddingReadmissionDecay = "-" } = result.signals ?? {};
      const parts = `cosine=${embeddingCosine} readmitted=${embeddingReadmissionDecay}`; // (2)
      return `${result.score.toFixed(4)}  ${parts}  ${result.record.content}`;
    });
```

<!-- annotations -->
1. `embeddingWeight: 6` keeps the numbers small.
2. The cosine, and the importance and recency credit a re-admitted record receives.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/memory/retrieval/embedding-leg.ts -->
```text
embedder: null
  6.1000  cosine=- readmitted=-  Refund approval needs a manager.
embedder: topics-v1
  12.1000  cosine=1 readmitted=-  Refund approval needs a manager.
  7.4000  cosine=1 readmitted=1.4  Money back requests need a sign off from the finance lead.
```

### Re-admitted records keep their intrinsic terms

The base law scores a record that matched nothing 0, without its importance and recency terms. The first leg to bring it back restores them once, at the query's weights: the paraphrase above scores 6 for cosine plus 0.8 × 1 + 1 × 0.5 + 0.1 (usage decay).

<details><summary>Source</summary>

`combineWithEmbeddingScore`, `combineWithGraphScore` and `combineWithLexicalScore` each add `memoryRecordDecayScore` only when the running score is 0 (`packages/memory/src/stores/memory.ts:12687-12873`).

</details>

For the graph leg and retrieval strategies (`classifyMemoryQueryShape`, `MEMORY_RETRIEVAL_STRATEGIES`), see [Graph retrieval leg and retrieval strategies](retrieval-legs-and-strategies.md).

## The BM25 lexical leg

With `lexical: true` (`DEFAULT_MEMORY_LEXICAL_LEG` is `false`) a search adds a BM25 score, which pays rare words more than common ones. Turn it on when rare, decisive terms get lost among common ones, and compare rankings before keeping it: on stores that rely on association it can push down records the other legs found.

<!-- include: examples/docs/memory/retrieval/bm25-leg.ts#L14-L30 -->
```ts
  for (const lexical of [false, true]) {
    const store = new InMemoryMemoryStore({ lexical }); // (1)
    for (const content of corpus) {
      await store.put({ scope: "workspace", workspaceId: "acme", content,
        tags: [], importance: 0.5 });
    }
    const results = await store.search({
      text: "net45 payment terms",
      scopes: ["workspace"],
      workspaceId: "acme",
      retrieval: { mode: "hybrid", strategy: "off", includeDiagnostics: true },
      limit: 3
    });
    ranked[`lexical: ${lexical}`] = results.map((result) => {
      const bm25 = result.signals?.bm25Score ?? "-"; // (2)
      return `${result.score.toFixed(4)}  bm25=${bm25}  ${result.record.content.slice(0, 40)}`;
    });
```

<!-- annotations -->
1. Off, then on.
2. The raw BM25 score, with diagnostics.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/memory/retrieval/bm25-leg.ts -->
```text
lexical: false
  5.9000  bm25=-  Payment terms for a goods supplier: rece
  4.3000  bm25=-  Payment terms are reviewed by finance ea
  4.3000  bm25=-  Payment terms appear in every supplier c
lexical: true
  9.9000  bm25=1.504071  Payment terms for a goods supplier: rece
  4.8272  bm25=0.198222  Payment terms and payment schedules are
  4.7843  bm25=0.182116  Payment terms disputes escalate to the t
```

Without the leg the answering record leads by one word, 1.6. With it the lead is over 5, because `net45` is in one record of six.

Document frequencies and lengths come from the admitted records only, so another tenant's records cannot change your scores. The leg adds nothing when two or more query words match and all appear in the same number of records, since rarity cannot tell them apart.

<details><summary>Source</summary>

`resolveMemoryLexicalSearchOptions`, `lexicalLegCanDiscriminate` and `memoryLexicalComponent` (`packages/memory/src/memory-lexical-recall.ts:221-360`); Okapi BM25 with `k1` 1.2 and `b` 0.75 (`packages/memory/src/lexical/bm25.ts`).

</details>

## Rank fusion (RRF and linear)

`fuseRankedLegs`, also behind the store's `rankFusion`, merges ranked lists. RRF, the default, gives each record `weight / (k + rank)` per leg, with `k` 60. It reads only positions, so legs on different scales need no weights. Linear min-max normalises each leg's scores to 0..1 and adds them, times the leg's weight.

<!-- include: examples/docs/memory/retrieval/fuse-ranked-legs.ts#L6-L13 -->
```ts
  const legs: RankedLeg[] = [
    { id: "keyword", hits: [{ id: "a", score: 9 }, { id: "b", score: 8 }, { id: "c", score: 7 }] },
    { id: "vector", hits: [{ id: "c", score: 0.9 }, { id: "a", score: 0.5 }], weight: 2 } // (1)
  ];
  const fused = {
    rrf: fuseRankedLegs(legs), // (2)
    linear: fuseRankedLegs(legs, { method: "linear" }) // (3)
  };
```

<!-- annotations -->
1. A leg may carry a `weight`; the default is 1.
2. RRF.
3. Linear.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/memory/retrieval/fuse-ranked-legs.ts -->
```text
rrf
  c  0.0486599  vector@1 +0.03278689 keyword@3 +0.01587302
  a  0.04865151  keyword@1 +0.01639344 vector@2 +0.03225806
  b  0.01612903  keyword@2 +0.01612903
linear
  c  2  vector@1 +2 keyword@3 +0
  a  1  keyword@1 +1 vector@2 +0
  b  0.5  keyword@2 +0.5
```

A record a leg did not return gets nothing from it, neither last rank nor 0. Under linear, each leg's worst hit also contributes 0, which cannot be told apart from absence. A record a leg returns twice keeps its best rank there, and equal fused scores are ordered by id. [Retrieval options](retrieval-options.md#fusionoptions) covers `k`, `ties` and `limit`.

<details><summary>Source</summary>

`fuseRankedLegs`, `legRanks`, `minMaxNormalizer` and the method check (`packages/memory/src/rank/fusion.ts:171-307`).

</details>

## Extending retrieval

### Adding a retrieval leg

`searchMemoryRecords` takes a closed list of legs, so add yours outside the store: search with a negative `minScore` to get every admitted record, add your term, and drop what still scores nothing:

<!-- include: examples/docs/memory/retrieval/extend-leg.ts#L16-L36 -->
```ts
  const query: MemoryQuery = {
    text: "can I ship on christmas eve",
    scopes: ["workspace"],
    workspaceId: "acme",
    retrieval: { mode: "hybrid", strategy: "off" }
  };
  const floorZero = await store.search(query); // (1)
  const everything = await store.search({
    ...query,
    retrieval: { ...query.retrieval, minScore: -1 } // (2)
  });

  const priority = (content: string) => (content.includes("freeze") ? 5 : 0); // (3)
  const reranked = everything
    .map((result) => ({ ...result, score: result.score + priority(result.record.content) }))
    .filter((result) => result.score > 0)
    .sort((a, b) => b.score - a.score);
  console.log(`minScore 0: ${floorZero.length} results; minScore -1: ${everything.length} results`);
  for (const result of reranked) {
    console.log(`${result.score.toFixed(2)}  ${result.record.content}`);
  }
```

<!-- annotations -->
1. The default floor returns nothing: no record shares a word with the query.
2. A negative floor returns every admitted record, each with the built-in legs' scores.
3. Your leg.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/memory/retrieval/extend-leg.ts -->
```text
minScore 0: 0 results; minScore -1: 3 results
5.00  Deploy freezes apply from December 20 to January 3.
```

Admission already ran, so your leg cannot widen what the query sees. It does load the whole admitted set, and its term is not in `signals`, so [explanations](explain-recall.md) do not see it.

### Adding a retrieval strategy

There is no registry of laws, but a law is a weight set you can pass per query: `{ keywordWeight: 1.2, entityWeight: 4.5, tagWeight: 2, recencyWeight: 0.25 }` is the `entity` law. Pair it with `strategy: "off"` so no classified law adds its own settings on top; you lose automatic selection and the `strategy` stamp.

## How it behaves under failure

<!-- include: examples/docs/memory/retrieval/failure.ts#L20-L33 -->
```ts
export async function main() {
  const badGraph = await fill(new InMemoryMemoryStore({ graph: { depth: -1 } }));
  const graphError = await badGraph.search(query).catch((error: unknown) => error); // (1)

  const selector = { id: "flaky", select: async () => { throw new Error("model timed out"); } };
  const [selected] = await (await fill(new InMemoryMemoryStore({ selector }))).search(query); // (2)

  const vectorSource = { vectorSearch: async () => { throw new Error("index offline"); } };
  const offline = await fill(new InMemoryMemoryStore({ vectorSource }));
  const fellBack = await offline.search(query); // (3)

  const embedder = { id: "down", embed: async () => { throw new Error("embedder offline"); } };
  const withoutEmbeddings = await fill(new InMemoryMemoryStore({ embedder }));
  const lexicalOnly = await withoutEmbeddings.search(query); // (4)
```

<!-- annotations -->
1. An invalid graph setting rejects the search with a `MemoryGraphError`.
2. A selector that throws: the retrieval order, marked as a fallback.
3. A vector backend that throws: the store's own embedding leg, here none.
4. An embedder that throws: the search runs without the embedding leg.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/memory/retrieval/failure.ts -->
```text
graph depth -1: MEMGRAPH_INVALID_CONFIG
selector threw: full, selector_error
vector source threw: 1 result, Refund approval needs a manager.
embedder threw: 1 result, Refund approval needs a manager.
```

- A graph `depth` that is not a whole number of 0 or more, a `specificity.maxShare` outside (0, 1], or a `specificity.minSupport` that is not a whole number of 1 or more makes every search throw a `MemoryGraphError` with code `MEMGRAPH_INVALID_CONFIG`.
- An embedder that throws does not fail the search: that search drops the embedding leg and ranks with the other legs, unless the thrown error's `code` is `MEMORY_EMBEDDING_FAILED`, which still rejects it. A fail-soft one, such as Vertex AI with a fallback, returns degraded vectors that rank that search and are not cached ([Embeddings](embeddings.md#degraded-vectors)).
- A vector source that throws, declines or returns an empty query vector hands the leg back to the store's own embedder.
- A selector that throws, runs past its deadline or names no candidate yields the retrieval order, with `selection.fallback: "full"`. `selection.error` is `selector_error` for a throw, not the thrown message, and `selection_timeout` for a selector still running at the deadline.
- A query whose words match nothing returns an empty list, not an error.

## Limits

> [!WARNING]
> **Limits.**
> - Keyword legs stem both sides: `refund` matches `refunds`; a paraphrase with no shared word does not. [details](../help/known-issues.md#recall-matches-words-not-meaning)
> - Recency is read from the clock at search time, so a repeated search can reorder records once one of them ages by a whole day.
> - The graph term is at most the graph weight (4 by default) times a proximity below 1 past the first hop, so incidental keyword matches can outrank a real association.
> - The BM25 leg divides by the best BM25 score in the result set, so its top hit adds the full weight however weak the match.
> - A tag stops bridging records once it is on more than the specificity ceiling's share of them, and nothing reports the change.
> - There is no plug-in point for a new leg or a new law.
> - Echo demotion reads only the ranked rows: an echo that `turnNeighbours` serves as another record's neighbour is not moved ([`echoDemotion`](retrieval-options.md#echodemotion)).
> - `MemorySnapshotBundleStore` ranks by the base law only, with no legs. The core `SqliteMemoryStore` takes the BM25 leg and a selector, but has no embedding, graph or gist leg, so `gistRescue` does nothing there.
> - The backend stores, such as `SqliteVectorMemoryStore`, serve their own vectors and ignore a `vectorSource` option.

<details><summary>Source</summary>

The core store resolves the BM25 leg and the selector only (`packages/core/src/sqlite.ts:290-302`, `packages/core/src/sqlite-memory-legs.ts`). A backend store resolves its legs and ends in `searchAdmittedMemory`, which runs the gist leg and answer-time selection as the in-memory and file stores do (`packages/memory/src/backends/memory-sqlite-vector.ts:294-315`, `packages/memory/src/stores/memory.ts:15314-15356`, `packages/memory/src/stores/memory.ts:3547-3565`).

</details>

`sessionDiversity` is off by default; see [session digest options](retrieval-options.md#session-digest-options).

## Related

<!-- cards -->
- [Explaining recall](explain-recall.md): rebuild any score term by term.
- [Retrieval options](retrieval-options.md): every store leg option and ranking function option.
- [Embeddings](embeddings.md): the embedder the embedding leg calls.
<!-- /cards -->

## Next steps

<!-- cards -->
- [Context packs](context-packs.md): turn ranked records into what a model reads.
- [Explaining recall](explain-recall.md): see why a record surfaced, or was withheld.
- [Memory in agents](in-agents.md): how an agent's recall calls this pipeline.
<!-- /cards -->
