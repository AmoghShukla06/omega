# Memory, versus cognee and the field — a deep, grounded comparison

**Date:** 2026-07-27
**Scope:** the Omega/Sapiens memory layer against cognee 1.4.0, plus Mem0, Zep/Graphiti, Letta/MemGPT,
LangGraph/LangMem, kimi-code and codex.
**Method rule:** every claim below is either **PROVED** (file:line, or a command with output reproduced
here) or **ASSUMED** (stated as such). Three inherited "standing findings" turned out to be **stale** and
are corrected up front, because building a strategy on them would have aimed us at the wrong work.

---

## 0. Corrections to the standing findings (read this first)

| Standing finding | Verdict | Evidence |
|---|---|---|
| "BEHIND on representation — no graph, no entity extraction" | **STALE / FALSE** | A semantic graph landed today in commit `7c9f0117` ("memory: give recall a semantic graph, and make association obey the ACL"). `packages/core/src/harness-os/memory-graph/{types,extract,graph,resolve,sources,index}.ts` exist and are wired. |
| "Managed passes NO runtime memory while the TUI passes a durable store" | **STALE / FALSE** | `hosted-runtime-package` passes `memory: workspaceChatMemory` (built at `:1039` over the canonical runtime event log), and `:1225` constructs `createManagedMemoryGate` with the ACL service and the house embedder. |
| "An agent's role/purpose does NOT reach the model on the agent-loop path (`workspace/service.ts` ~4297)" | **HALF-TRUE, and the half that matters is FALSE** | True that `plannerSpecContext` is planner-only — its sole call site is `workspace/service.ts:4345`, downstream of the `agentLoop` early-return at `:4297`. But the executor reads the spec directly: `packages/core/src/harness-os/managed/agent-loop/executor.ts:2011` — `const baseInstructions = spec.instructions ?? spec.purpose;` — and the daemon does **not** override `buildAgentSpec` (grep for `buildAgentSpec` in `daemon.ts` returns nothing). **Purpose does reach the model.** |

The accumulation thesis is **not** gutted. What *is* true is narrower and worth fixing: purpose reaches
the model only as a *fallback* when `instructions` is absent, and the planner and the agent loop derive
persona through two different code paths — a real duplication hazard, not a capability hole.

### One genuine new defect found while verifying (not previously known)

`FileMemoryStore` **silently drops and then erases** any record that lacks `importance`.

- `put()` performs no runtime validation: `packages/core/src/memory.ts:1634` → `createMemoryRecord`
  (`:6942`) spreads the caller's object and adds only `id`/`createdAt`/`updatedAt`.
- `load()` filters through `isMemoryRecord` (`:1934`, `:1938`), which **requires**
  `typeof record.importance === "number"` (`packages/core/src/memory.ts:7454`).
- `flush()` (`:1956`) then rewrites the file from the filtered in-memory map — so the record is not
  merely invisible, it is **deleted from disk**.

Reproduced:

```
after A put, file records: 1
B sees on list: 0
after B put, file records: 1
contents: [ 'FACT TWO' ]      # FACT ONE erased
```

**Honest severity:** `importance` is *required* in the `MemoryRecord` type
(`packages/core/src/types.ts:462`), so TypeScript callers are compiler-protected. This is reachable only
from untyped boundaries — JS SDK consumers, JSON crossing an HTTP edge, hand-written fixtures, or a
future deserialization path. It is a **write-accept / read-reject asymmetry**, and the write side should
fail loudly rather than accept-then-erase. Recommended fix: validate in `put()` with the same predicate
`load()` uses, or default `importance` in `createMemoryRecord`. **Not fixed here** — flagged for the
owner, since the campaign is live and this touches the core write path.

---

## 1. cognee 1.4.0 — the actual architecture, component by component

Studied from a full clone at commit `325acf3`, 1,910 Python files, `pyproject.toml` version `1.4.0`.
Not from marketing pages — the README is notably vaguer than the code.

### 1.1 The pipeline shape

cognee is an **ETL pipeline over documents**, not a memory service. Four verbs: `add`, `cognify`,
`search`, plus `memify`. The default `cognify` task list (`cognee/api/v1/cognify/cognify.py:350-376`):

```python
default_tasks = [
    Task(classify_documents),                      # raw Data -> typed Document
    Task(extract_chunks_from_documents, ...),      # Document -> DocumentChunk
    Task(extract_graph_and_summarize, ...),        # LLM: entities + relations + per-chunk summary
    Task(add_data_points, embed_triplets=...),     # persist nodes/edges + embeddings
    Task(extract_dlt_fk_edges),                    # FK edges from relational sources
]
```

A separate temporal variant (`:378+`) swaps in `extract_events_and_timestamps` +
`extract_knowledge_graph_from_events`, gated on `temporal_cognify=True` (default `False`).

### 1.2 Ingestion

Broad and genuinely strong. `cognee/tasks/ingestion/` carries `dlt`-based connectors
(`create_dlt_source.py`, `ingest_dlt_source.py`, `migrate_relational_database.py`), so cognee can pull a
**live relational database** and preserve its foreign keys as graph edges (`extract_dlt_fk_edges`).
There is also a web scraper with SSRF protection (`cognee/tasks/web_scraper/ssrf_protection.py`) and a
translation lane (`cognee/tasks/translation/`). **This is the single area where cognee is clearly ahead
of us**, and it is not close.

