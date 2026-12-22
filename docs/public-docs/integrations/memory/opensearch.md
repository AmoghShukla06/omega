# OpenSearch
<!-- page: type=integration status=ready evidence=daemon vendor=opensearch package=@omega/memory import=@omega/memory live=live-pass live-checked=2026-10-07 -->

Keep agent memory in OpenSearch with `OpenSearchMemoryStore`. It stores records and vectors exactly as the [Elasticsearch store](elasticsearch.md) does, checks that the server really is OpenSearch, and authenticates with HTTP Basic.

## When to use

- **You already run OpenSearch, or a managed OpenSearch service.** The store adds two indices next to your data and needs no client package. Start with the [minimal example](#minimal-example).
- **Several agent processes share one memory.** Every process that opens the store on the same cluster reads and writes the same records ([Use it in an agent](#use-it-in-an-agent)).
- **Several tenants or apps share one cluster.** Give each its own `indexPrefix` ([example](#indexprefix)).
- **A cluster behind HTTP Basic.** Pass a username and password ([connection example](#opensearch), tested with the security plugin on), or add your own signing through `fetch`.

## When not to use

- **One process on one machine, or a test.** A cluster adds nothing there. Use [SQLite vector](sqlite-vector.md) or `InMemoryMemoryStore` ([Memory stores](../../memory/stores.md)).
- **A large corpus where scoring every vector is too slow.** This store has no ANN mode. Use [Elasticsearch](elasticsearch.md#retrievalmode-vectordimensions-and-annlimit) or [Qdrant](qdrant.md#retrievalmode-annlimit-and-vectordimensions) with `retrievalMode: "ann"`.
- **Your cluster is Elasticsearch.** `open` refuses it. Use [Elasticsearch](elasticsearch.md).
- **You need blocks, links, the operation log or snapshots.** This store keeps records and vectors only. Use `FileMemoryStore` or `SqliteMemoryStore` ([Memory stores](../../memory/stores.md)).
- **AWS IAM (SigV4) is your only way in.** The built-in client sends HTTP Basic only ([Limits](#limits)). Supply your own signing `fetch`, or use [pgvector](pgvector.md) on a database you can reach.

## At a glance

<!-- table: matrix -->
| Capability | Supported | Notes |
| --- | --- | --- |
| Records stored verbatim | yes | One document per record; the record is its exact JSON text |
| Embedding leg served from OpenSearch | yes | `indexVectors()` stores one vector document per record and embedder |
| BM25 and graph legs | yes | Computed in your process from the loaded records |
| Scores identical to `InMemoryMemoryStore` | yes | Conformance suite passed against a real server, by hand |
| Refuses a server that is not OpenSearch | yes | `open` reads `GET /` before creating anything |
| ANN retrieval mode | no | Exact retrieval only |
| HTTP Basic authentication | yes | No API keys: OpenSearch's security plugin does not accept them |

- **Import:** `import { OpenSearchMemoryStore } from "@omega/memory"`. The same class is exported by `@omega/memory/backends` and `@omega/core`.
- **Server:** OpenSearch. `open` accepts any server whose root reports the `opensearch` distribution; the real-server runs used 2.19.0 and 3.9.0. The store reads no environment variables.
- The repository provides a real-server OpenSearch conformance suite and a separate live HTTP Basic connection test. Run them against the server version and security settings you plan to use; checked-in assertions are not a receipt of a successful run.
- **Reference:** [Memory stores](../../memory/stores.md) documents the `MemoryStore` methods every backend shares.

<details><summary>Source</summary>

The suite, and why it runs with the security plugin off, are `packages/memory/src/backends/memory-opensearch.docker.test.ts:16-34`. The live tests are in `examples/docs/integrations/memory/m06/opensearch.test.ts` and, for HTTP Basic, `examples/docs/integrations/memory/m06/options/open-search-store-options/connection.test.ts`.

</details>

## Set up

<!-- steps -->
### Start a server

For a local-only single-node test, the following command requests a disabled security plugin; confirm the selected OpenSearch image's effective settings and do not expose this configuration to untrusted clients.

<!-- verified-by: examples/docs/integrations/memory/m06/opensearch.test.ts -->
```text title="Not run by CI"
docker run -d --name omega-opensearch -p 9200:9200 \
  -e discovery.type=single-node -e DISABLE_SECURITY_PLUGIN=true \
  opensearchproject/opensearch:2.19.0
```

### Open the store

There is nothing to install. `open` reads the server's root first and throws unless `version.distribution` is `opensearch`, then creates the two indices when they are missing. Point an Elasticsearch cluster at `ElasticMemoryStore` instead.
<!-- /steps -->

## Minimal example

<!-- include: examples/docs/integrations/memory/m06/opensearch.ts#L2-L20 -->
```ts
import { OpenSearchMemoryStore, type OpenSearchStoreOptions } from "@omega/memory";

const LOCAL: OpenSearchStoreOptions = { opensearch: { url: "http://127.0.0.1:9200" } };

export async function main(options: OpenSearchStoreOptions = LOCAL) {
  const store = await OpenSearchMemoryStore.open(options); // (1)
  console.log(`OpenSearch ${store.serverVersion}`); // (2)
  const note = { scope: "agent" as const, agentId: "triage", tags: [], importance: 0.5 };
  await store.put({ ...note, content: "Tickets tagged billing go to the finance queue." });
  await store.put({ ...note, content: "Close duplicate tickets with a link to the original." });

  const query = { text: "Where do billing tickets go?", scopes: ["agent" as const] };
  const hits = await store.search({ ...query, agentId: "triage" }); // (3)
  for (const hit of hits) console.log(`${hit.score.toFixed(2)} ${hit.record.content}`);
  await store.close();
  return hits;
}

if (process.argv[1] === import.meta.filename) await main();
```

<!-- annotations -->
1. Checks the distribution, creates `omega_memory_records` and `omega_memory_vectors` when they are missing, and learns the positions of existing records.
2. The version the server reported at `open`, kept in `serverVersion`.
3. The store reads every record and ranks them in your process: the routing rule comes first.

Run it against your server with `node --import tsx examples/docs/integrations/memory/m06/opensearch.ts` from the repository root. It prints one line per hit, the score and then the record:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/integrations/memory/m06/opensearch-output.ts -->
```text
OpenSearch 2.19.0
7.50 Tickets tagged billing go to the finance queue.
3.50 Close duplicate tickets with a link to the original.
```

The first line is the version the server reported at `open`; on another server it names that server's version. Both records come back. The billing rule scores 7.50: 2 for each of the three query words it holds, plus its importance (0.5) and recency (1). The duplicates rule shares only `tickets`, so it scores 3.50. The test checks that `InMemoryMemoryStore` gives the same scores.

> [!NOTE]
> In CI the example runs against a loopback stand-in through the store's real client. The live test runs it on a real `opensearchproject/opensearch:2.19.0` server and checks these lines.

A second run adds the records again, so each record line prints twice.

### Run the tests

Both live tests need a running server; without one they are skipped and say why. The block first removes the server from [Set up](#set-up), because the tests refuse one that holds the example's records.

<!-- verified-by: packages/memory/src/backends/memory-opensearch.docker.test.ts -->
```text title="Not run by CI"
docker rm -f omega-opensearch
docker run -d --name omega-opensearch -p 9200:9200 -m 1g \
  -e discovery.type=single-node -e DISABLE_SECURITY_PLUGIN=true \
  -e OPENSEARCH_JAVA_OPTS="-Xms512m -Xmx512m" opensearchproject/opensearch:2.19.0
OMEGA_TEST_OPENSEARCH_URL=http://127.0.0.1:9200 node scripts/docs/run-snippets.mjs --only integrations/memory/m06/opensearch
OMEGA_TEST_OPENSEARCH_URL=http://127.0.0.1:9200 pnpm --filter ./packages/memory exec vitest run src/backends/memory-opensearch.docker.test.ts
docker rm -f omega-opensearch
```

The first test command runs the page example and checks its output; it refuses a server that already holds the store's default `omega_memory` indices, and deletes what it creates. The second runs the conformance kit: scores must match `InMemoryMemoryStore` exactly, and no record may reach another scope. The conformance suite is designed to compare search results with `InMemoryMemoryStore` and check for cross-tenant results; run it against your selected server to obtain a pass or failure receipt.

## How the data is stored

Exactly as on the [Elasticsearch store](elasticsearch.md#how-the-data-is-stored): two indices under one prefix, created with one shard and no replicas, records and vectors as exact JSON text, writes with `refresh=true`, and reads paged 200 at a time. Every call is delegated to the Elasticsearch store's exact path, which uses only REST calls both servers serve.

<details><summary>Source</summary>

`open`, the distribution check and the delegation are `packages/memory/src/backends/memory-opensearch.ts:85-99` and `packages/memory/src/backends/memory-opensearch.ts:132-142`.

</details>

## Use it in an agent

Pass the store as `memory` to each run that should share it; the agent code is the same on every backend. The runtime recalls from the store before the model call, and writes back the turns the memory policy asks for:

<!-- include: examples/docs/integrations/memory/m06/in-an-agent.ts#L3-L24 -->
```ts
import { agent, runAgent, type MemoryStore } from "@omega/core";

const supportDesk = agent({
  name: "Support desk",
  instructions: "Answer in one sentence, from memory.",
  model: "openai:gpt-4o-mini",
  memory: { enabled: true, scopes: ["workspace", "session"], writeUserMessages: true } // (1)
});

export async function main(memory: MemoryStore) {
  await memory.put({
    scope: "workspace",
    workspaceId: "acme",
    content: "Refunds above 500 EUR need a manager's approval.",
    tags: ["support"],
    importance: 0.8
  }); // (2)
  const run = { workspaceId: "acme", sessionId: "chat-7" }; // (3)
  const question = "Which refunds need a manager's approval?";
  const result = await runAgent(supportDesk, question, { memory, run }); // (4)
  return { result, session: await memory.list("session") }; // (5)
}
```

<!-- annotations -->
1. Recall reads these scopes; `writeUserMessages` stores each user turn.
2. Written straight to the store.
3. Recall admits `acme` records, and the turn is written to session `chat-7`.
4. The rule reaches the system prompt under `Memory context`.
5. The question, stored as a `session` record in OpenSearch.

[`MemoryQuery`](../../memory/stores.md#memoryquery) fields such as `tags`, `kinds` and `limit` apply in your process to the records `search` loads ([How a search runs](../../memory/retrieval.md#how-a-search-runs)). [Memory in agents](../../memory/in-agents.md) covers memory policies and run identity.

<details><summary>Source</summary>

Recall searches the store with the run's tenant ids (`packages/core/src/contexts.ts:243-255`), and the rendered context joins the system prompt (`packages/core/src/runtime.ts:11093`, `packages/memory/src/stores/memory.ts:6308-6315`). With memory and `writeUserMessages` enabled, the runtime submits the user turn's semantic goal as a record at the automatic write scope (`writeScope`, else the first of `session`, `user` or `agent` in `memory.scopes` the run can bind, else `session`); screening or persistence can skip the write (`packages/core/src/runtime.ts:10063-10126`, `packages/core/src/runtime.ts:12290-12302`). This store delegates to the Elasticsearch backend, which loads records and performs admission and ranking in your process (`packages/memory/src/backends/memory-opensearch.ts:173-192`, `packages/memory/src/backends/memory-elastic.ts:427-445`). A nonempty `tags` filter requires a record to carry at least one of the given tags (`packages/memory/src/types.ts:1097-1101`).

</details>

## Manage records

`put` adds a record with a new id. `putExact` stores a whole record as given, and replaces any stored record with the same id:

<!-- include: examples/docs/integrations/memory/m06/manage-records.ts#L3-L32 -->
```ts
import type { MemoryRecord, MemoryStore } from "@omega/memory";

type BackendStore = MemoryStore & { putExact(record: MemoryRecord): Promise<MemoryRecord> };
const ACME = { scope: "workspace" as const, workspaceId: "acme", tags: ["support"] };

export async function main(store: BackendStore) {
  const rule = await store.put({
    ...ACME,
    kind: "procedural",
    content: "Refunds above 500 EUR need a manager's approval.",
    importance: 0.8
  }); // (1)
  const note = "Refunds for the March outage were approved late.";
  await store.put({ ...ACME, kind: "episodic", content: note, importance: 0.3 });

  const raised = "Refunds above 1,000 EUR need a manager's approval.";
  const updatedAt = new Date().toISOString();
  await store.putExact({ ...rule, content: raised, updatedAt }); // (2)

  const rules = await store.search({
    text: "refunds approval",
    scopes: ["workspace"],
    workspaceId: "acme",
    tags: ["support"], // (3)
    kinds: ["procedural"] // (4)
  });
  const removed = await store.delete(rule.id); // (5)
  const left = await store.list("workspace"); // (6)
  return { rules, removed, left };
}
```

<!-- annotations -->
1. The stored record, with its new `id` and timestamps.
2. Same id, new text: replaced, not added. Set `updatedAt` yourself.
3. Records carrying any of these tags.
4. Only these kinds: the `episodic` note is left out.
5. `true` if a record was removed, `false` if none had that id.
6. Without an identity: every record in the scope, an administrator's read.

<details><summary>Source</summary>

`put` gives the record its id and timestamps and hands it to `putExact` at `packages/memory/src/backends/memory-elastic.ts:380-382`, and `putExact` is `packages/memory/src/backends/memory-elastic.ts:386-394`. New ids and timestamps come from `packages/memory/src/stores/memory.ts:11128-11136`. The `kinds` and `tags` filters are `packages/memory/src/types.ts:1056-1060` and `packages/memory/src/types.ts:1097-1101`, and `list` and `delete` apply no tenant rule without an `identity`, which a `"multi-tenant"` store refuses (`packages/memory/src/stores/memory.ts:285-294`).

</details>

## Options

`OpenSearchMemoryStore.open(options)` takes these options. All are optional.

<!-- fields: OpenSearchStoreOptions -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `client` | `ElasticHttpClient` | No | — | The transport. Omit it to build a fetch client from `opensearch`. |
| `opensearch` | [`OpenSearchFetchClientOptions`](#opensearch-1) | No | — | Options for the default fetch client. Ignored when `client` is supplied. |
| `indexPrefix` | `string` | No | `"omega_memory"` | Index prefix. It is validated and lowercased by the same rule as the Elasticsearch store, which is also OpenSearch's rule for index names. |
| `sourceTimeEnvelope` | `boolean` | No | — | On InMemoryMemoryStore/FileMemoryStore.put, attach an asserted bi-temporal envelope from a parseable ISO metadata.source.timestamp with an explicit timezone, recorded at saved.createdAt. Only own data true opts in (no getter calls); default false. Any existing omegaTemporal key, including null or malformed values, is left alone. Other write paths/backends ignore this option. |
| `recallCandidateLimit` | `number` \| `null` | No | `SqliteMemoryStore` | The most records one search scores from each of its three candidate lists once the query admits more than this many: the records sharing the most (rarest) query tokens, the most recently updated and the most important, among the admitted records. A query admitting no more than this many records scores them all, so its ranking is the unbounded ranking. A positive integer; `null` turns the bound off. Omitted takes the default, 2000. At most 4 x this limit + 1 records are scored in all. The same option and default `SqliteMemoryStore` reads; read as own data only. |
| `embedder` | `MemoryEmbedder` \| `null` | No | — | Text embedder for the embedding leg. When one is in effect, search adds its weighted cosine similarity to the lexical score. |
| `embeddingWeight` | `number` | No | `120` | Weight on the cosine similarity before it is added to the other scores. Ignored when no embedder is in effect. |
| `graph` | `boolean` \| [`MemoryGraphRecallOptions`](../../memory/retrieval-options.md#memorygraphrecalloptions) | No | `false` | Turns on the graph leg: records are projected into an entity and relation graph, so recall can reach a record that answers the query only together with another record. `true` uses the built-in extractor, which calls no model; an options object can supply an extractor or tune weight and depth. |
| `lexical` | `boolean` \| [`MemoryLexicalRecallOptions`](../../memory/retrieval-options.md#memorylexicalrecalloptions) \| `null` | No | `false` | Turns on the BM25 leg, which ranks by term rarity and document length instead of flat token overlap. `true` uses the standard Okapi parameters; an options object can tune `k1`, `b` and the leg's weight. `false` and `null` turn it off. |
| `vectorSource` | `MemoryVectorSource` \| `null` | No | — | A vector backend that serves the embedding leg's candidates and vectors instead of this process. Only `InMemoryMemoryStore` and `FileMemoryStore` read this option; the backend stores accept it and ignore it. |
| `selector` | `MemorySelector` \| `null` | No | — | The answer-time selector: a model call that reads a deep candidate pool and picks the results the caller receives. Every store that takes these options reads it, the backend stores included, as does `SqliteMemoryStore` (`SqliteMemoryStoreOptions`). |
| `selectionCache` | `MemorySelectionCache` | No | — | A cache of the selector's choices, so the same question over the same candidates gets the same records and no second model call. Only `InMemoryMemoryStore` and `FileMemoryStore` read this option; the backend stores accept it and ignore it. The key is the query, the ordered candidate ids and a hash of each one's text and its `ref`, the selector's id and fingerprint, the prompt version, the limit and a hash of the whole prompt; a hit makes no selector call, and each result's `selection.selectionCache` says `"hit"`, `"miss"` or `"bypass"` (no dispatch gate, or a selector with no id or fingerprint: the cache is not read or written). `get` and `set` are own function properties of a plain object (see `createInMemorySelectionCache`); an accessor or inherited cache is ignored. The cache acts only behind a store's dispatch gate. A miss dispatches through the store's live check and `set` is fire and forget (see `withMemorySelectionCache`). |
| `deduplicateOnPut` | `boolean` | No | — | — |
| `ingestSeq` | `boolean` | No | `false` | Opt-in monotonic ingest sequence stamping on `put()` (`metadata.ingestSeq`, 1-based positive safe integer). Own data `true` only (no getter calls). Default `false` leaves stored records and snapshot fingerprints byte-identical. |
| `tenancy` | `"single-org"` \| `"multi-tenant"` | No | `"single-org"` | How `put`, `list`, `search` and `delete` treat organizations, read once when the store is created. `"single-org"` (the default) is for a store that serves one organization, as an open-source install does: a call without an `identity` is the administrator's and reaches every record; a record that names no `orgId` belongs to its owner, and an identity that names no `orgId` is accepted and owns only records that name none; a record that names an `orgId` is the identity's own only when the identity names that same `orgId`. `"multi-tenant"` is for a store that several organizations share: unless it passes `allTenants: true`, a call that names no tenant (no `identity`, or one whose ids, or a query's, are all absent, `null` or `""`) throws `MemoryIdentityRequiredError`, and one naming an owner, workspace, agent or session but no `orgId` throws `MemoryScopeError`, both before the store is read; a `put` whose record is `global` or names no `orgId` throws `MemoryScopeError` before it writes, and such a record, restored or written single-org, is no identity's own: only the administrator deletes it, and an identity naming an `orgId` lists and searches one that names no `orgId` and is not `global` only when it is a `user` record of the identity's `ownerId`. In both modes one organization's identity does not delete another's. Another value throws a `TypeError`; reopening changes no record. |
| `writeGate` | `false` \| `MemoryWriteGate` \| [`MemoryWriteGateOptions`](../../memory/write-guards.md#creatememorywritegate-options) | No | — | The screen `put` runs on a record's content before storing it. By default the gate from `createMemoryWriteGate()`: a value matching a configured secret detector refuses the write with `MemoryWriteBlockedError`, personal data (email addresses, phone numbers, card numbers) is stored as `[REDACTED:<detector>]`, and the gate's findings are kept under `metadata.memoryGuard`. Pass `MemoryWriteGateOptions` or your own gate to change that, or `false` to store content as given. `putExact`, snapshot restores, imports and consolidation writes refuse a detected secret, and store records as given. |

<!-- /fields -->

`deduplicateOnPut` defaults to `false`; set `true` to merge exact normalized duplicates in the same scope, kind, and tenancy on `put()` instead of storing another copy (non-`true` values leave deduplication off).

`ingestSeq` defaults to `false`, leaving stored records and snapshot fingerprints unchanged. Set it to `true` (an own boolean property; accessors are ignored) to stamp a 1-based monotonic `metadata.ingestSeq` integer on `put()` for deterministic equal-timestamp ordering; non-`true` values leave stamping disabled.

`OpenSearchStoreOptions.sourceTimeEnvelope` defaults to `false`. Leave it unset for `OpenSearchMemoryStore`: its `put` does not derive a temporal envelope from the source timestamp. Setting it to `true` here neither adds an envelope nor itself rejects the write; other `put` validation still applies. To derive an envelope on `put`, enable this option on `InMemoryMemoryStore` or `FileMemoryStore` and supply a valid ISO date-time with an explicit zone in `metadata.source.timestamp`. Neither store replaces an existing `omegaTemporal` field.

Leave `recallCandidateLimit` unset: this store scores the records the query admits without applying that cap. The store also ignores `selectionCache`: passing a cache does not make the answer-time selector reuse its choices on repeated searches.

<details><summary>Source</summary>

`packages/memory/src/stores/memory.ts:312-318`, `packages/memory/src/backends/memory-opensearch.ts:132-149`, `packages/memory/src/backends/memory-elastic.ts:380-382`, `packages/memory/src/backends/memory-elastic.ts:427-445`.

</details>

`tenancy` decides how `put`, `list`, `search` and `delete` treat organizations, not how search ranks. Keep `"single-org"`, the default, when one organization uses the store. With `"multi-tenant"`, for a store organizations share, a call that names no tenant throws `MemoryIdentityRequiredError` before the store is read: no `identity`, or ids all absent, `null` or `""` (a `list` may pass `allTenants: true` instead). One naming an owner, workspace, agent or session but no `orgId` throws `MemoryScopeError` ([Tenancy](../../memory/scopes-and-tenancy-admin.md#tenancy-one-organization-or-several)). Another value throws a `TypeError` when the store opens.

With `"multi-tenant"`, a `put` also throws `MemoryScopeError` before the store writes, for a record that names no `orgId` and for any `global` record.

There is no `retrievalMode`: the store runs in exact mode.

#### `writeGate`

`put` screens each record's content with a memory write gate before the store writes it, by default the gate from `createMemoryWriteGate()`. A value matching a configured secret detector makes `put` throw `MemoryWriteBlockedError` (code `MEMORY_WRITE_BLOCKED`) and nothing is written; personal data (email addresses, phone numbers, card numbers) is written as `[REDACTED:<detector>]`. Pass `MemoryWriteGateOptions` or your own gate to change the policy, or `writeGate: false` to write content as given, for example records another gate already screened ([Write guards](../../memory/write-guards-scanning.md#which-write-paths-are-screened)).

### `opensearch`

`opensearch` configures the built-in client:

<!-- fields: OpenSearchFetchClientOptions -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `url` | `string` | No | `"http://127.0.0.1:9200"` | Base URL of the server. |
| `username` | `string` | No | — | User name for HTTP Basic authentication, such as the security plugin's `admin` user or any internal user. Basic is sent only when `password` is set too; it is the only scheme offered, because OpenSearch rejects the `ApiKey` header that Elasticsearch accepts. |
| `password` | `string` | No | — | Password for HTTP Basic authentication, used only when `username` is set too. |
| `fetch` | `typeof fetch` | No | — | `fetch` implementation for every request (a test fake, a proxy-aware fetch). Defaults to the global `fetch`. |

<!-- /fields -->

- `url` is the cluster's address, `http://127.0.0.1:9200` by default. A trailing slash is dropped.
- `username` and `password` together are sent as HTTP Basic on every request, the distribution check included. Either one alone sends nothing. There is no API-key option.
- `fetch` carries every request: for a proxy, extra headers or your own request signing. It defaults to the global `fetch`.

A response that is not a 2xx fails the call with the method, path, status and the start of the body.

<!-- include: examples/docs/integrations/memory/m06/options/open-search-store-options/connection.ts#L2-L19 -->
```ts
import { OpenSearchMemoryStore } from "@omega/memory";

export async function main(url = "http://127.0.0.1:9200") {
  const password = process.env.OPENSEARCH_PASSWORD; // (1)
  const store = await OpenSearchMemoryStore.open({
    opensearch: {
      url, // (2)
      ...(password !== undefined ? { username: "admin", password } : {}) // (3)
    }
  });
  const note = { scope: "global" as const, tags: [], importance: 0.5 };
  await store.put({ ...note, content: "Index snapshots go to the backups bucket." });
  const records = await store.list();
  await store.close();
  return records;
}

if (process.argv[1] === import.meta.filename) console.log(await main());
```

<!-- annotations -->
1. Read the password from your environment; do not write it into code.
2. Every request goes to this address.
3. Sent as HTTP Basic, from the distribution check onwards.

The following command is a local-test configuration that requests plaintext HTTP; check the selected OpenSearch image's security-plugin and TLS documentation for its other transport settings, and do not rely on demo certificates for production.

<!-- verified-by: examples/docs/integrations/memory/m06/options/open-search-store-options/connection.test.ts -->
```text title="Not run by CI"
docker run -d --name omega-opensearch-secured -p 9201:9200 -m 1g -e discovery.type=single-node \
  -e OPENSEARCH_INITIAL_ADMIN_PASSWORD='Choose-a-str0ng-password' -e plugins.security.ssl.http.enabled=false \
  -e OPENSEARCH_JAVA_OPTS="-Xms512m -Xmx512m" opensearchproject/opensearch:2.19.0
OMEGA_TEST_OPENSEARCH_SECURED_URL=http://127.0.0.1:9201 OMEGA_TEST_OPENSEARCH_SECURED_PASSWORD='Choose-a-str0ng-password' \
  node scripts/docs/run-snippets.mjs --only open-search-store-options/connection
docker rm -f omega-opensearch-secured
```

The test checks that the example fails with `401` without `OPENSEARCH_PASSWORD`, then passes as the `admin` user. On 2026-10-07, with `--verbose`, it printed `pass 3`.

For Amazon OpenSearch Service, check AWS's current authentication and SigV4 requirements, including the signing service name for your deployment. The built-in client does not add SigV4 signing; supply a `fetch` wrapper backed by an appropriate signer when signing is required.

<!-- include: examples/docs/integrations/memory/m06/options/open-search-store-options/signed-fetch.ts#L3-L48 -->
```ts
import { OpenSearchMemoryStore } from "@omega/memory";

export interface SignableRequest {
  readonly method: string;
  readonly protocol: string;
  readonly hostname: string;
  readonly port?: number;
  readonly path: string;
  readonly query: Record<string, string>;
  readonly headers: Record<string, string>;
  readonly body?: string;
}

export interface RequestSigner {
  sign(request: SignableRequest): Promise<{ readonly headers: Record<string, string> }>;
}

export function signedFetch(signer: RequestSigner, send: typeof fetch = fetch): typeof fetch {
  return async (input, init) => {
    const url = new URL(String(input));
    const body = typeof init?.body === "string" ? init.body : undefined; // (1)
    const signed = await signer.sign({
      method: init?.method ?? "GET",
      protocol: url.protocol,
      hostname: url.hostname,
      ...(url.port !== "" ? { port: Number(url.port) } : {}),
      path: url.pathname,
      query: Object.fromEntries(url.searchParams), // (2)
      headers: { ...(init?.headers as Record<string, string>), host: url.host },
      ...(body !== undefined ? { body } : {})
    });
    const headers = { ...signed.headers };
    delete headers.host; // (3)
    return send(url, { ...init, headers });
  };
}

export async function main(url: string, signer: RequestSigner) {
  const opensearch = { url, fetch: signedFetch(signer) };
  const store = await OpenSearchMemoryStore.open({ opensearch }); // (4)
  const note = { scope: "global" as const, tags: [], importance: 0.5 };
  await store.put({ ...note, content: "Snapshots are kept for thirty days." });
  const records = await store.list();
  await store.close();
  return records;
}
```

<!-- annotations -->
1. The built-in client sends every body as a string, so the signer hashes the exact bytes that go out.
2. The query string, such as `refresh=true` on writes, is passed apart from the path.
3. The signer signs `host`; `fetch` sets that header from the URL, so the wrapper does not pass it on.
4. Every request carries the signer's headers, the distribution check `GET /` first.

### `client`

`client` replaces the built-in client with any object that has `request(method, path, body, contentType)`, the interface the Elasticsearch store uses. It receives the distribution check first. To change only how requests travel, pass `fetch` in `opensearch` instead:

<!-- include: examples/docs/integrations/memory/m06/options/open-search-store-options/transport.ts#L3-L26 -->
```ts
import { OpenSearchMemoryStore, createOpenSearchFetchClient } from "@omega/memory";
import type { ElasticHttpClient } from "@omega/memory";

export async function main(url = "http://127.0.0.1:9200") {
  const tagged: typeof fetch = (input, init) => {
    const headers = { ...(init?.headers as Record<string, string>), "x-opaque-id": "omega-memory" };
    return fetch(input, { ...init, headers }); // (1)
  };
  const viaFetch = await OpenSearchMemoryStore.open({ opensearch: { url, fetch: tagged } });

  const seen: string[] = [];
  const inner = createOpenSearchFetchClient({ url });
  const client: ElasticHttpClient = {
    request: (method, path, body, contentType) => {
      seen.push(`${method} ${path}`); // (2)
      return inner.request(method, path, body, contentType);
    }
  };
  const unused = { url: "http://unused.invalid" };
  const viaClient = await OpenSearchMemoryStore.open({ client, opensearch: unused }); // (3)
  await viaFetch.close();
  await viaClient.close();
  return { seen };
}
```

<!-- annotations -->
1. Every request of the built-in client carries the extra header, `GET /` first.
2. Sees `GET /`, the two index creations and the position read.
3. `opensearch` is ignored: the unused address is not requested.

### `indexPrefix`

`indexPrefix` names the two indices, `<prefix>_records` and `<prefix>_vectors`, and is `omega_memory` by default. It is lowercased and must then match `[a-z0-9][a-z0-9_-]*`; any other value makes `open` throw before an index is created. Give each tenant or application its own prefix to share one cluster without sharing records.

<!-- include: examples/docs/integrations/memory/m06/options/open-search-store-options/index-prefix.ts#L3-L12 -->
```ts
import { OpenSearchMemoryStore, type OpenSearchFetchClientOptions } from "@omega/memory";

export async function main(opensearch: OpenSearchFetchClientOptions = {}) {
  const store = await OpenSearchMemoryStore.open({ opensearch, indexPrefix: "Support-Bot" }); // (1)
  const note = { scope: "global" as const, tags: [], importance: 0.5 };
  await store.put({ ...note, content: "Refunds are processed within five days." });
  const records = await store.list();
  await store.close();
  return records;
}
```

<!-- annotations -->
1. The indices are `support-bot_records` and `support-bot_vectors`.

### `embedder`, `embeddingWeight`, `graph` and `lexical`

These turn on the retrieval legs, as on every store. [Retrieval](../../memory/retrieval.md) explains each leg and how the scores add up.

- `embedder` embeds text for the semantic leg. Omitted, the store uses the process default embedder, which is none unless your program installs one ([the process default](../../memory/embeddings.md#the-process-default-embedder)); `null` turns the leg off. For production, [`createVertexEmbedder`](../../memory/embeddings.md#the-vertex-ai-embedder) from `@omega/core` embeds with Vertex AI, and any object with an `embed` method works ([Embeddings](../../memory/embeddings.md)).
- `embeddingWeight` multiplies the cosine before it is added to the score, 120 by default.
- `graph: true` links records through the entities they share; `lexical: true` adds the BM25 leg, which is off by default.

`put` does not embed. `indexVectors()` embeds every record that has no vector document for the current embedder, writes the vectors, and returns how many it embedded. A record without a stored vector gets no semantic term, and a degraded vector is not stored. Vectors are read exactly: no `knn` query is ever sent.

<!-- include: examples/docs/integrations/memory/m06/options/open-search-store-options/retrieval-legs.ts#L3-L32 -->
```ts
import { OpenSearchMemoryStore, type MemoryEmbedder } from "@omega/memory";
import type { OpenSearchFetchClientOptions } from "@omega/memory";

const NOTES = [
  "Marisol owns the quarterly ledger reconciliation.",
  "The quarterly ledger reconciliation moved to the second week of March.",
  "Invoices above 50,000 USD need a second signature."
];

type Connection = OpenSearchFetchClientOptions;

export async function main(embedder: MemoryEmbedder, opensearch: Connection = {}) {
  const store = await OpenSearchMemoryStore.open({
    opensearch,
    embedder, // (1)
    embeddingWeight: 120, // (2)
    graph: true, // (3)
    lexical: true // (4)
  });
  for (const content of NOTES) {
    await store.put({ scope: "global", content, tags: [], importance: 0.5 });
  }
  const indexed = await store.indexVectors(); // (5)

  const ask = (text: string) => store.search({ text, scopes: ["global"] });
  const semantic = await ask("who must sign the big bills"); // (6)
  const multiHop = await ask("When is Marisol's deadline?"); // (7)
  await store.close();
  return { indexed, semantic, multiHop };
}
```

<!-- annotations -->
1. Any `MemoryEmbedder`. Its `id`, here `concept-v1`, marks the vectors it wrote.
2. The default weight, written out.
3. The graph leg reaches the schedule record through the reconciliation it shares with Marisol.
4. The BM25 leg.
5. Three vector documents in `omega_memory_vectors`.
6. The invoice rule, found by its stored vector with a score of 121.10.
7. Marisol's record, then the schedule record, one hop away.

### `vectorSource` and `selector`

Both come with the shared store options. This store serves its own vectors, so it does not read `vectorSource`. `selector` works as it does on `InMemoryMemoryStore`: a search that sets `retrieval.answerTimeSelection` sends its deeper pool to the selector ([Retrieval](../../memory/retrieval-options.md#answertimeselection-and-selectionpool)).

<details><summary>Source</summary>

The options are `OpenSearchStoreOptions` and `OpenSearchFetchClientOptions` (`packages/memory/src/backends/memory-opensearch.ts:107-117`, `packages/memory/src/backends/memory-opensearch.ts:57-70`). The built-in client is the Elasticsearch client without its API-key option (`packages/memory/src/backends/memory-opensearch.ts:73-80`), and it sends each body as a string through the one `fetch` (`packages/memory/src/backends/memory-elastic.ts:115-123`), and `open` forces exact mode at `packages/memory/src/backends/memory-opensearch.ts:152`.

</details>

## Limits

> [!WARNING]
> **Limits.**
> - `search` reads every record under the prefix on each call, so its cost grows with the index, not with the query's scope.
> - Retrieval is exact only; OpenSearch's k-NN plugin is not used.
> - The built-in client authenticates with HTTP Basic only; IAM (SigV4) signing is yours to add through `fetch`.
> - `open` creates indices with one shard and no replicas; create them yourself for other settings.
> - One writer per prefix: positions are assigned by the writing process, so two writers can give two records the same position and change how ties are ordered.
> - `vectorSource` is accepted and ignored.

## Related

<!-- cards -->
- [Elasticsearch](elasticsearch.md): the store this one delegates to, with an ANN mode.
- [Memory backends](index.md): every backend compared, and how to choose one.
- [Retrieval](../../memory/retrieval.md): the four legs and how their scores combine.
- [Custom backends](custom-backend.md): the conformance kit this store was held to.
- [Memory in agents](../../memory/in-agents.md#choose-a-store): pass this store as `memory` to `runAgent` or `createOmega`, so agent runs recall from it and write to it.
<!-- /cards -->
