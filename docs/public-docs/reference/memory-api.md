# Memory API
<!-- page: type=reference status=ready applies-to=sdk -->

The record-store signatures and agent memory policy below use the `@omega/memory` entry point in the [built checkout](../get-started/installation.md). `@omega/core` re-exports the store API and memory vocabulary. These are type signatures, not an executable example; for a runnable recipe, see [Remember a user](../how-to/memory/remember-a-user.md).

## Record-store signatures

```text
interface MemoryStore {
  put(
    record: Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">,
    opts?: MemoryStoreMutationOptions
  ): Promise<MemoryRecord>;
  search(
    query: MemoryQuery,
    selection?: { readonly selector?: MemorySelector; readonly pickLimit?: number }
  ): Promise<MemorySearchResult[]>;
  readonly perSearchSelector?: true;
  readonly selectionPickLimit?: true;
  list(scope?: MemoryScope, options?: MemoryListOptions): Promise<MemoryRecord[]>;
  delete(id: string, opts?: MemoryDeleteOptions): Promise<boolean>;
}

createMemoryRecord(
  record: Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">,
  put?: MemoryStoreWriteGateOptions
): MemoryRecord;

assertPersistableMemoryRecord(record: MemoryRecord): MemoryRecord;

buildContextPack(results: MemorySearchResult[], options?: ContextPackOptions): ContextPack;
```

- `put` assigns a new id and timestamps and returns the stored record. Its input requires a valid `scope`, string `content`, `tags` (an array, typed as `string[]`), and `importance` (a finite number). An empty tags array and importance `0` are allowed; neither field is defaulted. `kind` and `metadata` are optional. See the [record fields](../memory/concepts.md#the-memory-record) and [write validation](../memory/stores.md#what-put-refuses).
- A tenant-bound record also requires a non-empty string id: `ownerId` for `user`, `orgId` for `org`, `workspaceId` for `workspace`, `agentId` for `agent`, or `sessionId` for `session`. A multi-tenant store additionally requires `orgId` and refuses `global` writes. See [Tenancy](../memory/scopes-and-tenancy-admin.md#tenancy-one-organization-or-several).
- `search` takes [MemoryQuery](../memory/stores.md#memoryquery), including required `text` and `scopes`, and admits records using the query's tenant identity. `list` and `delete` use `options.identity` / `opts.identity`; an omitted identity is an administrator operation in a `"single-org"` store (the default), not a user-scoped search. A multi-tenant `search` requires a query naming a tenant; `allTenants` is not a search option. Multi-tenant `list` and `delete` normally require an identity naming a tenant. `list` also supports the administrator option `allTenants: true`; on `delete`, that option additionally requires a store that records an operation log and an `actor` with a non-empty `agentId` or `userId`. Tenant-scoped views and backend drivers without an operation log refuse that delete option. See the [store interface](../memory/stores.md#the-memorystore-interface).
- `createMemoryRecord` adds the id and timestamps and validates the record. With a second argument it also screens content using that argument's `writeGate`, or the default gate when the field is omitted; `writeGate: false` disables that screen. With no second argument it does not screen content. See [createMemoryRecord](../memory/stores.md#creatememoryrecord).
- `assertPersistableMemoryRecord` returns a valid complete record or throws before storage; it does not add fields. `buildContextPack` formats search results under the supplied [context-pack options](../memory/context-packs.md).

<details><summary>Source</summary>

Store signatures: `packages/memory/src/stores/memory.ts:269-295`. Record fields: `packages/memory/src/types.ts:238-273`. Record construction: `packages/memory/src/stores/memory.ts:11127-11136`. Write validator: `packages/memory/src/stores/memory.ts:11169-11186`, required-field diagnostics at `packages/memory/src/stores/memory.ts:11389-11416`, tenant bindings at `packages/memory/src/stores/memory.ts:11351-11378`, and the load predicate at `packages/memory/src/stores/memory.ts:13319-13341`. Context-pack signature: `packages/memory/src/stores/memory.ts:6079`. Core store re-export: `packages/core/src/index.ts:35`.

</details>

## Agent memory policy

Set `memory` on the agent definition. Both `enabled` and `scopes` are required in a policy object; the remaining fields are optional.

```text
interface MemoryPolicy {
  readonly enabled: boolean;
  readonly scopes: MemoryScope[];
  readonly kinds?: MemoryKind[];
  readonly namespace?: string;
  readonly sharedBlockIds?: string[];
  readonly topK?: number;
  readonly contextBudget?: number;
  readonly budgetFirstRecall?: boolean;
  readonly retrieval?: MemoryRetrievalPolicy;
  readonly proceduralInstructions?: boolean;
  readonly proceduralLearning?: boolean;
  readonly writeScope?: MemoryScope;
  readonly writeUserMessages?: boolean;
  readonly writeAssistantMessages?: boolean;
  readonly sourceTimestamps?: boolean;
  readonly tags?: string[];
}
```

[MemoryPolicy fields and defaults](../memory/in-agents.md#memorypolicy) describe each option. [Run identity](../memory/in-agents.md#run-identity-runinput) describes how `userId` becomes the recall query's `ownerId`.

Automatic conversation writes use `writeScope` if it names a supported scope and any required ID is available. Otherwise, the runtime checks `scopes` in this order: `session`, `user` (requires `userId`), then `agent` (uses the agent's ID). If none qualify, it uses `session`. To store a preference as a separate record, use a user-scoped `put` or `context.remember` call.

<details><summary>Source</summary>

Policy declaration: `packages/memory/src/types.ts:87-229`. Recall identity: `packages/core/src/contexts.ts:241-253`. Automatic write scope: `packages/core/src/runtime.ts:11858-11876`.

</details>

## Field and feature references

- [Store constructors and options](../memory/stores.md#options), including write, delete, block, link and operation-log fields.
- [Retrieval policy](../memory/retrieval.md), [embeddings](../memory/embeddings.md) and [recall explanations](../memory/explain-recall.md).
- [Context packs](../memory/context-packs.md), [event-log options](../memory/event-log.md) and [team-memory service options](../memory/team-memory.md).
- [Scopes and tenancy](../memory/scopes-and-tenancy.md), [portability](../memory/portability.md) and the [memory API manual's exported index](../../memory/13-api-reference.md#1318-the-complete-exported-index).
