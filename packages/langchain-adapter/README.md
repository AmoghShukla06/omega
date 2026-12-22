# LangChain adapter (`@future-agi/omega-langchain-adapter`)

Install with `npm install @future-agi/omega-core @future-agi/omega-langchain-adapter` (optional peers: `@langchain/core`, `@langchain/langgraph`).

Use LangChain's tool catalog as Omega tools. `fromLangChainTool` wraps a structural
LangChain tool as an Omega `ToolDefinition`; await it before registration.
`fromLangChainTools` wraps a list in order and rejects duplicate resulting names.
Replace the illustrative `catalogTool` below with a LangChain tool instance.

```ts
import { fromLangChainTool } from "@omega/langchain-adapter";
import { ToolRegistry } from "@omega/core";
const catalogTool = {
  name: "echo", description: "Return the supplied input as JSON",
  schema: { type: "object", properties: { text: { type: "string" } } },
  async invoke(input: unknown) { return JSON.stringify(input); }
};
const tool = await fromLangChainTool(catalogTool);
const registry = new ToolRegistry();
registry.register(tool);
```

The adapter forwards the call's arguments and `context.signal` to `invoke`. Strings
stay strings; ToolMessage-like objects with string `content` return that content.
Other results are JSON-round-tripped, and non-serialisable results throw. Invocation
errors propagate; executing through `ToolRegistry` represents a throw as `ok: false`.

Options can rename a tool (`name`), pass explicit `annotations`, or inject a sync or
async `toJsonSchema(schema)` converter. No read-only annotation is inferred. Names
are preserved without format restrictions, matching the current registry; a batch
rejects duplicates after applying the name override. Existing registry names still
need to be unique when registering the returned definitions.

## Omega memory as a LangGraph store

`toLangGraphStore(memory, options?)` returns a structural LangGraph `BaseStore`
(`get`, `put`, `delete`, `search`, `listNamespaces`, `batch`, `start`, `stop`) over an
Omega `MemoryStore`, so a LangGraph graph or a LangMem agent can use Omega memory as its
long-term `store`. The module imports no `@langchain/*` package.

```ts
import { InMemoryMemoryStore } from "@omega/memory";
import { toLangGraphStore } from "@omega/langchain-adapter";

const store = toLangGraphStore(new InMemoryMemoryStore());
const graph = builder.compile({ store });
```

Replace `builder` with your LangGraph `StateGraph` builder. Each (namespace, key) pair is
one Omega record. Its identity is `metadata.langgraph.id`, `"lg:"` plus the SHA-256 of
`JSON.stringify([namespace, key])`, because a memory store assigns the record id itself.
A put on an existing pair updates that record: `updatedAt` changes and `createdAt` stays.
A null value deletes. The record's `content` is `JSON.stringify([namespace, key, value])`
of the screened value, and the namespace labels also become tags.

- `search(prefix, { query })` ranks the items under the prefix with the memory store's
  search and returns a `score`. With no `query` it lists the prefix newest first, then by
  key. `filter` matches top-level fields exactly and takes `$eq`, `$ne`, `$gt`, `$gte`,
  `$lt` and `$lte`. `limit` (10) and `offset` (0) apply after filtering.
- `put(namespace, key, value, false)` stores an item that only a prefix or filter search
  returns. `put(..., ["title", "meta.topic"])` makes a query search return the item when
  the memory store's embedder matches it semantically; without an embedder the query must
  share a word with those value paths. The store embeds the whole item, not only the
  listed paths, so a word in another field can also match it.
- `listNamespaces({ prefix, suffix, maxDepth, limit, offset })` lists the distinct
  namespaces (limit 100, offset 0); `"*"` matches any one label.
- A namespace is an array of labels. An empty label, or one containing a period, throws
  `InvalidLangGraphNamespaceError`, a `TypeError`.

Options: `identity` (`ownerId`, `orgId`, `workspaceId`, `agentId`, `sessionId`), `scope`,
`kind` (default `semantic`) and `importance` (default `0.5`), each read as an own data
property. `scope` defaults to the narrowest tenant-bound scope the identity names, and to
`global` with no identity. A multi-tenant memory store needs `identity.orgId`; omitting it
throws a `TypeError` at construction that names the fix. The adapter lists and searches
only its own scope and identity, so two adapters with different `orgId` values over one
multi-tenant store cannot see each other's items.

Every write goes through the memory store's own `put` or `update`, after the adapter
screens the value leaf by leaf with the store's own write gate: the gate the store was
built with, read through `memoryStoreWriteGate(store)` from `@omega/memory`. A store built
with `writeGate: { redactPii: false }` keeps personal data as written, and one built with
`writeGate: false` is not screened. Pass `options.writeGate` (a gate, gate options or
`false`) to override it. The in-memory, file and SQLite stores and every
vector, graph and search backend in `@omega/memory` (pgvector included) expose their gate. A
store that does not expose its gate, such as a third-party connector, is screened with the
default gate.

- Every string leaf and every object key is screened as unescaped text, and every number
  is screened as its decimal text with the full gate. A secret in any of them rejects the `put`
  with the store's `MemoryWriteBlockedError` and writes nothing; a refused update keeps the
  earlier value.
