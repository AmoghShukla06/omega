# Redis
<!-- page: type=integration status=ready evidence=daemon vendor=redis package=@omega/memory import=@omega/memory live=live-pass live-checked=2026-10-06 -->

Keep agent memory in Redis, or in any server that speaks the Redis protocol such as Valkey, with `RedisMemoryStore`. Records and vectors are stored as exact JSON strings in hashes, and no Redis module is needed, because ranking runs in your process.

## When to use

- **You already run Redis or Valkey.** The store needs no module, so a plain server works. Start with the [minimal example](#minimal-example).
- **Several agent processes share one memory.** Every process that opens the store on the same server reads and writes the same records ([Use it in an agent](#use-it-in-an-agent)).
- **Several tenants or apps share one server.** Give each its own `keyPrefix` ([example](#keyprefix)), or its own logical database ([connection options](#redis-and-client)).
- **A server behind a password or an ACL user.** Pass `username` and `password` ([connection options](#redis-and-client)).
- **Recall by meaning with your own embedder.** `indexVectors()` keeps one vector per record in a hash ([example](#embedder-embeddingweight-graph-and-lexical)).

## When not to use

- **One process on one machine, or a test.** A server adds nothing there. Use [SQLite vector](sqlite-vector.md) or `InMemoryMemoryStore` ([Memory stores](../../memory/stores.md)).
- **You want Redis's own vector search (Redis Stack, or the query engine in Redis 8).** This store does not call it and scores every admitted record in your process. For an index that picks candidates, use [Qdrant](qdrant.md#retrievalmode-annlimit-and-vectordimensions) or [Elasticsearch](elasticsearch.md#retrievalmode-vectordimensions-and-annlimit) with `retrievalMode: "ann"`.
- **A managed Redis that accepts only TLS, or a Redis Cluster.** The built-in client has neither ([Limits](#limits)). Pass your own `client` ([example](#redis-and-client)), or use [pgvector](pgvector.md).
- **You need blocks, links, the operation log or snapshots.** This store keeps records and vectors only. Use `FileMemoryStore` or `SqliteMemoryStore` ([Memory stores](../../memory/stores.md)).

## At a glance

<!-- table: matrix -->
| Capability | Supported | Notes |
| --- | --- | --- |
| Records stored verbatim | yes | Each record is one hash field holding its exact JSON text |
| Embedding leg served from Redis | yes | `indexVectors()` stores vectors in one hash per embedder |
| BM25 and graph legs | yes | Computed in your process from the loaded records |
| Scores identical to `InMemoryMemoryStore` | yes | Conformance suite passed against real servers |
| ANN retrieval mode | no | Exact retrieval only |
| Redis modules (RediSearch, Redis Stack) | no | Not needed: any RESP2 server works |
| Insertion order shared by several writers | no | Each process assigns positions itself |

- **Import:** `import { RedisMemoryStore } from "@omega/memory"`. The same class is exported by `@omega/memory/backends` and `@omega/core`.
- **Server:** Redis 7 or 8, or Valkey 8. The store reads no environment variables.
- **Tested:** against real servers. On 2026-10-06 the conformance suite (`memory-redis.docker.test.ts`) passed against `redis:7-alpine` (7.4.11), `redis:8-alpine` (8.10.2) and `valkey/valkey:8-alpine` (8.1.10), and the minimal example below printed the output shown on all three. Signing in with an ACL user, and a wrong password, were checked against Redis 8.10.2. CI runs the examples against a stand-in server. [Run the tests](#run-the-tests) has the commands.
- **Reference:** [Memory stores](../../memory/stores.md) documents the `MemoryStore` methods every backend shares.

<details><summary>Source</summary>

The suites and the servers they name are `packages/memory/src/backends/memory-redis.docker.test.ts:14-18` and `packages/memory/src/backends/memory-valkey.docker.test.ts:19-24`. The live tests of the page examples are in `examples/docs/integrations/memory/m06/redis.test.ts` and `examples/docs/integrations/memory/m06/options/redis-store-options/connection.test.ts`.

</details>

## Set up

<!-- steps -->
### Start a server

Redis 7 or 8, or Valkey 8. A managed one that accepts only TLS needs your own [`client`](#redis-and-client). For a local one, the server the tests below use:

<!-- verified-by: examples/docs/integrations/memory/m06/redis.test.ts -->
```text title="Not run by CI"
docker run -d --name omega-redis -p 6379:6379 redis:7-alpine
```

### Open the store

There is nothing to install: the store's client speaks RESP2 over `node:net`. `open` connects and reads the positions of the records already stored, so it fails when the server cannot be reached.
<!-- /steps -->

## Minimal example

<!-- include: examples/docs/integrations/memory/m06/redis.ts#L2-L19 -->
```ts
import { RedisMemoryStore, type RedisStoreOptions } from "@omega/memory";

const LOCAL: RedisStoreOptions = { redis: { host: "127.0.0.1", port: 6379 } };

export async function main(options: RedisStoreOptions = LOCAL) {
  const store = await RedisMemoryStore.open(options); // (1)
  const policy = { scope: "org" as const, orgId: "acme", tags: ["policy"], importance: 0.5 };
  await store.put({ ...policy, content: "Refunds above 500 EUR need approval." }); // (2)
  await store.put({ ...policy, content: "Support replies within one business day." });

  const query = { text: "Which refunds need approval?", scopes: ["org" as const], orgId: "acme" };
  const hits = await store.search(query); // (3)
  for (const hit of hits) console.log(`${hit.score.toFixed(2)} ${hit.record.content}`);
  await store.close(); // (4)
  return hits;
}

if (process.argv[1] === import.meta.filename) await main();
```

<!-- annotations -->
1. Connects, signs in when you gave a password, and learns the positions of existing records.
2. Each `put` writes two hash fields: the record's exact JSON text, and its position.
3. The store reads every record under its prefix and ranks them in your process: the refund rule comes first.
4. Closes the connection.

Run it against your server with `node --import tsx examples/docs/integrations/memory/m06/redis.ts` from the repository root. It prints one line per hit, the score and then the record:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/integrations/memory/m06/redis-output.ts -->
```text
7.50 Refunds above 500 EUR need approval.
```

Only the refund rule comes back: the support note shares no word with the question. 7.50 is 2 for each of the three query words the rule holds, plus its importance (0.5) and recency (1). The test checks that `InMemoryMemoryStore` gives the same score.

> [!NOTE]
> In CI the example runs against a loopback stand-in through the store's real client. The live test runs it on a real `redis:7-alpine` server and checks these lines.

A second run adds the records again, so each line prints twice.

### Run the tests

Both live tests need a running server; without one they are skipped and say why. The block first removes the server from [Set up](#set-up), because the tests refuse one that holds the store's `omega_memory` keys in database 0.

<!-- verified-by: packages/memory/src/backends/memory-redis.docker.test.ts -->
```text title="Not run by CI"
docker rm -f omega-redis
docker run -d --name omega-redis -p 6379:6379 redis:7-alpine
OMEGA_TEST_REDIS_PORT=6379 node scripts/docs/run-snippets.mjs --only integrations/memory/m06/redis
OMEGA_TEST_REDIS_PORT=6379 pnpm --filter ./packages/memory exec vitest run src/backends/memory-redis.docker.test.ts
docker rm -f omega-redis
```

The first test command runs the page example, checks its output and deletes what it creates. The second runs the conformance kit: scores must match `InMemoryMemoryStore` exactly, and no record may reach another scope. On 2026-10-06 both passed against `redis:7-alpine` (7.4.11), `redis:8-alpine` (8.10.2) and `valkey/valkey:8-alpine` (8.1.10), and the ACL tests passed against Redis 8.10.2.

To also check signing in, start a second server with an ACL user and run the connection example's live tests. One of them opens the store with a wrong password in a child process and checks that the process exits, so a failed `open` cannot leave a connection behind.

<!-- verified-by: examples/docs/integrations/memory/m06/options/redis-store-options/connection.test.ts -->
```text title="Not run by CI"
docker run -d --name omega-redis-acl -p 6380:6379 redis:8-alpine \
  redis-server --user omega on '>choose-a-password' '~*' '&*' '+@all'
OMEGA_TEST_REDIS_ACL_PORT=6380 OMEGA_TEST_REDIS_ACL_PASSWORD=choose-a-password \
  node scripts/docs/run-snippets.mjs --only redis-store-options/connection
docker rm -f omega-redis-acl
```

## How the data is stored

| Key | Type | Holds |
| --- | --- | --- |
| `<prefix>:records` | hash | record id → the record's exact JSON text |
| `<prefix>:seq` | hash | record id → the record's position |
| `<prefix>:vectors:<embedder id>` | hash | record id → the vector as JSON text, so every digit of the float64 survives |
| `<prefix>:spaces` | set | every embedder id that has stored vectors under this prefix |

`search` reads the whole `records` hash and keeps what the query's scope and tenant ids admit. It then asks the current embedder's hash for the vectors of admitted ids only, at most 200 per request. `delete` removes the record, its position, and its vector in every space listed in `spaces`. Positions are learned when the store opens and assigned by the process that writes, so run one writer per prefix.

<details><summary>Source</summary>

The key layout is `packages/memory/src/backends/memory-redis.ts:49-57` and `packages/memory/src/backends/memory-redis.ts:147-160`. Positions are learned at `packages/memory/src/backends/memory-redis.ts:168-178` and assigned at `packages/memory/src/backends/memory-redis.ts:218-225`. `delete` is `packages/memory/src/backends/memory-redis.ts:239-257`, `search` is `packages/memory/src/backends/memory-redis.ts:266-284`, and the vector read is `packages/memory/src/backends/memory-redis.ts:386-424`.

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
5. The question, stored as a `session` record in Redis.

[`MemoryQuery`](../../memory/stores.md#memoryquery) fields such as `tags`, `kinds` and `limit` apply in your process to the records `search` loads ([How a search runs](../../memory/retrieval.md#how-a-search-runs)). [Memory in agents](../../memory/in-agents.md) covers memory policies and run identity.

<details><summary>Source</summary>

Recall searches the store with the run's tenant ids (`packages/core/src/contexts.ts:243-255`), and the rendered context joins the system prompt (`packages/core/src/runtime.ts:11093`, `packages/memory/src/stores/memory.ts:6309-6315`). With memory and `writeUserMessages` enabled, the runtime submits the user turn's semantic goal as a `session` record; screening or persistence can skip the write (`packages/core/src/runtime.ts:10063-10126`). This store's `search` loads records and performs admission and ranking in your process (`packages/memory/src/backends/memory-redis.ts:266-284`). A nonempty `tags` filter requires a record to carry at least one of the given tags (`packages/memory/src/types.ts:916-920`).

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

`put` gives the record its id and timestamps and hands it to `putExact` at `packages/memory/src/backends/memory-redis.ts:211-213`, and `putExact` is `packages/memory/src/backends/memory-redis.ts:218-225`. New ids and timestamps come from `packages/memory/src/stores/memory.ts:10511-10519`. The `kinds` and `tags` filters are `packages/memory/src/types.ts:873-877` and `packages/memory/src/types.ts:916-920`, and `list` and `delete` apply no tenant rule without an `identity`, which a `"multi-tenant"` store refuses (`packages/memory/src/stores/memory.ts:278-287`).

</details>

## Options

`RedisMemoryStore.open(options)` takes these options. All are optional.

<!-- fields: RedisStoreOptions -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `client` | `RedisCommandClient` | No | — | The transport. Omit it to open a Redis-protocol (RESP) connection configured by `redis`. |
| `redis` | [`RedisClientOptions`](#redis-and-client) | No | `{}` | Options for the default RESP connection. Ignored when `client` is supplied. |
| `keyPrefix` | `string` | No | `"omega_memory"` | Key prefix, so two tenants can share a server without sharing keys. |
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

`RedisStoreOptions.sourceTimeEnvelope` defaults to `false`. Leave it unset for `RedisMemoryStore`: its `put` does not derive a temporal envelope from the source timestamp. Setting it to `true` here neither adds an envelope nor itself rejects the write; other `put` validation still applies. To derive an envelope on `put`, enable this option on `InMemoryMemoryStore` or `FileMemoryStore` and supply a valid ISO date-time with an explicit zone in `metadata.source.timestamp`. Neither store replaces an existing `omegaTemporal` field.

<details><summary>Source</summary>

`packages/memory/src/stores/memory.ts:312-318`, `packages/memory/src/backends/memory-redis.ts:211-213`.

</details>

This store ignores `recallCandidateLimit`. Search passes every record the query admits to the scorer, regardless of this setting.

`tenancy` decides how `put`, `list`, `search` and `delete` treat organizations, not how search ranks. Keep `"single-org"`, the default, when one organization uses the store. With `"multi-tenant"`, for a store organizations share, a call that names no tenant throws `MemoryIdentityRequiredError` before the store is read: no `identity`, or ids all absent, `null` or `""` (a `list` may pass `allTenants: true` instead). One naming an owner, workspace, agent or session but no `orgId` throws `MemoryScopeError` ([Tenancy](../../memory/scopes-and-tenancy-admin.md#tenancy-one-organization-or-several)). Another value throws a `TypeError` when the store opens.

With `"multi-tenant"`, a `put` also throws `MemoryScopeError` before the store writes, for a record that names no `orgId` and for any `global` record.

#### `writeGate`

`put` screens each record's content with a memory write gate before the store writes it, by default the gate from `createMemoryWriteGate()`. A value matching a configured secret detector makes `put` throw `MemoryWriteBlockedError` (code `MEMORY_WRITE_BLOCKED`) and nothing is written; personal data (email addresses, phone numbers, card numbers) is written as `[REDACTED:<detector>]`. Pass `MemoryWriteGateOptions` or your own gate to change the policy, or `writeGate: false` to write content as given, for example records another gate already screened ([Write guards](../../memory/write-guards-scanning.md#which-write-paths-are-screened)).

### `redis` and `client`

`redis` configures the built-in client, and is ignored when you pass `client`:

<!-- fields: RedisClientOptions -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `url` | `string` | No | — | Optional Redis connection URL (`redis://` or `rediss://`), e.g. `rediss://user:pass@redis.example.com:6380/0`. `rediss://` enables certificate-verifying TLS automatically. Explicit option fields (`host`, `port`, `username`, `password`, `database`, `tls`) override values parsed from `url`. |
| `host` | `string` | No | `"127.0.0.1"` | Server host. |
| `port` | `number` | No | `6379` | Server port. |
| `username` | `string` | No | — | User name, sent as `AUTH <username> <password>` before the first command when `password` is set too. |
| `password` | `string` | No | — | Password, sent with `AUTH` before the first command (with `username` when that is set). When omitted, no `AUTH` is sent. |
| `database` | `number` | No | — | Logical database, sent as `SELECT n` before the first command when set. |
| `tls` | `boolean` \| `MemoryTlsOptions` | No | — | Encrypt the connection with TLS (`node:tls`). Pass `true` for default CA verification, an object with `ca` / `cert` / `key` / `servername` / `rejectUnauthorized` / `minVersion`, or `false` to explicitly disable TLS. Also enabled automatically by a `rediss://` URL. |

<!-- /fields -->

- `url` (default unset) accepts a `redis://` or `rediss://` connection string; `rediss://` enables certificate-verifying TLS automatically, and explicit fields override URL values (an unsupported scheme or malformed URL fails `open`).
- `host` and `port` say where to connect: `127.0.0.1` and `6379` by default.
- `password` makes the client send `AUTH` before its first command, with `username` first when you set it too. A `username` without a `password` sends nothing. A wrong pair fails `open` with the server's `WRONGPASS` error.
- `database` makes the client send `SELECT <n>` after `AUTH`. Every key then lives in that logical database; without it, database 0.
- `tls` (default unset, auto-enabled by `rediss://`) encrypts the connection via `node:tls`; pass `true`, `MemoryTlsOptions`, or `false` to disable TLS (handshake or certificate failures reject `open`).

The built-in client has no cluster support and no reconnection: after a dropped connection, open a new store. For any of those, pass `client`: any object with `send(...args)` that returns the parsed reply, and an optional `close()`.

<!-- include: examples/docs/integrations/memory/m06/options/redis-store-options/connection.ts#L3-L23 -->
```ts
import { RedisMemoryStore } from "@omega/memory";

export async function main(port = 6379) {
  const password = process.env.REDIS_PASSWORD; // (1)
  const store = await RedisMemoryStore.open({
    redis: {
      host: "127.0.0.1",
      port,
      username: "omega", // (2)
      ...(password !== undefined ? { password } : {}),
      database: 2 // (3)
    }
  });
  const note = { scope: "global" as const, tags: [], importance: 0.5 };
  await store.put({ ...note, content: "Deploys freeze on Fridays." });
  const records = await store.list();
  await store.close();
  return records;
}

if (process.argv[1] === import.meta.filename) console.log(await main());
```

<!-- annotations -->
1. Read the password from your environment; do not write it into code.
2. Sent as `AUTH omega <password>` before anything else.
3. Sent as `SELECT 2`: the records land in database 2.

A `client` carries every command the store sends. This one wraps the built-in client to count them:

<!-- include: examples/docs/integrations/memory/m06/options/redis-store-options/client.ts#L3-L21 -->
```ts
import { RedisMemoryStore, createRedisRespClient, type RedisCommandClient } from "@omega/memory";

export async function main(port = 6379) {
  const resp = createRedisRespClient({ host: "127.0.0.1", port }); // (1)
  const sent: string[] = [];
  const client: RedisCommandClient = {
    send: (...args) => {
      sent.push(args[0] ?? ""); // (2)
      return resp.send(...args);
    },
    close: async () => resp.close?.()
  };
  const store = await RedisMemoryStore.open({ client, redis: { port: 1 } }); // (3)
  const note = { scope: "global" as const, tags: [], importance: 0.5 };
  await store.put({ ...note, content: "Staging restarts at 02:00 UTC." });
  const hits = await store.search({ text: "staging restart", scopes: ["global"] });
  await store.close();
  return { sent, hits };
}
```

<!-- annotations -->
1. The built-in client, built yourself.
2. Sees `HGETALL` when the store opens, `HSET` twice for the record, then `HGETALL` for the search.
3. `redis` is ignored: port 1 is not dialled.

To reach a server over TLS, such as a managed Redis that accepts only TLS connections, or a cluster, adapt the Redis client you already run. Keep that client on RESP2: the store reads hash replies as flat arrays, so a client that returns a hash as a map makes every read come back empty.

<!-- include: examples/docs/integrations/memory/m06/options/redis-store-options/connection-adapter.ts#L3-L26 -->
```ts
import { RedisMemoryStore, type RedisCommandClient, type RedisReply } from "@omega/memory";

export interface RedisConnection {
  sendCommand(args: string[]): Promise<RedisReply>;
  quit(): Promise<unknown>;
}

export function fromConnection(redis: RedisConnection): RedisCommandClient {
  return {
    send: (...args) => redis.sendCommand([...args]), // (1)
    close: async () => {
      await redis.quit(); // (2)
    }
  };
}

export async function main(redis: RedisConnection) {
  const store = await RedisMemoryStore.open({ client: fromConnection(redis) }); // (3)
  const note = { scope: "global" as const, tags: [], importance: 0.5 };
  await store.put({ ...note, content: "Certificates renew thirty days before they expire." });
  const records = await store.list();
  await store.close();
  return records;
}
```

<!-- annotations -->
1. The command goes over as an array of strings, and the reply comes back as your client parsed it.
2. Closing the store quits the connection.
3. From the position read at `open` onwards, every command goes through your client.

<details><summary>Source</summary>

The transport contract is `RedisCommandClient` (`packages/memory/src/backends/memory-redis-client.ts:34-41`). Hash replies are read as flat arrays, and anything else as an empty hash, at `packages/memory/src/backends/memory-redis.ts:431-435`; `close` closes the client at `packages/memory/src/backends/memory-redis.ts:426-428`.

</details>

### `keyPrefix`

`keyPrefix` starts every key the store writes, and is `omega_memory` by default. Give each tenant or application its own prefix to share one server without sharing records: each store reads, searches and deletes only under its own prefix. Any string is accepted. Two stores with the same prefix share one set of records.

<!-- include: examples/docs/integrations/memory/m06/options/redis-store-options/key-prefix.ts#L2-L19 -->
```ts
import { RedisMemoryStore, type RedisStoreOptions } from "@omega/memory";

export async function main(connection: RedisStoreOptions["redis"] = { port: 6379 }) {
  const open = (keyPrefix: string) => RedisMemoryStore.open({ redis: connection, keyPrefix });
  const acme = await open("acme"); // (1)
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
  return seen;
}
```

<!-- annotations -->
1. The keys are `acme:records` and `acme:seq`, beside `globex:records` and `globex:seq`.
2. Each store lists only its own record.

### `embedder`, `embeddingWeight`, `graph` and `lexical`

These turn on the retrieval legs, as on every store. [Retrieval](../../memory/retrieval.md) explains each leg and how the scores add up.

- `embedder` embeds text for the semantic leg. Omitted, the store uses the process default embedder, which is none unless your program installs one ([the process default](../../memory/embeddings.md#the-process-default-embedder)); `null` turns the leg off. For production, [`createVertexEmbedder`](../../memory/embeddings.md#the-vertex-ai-embedder) from `@omega/core` embeds with Vertex AI, and any object with an `embed` method works ([Embeddings](../../memory/embeddings.md)).
- `embeddingWeight` multiplies the cosine before it is added to the score, 120 by default.
- `graph: true` links records through the entities they share; `lexical: true` adds the BM25 leg, which is off by default.

`put` does not embed. `indexVectors()` embeds every record that has no vector in the current embedder's hash, stores the vectors, registers the embedder in `spaces`, and returns how many it embedded. A record without a stored vector gets no semantic term, and a degraded vector is not stored. Change the embedder and its vectors go to a new hash: the old vectors are not served for the new model.

<!-- include: examples/docs/integrations/memory/m06/options/redis-store-options/retrieval-legs.ts#L3-L31 -->
```ts
import { RedisMemoryStore, type MemoryEmbedder, type RedisStoreOptions } from "@omega/memory";

const NOTES = [
  "Marisol owns the quarterly ledger reconciliation.",
  "The quarterly ledger reconciliation moved to the second week of March.",
  "Invoices above 50,000 USD need a second signature."
];

export async function main(embedder: MemoryEmbedder, connection: RedisStoreOptions["redis"] = {}) {
  const store = await RedisMemoryStore.open({
    redis: connection,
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
5. Three vectors go to `omega_memory:vectors:concept-v1`, and `concept-v1` joins `omega_memory:spaces`.
6. The invoice rule, found by its stored vector with a score of 121.10.
7. Marisol's record, then the schedule record, one hop away.
8. The record and its vector in every space are removed.

### `vectorSource` and `selector`

Both come with the shared store options. This store serves its own vectors, so it does not read `vectorSource`. `selector` works as it does on `InMemoryMemoryStore`: a search that sets `retrieval.answerTimeSelection` sends its deeper pool to the selector ([Retrieval](../../memory/retrieval-options.md#answertimeselection-and-selectionpool)).

Leave `selectionCache` unset on this backend: it does not use a supplied cache to reuse the selector’s choices. This option configures the cache on `InMemoryMemoryStore` and `FileMemoryStore`.

<details><summary>Source</summary>

The options are `packages/memory/src/backends/memory-redis.ts:70-85`, and the constructor reads them at `packages/memory/src/backends/memory-redis.ts:106-128`. The client's defaults, `AUTH` and `SELECT` are `packages/memory/src/backends/memory-redis-client.ts:264-340`, and its stated limits `packages/memory/src/backends/memory-redis-client.ts:28-31`. `indexVectors` is `packages/memory/src/backends/memory-redis.ts:342-380`.

</details>

## Limits

> [!WARNING]
> **Limits.**
> - `search` reads every record under the prefix on each call, so its cost grows with the prefix, not with the query's scope.
> - Retrieval is exact only; there is no ANN mode.
> - One writer per prefix: positions are assigned by the writing process, so two writers can give two records the same position and change how ties are ordered.
> - Supports TLS (`rediss://` or `tls: true`), with no cluster routing or auto-reconnect; pass a custom `client` for Redis Cluster.
> - The store keeps records and vectors only: no blocks, links, operation log or snapshots.
> - `vectorSource` is accepted and ignored.

## Related

<!-- cards -->
- [Memory backends](index.md): every backend compared, and how to choose one.
- [Retrieval](../../memory/retrieval.md): the four legs and how their scores combine.
- [Custom backends](custom-backend.md): the conformance kit this store was held to.
- [Memory stores](../../memory/stores.md): the `MemoryStore` methods and the built-in stores.
- [Memory in agents](../../memory/in-agents.md#choose-a-store): pass this store as `memory` to `runAgent` or `createOmega`, so agent runs recall from it and write to it.
<!-- /cards -->