### 1.3 Chunking

`cognee/tasks/chunks/chunk_by_paragraph.py` — sentence-aware packing to a token budget, preserving
`paragraph_ids`, `chunk_index` and `cut_type`, with the explicit property that concatenating chunks
reproduces the original text. Chunk identity is `uuid5(NAMESPACE_OID, current_chunk)` (`:47`) — i.e.
**content-addressed**, so re-ingesting identical text is idempotent. Alternatives: `TextChunker`,
`LangchainChunker`, `CsvChunker`, `JsonListChunker`.

Default `chunk_size` is `min(embedding_max_completion_tokens, llm_max_completion_tokens // 2)`.

### 1.4 Entity and relationship extraction

**LLM-driven, and expensive.** The v2 "cascade" extractor
(`cognee/tasks/graph/extract_graph_from_data_v2.py`) runs **three sequential LLM passes per chunk**,
each with `n_rounds=2`:

1. `extract_nodes(chunk.text, n_rounds)`
2. `extract_content_nodes_and_relationship_names(chunk.text, nodes, n_rounds)`
3. `extract_edge_triplets(chunk.text, nodes, rels, n_rounds)`

then `integrate_chunk_graphs(...)`. The target schema is `KnowledgeGraph`
(`cognee/shared/data_models.py:40-77`): `nodes[{id,name,type,description}]`,
`edges[{source_node_id,target_node_id,relationship_name,description}]`.

**Consequences worth naming:** extraction cost scales with corpus size × 3 LLM calls × n_rounds;
extraction is **non-deterministic** (same input, different graph run to run); and an
`LLM_API_KEY` is a hard prerequisite for *storing* anything useful, not merely for querying.

### 1.5 Ontology

Real but optional: `cognee/modules/ontology/` with `base_ontology_resolver.py`,
`matching_strategies.py`, `rdf_xml/`, and env-config (`ontology_env_config.py`). If
`ontology_file_path` + resolver + matching strategy are all set, an OWL/RDF ontology constrains
extraction; otherwise `get_default_ontology_resolver()` is used
(`cognify.py:326-340`). Custom Pydantic `graph_model` is the lighter-weight path.

### 1.6 Graph construction and storage

Pluggable: `neo4j_driver`, `kuzu`, `postgres`, `neptune_driver`, `turso`, `ladybug`
(`cognee/infrastructure/databases/graph/`). `CogneeGraph` / `CogneeGraphElements` provide the in-memory
projection. Deletion is **explicit graph surgery** — an entire family of it:
`delete_data_nodes_and_edges.py`, `delete_data_related_edges.py`, `delete_dataset_nodes_and_edges.py`,
`try_delete_data_by_graph_provenance.py`, plus a legacy `GraphRelationshipLedger`. There is also
`get_orphaned_nodeset_labels_for_dataset.py` and `remove_disconnected_chunks.py` — the tell-tale
maintenance surface of a graph that is an **authoritative store** rather than a derived projection.

### 1.7 Embeddings and vector store

`cognee/infrastructure/databases/vector/`: `pgvector`, `lancedb`, `turso`, with Qdrant/Chroma/Weaviate/
Milvus via community adapters. Embedding config is per-run (`EmbeddingConfig`). Optional
**triplet embedding** (`cognify_config.triplet_embedding`, `cognify.py:343`) embeds relations, not only
nodes — a genuinely good idea.

### 1.8 Retrieval and ranking

The richest part of cognee, and its clearest strength. 22 `SearchType`s
(`cognee/modules/search/types/SearchType.py`) including `GRAPH_COMPLETION`,
`GRAPH_COMPLETION_COT`, `GRAPH_COMPLETION_DECOMPOSITION`, `GRAPH_COMPLETION_CONTEXT_EXTENSION`,
`TRIPLET_COMPLETION`, `HYBRID_COMPLETION`, `CHUNKS_LEXICAL`, `CYPHER`, `NATURAL_LANGUAGE`, `TEMPORAL`,
`CODING_RULES`, `AGENTIC_COMPLETION`, `FEELING_LUCKY`.

The flagship `GraphCompletionRetriever` (`cognee/modules/retrieval/graph_completion_retriever.py:49-83`)
is a **seed-then-expand** design with these knobs:

- `top_k=5`, `wide_search_top_k=100` — wide vector seed, narrow final context
- `triplet_distance_penalty=6.5` — penalty on graph distance
- `neighborhood_depth`, `neighborhood_seed_top_k=10`
- `feedback_influence` — feedback weights bias ranking
- `include_global_context_index`, `global_context_index_top_k=3`
- `include_references` → `append_answer_grounded_evidence` (answer-grounded citations)

Underneath, `brute_force_triplet_search` queries **all** vector collections for the query, then walks.

### 1.9 Consolidation, decay, reinforcement — `memify`

`cognee/tasks/memify/` is cognee's agent-memory layer and the newest area:

