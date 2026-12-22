# The Omega memory layer

This directory documents the memory layer completely enough to learn it from
scratch, extend it, operate it, or argue with it. It is written for someone who
has never seen this repository.

Every claim is either **traceable to `file:line`** or is a command with its real
output reproduced in the page. Where something is not built, the page says so
instead of leaving it out. Where a competitor's behaviour is described, the
source of that knowledge is named — code we read, or material they published.

## Start here

**[Quickstart](00-quickstart.md)** — install, store a memory, recall it, and
switch backends in under five minutes.

## Reading order

| # | Page | What it answers |
| --- | --- | --- |
| 0 | [Quickstart](00-quickstart.md) | Install → store → recall → switch backends in 5 minutes. |
| 1 | [The model](01-model.md) | What a memory *is* here: the record, the event, provenance, scope, the graph, bi-temporal validity, decay, contradiction — and why each is shaped the way it is. |
| 2 | [The mechanisms](02-mechanisms.md) | Write path, recall path, the ranking law and how the legs combine, extraction, ingestion, promotion. With the arithmetic. |
| 3 | [Using it](03-using-it.md) | The API and CLI surface, with runnable examples and the output they produced, including multi-hop and cross-session recall. |
| 4 | [Governance](04-governance.md) | Tenancy, ACLs, provenance, and exactly what an operator can prove about who saw what. |
| 5 | [Evaluation](05-evaluation.md) | The harness, the benchmarks, how to run it, and our own results **including where we lose**. |
| 6 | [Comparison](../public-docs/help/background/memory-comparison.md) | Mem0, cognee, Zep and Letta: where Omega is ahead and where it is behind, with the sample size and p-value behind each number. |
| 7 | [Boundaries](07-boundaries.md) | What this layer does *not* do, plus the four defects found and fixed on 2026-07-27, including a cross-tenant leak. |
| 8 | [Ingestion connectors](08-ingestion-connectors.md) | How CSV, HTML and PDF become governed memory — the seam, the numbers, and the two axes where it moves **nothing**. §6 adds the **live sources**: a real SQLite connector and a real crawler, the write leak they exposed, and the list of what is still missing. |
| 9 | [The extraction cascade](09-extraction-cascade.md) | How a paragraph becomes nodes and edges: three passes, each with a deterministic mechanism that always runs and an optional model that can only add. Includes the extraction gold set, and the lane whose precision fixes moved retrieval by **zero**. |
| 10 | [Graph selection](10-graph-selection.md) | The measurement that said our own associative leg **cost** 5.5 points of recall, the two defects behind it, and the selection rule that makes one configuration beat both the graph-on and the graph-off arm. §10.6 records the two open items being closed — and **both stated hypotheses turning out to be false.** |
| 11 | [Extending it](11-extending.md) | How to build on this layer: every real extension seam with its exact interface, what it guarantees, what it costs you if you get it wrong, and a working example that was run. Plus the seams that **do not exist** — a fifth retrieval leg and a custom strategy both mean editing core — and nine defects found while writing it. |
| 12 | [Operations](12-operations.md) | Running it in production: what is on disk, what a crash and a concurrent writer actually do to it (measured with `SIGKILL`), backup and restore, the hash chain's limits, sizing, and the failure modes with their runbooks. Includes a Tier-1 durability defect reproduced end to end through the shipped `remember` tool. |
| 13 | [API reference](13-api-reference.md) | The complete surface, derived from the built `.d.ts` rather than from grep: every default a caller silently inherits stated as a value, every module's symbols, and 18 gotchas where a name, a default or a doc comment will mislead someone who trusts it. |
| 14 | [Doc integrity](14-doc-integrity.md) | What keeps the hundreds of `file:line` citations on these pages true as the code moves: the checker, what it can and cannot know, and what its first run found. Run it with `node docs/memory/scripts/check-citations.mjs`. |
| 15 | [Human memory](15-human-memory.md) | The cognitive science behind the design: ACT-R, Ebbinghaus, spreading activation, and how each maps to a module. |
| 16 | [Store backends](16-backends.md) | All **30 backends** — vector databases, graph stores, search engines, relational databases, embedded stores, and managed SaaS — with Docker commands, TypeScript config, options tables, evidence classes, the feature matrix, the zero-dependency wire protocol design, and head-to-head coverage vs Mem0's 25. |
| 17 | [Migration](17-migration.md) | Coming from Mem0, Cognee, LangChain, or LlamaIndex — concept mapping, code comparison, backend mapping, data export/import. |
| 18 | [Architecture](18-architecture.md) | Module inventory, design decisions (ranking above the store, JSON-string records, zero SDKs, deterministic extraction), data flow, extension points. |
| 19 | [Cookbook](19-cookbook.md) | 20 recipes: conversational memory, multi-tenant SaaS, RAG augmentation, agent learning, document Q&A, contradiction detection, backend migration, ranking transparency, verifiable erasure, write-path guards, ACL-gated memory, portable export, retention, consolidation, multi-agent collaboration, semantic search, explain/audit, custom backend, data migration. |
| 20 | [Integrations](20-integrations.md) | Using Omega memory with Vercel AI SDK, LangChain.js, LlamaIndex.TS, Anthropic Claude and REST API (Go, Rust). |
| 21 | [Security & compliance](21-security.md) | Threat model, write-path guards (secret scan, poison defence), verifiable erasure, hash-chained audit trails, GDPR/CCPA/SOC 2/HIPAA mapping, competitor comparison on security, honest limits. |
| 22 | [FAQ](22-faq.md) | Common questions answered honestly: install, backends, retrieval, multi-tenancy, security, comparison vs Mem0/cognee, operations, honest weaknesses. |

