# Cassandra
<!-- page: type=integration status=ready evidence=daemon vendor=cassandra package=@omega/memory import=@omega/memory live=live-pass live-checked=2026-10-06 -->

Keep agent memory in Apache Cassandra with `CassandraMemoryStore`: records and vectors are rows of three tables in one keyspace, stored as exact JSON text. Its client speaks the CQL native protocol itself, so no Cassandra driver package is needed.

## When to use

- **You already run Cassandra 3.x to 5.x.** Memory goes into three tables of one keyspace, with no driver package to install: [Minimal example](#minimal-example).
- **Per-session or per-tenant memory beside your other Cassandra data.** Records are keyed by a prefix you choose, in a keyspace you choose: [`keyspace` and `keyPrefix`](#keyspace-and-keyprefix).
- **Your cluster needs TLS, paging or QUORUM.** Pass your own `client` over the driver you already use: [`cassandra` and `client`](#cassandra-and-client).

## When not to use

- **You want ranking inside the database with Cassandra 5's `VECTOR` type and SAI index.** This store does not use them: vectors are text rows and ranking runs in your process. For an index inside the database, use [PostgreSQL + pgvector](pgvector.md#ann-mode) or a vector database such as [Qdrant](qdrant.md).
- **Several processes write under the same prefix.** Each process assigns positions itself, so two writers can tie; use [pgvector](pgvector.md) or [MySQL](mysql.md), where the database assigns them.
- **You do not run Cassandra already.** A Cassandra node is heavy to start only for agent memory; use [SQLite + vector](sqlite-vector.md) on one machine or [pgvector](pgvector.md) on a server.
- **A prefix too large to read in one response.** `search` reads the whole prefix partition without paging; split tenants across prefixes and check [Sizing](../../deploy/memory-operations.md#sizing).

## At a glance

<!-- table: matrix -->
| Capability | Supported | Notes |
| --- | --- | --- |
| Records stored verbatim | yes | One row per record, keyed by prefix and id; the record is its exact JSON text |
| Embedding leg served from Cassandra | yes | Vectors in one partition per prefix and embedder |
| BM25 and graph legs | yes | Computed in your process from the loaded records |
| Scores identical to `InMemoryMemoryStore` | yes | Conformance suite passed against Cassandra 5 |
| PasswordAuthenticator | yes | SASL PLAIN, answered when the server asks |
| ANN retrieval mode | no | Exact retrieval only |
| TLS, paging, QUORUM, topology discovery | no | Pass your own `client` for these |

- **Import:** `import { CassandraMemoryStore } from "@omega/memory"`. The same class is exported by `@omega/memory/backends` and `@omega/core`.
- **Server:** Cassandra 3.x to 5.x, any server that answers a protocol v4 `STARTUP`. The store reads no environment variables.
- **Tested:** `scripts/memory-live/run-sql-stores.sh cassandra` starts `cassandra:5`, runs the conformance suite and this page's example against it, then turns PasswordAuthenticator on and runs the login test (a right password works, a wrong one is refused). Last, it runs this page's setup and run commands word for word and checks the output. It passed on 2026-10-06 against Cassandra 5.0.9. Cassandra 3.x and 4.x were not tested. CI runs the examples against a stand-in server.
- **Reference:** [Memory stores](../../memory/stores.md) documents the `MemoryStore` methods every backend shares.

<details><summary>Source</summary>

The runner is `scripts/memory-live/run-sql-stores.sh:273-292`. The conformance suite is `packages/memory/src/backends/memory-cassandra.docker.test.ts:75-179`, the login test `packages/memory/src/backends/memory-cassandra.docker.test.ts:196-212`, and the page's example against the server `examples/docs/integrations/memory/m06/cassandra.docker.test.ts:38-54`. The page's setup and run commands are run by `page_server` and `page_run`, `scripts/memory-live/run-sql-stores.sh:144-199`. The protocol range and the authentication path are stated at `packages/memory/src/backends/memory-cassandra-client.ts:36-51`.

</details>

## Set up

<!-- steps -->
### Start a server

Any Cassandra 3 to 5 node or cluster. For a local node:

<!-- verified-by: scripts/memory-live/run-sql-stores.sh -->
```text title="Not run by CI"
docker run -d --name omega-cassandra -p 127.0.0.1:9042:9042 cassandra:5
```

### Open the store

There is nothing to install. `open` connects, signs in when the server asks, creates the keyspace and three tables when they are missing, and reads the positions of the records already stored.
<!-- /steps -->

## Minimal example

<!-- include: examples/docs/integrations/memory/m06/cassandra.ts#L2-L19 -->
```ts
import { CassandraMemoryStore, type CassandraStoreOptions } from "@omega/memory";

const LOCAL: CassandraStoreOptions = { cassandra: { host: "127.0.0.1", port: 9042 } };

export async function main(options: CassandraStoreOptions = LOCAL) {
  const store = await CassandraMemoryStore.open(options); // (1)
  const note = { scope: "session" as const, sessionId: "s-42", tags: [], importance: 0.5 };
  await store.put({ ...note, content: "The customer's order number is 88-1204." }); // (2)
  await store.put({ ...note, content: "The customer prefers email over phone." });

  const query = { text: "What is the order number?", scopes: ["session" as const] };
  const hits = await store.search({ ...query, sessionId: "s-42" }); // (3)
  for (const hit of hits) console.log(`${hit.score.toFixed(2)} ${hit.record.content}`);
  await store.close();
  return hits;
}

if (process.argv[1] === import.meta.filename) await main();
```

<!-- annotations -->
1. Creates the keyspace `omega_memory` and its tables when they are missing, then learns the positions of existing rows.
2. Each `put` is one `INSERT`, an upsert in Cassandra.
3. The store reads every row under its prefix and ranks them in your process: the order number comes first.

Run it from the repository root:

<!-- verified-by: scripts/memory-live/run-sql-stores.sh -->
```text title="Not run by CI"
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/integrations/memory/m06/cassandra.ts
```

It prints each hit's score, then its text:

<!-- include: examples/docs/integrations/memory/m06/cassandra.output.txt -->
```text
9.50 The customer's order number is 88-1204.
3.50 The customer prefers email over phone.
```

The order number note matched four keyword tokens of the question; the email note matched one, so it ranks second. The live test runs this example against Cassandra and fails if the output differs from this block; CI checks the same block against a stand-in server that speaks CQL.

## How the data is stored

| Table | Primary key | Holds |
| --- | --- | --- |
| `<keyspace>.omega_records` | `(prefix, id)` | `record` (the exact JSON text) and `seq` (the position) |
| `<keyspace>.omega_vectors` | `((prefix, space), id)` | `vec`, the vector as JSON text; `space` is the embedder's id |
| `<keyspace>.omega_spaces` | `(prefix, space)` | every embedder that stored vectors under the prefix |

Every column is `text`. `search` reads the whole prefix partition in one statement, without paging, and keeps what the query's scope and tenant ids admit. It then reads vectors for admitted ids only, at most 200 per statement. `delete` checks that the record exists, removes it, then removes its vector in every space listed in `omega_spaces`. Statements run at consistency `ONE`. Positions are learned when the store opens and assigned by the process that writes, so run one writer per prefix.

<details><summary>Source</summary>

The schema is `packages/memory/src/backends/memory-cassandra.ts:49-77` and `packages/memory/src/backends/memory-cassandra.ts:183-206`. `delete` is `packages/memory/src/backends/memory-cassandra.ts:313-353`, `loadAll` `packages/memory/src/backends/memory-cassandra.ts:406-431`, and the vector read `packages/memory/src/backends/memory-cassandra.ts:480-524`. The client's consistency and limits are `packages/memory/src/backends/memory-cassandra-client.ts:43-51`.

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
5. The question, stored as a `session` record in Cassandra.

[`MemoryQuery`](../../memory/stores.md#memoryquery) fields such as `tags`, `kinds` and `limit` apply in your process to the records `search` loads ([How a search runs](../../memory/retrieval.md#how-a-search-runs)). [Memory in agents](../../memory/in-agents.md) covers memory policies and run identity.

<details><summary>Source</summary>

Recall searches with the run's tenant ids (`packages/core/src/contexts.ts:242-254`) and places the rendered pack in the system prompt (`packages/core/src/runtime.ts:10627-10628`); the memory headings are rendered by `packages/memory/src/stores/memory.ts:6273-6279`. When memory and `writeUserMessages` are enabled, the runtime attempts to store the user turn as a record, a session record by default, through its gated write path (`packages/core/src/runtime.ts:9652-9728`). Cassandra search loads records, applies admission and computes retrieval inputs in the caller process (`packages/memory/src/backends/memory-cassandra.ts:357-375`); the tag filter accepts any matching tag (`packages/memory/src/types.ts:1097-1101`).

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

`put` gives the record its id and timestamps and hands it to `putExact` at `packages/memory/src/backends/memory-cassandra.ts:273-275`, and `putExact` is `packages/memory/src/backends/memory-cassandra.ts:281-306`. New ids and timestamps come from `packages/memory/src/stores/memory.ts:11121-11129`. The `kinds` and `tags` filters are `packages/memory/src/types.ts:1056-1060` and `packages/memory/src/types.ts:1097-1101`, and `list` and `delete` apply no tenant rule without an `identity`, which a `"multi-tenant"` store refuses (`packages/memory/src/stores/memory.ts:284-293`).

</details>

## Options

`CassandraMemoryStore.open(options)` takes these options. All are optional.

<!-- fields: CassandraStoreOptions -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `client` | `CassandraCqlClient` | No | — | The transport. Omit it to open a CQL connection configured by `cassandra`. |
| `cassandra` | [`CassandraClientOptions`](#cassandra-and-client) | No | `{}` | Options for the default CQL connection. Ignored when `client` is supplied. |
| `keyspace` | `string` | No | `"omega_memory"` | Keyspace that holds the store's three tables. It is written into DDL, so it must match `[A-Za-z_][A-Za-z0-9_]{0,47}`, or `open` throws. `open` first looks the keyspace up in `system_schema.keyspaces` and never issues keyspace DDL when it already exists, so a keyspace made up front (required on managed services such as DataStax Astra, which refuse `CREATE KEYSPACE`) is used as is. When the keyspace is missing, `open` creates it with `SimpleStrategy` and a replication factor of 1 unless `createKeyspace` is `false`; create it yourself first for a real cluster. |
| `createKeyspace` | `boolean` | No | `true` | Whether `open` may create a missing keyspace. Set it to `false` for managed services (DataStax Astra) and for roles without keyspace CREATE permission: `open` then never sends `CREATE KEYSPACE` and fails with a clear error when the keyspace does not exist. Tables are still created inside the keyspace. |
| `keyPrefix` | `string` | No | `"omega_memory"` | Row prefix, so two tenants can share a keyspace without sharing rows. It is always sent as a bound value, never written into a statement, so any string is safe. |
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

Leave `recallCandidateLimit` unset. This backend passes all records that match the query filters to the ranker; it does not apply the [candidate limit](../../memory/retrieval-options.md#recallcandidatelimit) used by the in-memory and file stores.

`selectionCache` lets the in-memory and file stores reuse a selector’s choices on a repeat search. Omit it here: this backend uses the selector directly and does not read or write the supplied cache.

`CassandraStoreOptions.sourceTimeEnvelope` defaults to `false`. Leave it unset for `CassandraMemoryStore`: its `put` does not derive a temporal envelope from the source timestamp. Setting it to `true` here neither adds an envelope nor itself rejects the write; other `put` validation still applies. To derive an envelope on `put`, enable this option on `InMemoryMemoryStore` or `FileMemoryStore` and supply a valid ISO date-time with an explicit zone in `metadata.source.timestamp`. Neither store replaces an existing `omegaTemporal` field.

<details><summary>Source</summary>

`packages/memory/src/stores/memory.ts:311-317`, `packages/memory/src/backends/memory-cassandra.ts:273-275`.

</details>

`tenancy` decides how `put`, `list`, `search` and `delete` treat organizations, not how search ranks. Keep `"single-org"`, the default, when one organization uses the store. With `"multi-tenant"`, for a store organizations share, a call that names no tenant throws `MemoryIdentityRequiredError` before the store is read: no `identity`, or ids all absent, `null` or `""` (a `list` may pass `allTenants: true` instead). One naming an owner, workspace, agent or session but no `orgId` throws `MemoryScopeError` ([Tenancy](../../memory/scopes-and-tenancy-admin.md#tenancy-one-organization-or-several)). Another value throws a `TypeError` when the store opens.

With `"multi-tenant"`, a `put` also throws `MemoryScopeError` before the store writes, for a record that names no `orgId` and for any `global` record.

#### `writeGate`

`put` screens each record's content with a memory write gate before the store writes it, by default the gate from `createMemoryWriteGate()`. A value matching a configured secret detector makes `put` throw `MemoryWriteBlockedError` (code `MEMORY_WRITE_BLOCKED`) and nothing is written; personal data (email addresses, phone numbers, card numbers) is written as `[REDACTED:<detector>]`. Pass `MemoryWriteGateOptions` or your own gate to change the policy, or `writeGate: false` to write content as given, for example records another gate already screened ([Write guards](../../memory/write-guards-scanning.md#which-write-paths-are-screened)).

### `cassandra` and `client`

`cassandra` configures the built-in client, and is ignored when you pass `client`:

<!-- fields: CassandraClientOptions -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `url` | `string` | No | — | Optional Cassandra connection URL (`cassandra://`, `cassandras://`, `cql://`, or `cqls://`). `cassandras://` and `cqls://` (or `?tls=true`) enable certificate-verifying TLS automatically. Explicit option fields override URL values. |
| `host` | `string` | No | `"127.0.0.1"` | Server host. |
| `port` | `number` | No | `9042` | Server port. |
| `username` | `string` | No | — | User name for SASL PLAIN authentication, sent when the server asks for authentication. |
| `password` | `string` | No | — | Password for SASL PLAIN authentication, used with `username`. When the server asks for authentication and either is missing, the connection fails. |
| `tls` | `boolean` \| `MemoryTlsOptions` | No | — | Encrypt the connection with TLS (`node:tls`). Pass `true` for default CA verification, an object with `ca` / `cert` / `key` / `passphrase` / `servername` / `rejectUnauthorized` / `minVersion`, or `false` to explicitly disable TLS. |
| `secureConnectBundle` | `string` | No | — | Path to a DataStax Astra DB Secure Connect Bundle (either a `.zip` archive or an extracted directory containing `config.json`, `ca.crt`, `cert`, and `key`). When set, the client fetches Astra's mTLS `/metadata` endpoint and connects to `contact_info.sni_proxy_address` using a contact point host ID as TLS SNI while verifying the server certificate against `config.host`. |

<!-- /fields -->

- `url` (default unset) accepts a `cassandra://`, `cassandras://`, `cql://`, or `cqls://` connection string; `+s` schemes or `?tls=true` enable certificate-verifying TLS, and explicit fields override URL values (an unsupported scheme or invalid URL fails `open`).
- `host` and `port` say where to connect: `127.0.0.1` and `9042` by default.
- `username` and `password` answer PasswordAuthenticator with SASL PLAIN, only when the server asks for credentials. A server that asks while either is missing fails `open` with `server demands authentication ... and no credentials were given`; a wrong pair fails it with the server's own message.
- `tls` (default unset, auto-enabled by `cassandras://` / `cqls://`) encrypts the connection via `node:tls`; pass `true`, `MemoryTlsOptions` (`ca`, `cert`, `key`, `passphrase`, `servername`, `rejectUnauthorized`, `minVersion`), or `false` to disable TLS (TLS handshake or certificate errors fail `open`).
- `secureConnectBundle` (default unset) points to a DataStax Astra DB Secure Connect Bundle (`.zip` archive or extracted directory holding `config.json`, `ca.crt`, `cert`, and `key`). The client fetches Astra's `/metadata` endpoint over mTLS, dials `contact_info.sni_proxy_address` with the contact point host ID as TLS SNI, and verifies the server certificate against `config.host` (`rejectUnauthorized: true`).

The built-in client has no paging, no compression, no topology discovery and no reconnection, and it runs every statement at consistency `ONE`. For any of those, pass `client`: any object with `execute(query, values)` that returns the result, and an optional `close()`.

<!-- include: examples/docs/integrations/memory/m06/options/cassandra-store-options/connection.ts#L2-L20 -->
```ts
import { CassandraMemoryStore } from "@omega/memory";

export async function main(port = 9042) {
  const password = process.env.CASSANDRA_PASSWORD; // (1)
  const store = await CassandraMemoryStore.open({
    cassandra: {
      host: "127.0.0.1",
      port,
      ...(password !== undefined ? { username: "omega", password } : {}) // (2)
    }
  });
  const note = { scope: "global" as const, tags: [], importance: 0.5 };
  await store.put({ ...note, content: "Nightly compaction starts at 01:00." });
  const records = await store.list();
  await store.close();
  return records;
}

if (process.argv[1] === import.meta.filename) console.log(await main());
```

<!-- annotations -->
1. Read the password from your environment; do not write it into code.
2. Sent as SASL PLAIN when the server asks for credentials.

A `client` carries every statement, the schema statements at `open` included:

<!-- include: examples/docs/integrations/memory/m06/options/cassandra-store-options/client.ts#L3-L21 -->
```ts
import { CassandraMemoryStore, createCassandraCqlClient } from "@omega/memory";
import type { CassandraCqlClient } from "@omega/memory";

export async function main(port = 9042) {
  const cql = createCassandraCqlClient({ host: "127.0.0.1", port }); // (1)
  const sent: string[] = [];
  const client: CassandraCqlClient = {
    execute: (query, values) => {
      sent.push(query.split(" ").slice(0, 2).join(" ")); // (2)
      return cql.execute(query, values);
    },
    close: async () => cql.close?.()
  };
  const store = await CassandraMemoryStore.open({ client, cassandra: { port: 1 } }); // (3)
  const note = { scope: "global" as const, tags: [], importance: 0.5 };
  await store.put({ ...note, content: "Hot partitions are split at 100 MB." });
  await store.close();
  return sent;
}
```

<!-- annotations -->
1. The built-in client, built yourself.
2. Sees the keyspace lookup, `CREATE KEYSPACE`, three `CREATE TABLE`, the position read, then the `INSERT`.
3. `cassandra` is ignored: port 1 is not dialled.

For TLS, a stronger consistency level or a cluster the built-in client cannot reach, adapt the DataStax Node.js driver (`cassandra-driver`), configured with your contact points, credentials and TLS options. The adapter returns each row by position and follows every page: the store reads a whole partition with one statement, and the driver's `execute` returns one page at a time.

<!-- include: examples/docs/integrations/memory/m06/options/cassandra-store-options/driver.ts#L3-L54 -->
```ts
import { CassandraMemoryStore, type CassandraCqlClient } from "@omega/memory";

interface DriverOptions {
  readonly prepare: boolean;
  readonly consistency?: number;
  readonly pageState?: string;
}

interface DriverResult {
  readonly rows?: readonly Record<string, unknown>[];
  readonly columns?: readonly { readonly name: string }[] | null;
  readonly pageState?: string | null;
}

export interface CassandraDriver {
  execute(query: string, params: unknown[], options: DriverOptions): Promise<DriverResult>;
  shutdown(): Promise<void>;
}

export function fromDriver(driver: CassandraDriver, consistency?: number): CassandraCqlClient {
  return {
    async execute(query, values = []) {
      const prepare = values.length > 0; // (1)
      const options = consistency === undefined ? { prepare } : { prepare, consistency };
      let result = await driver.execute(query, [...values], options);
      if (result.rows === undefined || !result.columns) return { kind: "void" }; // (2)
      const columns = result.columns.map((column) => column.name);
      const rows: (string | null)[][] = [];
      for (;;) {
        for (const row of result.rows ?? []) {
          rows.push(columns.map((name) => (row[name] == null ? null : String(row[name])))); // (3)
        }
        if (!result.pageState) break;
        const next = { ...options, pageState: result.pageState };
        result = await driver.execute(query, [...values], next); // (4)
      }
      return { kind: "rows", columns, rows };
    },
    close: () => driver.shutdown() // (5)
  };
}

export async function main(driver: CassandraDriver, consistency?: number) {
  const store = await CassandraMemoryStore.open({ client: fromDriver(driver, consistency) });
  const note = { scope: "global" as const, tags: [], importance: 0.5 };
  await store.put({ ...note, content: "Repairs run every Sunday." });
  await store.put({ ...note, content: "Tombstones are purged after ten days." });
  await store.put({ ...note, content: "Backups are taken with nodetool snapshot." });
  const records = await store.list();
  await store.close();
  return records;
}
```

<!-- annotations -->
1. Only statements with values are prepared; the schema statements at `open` are sent as they are. The consistency level you pass, such as local quorum, goes with every statement.
2. A statement that returns no rows, such as the schema at `open` or an `INSERT`, is a void result.
3. The store reads each row by position, in the order of the selected columns, with every value as text.
4. Asks for each page in turn, stopping after the last one, so a read returns the whole partition.
5. Closing the store shuts the driver down.

### `keyspace` and `keyPrefix`

`keyspace` holds the three tables, `omega_memory` by default. When it does not exist, `open` creates it with `SimpleStrategy` and a replication factor of 1, which suits one node only: on a cluster, create the keyspace yourself first with the replication you want, and `open` keeps it: it looks the keyspace up in `system_schema.keyspaces` first and sends no keyspace DDL when it exists. Managed services such as DataStax Astra refuse `CREATE KEYSPACE`, so create the keyspace in the service first; set `createKeyspace: false` to make `open` fail with a clear error instead of ever sending keyspace DDL. The name is written into statements, so it must be a plain identifier: a letter or underscore, then letters, digits or underscores, 48 characters at most; anything else makes `open` throw before any statement.

`keyPrefix` is a value in the `prefix` column of every row, `omega_memory` by default. It is sent as a bound value, so any string works. Give each tenant or application its own prefix to share one keyspace without sharing rows.

<!-- include: examples/docs/integrations/memory/m06/options/cassandra-store-options/keyspace-and-prefix.ts#L2-L22 -->
```ts
import { CassandraMemoryStore, type CassandraClientOptions } from "@omega/memory";

export async function main(cassandra: CassandraClientOptions = {}) {
  const open = (keyPrefix: string) =>
    CassandraMemoryStore.open({ cassandra, keyspace: "support", keyPrefix }); // (1)
  const acme = await open("acme");
  const globex = await open("globex");
  const fact = { scope: "global" as const, tags: [], importance: 0.5 };
  await acme.put({ ...fact, content: "Acme's fiscal year starts in April." });
  await globex.put({ ...fact, content: "Globex's fiscal year starts in July." });
  const seen = {
    acme: (await acme.list()).map((record) => record.content), // (2)
    globex: (await globex.list()).map((record) => record.content)
  };
  await acme.close();
  await globex.close();

  const opening = CassandraMemoryStore.open({ cassandra, keyspace: "support-memory" }); // (3)
  const refused = await opening.then(() => "opened", (error: Error) => error.message);
  return { seen, refused };
}
```

<!-- annotations -->
1. Both stores use the `support` keyspace, with different prefixes.
2. Each store lists only its own rows.
3. A hyphen is refused: `keyspace "support-memory" is not a plain identifier`.

### `embedder`, `embeddingWeight`, `graph` and `lexical`

These turn on the retrieval legs, as on every store. [Retrieval](../../memory/retrieval.md) explains each leg and how the scores add up.

- `embedder` embeds text for the semantic leg. Omitted, the store uses the process default embedder, which is none unless your program installs one ([the process default](../../memory/embeddings.md#the-process-default-embedder)); `null` turns the leg off. For production, [`createVertexEmbedder`](../../memory/embeddings.md#the-vertex-ai-embedder) from `@omega/core` embeds with Vertex AI, and any object with an `embed` method works ([Embeddings](../../memory/embeddings.md)).
- `embeddingWeight` multiplies the cosine before it is added to the score, 120 by default.
- `graph: true` links records through the entities they share; `lexical: true` adds the BM25 leg, which is off by default.

`put` does not embed. `indexVectors()` embeds every record that has no row in the current embedder's partition, writes one `INSERT` per vector, registers the embedder in `omega_spaces`, and returns how many it embedded. A record without a stored vector gets no semantic term, and a degraded vector is not stored in any case.

<!-- include: examples/docs/integrations/memory/m06/options/cassandra-store-options/retrieval-legs.ts#L3-L32 -->
```ts
import { CassandraMemoryStore, type MemoryEmbedder } from "@omega/memory";
import type { CassandraClientOptions } from "@omega/memory";

const NOTES = [
  "Marisol owns the quarterly ledger reconciliation.",
  "The quarterly ledger reconciliation moved to the second week of March.",
  "Invoices above 50,000 USD need a second signature."
];

export async function main(embedder: MemoryEmbedder, cassandra: CassandraClientOptions = {}) {
  const store = await CassandraMemoryStore.open({
    cassandra,
    embedder, // (1)
    embeddingWeight: 120, // (2)
    graph: true, // (3)
    lexical: true // (4)
  });
  const saved = [];
  for (const content of NOTES) {
    saved.push(await store.put({ scope: "global", content, tags: [], importance: 0.5 }));
  }
  const indexed = await store.indexVectors(); // (5)

  const ask = (text: string) => store.search({ text, scopes: ["global"] });
  const semantic = await ask("who must sign the big bills"); // (6)
  const multiHop = await ask("When is Marisol's deadline?"); // (7)
  await store.delete(saved[2]!.id); // (8)
  await store.close();
  return { indexed, semantic, multiHop, deleted: saved[2]!.id };
}
```

<!-- annotations -->
1. Any `MemoryEmbedder`. Its `id`, here `concept-v1`, marks the vectors it wrote.
2. The default weight, written out.
3. The graph leg reaches the schedule record through the reconciliation it shares with Marisol.
4. The BM25 leg.
5. Three rows in the `(omega_memory, concept-v1)` partition, and `concept-v1` in `omega_spaces`.
6. The invoice rule, found by its stored vector with a score of 121.10.
7. Marisol's record, then the schedule record, one hop away.
8. The record and its vector in every registered space are removed.

### `vectorSource` and `selector`

Both come with the shared store options. This store serves its own vectors, so it does not read `vectorSource`. `selector` works as it does on `InMemoryMemoryStore`: a search that sets `retrieval.answerTimeSelection` sends its deeper pool to the selector ([Retrieval](../../memory/retrieval-options.md#answertimeselection-and-selectionpool)).

<details><summary>Source</summary>

The options are `packages/memory/src/backends/memory-cassandra.ts:79-114`; the keyspace rule and the constructor are `packages/memory/src/backends/memory-cassandra.ts:119` and `packages/memory/src/backends/memory-cassandra.ts:155-181`. The result shape is `CqlResult` (`packages/memory/src/backends/memory-cassandra-frames.ts:262-264`), which the store reads by position and treats as empty unless it holds rows (`packages/memory/src/backends/memory-cassandra.ts:406-409`). The client options and the authentication exchange are `packages/memory/src/backends/memory-cassandra-client.ts:60-400` and `packages/memory/src/backends/memory-cassandra-client.ts:492-544`. `indexVectors` is `packages/memory/src/backends/memory-cassandra.ts:435-474`.

</details>

## Limits

> [!WARNING]
> **Limits.**
> - `search` reads the whole prefix partition on each call, without paging. A result the server pages fails the search instead of returning part of it.
> - Retrieval is exact only; there is no ANN mode.
> - The built-in client runs at consistency `ONE` with built-in certificate-verifying TLS (`cassandras://`, `cqls://`, `tls: true`, and mTLS `ca`/`cert`/`key`). It does not reconnect automatically on a dropped socket; pass your own `client` for custom consistency levels or pooling.
> - A keyspace the store creates has a replication factor of 1.
> - One writer per prefix: positions are assigned by the writing process, so two writers can give two records the same position and change how ties are ordered.
> - `vectorSource` is accepted and ignored.

## Related

<!-- cards -->
- [Memory backends](index.md): every backend compared, and how to choose one.
- [Retrieval](../../memory/retrieval.md): the four legs and how their scores combine.
- [Custom backends](custom-backend.md): the conformance kit this store was held to.
- [Memory stores](../../memory/stores.md): the `MemoryStore` methods and the built-in stores.
- [Memory in agents](../../memory/in-agents.md#choose-a-store): pass this store as `memory` to `runAgent` or `createOmega`, so agent runs recall from it and write to it.
<!-- /cards -->