- `apply_frequency_weights.py` — usage reinforcement; `FREQUENCY_WEIGHT_INCREMENT = 1.0` added to a
  node/edge weight each time it is *used* in an answer.
- `apply_feedback_weights.py` — explicit user feedback reweighting.
- `extract_agent_trace_feedbacks.py`, `cognify_agent_trace_feedback.py` — learn from agent traces.
- `global_context_index/` — bucketing + summarization + persistence of a global context index
  (`build.py`, `bucketing/graph/{placement,scoring}.py`, `summarize.py`, `update.py`).
- `extract_user_sessions.py`, `cognify_session.py` — session memory.

**There is no time-based decay.** Weights only ever go **up** (`FREQUENCY_WEIGHT_INCREMENT = 1.0`,
monotonic increment). A fact that was hot last quarter stays hot forever; nothing forgets. Compare our
half-life law in §2.7.

### 1.10 Conflict and staleness handling

**This is cognee's weakest component, and it is close to absent.** There is no contradiction detector,
no invalidation pass, no supersession model, no truth tier. The only temporal machinery is the opt-in
`temporal_cognify` lane (event timestamps) and a `graphiti_model.py` under
`cognee/tasks/temporal_awareness/` — i.e. they reach for **Zep's** model where they need one.

Practically: tell cognee "the rate limit is 100", then later "the rate limit is 500", and you get two
coexisting triplets with no relation between them and no way for retrieval to prefer the newer one
except incidentally through recency of embedding neighbourhood. Zep solves this (§3.2); we solve it
(§2.8); cognee does not.

### 1.11 Multi-tenant isolation — the important structural finding

cognee isolates by **physical database partition per dataset**, not by filtering within a shared store.
`search_in_datasets_context` (`cognee/modules/search/methods/search.py:236-320`) resolves the datasets a
user may read (`get_authorized_existing_datasets(..., permission_type="read", user=user)`, `:182`) and
then, **per dataset**, enters:

```python
async with set_database_global_context_variables(dataset.id, dataset.owner_id, ...):
    graph_engine = await get_graph_engine()
    ...
    return await get_retriever_output(...)
```