- Personal data in a string is masked in the leaf: the leaf becomes the masked string, so
  the stored JSON is valid and a masked leaf comes back masked from `get`, `search` and
  `batch`.
- A number is stored as a number and keeps its type, so `$gt` and `$lt` filters match it.
  Personal data belongs in strings, where masking applies. A number that the gate would
  mask as personal data (a card-shaped number, which includes about one in ten
  epoch-millisecond timestamps) is refused with a `TypeError` that names the field path, and
  nothing is stored. The store screens the written text again with its own gate, so the
  remedies that work are to store the number as a string, or to build the memory store with
  `writeGate: { redactPii: false }`. If you also pass `options.writeGate` to the adapter, it
  must allow the number too, because the adapter screens with it first. The path names array
  indexes and object keys when the gate passes the whole joined path unchanged; otherwise it
  is positional, `value.<key#0>.<key#1>`, and a key the gate would mask appears as `<key#n>`
  (its position among the object's keys), so an error carries no screened text.
- A key and every namespace label must carry no secret or personal data. If the gate would
  mask or refuse any part of one, the call rejects with a `TypeError` that names the field
  (`key` or `namespace label`, not its value), and nothing is stored, so a key is stored as
  written or not at all.
- A delete the memory store refuses (it returns `false`) rejects `delete()` and
  `put(..., null)` with an `Error` when the record is still stored. Deleting an absent item
  resolves, and so does a delete that loses a race to another adapter or process that
  removed the record first.
- If two records exist for one (namespace, key) pair, `get` and `search` return the one
  with the newest `updatedAt` (ties go to the lower record id), `delete` removes every copy,
  and `put` updates the newest and removes the rest.
- A query `search` asks the store for records tagged `langgraph` and widens the store's
  limit, and stops when `offset + limit` items are collected or the store has no more hits,
  so other records in the same scope cannot crowd the matching items out.
- After a write, the adapter checks that the stored text parses and equals the screened
  value. If it does not, a new record is removed (an updated one is restored) and the call
  rejects. If that cleanup is refused or fails, the error says the record could not be
  removed (or restored) and names its record id, without the value.

Values must be JSON objects (finite numbers, strings, booleans, null, arrays and plain
objects); anything else throws a `TypeError`.

## Optional peer dependency

`@langchain/core` is an optional peer, not a static import. Plain JSON Schema object
inputs and schemaless tools need no LangChain installation. For Zod-like schemas,
supply `toJsonSchema` or install a version of `@langchain/core` that exports
`toJsonSchema` from `@langchain/core/utils/json_schema`; that module is loaded only
when conversion is needed. An unavailable module gives a clear optional-peer error.
Both tool factories return promises because schema conversion may require that import.

## Retrievers as tools

`fromLangChainRetriever(retriever, { name, description, maxDocuments?, maxCharsPerDocument?, annotations? })`
synchronously returns a `ToolDefinition`; register it directly with `ToolRegistry`.
The structural `LangChainRetrieverLike` contract needs only an async `invoke(query, config)`
returning `{ pageContent, metadata? }` documents; no LangChain installation is required.
`LangChainRetrieverOptions` exposes the wrapper options. Calls require `{ query: string }`;
the schema rejects extra properties, and the wrapper rejects blank names and queries.
The query is forwarded unchanged with `{ signal: context.signal }`; invocation errors propagate.
Results are `{ documents: [{ content, metadata? }] }`, in retrieval order, with defaults of
`maxDocuments: 4` and `maxCharsPerDocument: 4000` (UTF-16 code units). Both limits must be
nonnegative safe integers; zero allows no documents or no content, respectively.
Only shortened content gets `truncated: true`; the limit does not bound upstream retrieval.
Metadata is JSON-round-tripped, converting dates and omitting undefined object properties.
If it cannot be encoded and parsed, that document omits metadata and adds `metadataDropped: true`.
Annotations start with `{ readOnly: true }`; caller annotations merge over that default.

## Chat models as providers

`fromLangChainChatModel(chatModel, { id, supports?, billing? })` synchronously returns an
Omega `ModelProvider`. Replace `chatModel` below with an existing LangChain chat model,
register the provider with Omega, and select its id as the agent's `model`.

```ts
import { fromLangChainChatModel } from "@omega/langchain-adapter";
const provider = fromLangChainChatModel(chatModel, { id: "my-chat-model" });
```

The structural `LangChainChatModelLike` contract needs `invoke`; `bindTools` is optional.
`LangChainChatModelOptions` defaults to `supports: ["text"]` and `billing: "paid"`;
only declare `billing: "free"` for a model that is actually free. No LangChain import is needed.
Messages preserve roles, content, assistant tool calls and tool-result call ids.
Function-tool schemas go through `bindTools` when available, otherwise through `invoke` options.
Responses join text blocks, map tool calls (generating missing ids), and preserve reported
input/output token usage without inventing missing counts. The AbortSignal is forwarded;
invocation and binding errors propagate. There is no streaming or output-token-cap enforcement.
Content parts are passed through, not converted to vendor media formats; override `supports`
only for content shapes your model accepts. Non-text response blocks are omitted.