Also available: [llms.txt](llms.txt) (concise LLM reference) and [llms-full.txt](llms-full.txt) (extended LLM reference).

**11–16 are written for someone who has already read 1–4.** They are reference
and operations pages rather than an argument, and none of them carries a
benchmark number — where one is relevant they link to the page that owns it.

### Where the current numbers are

Pages 1–10 are written in the order the layer was built, so some of them quote an
early baseline as their starting point. The current numbers are in three places:

- [What the shipped layer scores](05-evaluation.md#511-what-the-shipped-layer-scores-settled):
  Omega's own results, with the commit each one was measured at.
- [Memory compared with Mem0, cognee and others](../public-docs/help/background/memory-comparison.md):
  the head-to-head on LoCoMo (n=1,527), axis by axis. At equal inputs Omega retrieves better
  than cognee at every cutoff and better than Mem0 at three of five; Mem0 and cognee score higher on the LLM-judged answer score (0.7889 and
  0.7725 against Omega's 0.7243), and the whole gap is questions Omega declines to answer.
- VERDICT.md: the standing on every axis with its
  sample size and p-value, each earlier reading, and what replaced it.

## The one-paragraph version

Omega stores memory in two systems that share a metadata contract and a few common modules (`types.ts`, `internal/`), while neither imports the other's implementation: a
**hash-chained append-only event log** (`packages/memory/src/event-log/`),
which is the governed system of record, and a **record store**
(`packages/memory/src/stores/memory.ts`), which is the fast operational surface an agent
reads and writes on the hot path. A memory is a governed object, not a cache
entry: it carries scope and tenant identity that fail closed on recall, a
provenance header, an optional bi-temporal envelope separating *when a fact was
true* from *when we learned it*, and — in the event log — a truth tier that can
only be raised by a promotion decision that is re-checked at read time. Recall is
an additive law over four independent legs (keyword/entity, embedding, graph
association, BM25), each of which can be turned on or off, each of which reports
the number it contributed. **The keyword/entity base law is always on and the
embedding leg follows the process embedder; graph association and BM25 are
opt-in, and [Mechanisms §2.3](02-mechanisms.md) records the measurements that
decided those defaults** —
along with the defect in adding legs on incommensurable scales that the decisions
came out of.

## The design position

Three positions explain most of the specific decisions in this layer. Each is
argued in full on the page named.

1. **The graph, the vector cache and the BM25 index are derived projections, not
   sources of truth.** They are rebuilt from the governed record; the governed
   record is never rebuilt from them. Consequence: deletion is inherited rather
   than reimplemented — tombstone the source and every entity, relation, vector
   and posting whose entire support was that source disappears with it
   (`packages/memory/src/graph/index.ts:12-16`, `packages/memory/src/stores/memory.ts`). See [The model](01-model.md).

   <details><summary>Source</summary>

   `packages/memory/src/stores/memory.ts:3561-3580`. That `delete` removes the record from the vector and BM25 indexes and the recall pool; the graph is not touched by it, because graph reads gate each source memory by visibility (`packages/memory/src/graph/index.ts:12-16`). The cited `delete` is the hard-delete path, not the tombstone path.

   </details>

2. **Governance is stated once and projected, never re-implemented per feature.**
   `memoryAdmissionVerdict` ([Source](#source-governance-law)) is *the* admission law;
   `matchesMemoryQuery` ([Source](#source-governance-law)) is a boolean projection of it, and the explain
   surface reads the same function ([Source](#source-governance-law)). A separately written "why was this withheld"
   path always drifts from the filter recall actually applies. See
   [Governance](04-governance.md).

3. **A number without a grader, a denominator and a control arm is not a
   result.** The evaluation harness cannot emit a blended score — the report type
   has no total field — and it throws rather than publish an LLM-judged number
   missing its model, temperature and run count. See [Evaluation](05-evaluation.md).

<a id="source-governance-law"></a>
<details><summary>Source</summary>

- Design position 2 — admission law, `memoryAdmissionVerdict`: `packages/memory/src/stores/memory.ts:12901-12952`.
- Design position 2 — boolean projection, `matchesMemoryQuery`: `packages/memory/src/stores/memory.ts:12990-12992`.
- Design position 2 — explain surface reading the same function: `packages/memory/src/memory-explain.ts:217-220`.

</details>

## Where the code lives

| Concern | Path |
| --- | --- |
| Record store, ranking law, admission law | `packages/memory/src/stores/memory.ts` |
| Governed event log, hash chain, truth tiers | `packages/memory/src/event-log/` |
| Bounded read path, decay, context packing | `packages/memory/src/read/` |
| Semantic graph projection | `packages/memory/src/graph/` |
| Bi-temporal envelope, supersession, decay, decisions | `packages/memory/src/temporal/` |
| Ontology (typed schema as data) | `packages/memory/src/ontology/` |
| Staged extraction cascade | `packages/memory/src/extract/` |
| Document ingestion and chunking | `packages/memory/src/ingest/` |
| BM25 index and fusion | `packages/memory/src/lexical/`, `packages/memory/src/rank/` |
| ACLs, scope tree, managed gate | `packages/memory/src/service/` |
| Contradiction, poison and secret guards | `packages/memory/src/guards/` |
| Consolidation, retention, export | `packages/memory/src/mgmt/` |
| Evaluation harness | `packages/memory/src/eval/`, `packages/bench/src/memory-eval-*.ts` |
| Explain, portability, promotion queue, review | `packages/memory/src/memory-{explain,portability,promotion-queue,contradiction-review}.ts` |
| Managed task tenancy law | `packages/core/src/harness-os/managed/task-tenancy.ts` |
| CLI | `packages/cli/src/memory-command.ts` |

## Related documents already in this repository

- [`docs/public-docs/memory/in-agents.md`](../public-docs/memory/in-agents.md) — the published
  user-facing page for the event log, truth tiers and the `omega memory` CLI.
- `BASELINE-2026-07-28.md`
  — the full measured baseline, every table.
- `README.md` —
  harness internals and provenance verification checks.
- [`docs/programs/memory-representation/README.md`](../programs/memory-representation/README.md)
  — ontology, cascade, ingestion and BM25 design notes.
- [`docs/programs/memory-vs-cognee-deep.md`](../programs/memory-vs-cognee-deep.md)
  — the 2026-07-27 field study this comparison is drawn from. Several rows in its
  gap table are now stale; [Comparison](../public-docs/help/background/memory-comparison.md) states which and why.

**The three-way settle of 2026-08-02** — read in this order:

- `FIELD-2026-08-02.md` — **the field survey.**
  Which benchmarks exist, who reports what on which, at what n, with each published number's exact
  configuration. Establishes that **cognee does not compete on LoCoMo or LongMemEval at all** (its
  published set is HotPotQA / 2WikiMultiHop / MuSiQue), and that the field's own equal-inputs
  disaster is public: Zep on LoCoMo reads **58.44** run by Mem0 and **75.14** run by Zep.
- `MEM0-STANDUP-2026-08-02.md` — how Mem0 OSS
  2.0.15 was stood up, what its source actually does, and the defects found by running it.
- `THREEWAY-2026-08-02.md` — omega vs cognee vs
  Mem0 on retrieval and on the field's answer metric, at the full denominator.
- `JSCORE-ARM-2026-08-02.md` — the field's metric
  at the field's n on our side, with the judge validated before it scored anything.
- `BEAT-RETRIEVAL-2026-08-02.md` — why Mem0
  wins retrieval, and the falsification of the leg-scale hypothesis.
- `FIELD-SETTLE-2026-08-02.md` — **the
  standing**: every axis, every competitor, BETTER / COMPARABLE / WORSE / UNSCORED, and what would
  still fail on an outside re-run.
- [`docs/memory/scripts/check-citations.mjs`](scripts/check-citations.mjs) — the
  citation gate for this directory. It resolves every `file:line` on every page,
  reads that line, and fails when the symbol the prose names is no longer on it.
  Covered by `packages/core/src/docs-memory-citations.test.ts`, so it runs in CI.
  [Doc integrity](14-doc-integrity.md) explains what it cannot know.