The permission model itself is real and reasonably rich — `ACL`, `Permission`, `Principal`, `Role`,
`Tenant` (`cognee/modules/users/permissions/methods/`, 18 methods) — and multi-user access control is
**on by default** in 1.4.0 (`cognee/shared/logging_utils.py:592`: *"Multi-user access control on by
default (ENABLE_BACKEND_ACCESS_CONTROL=false to disable)"*). I had expected default-off; that was wrong
and I am correcting it here.

But two hard consequences follow from partition-based isolation:

1. **Granularity is the dataset.** There is no per-item ACL in any production path. The one function
   that would provide it, `get_document_ids_for_user`, is referenced **only by its own `__init__.py`
   and two tests** (`cognee/tests/test_lancedb.py:55-65`, `cognee/tests/test_pgvector.py:55-65`).
   Verified by repo-wide grep. It is effectively dead code.
2. **cognee cannot answer a question whose answer spans two datasets via the graph.** Each dataset is
   searched in its own DB context and results are merged *after* retrieval. The multi-hop join that
   makes a knowledge graph worth having stops at the dataset boundary. Our equivalent (§2.5) walks one
   index and gates the walk by ACL, which is strictly more expressive *and* enforced per item.

### 1.12 Evaluation

A serious, well-built framework — better instrumented than ours.
`cognee/eval_framework/` has `run_eval.py`, `corpus_builder/`, `answer_generation/`, `analysis/
metrics_calculator.py`, `dashboard_generator.py`, `token_usage_analysis/` (with `cost_model.py`), Modal
runners for scale, and `run_beam_eval.py`. Benchmarks: HotPotQA, TwoWikiMultiHop, and **BEAM**
(long-conversation tracking). Metrics include LLM-as-judge correctness plus token/cost accounting.

**We should copy the token-and-cost-per-answer instrumentation outright.** We have nothing equivalent
for memory.

---

## 2. Ours, same taxonomy, with file:line

All paths under `packages/core/src/` unless stated. Server paths are in `hosted-product-repo`.

### 2.1 The spine: an append-only, hash-chained event log

`harness-os/memory/types.ts` — the data model. Event kinds split into
**content** (`observe | claim | lesson | consolidate`) and **control** (`promote | delete | redact`)
(`:28-31`). Two truth tiers, `unverified | durable`, and *"`durable` is reachable ONLY through a valid
promotion"* (`:33-34`).

`harness-os/memory/hash-chain.ts` — `verifyMemoryChain` (`:29`) recomputes the chain and reports the
first break; `computeEventHash` (`:52`), genesis constant (`:14`).

`harness-os/memory/event-log.ts` — the only writer. Tier is **derived, not stored**: `effectiveTier`
consults a promote-by-target index (`:254-264`), and a `promote` must carry a `PromotionDecision` that
names its subject and is *present and effective in the governing ledger* (`:313-331`). Promotion cannot
be forged by writing a field.

**Nothing in cognee corresponds to this.** cognee's graph is mutable state; ours is a replayable log.

### 2.2 Storage backends

`harness-os/memory/sqlite-store.ts`, `postgres-store.ts`, `persistence.ts`, plus `indexes.ts` and
scale tests (`event-log-scale.test.ts`, `recall-scaling.test.ts`). File/JSONL via `FileMemoryStore`
(`memory.ts:1604+`).

### 2.3 Ingestion — **our weakest component**

We have no ingestion pipeline. There is no document classifier, no chunker, no connector framework, no
relational-DB migration, no web crawler. Memory arrives as **events written by an agent at runtime**
(`observe`/`claim`/`lesson`). For a "digital workforce that accumulates experience" that is a defensible
starting point — experience *is* the runtime trace — but it means a customer cannot point Sapiens at a
Confluence space or a Postgres instance and have it learn the company. **cognee wins this outright.**

### 2.4 Chunking

None. Not currently needed (events are already utterance-sized), but it becomes a gap the moment we
ingest documents.

### 2.5 Entity and relationship extraction — new, and deliberately unlike cognee's

`harness-os/memory-graph/extract.ts`. **Model-free and deterministic by default**: regex/heuristic
mention detection over URLs (`:39`), paths (`:40`), identifiers (`:41`), quoted spans (`:42`), proper
nouns (`:43`) with a stopword list (`:50`), plus predicate patterns (`:59`) and a relation gap window
(`MAX_RELATION_GAP = 48`, `:69`).

Entity identity is a **pure function**:

```ts
export function memoryEntityId(kind: MemoryEntityKind, normalizedName: string): string {
  return `ent:${kind}:${normalizedName}`;          // extract.ts:87
}
```

so the same thing mentioned in two different sessions is **one node**, recomputable by anyone, with no
LLM and no entity-resolution service. Relations are `memoryRelationId(subjectId, predicate, objectId)`
(`:92`). Quadratic blow-up is capped deterministically at `DEFAULT_MAX_ENTITIES_PER_EVENT = 24`
(`memory-graph/types.ts:60`) — *"the cap is on the EXTRACTION, so it is deterministic: the first N
entities in document order survive."*

An LLM extractor can be injected via the `MemoryGraphExtractor` port, but that is
*"a caller's explicit trade of determinism for recall, never the default"* (`types.ts:29-31`).

**The trade against cognee, stated honestly:** cognee's 3-pass LLM cascade will extract richer, more
semantically typed entities from prose than our regexes will. We will miss entities cognee catches. What
we buy is: zero marginal cost per memory, reproducibility (*"what did the agent know when it did
that?"*), no API key required to remember, and no non-determinism in an audit trail.

### 2.6 Graph construction — the authority inversion

This is the architecturally significant difference, and it is documented as a deliberate design
position at `harness-os/memory-graph/types.ts:12-31`:

> A knowledge graph is normally a second SOURCE OF TRUTH... Here the graph is a rebuildable PROJECTION
> of the governed log, exactly like the vector cache.

Three invariants, all enforced in code:

1. Every entity/relation carries the **source event ids** that justify it.
2. Nothing is read out without passing a `MemoryGraphVisibility` predicate over those sources —
   `entityVisible` (`graph.ts:221-226`) requires *some* source event to be visible; relations likewise
   (`:380`); and the gate is re-checked **during traversal** in `relaxEntity` (`:479-488`), not merely
   on output.
3. *"The graph decides nothing about truth."* Tier, promotion and citation stay with the log.

**Deletion is inherited, not reimplemented.** Tombstone or redact an event and every entity/relation
whose entire support was that event disappears automatically. Contrast cognee's ~12 hand-written graph
deletion routines (§1.6) — each one an opportunity for a fact to survive its own deletion.

### 2.7 Embeddings, vector cache, and recall ranking

`harness-os/memory/vector-store.ts` — *"content-addressed, rebuildable, and deliberately OUTSIDE the
chain"* (`:2`). The cache key includes the **embedder id**
(`memoryVectorCacheKey(embedderId, text)`, `:78`) because *"a cache that ignored model identity would
silently mix embedding spaces and corrupt every cosine"* (`:74`). JSONL backend (`:161`) with fsync
default-off since it is rebuildable (`:126`). This is the mechanism that makes memory **survive a model
swap** — see §5.

Ranking composes three independent signals (`harness-os/memory-read/recall.ts:90-133`):

```
score = decay(event) + semanticWeight * cosine + graphWeight * proximity
```

with `DEFAULT_EMBEDDING_WEIGHT = 6` and `DEFAULT_GRAPH_WEIGHT = 4`
(`memory-graph/types.ts:44`), the graph deliberately weaker so *"semantic similarity stays the primary
relevance signal and association is the corrective"*. Graph-only, semantic-only, both, or neither are
all legal configurations (`recall.ts:61`).

Decay is a real, documented law (`harness-os/memory-read/decay.ts:6`):

```
score = tierWeight(evidenceClass) * 0.5^(ageMs / halfLifeMs(tier)) * (1 + boostWeight * log2(1 + validatedUses))
```

- durable half-life **90 days**, unverified **7 days** (`:46`, `:48`) — poisoning hygiene
- `DEFAULT_ACCESS_BOOST_WEIGHT = 0.25` (`:59`), and critically the boost counts **validated uses**, not
  retrievals: *"bare retrieval must not reinforce, or recall becomes a popularity contest"* (`:22`)

**This is strictly better than cognee's memify weighting** (§1.9), which increments monotonically on
use and never decays — precisely the popularity contest this comment names.

### 2.8 Conflict and staleness — where we are furthest ahead

`harness-os/memory-guards/contradiction.ts`. `detectContradictions` (`:119`) flags conflicts by
content-key subject match and fingerprint overlap (`FINGERPRINT_JACCARD_THRESHOLD = 0.5`, `:38`;
`MIN_SHARED_TOKENS = 2`, `:36`). The governing rule (`:4-8`):

> a detected conflict must never resolve silently (no last-write-wins, no averaged mush). The caller
> annotates the append, **blocks promotion**, and routes both sides into a contradiction cluster;
> nothing is dropped here.

The module is also honest about its own limits (`:23-25`): it will miss semantic contradictions with low
lexical overlap, and it does not yet distinguish temporal succession ("the limit *changed* to 500") from
same-time contradiction. That is a real, named gap — and it is exactly where Zep's bi-temporal
invalidation is better than ours (§3.2).

Consolidation: `harness-os/memory-mgmt/consolidation.ts:112` `runConsolidationCycle` — clusters by
byte-identical fingerprint by default, optionally semantic via cosine
(`DEFAULT_CONSOLIDATION_SIMILARITY`, high by design, `:67-68`), emits a `consolidate` event citing the
**full group** while *"originals persist untouched — no destructive merge, so a bad merge can be
unwound"* (`:23`). Contested (contradicting) events are excluded from consolidation (`:165`).
Consolidated output lands at tier `unverified`; durability still needs a sanctioned promotion (`:13`).

### 2.9 Retention, deletion, export

- `memory-mgmt/retention.ts:50` `applyRetentionPolicy` — per-scope-kind disposition via the log's own
  governed `delete`, each with a receipt. Durable events past retention land in `exempt` **visibly**
  rather than being silently deleted (`:14-16`).
- `memory-mgmt/export.ts:59` `exportScope` / `:120` `importBundle` — versioned, integrity-hashed,
  per-scope bundles; import validates mode, shape, format version, bundle hash **and the embedded
  source-chain health before any write** (`:115-120`).

**cognee has no equivalent to either.** No retention policy engine, no verifiable portable bundle.

### 2.10 Multi-tenant isolation and ACLs

`harness-os/memory-service/acl.ts` — filesystem-style per-node grants over a scope tree, evaluated
**fail-closed**: *"no reachable node or no matching grant DENIES — nothing is visible unless a grant put
it in reach"* (`:4-7`). `evaluate()` (`:46`), `grant()` (`:38`), `revoke()` (`:40`). The header records
a real fixed bug: an unrelated later grant used to silently revoke an operator's inherited grant across
a subtree — *"a privilege change nobody asked for and nothing recorded"* (`:9-13`).

Scopes: `global | org | workspace | agent | user | session` (`types.ts:439`).

The commit that added the graph also closed a **side-channel in ranking** — worth quoting because it is
the sharpest illustration of the difference between us and cognee:

> `relationalRanking` intersected the graph's OUTPUT with the caller's admitted candidates but let the
> WALK pass through anything the index held... a memory joining two others from a scope the caller
> cannot read still re-ranked that caller's results, and **ranking is a read** — an observer infers a
> foreign relation by watching which of their own memories get promoted.

The fix gates the traversal itself (`recall.ts:145-155`, enforced at `graph.ts:479-488`). cognee does
not have this class of bug because it does not have this class of capability — its walk cannot cross a
tenant boundary because it cannot cross a *dataset* boundary at all.

### 2.11 Where memory meets the running model (managed path) — verified

1. Store: `daemon.ts:1039` `createWorkspaceRuntimeMemoryStore({ eventLog: runtime.memory, ... })`,
   passed to the executor at `:1134`.
2. Gate: `daemon.ts:1225` `createManagedMemoryGate({ eventLog, service, adminActor, embedder })`.
   Embedder degrades to decay-only recall on malformed creds rather than failing boot (`:1222`).
3. Graph default: `memory-service/gate.ts:195-199` — absent or `true` ⇒ association **on**;
   only explicit `false` disables it.
4. Injection into the prompt: `managed/agent-loop/executor.ts:1382`
   `recallManagedTaskLessons(taskCtx, input.goal)` → `:1394`
   `{ ...baseAgentSpec, instructions: \`${baseAgentSpec.instructions}\n\n${recalledLessons}\` }`.
   Recalled items are rendered **with citations** and framed as *"fallible prior evidence. The current
   task and tool results remain authoritative."* (`:868-881`).
5. Checkpoint safety: `checkpointCarriesRecall` (`:1383`) prevents double-injection on resume.

So on the managed agent-loop path memory is stored, ACL-gated, graph-associated, recalled, cited, and
injected. **PROVED by code path.** Not proved end-to-end live by me in this session (the campaign is
running; I did not stand up a managed daemon).

### 2.12 Empirical proof of associative cross-session recall

I did not take the commit's word for it. Independent script, three separate store instances over one
file (`scratchpad/mem-independent-proof.mjs`), question naming **neither** the joining entity nor the
answer:

```
put #1 (instance A): "Priya Raman is the tech lead on Project Vega."
put #2 (instance B): "Priya Raman can be reached at priya@acme.example."
query  (instance C): "What email should I use to contact about Project Vega?"

=== graph:false ===
  5.5000  Priya Raman is the tech lead on Project Vega.
  ANSWER-MEMORY RECALLED: false

=== graph:true ===
  9.5000  Priya Raman is the tech lead on Project Vega.
  2.0000  Priya Raman can be reached at priya@acme.example.
  ANSWER-MEMORY RECALLED: true
```

The answer memory shares **no query term** with the question. It is reached only through the entity
`ent:person:priya raman` occurring in both events. **Cross-session persistence and multi-hop
association: PROVED.**

Unit suites also green:

```
✓ src/harness-os/memory-service/gate-graph-recall.test.ts (4 tests)
✓ src/harness-os/memory-read/recall-graph.test.ts (6 tests)
Test Files  2 passed (2)   Tests  10 passed (10)
```

---

## 3. The rest of the field — one idea worth stealing, one trap

### 3.1 Mem0
- **Steal:** they converged on **single-pass ADD-only extraction — one LLM call, no UPDATE/DELETE**,
  i.e. append-only accumulation. That is *our* model, arrived at independently after they shipped the
  UPDATE/DELETE version and presumably watched it corrupt state. Strong external validation of the log.
  Also worth taking: **multi-signal fusion** (semantic + BM25 + entity-match scored in parallel). We
  have semantic + graph + decay but **no BM25/lexical leg** — a real, cheap gap to close.
- **Trap:** headline benchmark numbers (LoCoMo 92.5, LongMemEval 94.4) are self-reported on datasets
  they also tune against. Do not benchmark ourselves into their metric; BEAM/LongMemEval reward
  conversational recall, not governed accumulation.

### 3.2 Zep / Graphiti
- **Steal:** the **bi-temporal model** — every edge carries both *when the fact was true* and *when the
  system learned it*, and contradictory information triggers **automatic fact invalidation with history
  preserved** rather than deletion. This is precisely the gap our contradiction module names at
  `contradiction.ts:23-25` (temporal succession vs same-time contradiction). It composes perfectly with
  our append-only log: invalidation is just another control event. **Highest-value single import in
  this document.**
- **Trap:** episode-level LLM extraction on every ingest is their cost floor, and their community
  detection needs periodic global recomputation — an operational tax that fights incrementality.

### 3.3 Letta / MemGPT
- **Steal:** **self-editing memory blocks** — the agent rewrites its own persona/working blocks through
  tools, plus "sleep-time compute" that reorganizes memory outside the request path. We have blocks
  (`createBlock`/`updateBlock`/`attachBlock` in `memory.ts`) and a rest-cycle scheduler
  (`memory-rest-cycle-scheduler.ts`), so the primitives exist — the *agent-facing self-edit loop* is
  what we under-use.
- **Trap:** an agent with unrestricted write access to its own instructions is an unbounded
  prompt-injection amplifier and a governance nightmare. If we adopt self-editing, edits must be
  `claim`-tier events requiring promotion — never direct mutation. Our tier model already gives us the
  safe version of this; Letta's does not.

### 3.4 LangGraph / LangMem
- **Steal:** the clean split between **thread-scoped checkpointer** (state after every node) and
  **namespaced cross-thread store**, and LangMem's honest three-way typing: semantic (facts), episodic
  (experiences), **procedural (the agent's own instructions)**. Procedural memory as a first-class,
  namespaced, versioned thing is a good frame for "approved improvements" in our thesis.
- **Trap:** `MemorySaver` is an in-process dict that looks production-ready in every tutorial; teams
  ship it and lose everything on restart. Also: namespace-as-isolation is a convention, not an enforced
  boundary — no ACL, no fail-closed evaluation.

### 3.5 kimi-code (extracted at `scratchpad/kimi/`, v0.29.1)
Measured over the 16.5 MB bundle: `AGENTS.md` ×70, `compact` ×1290, `session` ×9096, `.jsonl` ×89,
`rollout` ×84, **`knowledge graph` ×0**.
- **Steal:** memory as a **plain file the user can read and edit** (`AGENTS.md`) plus session rollouts
  as JSONL. Zero infrastructure, perfectly inspectable, trivially portable, and users trust it because
  they can `cat` it.
- **Trap:** it does not scale or generalize — no retrieval beyond what fits in context, no cross-project
  learning, and compaction (1290 references) is doing the real work, which means memory quality is
  hostage to summarization quality.

### 3.6 codex
- **Steal:** same file-first convention (`AGENTS.md`), plus rollout logs that make a session replayable.
  The discipline of "the durable artifact is a file in the repo, versioned by git" is why it survives
  model changes at all.
- **Trap:** there is no memory *service* — nothing is shared across users or machines, nothing is
  governed, and nothing accumulates at the organization level. This is the ceiling Sapiens must clear.

---

## 4. The honest gap table

Scored against the best system in the field per component, not against cognee alone.
**Better / Comparable / Worse** is versus cognee specifically; "best in field" names who to beat.

| # | Component | Ours | vs cognee | Best in field | Evidence |
|---|---|---|---|---|---|
| 1 | Ingestion (connectors, DBs, web) | **absent** | **WORSE — badly** | cognee (dlt, FK edges, scraper) | `cognee/tasks/ingestion/*` vs nothing of ours |
| 2 | Chunking | absent | WORSE | cognee | `chunk_by_paragraph.py` |
| 3 | Entity extraction — recall/richness | regex, model-free | **WORSE** | cognee (3-pass LLM cascade) | `extract.ts:39-43` vs `extract_graph_from_data_v2.py` |
| 4 | Entity extraction — determinism/cost | pure fn, zero marginal cost | **BETTER** | ours | `extract.ts:87` |
| 5 | Entity resolution / dedup | `ent:kind:normName`, pure | BETTER | ours | `extract.ts:87` |
| 6 | Ontology / schema | none | **WORSE** | cognee (OWL/RDF + Pydantic) | `modules/ontology/` |
| 7 | Graph construction | derived projection | **BETTER (structural)** | ours | `memory-graph/types.ts:12-31` |
| 8 | Graph storage backends | in-process index | WORSE | cognee (6 backends) | `databases/graph/` |
| 9 | Deletion correctness | inherited from log | **BETTER — decisively** | ours | `graph.ts:221-226` vs ~12 cognee delete routines |
| 10 | Embedding strategy | content-addressed, embedder-keyed | comparable (+portability) | ours on portability | `vector-store.ts:74-78` |
| 11 | Triplet/relation embedding | no | WORSE | cognee | `cognify.py:343` |
| 12 | Vector backends | JSONL/in-proc | WORSE | cognee (pgvector, lance…) | `databases/vector/` |
| 13 | Retrieval strategies | 1 composed law | **WORSE (breadth)** | cognee (22 SearchTypes) | `SearchType.py` |
| 14 | Ranking law transparency | explicit additive | BETTER | ours | `recall.ts:90-133` |
| 15 | Lexical/BM25 leg | **missing** | WORSE | Mem0 / cognee | `CHUNKS_LEXICAL`, Mem0 fusion |
| 16 | Multi-hop association | yes, ACL-gated | BETTER (cognee can't cross datasets) | Zep | §2.12 proof |
| 17 | Decay / forgetting | half-life law | **BETTER** | ours | `decay.ts:6,46,48` |
| 18 | Reinforcement | validated-uses only | **BETTER** | ours | `decay.ts:22` vs monotonic `+1.0` |
| 19 | Consolidation | non-destructive, unwindable | BETTER | ours | `consolidation.ts:23` |
| 20 | Contradiction detection | lexical, blocks promotion | **BETTER** | Zep (bi-temporal) | `contradiction.ts:4-8` |
| 21 | Temporal succession / invalidation | **missing** | comparable (both weak) | **Zep** | `contradiction.ts:23-25` |
| 22 | Truth tiers / promotion | derived, unforgeable | **BETTER — unique** | ours | `event-log.ts:254-331` |
| 23 | Provenance / audit chain | hash-chained | **BETTER — unique** | ours | `hash-chain.ts:29` |
| 24 | Retention policy | receipted, exempt-visible | **BETTER — unique** | ours | `retention.ts:14-16` |
| 25 | Export / portability | integrity-hashed bundles | **BETTER — unique** | ours | `export.ts:59,120` |
| 26 | ACL granularity | per-node, fail-closed | **BETTER — decisively** | ours | `acl.ts:4-7` vs cognee dead code |
| 27 | Tenant isolation model | logical + gated traversal | BETTER (more expressive) | ours | `graph.ts:479-488` |
| 28 | Isolation blast radius | shared index | *cognee better here* | cognee (physical partition) | `search.py:236-320` |
| 29 | Evaluation framework | none for memory | **WORSE — badly** | cognee | `eval_framework/` |
| 30 | Cost/token instrumentation | none | **WORSE** | cognee | `token_usage_analysis/cost_model.py` |

**Summary:** we lose on **input** (1,2,3,6,8,11,12), on **retrieval breadth** (13,15), and on
**measurement** (29,30). We win on **governance and truth-management** (9,17,18,19,20,22,23,24,25,26)
and on the **structural** question of what a graph *is* (7).

That is not an accident — it is the shape of a team that built a system of record while everyone else
built a retrieval library. It is also a warning: items 29–30 mean **we cannot currently prove our own
quality**, and item 1 means a customer's existing knowledge cannot get in.

---

## 5. What 10x actually means here

We will not win on embedding tricks, and we should stop trying to. Cosine similarity is a commodity;
cognee, Mem0 and Zep all buy it from the same vendors we do.

The thesis — *models are rented and reset; experience, evidence, judgment and approved improvements are
owned and survive model turnover* — has an exact technical translation. **Everyone else's memory is a
cache of what a model said. Ours is a record of what the company decided.** A cache is worth nothing
when the model changes. A record compounds.

Four capabilities follow, each of which a competitor can only copy by giving up something they are
structurally committed to.

### 5.1 Provenance-complete recall — "why did it believe that?"

Every recalled item already carries a citation (`executor.ts:868-881`) and every graph entity carries
the source events that justify it. Nothing else in the field can answer *"show me the exact chain from
this sentence in the agent's answer back to the meeting where a human approved it, and prove the chain
was not edited."* We have the hash chain (`hash-chain.ts:29`) and the tier derivation
(`event-log.ts:254`) to make that a **proof**, not a log line.

**Why they can't copy it:** cognee's graph is authoritative and mutable — there is no chain to verify.
Adding one means rebuilding on an append-only spine, which breaks every one of their ~12 deletion
routines.

**Ship:** a `memory.explain(itemId)` syscall returning the full derivation with chain verification, and
surface it in the console as a one-click "prove it" on any recalled claim.

### 5.2 Promotion as the product — governed institutional truth

`unverified → durable` requires a `PromotionDecision` present and effective in a governing ledger
(`event-log.ts:313-331`). This is the mechanism that turns *"an agent said something"* into *"the
company knows something."* It is already unforgeable. What is missing is that **it is invisible to the
customer.**

**Why they can't copy it:** Mem0/Zep/Letta sell autonomy — "your agent learns by itself." A human
approval gate reads as a downgrade in their positioning. For a *managed digital workforce* it is the
entire value proposition: you would not let a new hire rewrite the company handbook unreviewed either.

**Ship:** a review queue — every `claim` an agent wants to make durable, with its evidence and its
contradictions, approved or rejected by a named human, receipted. This is the single most demo-able
asset we have and it does not exist in the UI. *(Hand to the console team — I have not touched
`apps/console` per the constraint.)*

### 5.3 Provider-portable memory — the anti-lock-in asset

`memoryVectorCacheKey(embedderId, text)` (`vector-store.ts:78`) keys the cache by **embedder identity**
precisely so two embedding spaces never mix, and the vector cache is *"content-addressed, rebuildable,
and deliberately OUTSIDE the chain"* (`:2`). Combined with `exportScope`/`importBundle`
(`export.ts:59,120`) — integrity-hashed, chain-verified before write — this means:

**A customer can switch from Gemini to Anthropic to a local model, re-embed from the log, and lose
nothing. The memory is theirs, in a verifiable bundle, and it leaves with them.**

**Why they can't copy it:** this is the exact capability every hosted memory vendor's business model
depends on *not* having. Mem0 and Zep monetize retained state. Shipping verifiable full export with
re-embedding is them handing customers the exit. We should say this out loud in sales.

**Ship:** `omega memory export --scope <s> --verify` producing a signed bundle, plus a documented
re-embed path, and a public "memory portability guarantee."

### 5.4 Contradiction as a first-class, human-facing event

We already refuse to resolve conflicts silently (`contradiction.ts:4-8`) — no last-write-wins, no
averaged mush, promotion blocked, both sides clustered. Every competitor either overwrites (old Mem0),
accumulates silently (cognee — §1.10), or invalidates automatically (Zep). **Only we stop and ask.**

**Why they can't copy it:** it requires a truth tier and a promotion gate to have somewhere to *put* the
unresolved state. Without tiers, a contradiction has no representation other than "two rows."

**Ship (and this is the highest-value engineering item in this document):** import Zep's **bi-temporal
model** — validity interval plus transaction time on every relation — to close the gap our own module
names at `contradiction.ts:23-25`. Then "the rate limit changed to 500" resolves as *succession*
(old fact invalidated, history preserved) while "the limit is 100" vs "the limit is 500" *at the same
time* stays a contradiction for a human. That combination — automatic where time settles it, human
where it doesn't — exists nowhere in the field.

### 5.5 The three things we must fix to be allowed to claim any of this

1. **A memory evaluation harness.** We cannot claim 10x with zero measurements. Build the LongMemEval /
   BEAM-style loop *and* cognee's token/cost accounting (`eval_framework/token_usage_analysis/`).
   Without this, §5.1–5.4 are architecture, not results.
2. **An ingestion lane.** At minimum: files, a URL, and one database. Without it the accumulation thesis
   only covers what an agent happened to observe, and a new customer starts empty.
3. **A lexical/BM25 leg in recall** (item 15). Cheapest real quality win available; Mem0 and cognee both
   have it and it costs us one module.

---

## 6. Reproduction

```bash
# unit suites (both green, 10 tests)
pnpm --filter @omega/core exec vitest run \
  src/harness-os/memory-read/recall-graph.test.ts \
  src/harness-os/memory-service/gate-graph-recall.test.ts --no-file-parallelism

# independent cross-session association proof (§2.12)
node <scratchpad>/mem-independent-proof.mjs

# cognee source studied at:
#   <scratchpad>/cognee  (clone @ 325acf3, pyproject version 1.4.0, 1910 .py files)
```

Constraints honoured: no edits under `hosted-product-repo`; no test weakened, skipped or deleted; no
security, tenancy, capability default-deny or audit-chain behaviour softened; nothing pushed; the live
campaign and the owner's containers untouched; the `FileMemoryStore` defect is **reported, not patched**,
because it sits on the core write path while a campaign is running.
